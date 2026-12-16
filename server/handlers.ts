import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isSupportedProvider,
  type finalizeRewindRpc,
  type forkAtTurnRpc,
  type listTurnsRpc,
  type rewindToMessageRpc,
  type SelectedAgentConfig,
  type StagedProviderSwitch,
  type syncSettingsRpc,
  type TurnSummary,
} from "../shared/contracts";
import {
  extractRawSessionId,
  forkAntigravitySession,
  forkClaudeSession,
  forkCodexSession,
  forkOpenCodeSession,
  forkPiSession,
  renameOpenCodeSessionBestEffort,
  restoreTimelineUserAttachments,
  type AgentPersistenceLike,
  type NativeForkResult,
  type UserTurnAttachments,
} from "./forkers";
import { type LocalDaemon, withLocalDaemon } from "./local-daemon";

// Scopes agent deletion strictly to source chats that rewindToMessage just replaced.
const REWIND_DELETE_TTL_MS = 60_000;
const pendingRewindDeletions = new Map<string, number>();

function registerRewindDeletion(sourceAgentId: string): void {
  const now = Date.now();
  for (const [id, expiresAt] of pendingRewindDeletions) {
    if (expiresAt <= now) pendingRewindDeletions.delete(id);
  }
  pendingRewindDeletions.set(sourceAgentId, now + REWIND_DELETE_TTL_MS);
}

interface TimelineEntryLike {
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  item: {
    type: string;
    text?: string;
    messageId?: string;
    images?: unknown[];
    attachments?: unknown[];
    fromProvider?: string | null;
    toProvider?: string | null;
    fromSessionId?: string | null;
    toSessionId?: string | null;
  };
}

interface AuthoritativeAgentLike {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  title?: string | null;
  status?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  runtimeInfo?: {
    provider?: string | null;
    sessionId?: string | null;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
  } | null;
  persistence?: AgentPersistenceLike | null;
}

interface ResolvedLiveSelection {
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  options: Record<string, unknown> | null;
}

interface HarnessSegment {
  provider: string;
  rawSessionId: string | null;
  nativeHandle: string | null;
  globalStartTurn: number;
  globalEndTurn: number;
  localTurnCount: number;
}

async function fetchAuthoritativeAgent(agentId: string): Promise<AuthoritativeAgentLike> {
  return withLocalDaemon(async (daemon) => {
    const res = await daemon.fetchAgent(agentId);
    if (!res?.agent) {
      throw new Error(`Agent ${agentId} was not found.`);
    }
    return res.agent as unknown as AuthoritativeAgentLike;
  });
}

function toPlainRecordArray(raw: unknown): Record<string, unknown>[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item),
  );
}

function resolveLiveSelection(
  agent: AuthoritativeAgentLike,
  selectedConfig?: SelectedAgentConfig,
): ResolvedLiveSelection {
  const provider = selectedConfig?.provider?.trim() || agent.provider;
  const sameProvider = provider === agent.provider;

  const model =
    selectedConfig?.model !== undefined && (selectedConfig.model !== null || !sameProvider)
      ? selectedConfig.model
      : sameProvider
        ? (agent.model ?? agent.runtimeInfo?.model ?? null)
        : null;
  const modeId =
    selectedConfig?.modeId !== undefined && (selectedConfig.modeId !== null || !sameProvider)
      ? selectedConfig.modeId
      : sameProvider
        ? (agent.currentModeId ?? agent.runtimeInfo?.modeId ?? null)
        : null;
  const thinkingOptionId =
    selectedConfig?.thinkingOptionId !== undefined &&
    (selectedConfig.thinkingOptionId !== null || !sameProvider)
      ? selectedConfig.thinkingOptionId
      : sameProvider
        ? (agent.thinkingOptionId ??
          agent.effectiveThinkingOptionId ??
          agent.runtimeInfo?.thinkingOptionId ??
          null)
        : null;
  const options =
    selectedConfig?.options !== undefined &&
    ((selectedConfig.options !== null && Object.keys(selectedConfig.options).length > 0) ||
      !sameProvider)
      ? selectedConfig.options
      : sameProvider
        ? (agent.options ?? null)
        : null;

  return { provider, model, modeId, thinkingOptionId, options };
}

