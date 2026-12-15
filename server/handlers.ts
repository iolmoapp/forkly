import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isSupportedProvider,
  type finalizeRewindRpc,
  type forkAtTurnRpc,
  type listTurnsRpc,
  type rewindToMessageRpc,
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
  type NativeForkResult,
} from "./forkers";
import { withLocalDaemon } from "./local-daemon";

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

function summarizePrompt(raw: string | undefined): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "(empty message)";
  return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
}

function extractTurns(entries: readonly TimelineEntryLike[]): TurnSummary[] {
  const turns: TurnSummary[] = [];
  for (const entry of entries) {
    if (entry.item.type !== "user_message") continue;
    turns.push({
      turnNumber: turns.length + 1,
      preview: summarizePrompt(entry.item.text),
      ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
    });
  }
  return turns;
}

/** Maps a clicked assistant-turn boundary (seq / messageId / timestamp) to its 1-based user turn number. */
async function resolveBoundaryCutoffTurn(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
  boundary: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
  },
): Promise<number | undefined> {
  if (
    boundary.boundarySeq === undefined &&
    !boundary.boundaryMessageId &&
    !boundary.boundaryTimestamp
  ) {
    return undefined;
  }

  const entries = await fetchCanonicalTimeline(paseo, agentId);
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

/** Locates the exact 1-based user turn matching a user message's id, timestamp, and text. */
function findUserTurnIndex(
  entries: readonly TimelineEntryLike[],
  query: { messageId?: string; timestamp?: number; rewoundText: string },
): { turnIndex: number; totalTurns: number } {
  const userEntries = entries.filter((e) => e.item.type === "user_message");
  const totalTurns = userEntries.length;
  if (totalTurns === 0) {
    throw new Error("This chat has no user messages to rewind.");
  }

  if (query.messageId) {
    const byId = userEntries.findIndex((e) => e.item.messageId === query.messageId);
    if (byId !== -1) return { turnIndex: byId + 1, totalTurns };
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
    if (bestIdx !== -1) return { turnIndex: bestIdx + 1, totalTurns };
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
  if (bestTextIdx !== -1) return { turnIndex: bestTextIdx + 1, totalTurns };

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

async function importAndMirrorAgent(params: {
  provider: string;
  importSessionId: string;
  cwd: string;
  workspaceId: string | null | undefined;
  parentId: string;
  model: string | null | undefined;
  currentModeId: string | null | undefined;
  thinkingOptionId: string | null | undefined;
  options: Record<string, unknown> | null | undefined;
  title: string | null | undefined;
  labelKey: string;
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

    if (params.model) {
      await daemon.setAgentModel(imported.id, params.model).catch(() => undefined);
    }
    if (params.currentModeId) {
      await daemon.setAgentMode(imported.id, params.currentModeId).catch(() => undefined);
    }
    await daemon
      .setAgentThinkingOption(imported.id, params.thinkingOptionId ?? null)
      .catch(() => undefined);
    if (params.options) {
      await daemon.setAgentOptions(imported.id, params.options).catch(() => undefined);
    }
    if (params.title) {
      await daemon.updateAgent(imported.id, { name: params.title }).catch(() => undefined);
    }
    return imported.id;
  });
}

export async function listTurns(
  { agentId }: RpcInput<typeof listTurnsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const refreshed = await paseo.agents.ref(agentId).refresh();
  if (!refreshed) {
    throw new Error(`Agent ${agentId} was not found.`);
  }
  const agent = refreshed.agent;
  if (!isSupportedProvider(agent.provider)) {
    return {
      supported: false,
      provider: agent.provider,
      reason: `Forkly supports Antigravity, Pi, Codex, Claude Code, and OpenCode (this chat uses ${agent.provider}).`,
      turns: [],
    };
  }
  const rawSid = extractRawSessionId(agent.provider, agent.persistence);
  if (!rawSid) {
    return {
      supported: false,
      provider: agent.provider,
      reason: "Send at least one message first so the provider creates a saved session.",
      turns: [],
    };
  }
  const entries = await fetchCanonicalTimeline(paseo, agentId);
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
  }: RpcInput<typeof forkAtTurnRpc>,
  { paseo }: PluginHandlerContext,
) {
  const refreshed = await paseo.agents.ref(agentId).refresh();
  if (!refreshed) {
    throw new Error(`Agent ${agentId} was not found.`);
  }
  const parent = refreshed.agent;
  if (!isSupportedProvider(parent.provider)) {
    throw new Error(
      `Forkly does not support provider "${parent.provider}". Supported: antigravity, pi, codex, claude, opencode.`,
    );
  }
  const rawSid = extractRawSessionId(parent.provider, parent.persistence);
  if (!rawSid) {
    throw new Error("This chat has no persisted provider session yet. Send a message first.");
  }

  const resolvedCutoff =
    cutoffTurn ??
    (await resolveBoundaryCutoffTurn(paseo, agentId, {
      boundarySeq,
      boundaryMessageId,
      boundaryTimestamp,
    }));

  const forkResult = await runNativeForker(
    parent.provider,
    rawSid,
    parent.cwd,
    parent.persistence?.nativeHandle,
    resolvedCutoff,
  );

  const baseName = (parent.title?.trim() || "Chat")
    .replace(/\s*\(fork(?:\s+#\d+)?\)$/i, "")
    .replace(/\s+#\d+$/, "");
  const forkTitle = title?.trim() || `${baseName} #${forkResult.keptTurns}`;

  if (parent.provider === "opencode") {
    await renameOpenCodeSessionBestEffort(forkResult.importSessionId, forkTitle);
  }

  const importedId = await importAndMirrorAgent({
    provider: parent.provider,
    importSessionId: forkResult.importSessionId,
    cwd: parent.cwd,
    workspaceId: parent.workspaceId,
    parentId: parent.id,
    model: parent.model,
    currentModeId: parent.currentModeId,
    thinkingOptionId: parent.thinkingOptionId,
    options: (parent.options ?? null) as Record<string, unknown> | null,
    title: forkTitle,
    labelKey: "forkly.source-agent-id",
  });

  const trimmedPrompt = prompt?.trim();
  if (trimmedPrompt) {
    await paseo.agents.ref(importedId).send(trimmedPrompt);
  }

  return {
    agentId: importedId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: forkResult.keptTurns,
    totalTurns: forkResult.totalTurns,
    title: forkTitle,
  };
}

export async function rewindToMessage(
  { agentId, messageId, timestamp, rewoundText }: RpcInput<typeof rewindToMessageRpc>,
  { paseo }: PluginHandlerContext,
) {
  const refreshed = await paseo.agents.ref(agentId).refresh();
  if (!refreshed) {
    throw new Error(`Agent ${agentId} was not found.`);
  }
  const parent = refreshed.agent;
  if (!isSupportedProvider(parent.provider)) {
    throw new Error(
      `Forkly rewind does not support provider "${parent.provider}". Supported: antigravity, pi, codex, claude, opencode.`,
    );
  }

  // Stop any active turn so the provider session file is quiescent before cloning.
  if (parent.status === "running") {
    await withLocalDaemon((daemon) => daemon.cancelAgent(parent.id)).catch(() => undefined);
  }

  const entries = await fetchCanonicalTimeline(paseo, agentId);
  const { turnIndex: rewoundTurn, totalTurns } = findUserTurnIndex(entries, {
    messageId,
    timestamp,
    rewoundText,
  });

  const keepTurns = rewoundTurn - 1;
  let newAgentId: string;

  if (keepTurns === 0) {
    // Rewinding before message #1 starts a clean idle chat with identical provider/model/mode/thinking.
    const providerSpec = parent.model ? `${parent.provider}/${parent.model}` : parent.provider;
    const config = {
      provider: providerSpec,
      ...(parent.currentModeId ? { modeId: parent.currentModeId } : {}),
      ...(parent.thinkingOptionId ? { thinkingOptionId: parent.thinkingOptionId } : {}),
      ...(parent.options ? { options: parent.options as Record<string, unknown> } : {}),
    };
    const created = parent.workspaceId
      ? await paseo.workspaces.ref(parent.workspaceId).agents.create({
          config,
          ...(parent.title ? { title: parent.title } : {}),
          labels: { "forkly.rewound-from-agent-id": parent.id },
        })
      : await paseo.agents.create({
          config,
          cwd: parent.cwd,
          ...(parent.title ? { title: parent.title } : {}),
          labels: { "forkly.rewound-from-agent-id": parent.id },
        });
    newAgentId = created.id;
  } else {
    const rawSid = extractRawSessionId(parent.provider, parent.persistence);
    if (!rawSid) {
      throw new Error("This chat has no persisted provider session yet.");
    }
    const forkResult = await runNativeForker(
      parent.provider,
      rawSid,
      parent.cwd,
      parent.persistence?.nativeHandle,
      keepTurns,
    );
    if (parent.provider === "opencode" && parent.title) {
      await renameOpenCodeSessionBestEffort(forkResult.importSessionId, parent.title);
    }
    newAgentId = await importAndMirrorAgent({
      provider: parent.provider,
      importSessionId: forkResult.importSessionId,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      parentId: parent.id,
      model: parent.model,
      currentModeId: parent.currentModeId,
      thinkingOptionId: parent.thinkingOptionId,
      options: (parent.options ?? null) as Record<string, unknown> | null,
      title: parent.title,
      labelKey: "forkly.rewound-from-agent-id",
    });
  }

  registerRewindDeletion(parent.id);

  return {
    agentId: newAgentId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: keepTurns,
    totalTurns,
    rewoundTurn,
    rewoundText,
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