function toStagedProviderSwitch(selection: ResolvedLiveSelection): StagedProviderSwitch {
  return {
    provider: selection.provider,
    model: selection.model,
    modeId: selection.modeId,
    thinkingOptionId: selection.thinkingOptionId,
    providerOptions: selection.options ? { ...selection.options } : {},
  };
}

/** Fetches up to 10,000 canonical timeline entries, oldest first. */
async function fetchCanonicalTimeline(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
): Promise<TimelineEntryLike[]> {
  const handle = paseo.agents.ref(agentId);
  const pages: TimelineEntryLike[][] = [];
  let page = await handle.timeline.refetch({
    projection: "canonical",
    direction: "tail",
    limit: 500,
  });
  pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  for (let i = 0; page.hasOlder && page.startCursor && i < 20; i += 1) {
    page = await handle.timeline.refetch({
      projection: "canonical",
      direction: "before",
      cursor: page.startCursor,
      limit: 500,
    });
    pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  }
  return pages.flat();
}

function summarizePrompt(raw: string | undefined, item?: TimelineEntryLike["item"]): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (cleaned) return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
  const imageCount = Array.isArray(item?.images) ? item.images.length : 0;
  const attachCount = Array.isArray(item?.attachments) ? item.attachments.length : 0;
  if (imageCount > 0 || attachCount > 0) {
    return `[${imageCount + attachCount} attachment${imageCount + attachCount === 1 ? "" : "s"}]`;
  }
  return "(empty message)";
}

function extractTurns(entries: readonly TimelineEntryLike[]): TurnSummary[] {
  const turns: TurnSummary[] = [];
  for (const entry of entries) {
    if (entry.item.type !== "user_message") continue;
    turns.push({
      turnNumber: turns.length + 1,
      preview: summarizePrompt(entry.item.text, entry.item),
      ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
    });
  }
  return turns;
}

/**
 * Partitions a single- or multi-harness canonical timeline into provider segments separated by
 * `provider_switch` markers so global turn indices map cleanly to each segment's native session.
 */
function buildHarnessSegments(
  entries: readonly TimelineEntryLike[],
  parent: AuthoritativeAgentLike,
): HarnessSegment[] {
  const segments: HarnessSegment[] = [];
  let totalTurns = 0;
  let segStartTurn = 1;
  let curProvider: string | null = null;
  let curRawSid: string | null = null;

  for (const entry of entries) {
    if (entry.item.type === "user_message") {
      totalTurns += 1;
      continue;
    }
    if (entry.item.type !== "provider_switch") continue;

    const fromProvider = entry.item.fromProvider ?? curProvider;
    const fromRawSid =
      fromProvider && entry.item.fromSessionId
        ? extractRawSessionId(fromProvider, { sessionId: entry.item.fromSessionId })
        : curRawSid;
    const localTurnCount = totalTurns - (segStartTurn - 1);
    if (fromProvider && localTurnCount > 0) {
      segments.push({
        provider: fromProvider,
        rawSessionId: fromRawSid,
        nativeHandle: null,
        globalStartTurn: segStartTurn,
        globalEndTurn: totalTurns,
        localTurnCount,
      });
    }

    curProvider = entry.item.toProvider ?? null;
    curRawSid =
      curProvider && entry.item.toSessionId
        ? extractRawSessionId(curProvider, { sessionId: entry.item.toSessionId })
        : null;
    segStartTurn = totalTurns + 1;
  }

  const finalProvider = parent.provider || curProvider || "";
  const finalRawSid =
    extractRawSessionId(finalProvider, parent.persistence) ??
    (parent.runtimeInfo?.sessionId
      ? extractRawSessionId(finalProvider, { sessionId: parent.runtimeInfo.sessionId })
      : null) ??
    curRawSid;
  const finalTurnCount = totalTurns - (segStartTurn - 1);
  if (finalProvider && (finalTurnCount > 0 || segments.length === 0)) {
    segments.push({
      provider: finalProvider,
      rawSessionId: finalRawSid,
      nativeHandle: parent.persistence?.nativeHandle ?? null,
      globalStartTurn: segStartTurn,
      globalEndTurn: totalTurns,
      localTurnCount: finalTurnCount,
    });
  }

  return segments;
}

function resolveSegmentForGlobalTurn(
  segments: readonly HarnessSegment[],
  targetGlobalTurn: number,
): { segment: HarnessSegment; localTurn: number } {
  for (const segment of segments) {
    if (
      segment.localTurnCount > 0 &&
      targetGlobalTurn >= segment.globalStartTurn &&
      targetGlobalTurn <= segment.globalEndTurn
    ) {
      return {
        segment,
        localTurn: targetGlobalTurn - (segment.globalStartTurn - 1),
      };
    }
  }
  const fallback = [...segments].reverse().find((s) => s.localTurnCount > 0);
  if (fallback) {
    return {
      segment: fallback,
      localTurn: Math.max(1, Math.min(fallback.localTurnCount, targetGlobalTurn - (fallback.globalStartTurn - 1))),
    };
  }
  throw new Error("Could not locate a persisted provider segment for that message.");
}

/** Maps a clicked assistant-turn boundary (seq / messageId / timestamp) to its 1-based user turn number. */
function resolveBoundaryCutoffTurn(
  entries: readonly TimelineEntryLike[],
  boundary: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
  },
): number | undefined {
  if (
    boundary.boundarySeq === undefined &&
    !boundary.boundaryMessageId &&
    !boundary.boundaryTimestamp
  ) {
    return undefined;
  }

  if (entries.length === 0) return undefined;

  if (boundary.boundarySeq !== undefined) {
    let userTurnCount = 0;
    let lastBefore = 0;
    for (const entry of entries) {
      if (typeof entry.seqStart === "number" && entry.seqStart > boundary.boundarySeq) {
        return lastBefore > 0 ? lastBefore : undefined;
      }
      if (entry.item.type === "user_message") {
        userTurnCount += 1;
      }
      lastBefore = userTurnCount;
      if (
        typeof entry.seqStart === "number" &&
        typeof entry.seqEnd === "number" &&
        boundary.boundarySeq >= entry.seqStart &&
        boundary.boundarySeq <= entry.seqEnd
      ) {
        return userTurnCount > 0 ? userTurnCount : undefined;
      }
    }
    if (userTurnCount > 0) return userTurnCount;
  }

  if (boundary.boundaryMessageId) {
    let userTurnCount = 0;
    for (const entry of entries) {
      if (entry.item.type === "user_message") userTurnCount += 1;
      if (entry.item.messageId === boundary.boundaryMessageId) {
        return userTurnCount > 0 ? userTurnCount : undefined;
      }
    }
  }

  if (boundary.boundaryTimestamp) {
    const targetMs = Date.parse(boundary.boundaryTimestamp);
    if (Number.isFinite(targetMs)) {
      let userTurnCount = 0;
      let matchedTurn: number | undefined;
      for (const entry of entries) {
        if (entry.item.type === "user_message") userTurnCount += 1;
        const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        if (Number.isFinite(entryMs) && entryMs <= targetMs + 1000) {
          matchedTurn = userTurnCount;
        }
      }
      if (matchedTurn && matchedTurn > 0) return matchedTurn;
    }
  }

  return undefined;
}

/** Locates the exact 1-based user turn entry matching a user message's id, timestamp, and text. */
function findUserTurnEntry(
  entries: readonly TimelineEntryLike[],
  query: { messageId?: string; timestamp?: number; rewoundText: string },
): { turnIndex: number; totalTurns: number; entry: TimelineEntryLike } {
  const userEntries = entries.filter((e) => e.item.type === "user_message");
  const totalTurns = userEntries.length;
  if (totalTurns === 0) {
    throw new Error("This chat has no user messages to rewind.");
  }

  if (query.messageId) {
    const byId = userEntries.findIndex((e) => e.item.messageId === query.messageId);
    if (byId !== -1) {
      return { turnIndex: byId + 1, totalTurns, entry: userEntries[byId]! };
    }
  }

  const targetText = query.rewoundText.trim();
  const targetMs = query.timestamp;

  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userEntries.length; i += 1) {
      const entry = userEntries[i]!;
      if ((entry.item.text ?? "").trim() !== targetText) continue;
      const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      return { turnIndex: bestIdx + 1, totalTurns, entry: userEntries[bestIdx]! };
    }
  }

  // Fallback: closest timestamp among matching text, or last matching text.
  let bestTextIdx = -1;
  let bestTextDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < userEntries.length; i += 1) {
    const entry = userEntries[i]!;
    if ((entry.item.text ?? "").trim() !== targetText) continue;
    if (typeof targetMs === "number" && Number.isFinite(targetMs) && entry.timestamp) {
      const entryMs = Date.parse(entry.timestamp);
      if (Number.isFinite(entryMs)) {
        const delta = Math.abs(entryMs - targetMs);
        if (delta < bestTextDelta) {
          bestTextDelta = delta;
          bestTextIdx = i;
        }
        continue;
      }
    }
    bestTextIdx = i;
  }
  if (bestTextIdx !== -1) {
    return { turnIndex: bestTextIdx + 1, totalTurns, entry: userEntries[bestTextIdx]! };
  }

  // Timestamp-only fallback for attachment-only or transformed user messages.
  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestTsIdx = -1;
    let bestTsDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userEntries.length; i += 1) {
      const entry = userEntries[i]!;
      const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestTsDelta) {
        bestTsDelta = delta;
        bestTsIdx = i;
      }
    }
    if (bestTsIdx !== -1) {
      return { turnIndex: bestTsIdx + 1, totalTurns, entry: userEntries[bestTsIdx]! };
    }
  }

  throw new Error("Could not locate that message in the conversation timeline.");
}

async function runNativeForker(
  provider: string,
  rawSid: string,
  cwd: string,
  nativeHandle: string | null | undefined,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  switch (provider) {
    case "antigravity":
      return forkAntigravitySession(rawSid, cutoffTurn);
    case "pi":
      return forkPiSession(rawSid, nativeHandle, cutoffTurn);
    case "codex":
      return forkCodexSession(rawSid, cutoffTurn);
    case "claude":
      return forkClaudeSession(rawSid, cwd, cutoffTurn);
    case "opencode":
      return forkOpenCodeSession(rawSid, cutoffTurn);
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

/** Applies model -> mode -> thinking -> options in Paseo's required dependency order. */
async function mirrorAgentSettings(
  daemon: LocalDaemon,
  agentId: string,
  settings: {
    model: string | null | undefined;
    modeId: string | null | undefined;
    thinkingOptionId: string | null | undefined;
    options: Record<string, unknown> | null | undefined;
  },
): Promise<void> {
  if (settings.model) {
    await daemon.setAgentModel(agentId, settings.model).catch(() => undefined);
  }
  if (settings.modeId) {
    await daemon.setAgentMode(agentId, settings.modeId).catch(() => undefined);
  }
  if (settings.thinkingOptionId) {
    await daemon
      .setAgentThinkingOption(agentId, settings.thinkingOptionId)
      .catch(() => undefined);
  }
  if (settings.options && Object.keys(settings.options).length > 0) {
    await daemon.setAgentOptions(agentId, settings.options).catch(() => undefined);
  }
}

function extractSegmentUserAttachments(
  entries: readonly TimelineEntryLike[],
  segment: HarnessSegment,
  localTurnCount: number,
): UserTurnAttachments[] {
  if (localTurnCount <= 0) return [];
  const userEntries = entries.filter((e) => e.item.type === "user_message");
  return userEntries
    .slice(segment.globalStartTurn - 1, segment.globalStartTurn - 1 + localTurnCount)
    .map((entry) => ({
      text: entry.item.text ?? "",
      images: toPlainRecordArray(entry.item.images),
      attachments: toPlainRecordArray(entry.item.attachments),
    }));
}

async function importAndMirrorAgent(params: {
  provider: string;
  importSessionId: string;
  cwd: string;
  workspaceId: string | null | undefined;
  parentId: string;
  mirrorSettings: {
    model: string | null | undefined;
    modeId: string | null | undefined;
    thinkingOptionId: string | null | undefined;
    options: Record<string, unknown> | null | undefined;
  } | null;
  title: string | null | undefined;
  labelKey: string;
  sourceTurnAttachments?: readonly UserTurnAttachments[];
}): Promise<string> {
  return withLocalDaemon(async (daemon) => {
    const baseImport = {
      provider: params.provider,
      sessionId: params.importSessionId,
      cwd: params.cwd,
      labels: { [params.labelKey]: params.parentId },
    };
    let imported;
    if (params.workspaceId) {
      try {
        imported = await daemon.importAgent({ ...baseImport, workspaceId: params.workspaceId });
      } catch (err) {
        if (err instanceof Error && /Workspace not found/i.test(err.message)) {
          imported = await daemon.importAgent(baseImport);
        } else {
          throw err;
        }
      }
    } else {
      imported = await daemon.importAgent(baseImport);
    }

    if (params.sourceTurnAttachments && params.sourceTurnAttachments.length > 0) {
      try {
        restoreTimelineUserAttachments(imported.id, params.sourceTurnAttachments);
      } catch {
        // Non-fatal if the daemon runs with an in-memory or custom timeline store.
      }
    }

    if (params.mirrorSettings) {
      await mirrorAgentSettings(daemon, imported.id, params.mirrorSettings);
    }
    if (params.title) {
      await daemon.updateAgent(imported.id, { name: params.title }).catch(() => undefined);
    }
    return imported.id;
  });
}

async function createCleanRewoundAgent(params: {
  selection: ResolvedLiveSelection;
  cwd: string;
  workspaceId: string | null | undefined;
  title: string | null | undefined;
  parentId: string;
}): Promise<string> {
  return withLocalDaemon(async (daemon) => {
    const baseCreate = {
      provider: params.selection.provider,
      cwd: params.cwd,
      ...(params.selection.model ? { model: params.selection.model } : {}),
      ...(params.selection.modeId ? { modeId: params.selection.modeId } : {}),
      ...(params.selection.thinkingOptionId
        ? { thinkingOptionId: params.selection.thinkingOptionId }
        : {}),
      ...(params.selection.options && Object.keys(params.selection.options).length > 0
        ? { providerOptions: params.selection.options }
        : {}),
      ...(params.title ? { title: params.title } : {}),
      labels: { "forkly.rewound-from-agent-id": params.parentId },
    };

    let created;
    if (params.workspaceId) {
      try {
        created = await daemon.createAgent({ ...baseCreate, workspaceId: params.workspaceId });
      } catch (err) {
        if (err instanceof Error && /Workspace not found/i.test(err.message)) {
          created = await daemon.createAgent(baseCreate);
        } else {
          throw err;
        }
      }
    } else {
      created = await daemon.createAgent(baseCreate);
    }

    // Re-apply settings that a provider may not accept solely via create config.
    await mirrorAgentSettings(daemon, created.id, params.selection);
    if (params.title) {
      await daemon.updateAgent(created.id, { name: params.title }).catch(() => undefined);
    }
    return created.id;
  });
}

export async function listTurns(
  { agentId }: RpcInput<typeof listTurnsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const agent = await fetchAuthoritativeAgent(agentId);
  const entries = await fetchCanonicalTimeline(paseo, agentId);
  const segments = buildHarnessSegments(entries, agent);
  const hasSupportedSegment = segments.some((s) => isSupportedProvider(s.provider));
  if (!hasSupportedSegment) {
    return {
      supported: false,
      provider: agent.provider,
      reason: `Forkly supports Antigravity, Pi, Codex, Claude Code, and OpenCode (this chat uses ${agent.provider}).`,
      turns: [],
    };
  }
  const hasPersistedSession = segments.some((s) => isSupportedProvider(s.provider) && Boolean(s.rawSessionId));
  if (!hasPersistedSession) {
    return {
      supported: false,
      provider: agent.provider,
      reason: "Send at least one message first so the provider creates a saved session.",
      turns: [],
    };
  }
  return {
    supported: true,
    provider: agent.provider,
    turns: extractTurns(entries),
  };
}

export async function forkAtTurn(
  {
    agentId,
    cutoffTurn,
    boundarySeq,
    boundaryMessageId,
    boundaryTimestamp,
    prompt,
    title,
    selectedConfig,
  }: RpcInput<typeof forkAtTurnRpc>,
  { paseo }: PluginHandlerContext,
) {
  const parent = await fetchAuthoritativeAgent(agentId);
  const liveSelection = resolveLiveSelection(parent, selectedConfig);
  const entries = await fetchCanonicalTimeline(paseo, agentId);
  const totalGlobalTurns = entries.filter((e) => e.item.type === "user_message").length;
  if (totalGlobalTurns === 0) {
    throw new Error("This chat has no user messages to fork yet. Send a message first.");
  }

  const resolvedCutoff =
    cutoffTurn ??
    resolveBoundaryCutoffTurn(entries, {
      boundarySeq,
      boundaryMessageId,
      boundaryTimestamp,
    }) ??
    totalGlobalTurns;

  if (resolvedCutoff < 1 || resolvedCutoff > totalGlobalTurns) {
    throw new Error(
      `Turn ${resolvedCutoff} is out of range (chat has ${totalGlobalTurns} turn${totalGlobalTurns === 1 ? "" : "s"}).`,
    );
  }

  const segments = buildHarnessSegments(entries, parent);
  const { segment, localTurn } = resolveSegmentForGlobalTurn(segments, resolvedCutoff);
  if (!isSupportedProvider(segment.provider)) {
    throw new Error(
      `Message #${resolvedCutoff} belongs to provider "${segment.provider}", which Forkly does not support. Supported: antigravity, pi, codex, claude, opencode.`,
    );
  }
  if (!segment.rawSessionId) {
    throw new Error("This chat has no persisted provider session yet. Send a message first.");
  }

  const forkResult = await runNativeForker(
    segment.provider,
    segment.rawSessionId,
    parent.cwd,
    segment.nativeHandle,
    localTurn,
  );

  const baseName = (parent.title?.trim() || "Chat")
    .replace(/\s*\(fork(?:\s+#\d+)?\)$/i, "")
    .replace(/\s+#\d+$/, "");
  const forkTitle = title?.trim() || `${baseName} #${resolvedCutoff}`;

  if (segment.provider === "opencode") {
    await renameOpenCodeSessionBestEffort(forkResult.importSessionId, forkTitle);
  }

  const sameAsLiveHarness = segment.provider === liveSelection.provider;
  const importedId = await importAndMirrorAgent({
    provider: segment.provider,
    importSessionId: forkResult.importSessionId,
    cwd: parent.cwd,
    workspaceId: parent.workspaceId,
    parentId: parent.id,
    mirrorSettings: sameAsLiveHarness ? liveSelection : null,
    title: forkTitle,
    labelKey: "forkly.source-agent-id",
    sourceTurnAttachments: extractSegmentUserAttachments(entries, segment, localTurn),
  });

  const stagedProviderSwitch = sameAsLiveHarness ? null : toStagedProviderSwitch(liveSelection);

  const trimmedPrompt = prompt?.trim();
  if (trimmedPrompt) {
    await paseo.agents.ref(importedId).send(trimmedPrompt);
  }

  return {
    agentId: importedId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: resolvedCutoff,
    totalTurns: totalGlobalTurns,
    title: forkTitle,
    stagedProviderSwitch,
  };
}

export async function rewindToMessage(
  { agentId, messageId, timestamp, rewoundText, selectedConfig }: RpcInput<typeof rewindToMessageRpc>,
  { paseo }: PluginHandlerContext,
) {
  const parent = await fetchAuthoritativeAgent(agentId);
  const liveSelection = resolveLiveSelection(parent, selectedConfig);

  // Stop any active turn so the provider session file is quiescent before cloning.
  if (parent.status === "running") {
    await withLocalDaemon((daemon) => daemon.cancelAgent(parent.id)).catch(() => undefined);
  }

  const entries = await fetchCanonicalTimeline(paseo, agentId);
  const { turnIndex: rewoundTurn, totalTurns, entry: matchedEntry } = findUserTurnEntry(entries, {
    messageId,
    timestamp,
    rewoundText,
  });

  const rewoundImages = toPlainRecordArray(matchedEntry.item.images);
  const rewoundAttachments = toPlainRecordArray(matchedEntry.item.attachments);
  const effectiveRewoundText = rewoundText || matchedEntry.item.text || "";

  const keepTurns = rewoundTurn - 1;
  let newAgentId: string;
  let stagedProviderSwitch: StagedProviderSwitch | null = null;

  if (keepTurns === 0) {
    // Rewinding before message #1 starts a clean idle chat directly on the currently selected harness & settings.
    newAgentId = await createCleanRewoundAgent({
      selection: liveSelection,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      title: parent.title,
      parentId: parent.id,
    });
  } else {
    const segments = buildHarnessSegments(entries, parent);
    const { segment, localTurn } = resolveSegmentForGlobalTurn(segments, keepTurns);
    if (!isSupportedProvider(segment.provider)) {
      throw new Error(
        `Cannot rewind before message #${rewoundTurn}: prior turn #${keepTurns} belongs to unsupported provider "${segment.provider}".`,
      );
    }
    if (!segment.rawSessionId) {
      throw new Error("This chat has no persisted provider session yet.");
    }

    const forkResult = await runNativeForker(
      segment.provider,
      segment.rawSessionId,
      parent.cwd,
      segment.nativeHandle,
      localTurn,
    );
    if (segment.provider === "opencode" && parent.title) {
      await renameOpenCodeSessionBestEffort(forkResult.importSessionId, parent.title);
    }

    const sameAsLiveHarness = segment.provider === liveSelection.provider;
    newAgentId = await importAndMirrorAgent({
      provider: segment.provider,
      importSessionId: forkResult.importSessionId,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      parentId: parent.id,
      mirrorSettings: sameAsLiveHarness ? liveSelection : null,
      title: parent.title,
      labelKey: "forkly.rewound-from-agent-id",
      sourceTurnAttachments: extractSegmentUserAttachments(entries, segment, localTurn),
    });

    if (!sameAsLiveHarness) {
      stagedProviderSwitch = toStagedProviderSwitch(liveSelection);
    }
  }

  registerRewindDeletion(parent.id);

  return {
    agentId: newAgentId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: keepTurns,
    totalTurns,
    rewoundTurn,
    rewoundText: effectiveRewoundText,
    ...(rewoundImages.length > 0 ? { rewoundImages } : {}),
    ...(rewoundAttachments.length > 0 ? { rewoundAttachments } : {}),
    stagedProviderSwitch,
  };
}

export async function finalizeRewind(
  { sourceAgentId }: RpcInput<typeof finalizeRewindRpc>,
) {
  const expiresAt = pendingRewindDeletions.get(sourceAgentId);
  if (!expiresAt || expiresAt <= Date.now()) {
    pendingRewindDeletions.delete(sourceAgentId);
    return { deleted: false };
  }
  pendingRewindDeletions.delete(sourceAgentId);
  await withLocalDaemon((daemon) => daemon.deleteAgent(sourceAgentId));
  return { deleted: true };
}

export async function syncSettings(
  { agentId, expectedProvider, model, modeId, thinkingOptionId, options }: RpcInput<typeof syncSettingsRpc>,
) {
  return withLocalDaemon(async (daemon) => {
    const res = await daemon.fetchAgent(agentId);
    if (!res?.agent || res.agent.provider !== expectedProvider) {
      return { synced: false };
    }
    await mirrorAgentSettings(daemon, agentId, {
      model: model ?? null,
      modeId: modeId ?? null,
      thinkingOptionId: thinkingOptionId ?? null,
      options: options ?? null,
    });
    return { synced: true };
  });
}
