import { readlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  extractAgyAccountIdFromSessionLink,
  resolveAgentAccountIds,
} from "../shared/antigravitly-account";
import { doesSessionIdChangeInvalidateCache } from "../shared/cacheAwareness";
import {
  isSupportedProvider,
  type applyContextWindowRpc,
  type ContextAnchor,
  type finalizeRewindRpc,
  type forkAtTurnRpc,
  type forkFromUserMessageRpc,
  type getCacheAwarenessRpc,
  type getContextStateRpc,
  type getContextWindowDataRpc,
  type getDraftContextWindowDataRpc,
  type getTurnMetricsRpc,
  type listTurnsRpc,
  type refreshUsageReportRpc,
  type rewindToMessageRpc,
  type SelectedAgentConfig,
  type setContextAnchorRpc,
  type StagedProviderSwitch,
  type syncSettingsRpc,
  type TurnMetricsEntry,
  type TurnSummary,
} from "../shared/contracts";
import {
  clearAgentCacheAwarenessState,
  clearInheritedWarmActivity,
  collectAgentCacheAwarenessSnapshot,
  computeInheritedWarmActivityForFork,
  inheritCacheAwarenessOnFork,
  recordCacheBustSlice,
} from "./cache-awareness";
import {
  applyContextWindowForAgent,
  buildContextPromptFromEntries,
  computeNeedsSync,
  deleteAgentContextState,
  getAgentContextState,
  getStoredContextRecord,
  inheritContextStateOnFork,
  resolveAnchorStartIndex,
  saveSyntheticContextStateForFork,
  setAgentContextAnchor,
} from "./context-window";
import {
  BackupTurnOutOfRangeError,
  extractAppendedTextAttachments,
  extractRawSessionId,
  findPreResetBackup,
  forkAntigravitlySession,
  forkAntigravitySession,
  forkClaudeSession,
  forkCodexSession,
  forkOpenCodeSession,
  forkPiSession,
  inheritPreResetBackup,
  loadStoredAgentPreviousSessions,
  patchStoredAgentTimestamps,
  preserveTimelinePrefix,
  readSourceTurnPromptMetadata,
  readStoredAgentTurnIndex,
  readTimelineNextSeq,
  renameOpenCodeSessionBestEffort,
  resolveProviderSessionFilePath,
  resolveRemappedAnchorInStoredTimeline,
  restoreTimelineUserAttachments,
  splitFlattenedTextAttachments,
  type AgentPersistenceLike,
  type NativeCutoffHint,
  type NativeForkResult,
  type SourceTurnPromptMeta,
  type UserTurnAttachments,
} from "./forkers";
import { type LocalDaemon, withLocalDaemon } from "./local-daemon";
import {
  collectAgentContextWindowData,
  collectAgentTurnMetrics,
  collectDraftContextWindowData,
  deleteAgentTurnMetricsArchive,
  inheritTurnMetricsArchiveOnFork,
  listAntigravitlySavedAccounts,
  readAntigravitlyPluginAccountDefaults,
  refreshFallbackUsageReport,
  resolveHostAntigravityAccountLabel,
  type AgentLastUsageLike,
  type TimelineTurnTarget,
} from "./turn-metrics";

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
  rejected?: boolean;
  provider?: string | null;
  turnMetrics?: readonly unknown[];
  item: {
    type: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    name?: string;
    status?: string;
    images?: unknown[];
    attachments?: unknown[];
    fromProvider?: string | null;
    toProvider?: string | null;
    fromSessionId?: string | null;
    toSessionId?: string | null;
  };
}

/**
 * One logical user turn in the canonical timeline. Merges consecutive/chunked `user_message` rows
 * sharing a `messageId` (e.g. long Antigravity `<chat-history-summary>` chunks replayed as two
 * `user_message_chunk:1` rows) and skips rejected prompts that never reached the provider.
 */
interface LogicalUserTurn {
  turnNumber: number;
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  text: string;
  messageIds: string[];
  images: Record<string, unknown>[];
  attachments: Record<string, unknown>[];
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
  createdAt?: string | Date | null;
  updatedAt?: string | Date | null;
  lastUserMessageAt?: string | Date | null;
  labels?: Record<string, string> | null;
  metadata?: Record<string, unknown> | null;
  lastUsage?: AgentLastUsageLike | null;
  sessionMetrics?: readonly unknown[] | null;
}

interface InheritedTimestamps {
  sourceCreatedAt: string | null;
  sourceLastActivityAt: string | null;
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  return null;
}

function extractInheritedTimestamps(parent: AuthoritativeAgentLike): InheritedTimestamps {
  const labels = parent.labels ?? {};
  const rawCreatedAt = toIsoTimestamp(parent.createdAt);
  const rawUpdatedAt = toIsoTimestamp(parent.updatedAt);
  const rawLastUserMessageAt = toIsoTimestamp(parent.lastUserMessageAt);
  const inheritedCreatedAt = toIsoTimestamp(labels["forkly.sourceCreatedAt"]);
  const inheritedLastActivityAt = toIsoTimestamp(labels["forkly.sourceLastActivityAt"]);

  const sourceCreatedAt = inheritedCreatedAt ?? rawCreatedAt;
  // Prefer real prompt activity on the source chat; if the source was an untouched fork/rewind,
  // carry forward its inherited activity timestamp rather than treating fork creation as new activity.
  const sourceLastActivityAt =
    rawLastUserMessageAt ?? inheritedLastActivityAt ?? rawUpdatedAt ?? sourceCreatedAt;

  return { sourceCreatedAt, sourceLastActivityAt };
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
  switchSeq: number | null;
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

function mergeRecordArrays(
  target: Record<string, unknown>[],
  incoming: readonly Record<string, unknown>[],
): void {
  const seen = new Set(target.map((r) => (typeof r.id === "string" ? r.id : JSON.stringify(r))));
  for (const rec of incoming) {
    const key = typeof rec.id === "string" ? rec.id : JSON.stringify(rec);
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(rec);
  }
}

function extractLogicalUserTurns(entries: readonly TimelineEntryLike[]): LogicalUserTurn[] {
  const turns: LogicalUserTurn[] = [];
  let lastTurnInSegment: LogicalUserTurn | null = null;
  let lastMsgKey: string | null = null;

  for (const entry of entries) {
    if (entry.item.type === "provider_switch") {
      lastTurnInSegment = null;
      lastMsgKey = null;
      continue;
    }
    if (entry.item.type !== "user_message" || entry.rejected) continue;

    const msgId =
      typeof entry.item.messageId === "string" && entry.item.messageId
        ? entry.item.messageId
        : null;
    const clientMsgId =
      typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId
        ? entry.item.clientMessageId
        : null;
    const dedupKey = clientMsgId ?? msgId;

    const images = toPlainRecordArray(entry.item.images);
    const attachments = toPlainRecordArray(entry.item.attachments);
    const text = entry.item.text ?? "";

    if (dedupKey && dedupKey === lastMsgKey && lastTurnInSegment) {
      if (text.length > lastTurnInSegment.text.length) {
        lastTurnInSegment.text = text;
      }
      if (typeof entry.seqEnd === "number") {
        lastTurnInSegment.seqEnd = Math.max(lastTurnInSegment.seqEnd ?? entry.seqEnd, entry.seqEnd);
      }
      if (msgId && !lastTurnInSegment.messageIds.includes(msgId)) {
        lastTurnInSegment.messageIds.push(msgId);
      }
      mergeRecordArrays(lastTurnInSegment.images, images);
      mergeRecordArrays(lastTurnInSegment.attachments, attachments);
      continue;
    }

    const turn: LogicalUserTurn = {
      turnNumber: turns.length + 1,
      seqStart: entry.seqStart,
      seqEnd: entry.seqEnd ?? entry.seqStart,
      turnId: entry.turnId,
      timestamp: entry.timestamp,
      text,
      messageIds: msgId ? [msgId] : [],
      images: [...images],
      attachments: [...attachments],
    };
    turns.push(turn);
    lastTurnInSegment = turn;
    lastMsgKey = dedupKey;
  }

  return turns;
}

function summarizePrompt(raw: string | undefined, counts?: { images?: number; attachments?: number }): string {
  const cleaned = (raw ?? "")
    .replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned) return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
  const total = (counts?.images ?? 0) + (counts?.attachments ?? 0);
  if (total > 0) {
    return `[${total} attachment${total === 1 ? "" : "s"}]`;
  }
  return "(empty message)";
}

function extractTurns(entries: readonly TimelineEntryLike[]): TurnSummary[] {
  return extractLogicalUserTurns(entries).map((turn) => ({
    turnNumber: turn.turnNumber,
    preview: summarizePrompt(turn.text, {
      images: turn.images.length,
      attachments: turn.attachments.length,
    }),
    ...(turn.timestamp ? { timestamp: turn.timestamp } : {}),
    ...(turn.turnId ? { turnId: turn.turnId } : {}),
  }));
}

/**
 * Partitions a single- or multi-harness canonical timeline into provider segments separated by
 * `provider_switch` markers so global logical turn indices map cleanly to each segment's native
 * session, even across multiple harness switches and chunked `user_message_chunk` replays.
 */
function buildHarnessSegments(
  entries: readonly TimelineEntryLike[],
  parent: AuthoritativeAgentLike,
  previousSessions: readonly AgentPersistenceLike[] = [],
): HarnessSegment[] {
  const segments: HarnessSegment[] = [];
  let totalTurns = 0;
  let segStartTurn = 1;
  let curProvider: string | null = null;
  let curRawSid: string | null = null;
  let curSwitchSeq: number | null = null;
  let lastDedupKey: string | null = null;

  const findPreviousHandle = (provider: string, rawSid: string | null): { rawSid: string | null; nativeHandle: string | null } => {
    for (const prev of previousSessions) {
      if (prev.provider !== provider) continue;
      const prevSid = extractRawSessionId(provider, prev);
      if (rawSid && prevSid === rawSid) {
        return { rawSid: prevSid, nativeHandle: prev.nativeHandle ?? null };
      }
    }
    if (!rawSid) {
      const match = previousSessions.find((p) => p.provider === provider);
      if (match) {
        return {
          rawSid: extractRawSessionId(provider, match),
          nativeHandle: match.nativeHandle ?? null,
        };
      }
    }
    return { rawSid, nativeHandle: null };
  };

  for (const entry of entries) {
    if (entry.item.type === "user_message" && !entry.rejected) {
      const dedupKey =
        (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
        (typeof entry.item.messageId === "string" && entry.item.messageId) ||
        null;
      if (!(dedupKey && dedupKey === lastDedupKey)) {
        totalTurns += 1;
        lastDedupKey = dedupKey;
      }
      continue;
    }
    if (entry.item.type !== "provider_switch") continue;

    lastDedupKey = null;
    const fromProvider = entry.item.fromProvider ?? curProvider;
    const fromRawSidCandidate =
      fromProvider && entry.item.fromSessionId
        ? extractRawSessionId(fromProvider, { sessionId: entry.item.fromSessionId })
        : curRawSid;
    const localTurnCount = totalTurns - (segStartTurn - 1);
    if (fromProvider && localTurnCount > 0) {
      const enriched = findPreviousHandle(fromProvider, fromRawSidCandidate);
      segments.push({
        provider: fromProvider,
        rawSessionId: enriched.rawSid,
        nativeHandle: enriched.nativeHandle,
        switchSeq: curSwitchSeq,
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
    curSwitchSeq = typeof entry.seqStart === "number" ? entry.seqStart : curSwitchSeq;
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
      switchSeq: curSwitchSeq,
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
): { segment: HarnessSegment; segmentIndex: number; localTurn: number } {
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (
      segment.localTurnCount > 0 &&
      targetGlobalTurn >= segment.globalStartTurn &&
      targetGlobalTurn <= segment.globalEndTurn
    ) {
      return {
        segment,
        segmentIndex: i,
        localTurn: targetGlobalTurn - (segment.globalStartTurn - 1),
      };
    }
  }
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const fallback = segments[i]!;
    if (fallback.localTurnCount > 0) {
      return {
        segment: fallback,
        segmentIndex: i,
        localTurn: Math.max(
          1,
          Math.min(fallback.localTurnCount, targetGlobalTurn - (fallback.globalStartTurn - 1)),
        ),
      };
    }
  }
  throw new Error("Could not locate a persisted provider segment for that message.");
}

function selectPriorPreviousSessions(
  segments: readonly HarnessSegment[],
  segmentIndex: number,
  sourcePreviousSessions: readonly AgentPersistenceLike[],
): AgentPersistenceLike[] {
  if (segmentIndex <= 0 || sourcePreviousSessions.length === 0) return [];
  const priorSegments = segments.slice(0, segmentIndex);
  const matched: AgentPersistenceLike[] = [];
  const usedIndices = new Set<number>();

  for (const seg of priorSegments) {
    let idx = -1;
    if (seg.rawSessionId) {
      idx = sourcePreviousSessions.findIndex(
        (prev, i) =>
          !usedIndices.has(i) &&
          prev.provider === seg.provider &&
          extractRawSessionId(seg.provider, prev) === seg.rawSessionId,
      );
    }
    if (idx === -1) {
      idx = sourcePreviousSessions.findIndex(
        (prev, i) => !usedIndices.has(i) && prev.provider === seg.provider,
      );
    }
    if (idx !== -1) {
      usedIndices.add(idx);
      matched.push(sourcePreviousSessions[idx]!);
    }
  }
  return matched;
}

/** Maps a clicked assistant-turn boundary (seq / messageId / timestamp) to its 1-based logical user turn number. */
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

  const stepUserCount = (
    entry: TimelineEntryLike,
    state: { count: number; lastDedupKey: string | null },
  ) => {
    if (entry.item.type === "provider_switch") {
      state.lastDedupKey = null;
      return;
    }
    if (entry.item.type !== "user_message" || entry.rejected) return;
    const dedupKey =
      (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
      (typeof entry.item.messageId === "string" && entry.item.messageId) ||
      null;
    if (!(dedupKey && dedupKey === state.lastDedupKey)) {
      state.count += 1;
      state.lastDedupKey = dedupKey;
    }
  };

  if (boundary.boundarySeq !== undefined) {
    const state = { count: 0, lastDedupKey: null as string | null };
    let lastBefore = 0;
    for (const entry of entries) {
      if (typeof entry.seqStart === "number" && entry.seqStart > boundary.boundarySeq) {
        return lastBefore > 0 ? lastBefore : undefined;
      }
      stepUserCount(entry, state);
      lastBefore = state.count;
      if (
        typeof entry.seqStart === "number" &&
        typeof entry.seqEnd === "number" &&
        boundary.boundarySeq >= entry.seqStart &&
        boundary.boundarySeq <= entry.seqEnd
      ) {
        return state.count > 0 ? state.count : undefined;
      }
    }
    if (state.count > 0) return state.count;
  }

  if (boundary.boundaryMessageId) {
    const state = { count: 0, lastDedupKey: null as string | null };
    for (const entry of entries) {
      stepUserCount(entry, state);
      if (entry.item.messageId === boundary.boundaryMessageId) {
        return state.count > 0 ? state.count : undefined;
      }
    }
  }

  if (boundary.boundaryTimestamp) {
    const targetMs = Date.parse(boundary.boundaryTimestamp);
    if (Number.isFinite(targetMs)) {
      const state = { count: 0, lastDedupKey: null as string | null };
      let matchedTurn: number | undefined;
      for (const entry of entries) {
        stepUserCount(entry, state);
        const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        if (Number.isFinite(entryMs) && entryMs <= targetMs + 1000) {
          matchedTurn = state.count;
        }
      }
      if (matchedTurn && matchedTurn > 0) return matchedTurn;
    }
  }

  return undefined;
}

/** Locates the exact 1-based logical user turn matching a user message's seq, unique id, timestamp, and text. */
function findUserTurnEntry(
  entries: readonly TimelineEntryLike[],
  query: { seq?: number; messageId?: string; timestamp?: number; rewoundText: string },
  precomputedTurns?: readonly LogicalUserTurn[],
): { turnIndex: number; totalTurns: number; turn: LogicalUserTurn } {
  const userTurns = precomputedTurns ?? extractLogicalUserTurns(entries);
  const totalTurns = userTurns.length;
  if (totalTurns === 0) {
    throw new Error("This chat has no user messages.");
  }

  // Timeline sequence numbers are strictly unique across resets and multi-harness segments; check first.
  if (typeof query.seq === "number" && Number.isFinite(query.seq)) {
    const bySeq = userTurns.findIndex(
      (t) =>
        t.seqStart !== undefined &&
        query.seq! >= t.seqStart &&
        query.seq! <= (t.seqEnd ?? t.seqStart),
    );
    if (bySeq !== -1) {
      return { turnIndex: bySeq + 1, totalTurns, turn: userTurns[bySeq]! };
    }
  }

  // Provider messageIds (e.g. Antigravity "step-0") can repeat across Context Start resets or
  // harness switches; only short-circuit when the ID uniquely identifies a single turn.
  if (query.messageId) {
    const idIndices: number[] = [];
    for (let i = 0; i < userTurns.length; i += 1) {
      if (userTurns[i]!.messageIds.includes(query.messageId)) {
        idIndices.push(i);
      }
    }
    if (idIndices.length === 1) {
      const idx = idIndices[0]!;
      return { turnIndex: idx + 1, totalTurns, turn: userTurns[idx]! };
    }
  }

  const targetText = query.rewoundText.trim();
  const targetMs = query.timestamp;

  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userTurns.length; i += 1) {
      const turn = userTurns[i]!;
      if (turn.text.trim() !== targetText) continue;
      const entryMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      return { turnIndex: bestIdx + 1, totalTurns, turn: userTurns[bestIdx]! };
    }
  }

  // Fallback: closest timestamp among matching text, or last matching text.
  let bestTextIdx = -1;
  let bestTextDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < userTurns.length; i += 1) {
    const turn = userTurns[i]!;
    if (turn.text.trim() !== targetText) continue;
    if (typeof targetMs === "number" && Number.isFinite(targetMs) && turn.timestamp) {
      const entryMs = Date.parse(turn.timestamp);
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
    return { turnIndex: bestTextIdx + 1, totalTurns, turn: userTurns[bestTextIdx]! };
  }

  // Timestamp-only fallback for attachment-only or transformed user messages.
  if (typeof targetMs === "number" && Number.isFinite(targetMs)) {
    let bestTsIdx = -1;
    let bestTsDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < userTurns.length; i += 1) {
      const turn = userTurns[i]!;
      const entryMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= 5000 && delta < bestTsDelta) {
        bestTsDelta = delta;
        bestTsIdx = i;
      }
    }
    if (bestTsIdx !== -1) {
      return { turnIndex: bestTsIdx + 1, totalTurns, turn: userTurns[bestTsIdx]! };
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
  hint?: NativeCutoffHint,
): Promise<NativeForkResult> {
  switch (provider) {
    case "antigravity":
      return forkAntigravitySession(rawSid, cutoffTurn, hint);
    case "antigravitly":
      return forkAntigravitlySession(rawSid, cutoffTurn, hint);
    case "pi":
      return forkPiSession(rawSid, nativeHandle, cutoffTurn, hint);
    case "codex":
      return forkCodexSession(rawSid, cutoffTurn, hint);
    case "claude":
      return forkClaudeSession(rawSid, cwd, cutoffTurn, hint);
    case "opencode":
      return forkOpenCodeSession(rawSid, cutoffTurn, hint);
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
  logicalTurns: readonly LogicalUserTurn[],
  segment: HarnessSegment,
  localTurnCount: number,
  promptMetaBySeq?: ReadonlyMap<number, SourceTurnPromptMeta>,
  startOffset = 0,
  sourceMetricsByTurn?: ReadonlyMap<number, TurnMetricsEntry>,
): UserTurnAttachments[] {
  if (localTurnCount <= 0) return [];
  const startIdx = segment.globalStartTurn - 1 + Math.max(0, startOffset);
  const selectedTurns = logicalTurns.slice(startIdx, startIdx + localTurnCount);

  // Collect raw per-turn endTimestamp and assistant timestamps from the source canonical timeline.
  const rawTimings = selectedTurns.map((turn, idx) => {
    const globalIdx = startIdx + idx;
    const turnStartSeq = turn.seqStart ?? 0;
    const nextStartSeq = logicalTurns[globalIdx + 1]?.seqStart;
    const assistantTimestamps: string[] = [];
    let lastNonUserTimestamp: string | null = null;

    for (const entry of entries) {
      if (entry.rejected) continue;
      const eSeq = entry.seqStart ?? 0;
      if (eSeq <= turnStartSeq) continue;
      if (nextStartSeq !== undefined && eSeq >= nextStartSeq) break;
      if (entry.item.type === "provider_switch") break;
      if (entry.item.type === "user_message") continue;
      const ts = typeof entry.timestamp === "string" && entry.timestamp.trim() ? entry.timestamp : null;
      if (!ts) continue;
      lastNonUserTimestamp = ts;
      if (entry.item.type === "assistant_message") {
        assistantTimestamps.push(ts);
      }
    }

    const endTimestamp =
      assistantTimestamps.length > 0
        ? assistantTimestamps[assistantTimestamps.length - 1]!
        : lastNonUserTimestamp;
    return { turn, endTimestamp, assistantTimestamps };
  });

  // Detect whether the source timeline itself had batch-stamped non-user rows from an earlier fork.
  const endSecCounts = new Map<number, number>();
  for (const item of rawTimings) {
    if (!item.endTimestamp) continue;
    const ms = Date.parse(item.endTimestamp);
    if (!Number.isFinite(ms)) continue;
    const sec = Math.floor(ms / 1000);
    endSecCounts.set(sec, (endSecCounts.get(sec) ?? 0) + 1);
  }

  return rawTimings.map(({ turn, endTimestamp, assistantTimestamps }) => {
    const meta = turn.seqStart !== undefined ? promptMetaBySeq?.get(turn.seqStart) : undefined;
    const metrics = sourceMetricsByTurn?.get(turn.turnNumber);
    const startMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
    const rawEndMs = endTimestamp ? Date.parse(endTimestamp) : Number.NaN;
    const isSourceBatchStamped =
      Number.isFinite(rawEndMs) && (endSecCounts.get(Math.floor(rawEndMs / 1000)) ?? 0) >= 2;

    let resolvedEndTimestamp = endTimestamp;
    let resolvedAssistantTimestamps = assistantTimestamps;

    if (metrics) {
      const nativeCompletedMs =
        typeof metrics.completedAtMs === "number" && Number.isFinite(metrics.completedAtMs)
          ? metrics.completedAtMs
          : Number.isFinite(startMs) &&
              typeof metrics.elapsedMs === "number" &&
              Number.isFinite(metrics.elapsedMs)
            ? Math.round(startMs + metrics.elapsedMs)
            : null;
      const nativeElapsed =
        typeof metrics.elapsedMs === "number" && Number.isFinite(metrics.elapsedMs)
          ? metrics.elapsedMs
          : null;
      const sourceDuration =
        Number.isFinite(startMs) && Number.isFinite(rawEndMs) ? rawEndMs - startMs : null;
      const sourceLooksCorrupted =
        !Number.isFinite(rawEndMs) ||
        isSourceBatchStamped ||
        (sourceDuration !== null && sourceDuration < 0) ||
        (sourceDuration !== null &&
          nativeElapsed !== null &&
          Math.abs(sourceDuration - nativeElapsed) > Math.max(60_000, nativeElapsed * 0.5));

      if (sourceLooksCorrupted && nativeCompletedMs !== null && (!Number.isFinite(startMs) || nativeCompletedMs >= startMs)) {
        resolvedEndTimestamp = new Date(nativeCompletedMs).toISOString();
        resolvedAssistantTimestamps = [];
      }
    }

    return {
      seqStart: turn.seqStart,
      text: turn.text,
      providerPromptText: meta?.providerPromptText ?? null,
      timestamp: turn.timestamp,
      endTimestamp: resolvedEndTimestamp,
      ...(resolvedAssistantTimestamps.length > 0
        ? { assistantTimestamps: resolvedAssistantTimestamps }
        : {}),
      images: turn.images,
      attachments: turn.attachments,
    };
  });
}

function computeTurnFullEndSeq(
  entries: readonly TimelineEntryLike[],
  logicalTurns: readonly LogicalUserTurn[],
  targetGlobalTurn: number,
): number {
  const targetStart = logicalTurns[targetGlobalTurn - 1]?.seqStart ?? 0;
  const nextStart = logicalTurns[targetGlobalTurn]?.seqStart;
  let maxSeq = 0;
  for (const e of entries) {
    const start = e.seqStart ?? 0;
    const end = e.seqEnd ?? start;
    if (nextStart !== undefined && start >= nextStart) break;
    // Stop before a trailing provider_switch that begins the next segment.
    if (nextStart !== undefined && e.item.type === "provider_switch" && start > targetStart) {
      break;
    }
    if (end > maxSeq) maxSeq = end;
  }
  if (maxSeq > 0) return maxSeq;
  if (nextStart !== undefined && nextStart > 1) return nextStart - 1;
  return logicalTurns[targetGlobalTurn - 1]?.seqEnd ?? 0;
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
  inheritedTimestamps?: InheritedTimestamps;
  preserveHistoryFrom?: {
    sourceAgentId: string;
    prefixEndSeq: number;
    switchSeq?: number | null;
    trackSeq?: number | null;
  };
  priorPreviousSessions?: readonly AgentPersistenceLike[];
  sourceTurnAttachments?: readonly UserTurnAttachments[];
}): Promise<{
  agentId: string;
  newRawSessionId: string;
  prependedEndSeq: number;
  remappedTrackedSeq: number | null;
}> {
  return withLocalDaemon(async (daemon) => {
    const baseLabels: Record<string, string> = {
      [params.labelKey]: params.parentId,
      ...(params.inheritedTimestamps?.sourceCreatedAt
        ? { "forkly.sourceCreatedAt": params.inheritedTimestamps.sourceCreatedAt }
        : {}),
      ...(params.inheritedTimestamps?.sourceLastActivityAt
        ? { "forkly.sourceLastActivityAt": params.inheritedTimestamps.sourceLastActivityAt }
        : {}),
    };
    const baseImport = {
      provider: params.provider,
      sessionId: params.importSessionId,
      cwd: params.cwd,
      labels: baseLabels,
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

    const importedAgent = imported as unknown as {
      persistence?: AgentPersistenceLike | null;
      runtimeInfo?: { sessionId?: string | null } | null;
    };
    const newSegmentSessionId =
      importedAgent.persistence?.sessionId ??
      importedAgent.runtimeInfo?.sessionId ??
      params.importSessionId;
    const newRawSessionId =
      extractRawSessionId(params.provider, importedAgent.persistence) ??
      extractRawSessionId(params.provider, { sessionId: newSegmentSessionId }) ??
      params.importSessionId;

    let prependedEndSeq = 0;
    let remappedTrackedSeq: number | null = null;
    if (params.preserveHistoryFrom && params.preserveHistoryFrom.prefixEndSeq > 0) {
      try {
        const res = preserveTimelinePrefix({
          sourceAgentId: params.preserveHistoryFrom.sourceAgentId,
          targetAgentId: imported.id,
          prefixEndSeq: params.preserveHistoryFrom.prefixEndSeq,
          switchSeq: params.preserveHistoryFrom.switchSeq ?? null,
          newSegmentSessionId,
          trackSeq: params.preserveHistoryFrom.trackSeq ?? null,
        });
        if (res) {
          prependedEndSeq = res.prependedEndSeq;
          remappedTrackedSeq = res.remappedTrackedSeq;
        }
      } catch {
        // Non-fatal if the daemon uses an in-memory or custom timeline store.
      }
    }

    if (params.sourceTurnAttachments && params.sourceTurnAttachments.length > 0) {
      try {
        restoreTimelineUserAttachments(imported.id, params.sourceTurnAttachments, prependedEndSeq);
      } catch {
        // Non-fatal if the daemon runs with an in-memory or custom timeline store.
      }
    }

    if (params.mirrorSettings) {
      await mirrorAgentSettings(daemon, imported.id, params.mirrorSettings);
    }
    const finalLabels: Record<string, string> = {
      ...baseLabels,
      "forkly.setupCompletedAt": new Date().toISOString(),
    };
    await daemon
      .updateAgent(imported.id, {
        ...(params.title ? { name: params.title } : {}),
        labels: finalLabels,
      })
      .catch(() => undefined);

    if (params.inheritedTimestamps || params.priorPreviousSessions?.length) {
      await patchStoredAgentTimestamps(imported.id, {
        ...(params.inheritedTimestamps
          ? {
              createdAt: params.inheritedTimestamps.sourceCreatedAt,
              updatedAt:
                params.inheritedTimestamps.sourceLastActivityAt ??
                params.inheritedTimestamps.sourceCreatedAt,
              lastUserMessageAt: params.inheritedTimestamps.sourceLastActivityAt,
            }
          : {}),
        ...(params.priorPreviousSessions?.length
          ? { previousSessions: params.priorPreviousSessions }
          : {}),
      }).catch(() => undefined);
    }

    return {
      agentId: imported.id,
      newRawSessionId,
      prependedEndSeq,
      remappedTrackedSeq,
    };
  });
}

function formatForkTitle(
  parentTitle: string | null | undefined,
  turnNumber: number,
  customTitle?: string,
): string {
  const trimmed = customTitle?.trim();
  if (trimmed) return trimmed;
  const baseName = (parentTitle?.trim() || "Chat")
    .replace(/\s*\(fork(?:\s+#\d+)?\)$/i, "")
    .replace(/\s+#\d+$/, "");
  return `${baseName} #${turnNumber}`;
}

async function createCleanBranchAgent(params: {
  selection: ResolvedLiveSelection;
  cwd: string;
  workspaceId: string | null | undefined;
  title: string | null | undefined;
  parentId: string;
  labelKey: string;
  inheritedTimestamps?: InheritedTimestamps;
  priorPreviousSessions?: readonly AgentPersistenceLike[];
}): Promise<string> {
  return withLocalDaemon(async (daemon) => {
    const baseLabels: Record<string, string> = {
      [params.labelKey]: params.parentId,
      ...(params.inheritedTimestamps?.sourceCreatedAt
        ? { "forkly.sourceCreatedAt": params.inheritedTimestamps.sourceCreatedAt }
        : {}),
      ...(params.inheritedTimestamps?.sourceLastActivityAt
        ? { "forkly.sourceLastActivityAt": params.inheritedTimestamps.sourceLastActivityAt }
        : {}),
    };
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
      labels: baseLabels,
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
    const finalLabels: Record<string, string> = {
      ...baseLabels,
      "forkly.setupCompletedAt": new Date().toISOString(),
    };
    await daemon
      .updateAgent(created.id, {
        ...(params.title ? { name: params.title } : {}),
        labels: finalLabels,
      })
      .catch(() => undefined);

    if (params.inheritedTimestamps || params.priorPreviousSessions?.length) {
      await patchStoredAgentTimestamps(created.id, {
        ...(params.inheritedTimestamps
          ? {
              createdAt: params.inheritedTimestamps.sourceCreatedAt,
              updatedAt:
                params.inheritedTimestamps.sourceLastActivityAt ??
                params.inheritedTimestamps.sourceCreatedAt,
              lastUserMessageAt: params.inheritedTimestamps.sourceLastActivityAt,
            }
          : {}),
        ...(params.priorPreviousSessions?.length
          ? { previousSessions: params.priorPreviousSessions }
          : {}),
      }).catch(() => undefined);
    }

    return created.id;
  });
}

interface LocatedAnchorPosition {
  anchor: ContextAnchor;
  seqStart: number;
  seqEnd: number;
  turnNumber: number;
  assistantOrdinalFromEnd: number;
}

/**
 * Checks whether the source chat's selected Context Start anchor falls within the kept history
 * (`1..keptEndSeq`) and returns its 1-based logical turn number and within-turn position so it
 * can be remapped onto any freshly imported or prefix-preserved branch timeline.
 */
function locateSelectedAnchorPosition(
  entries: readonly TimelineEntryLike[],
  anchor: ContextAnchor | null | undefined,
  keptEndSeq: number,
): LocatedAnchorPosition | null {
  if (!anchor || keptEndSeq <= 0 || entries.length === 0) return null;
  let anchorIdx = -1;
  try {
    anchorIdx = resolveAnchorStartIndex(entries, anchor);
  } catch {
    return null;
  }
  if (anchorIdx < 0 || anchorIdx >= entries.length) return null;
  const anchorEntry = entries[anchorIdx]!;
  const seqStart = anchorEntry.seqStart ?? anchorEntry.seqEnd ?? anchor.seq ?? 0;
  const seqEnd = anchorEntry.seqEnd ?? anchorEntry.seqStart ?? anchor.seq ?? 0;
  if (seqStart <= 0 || seqStart > keptEndSeq) return null;

  let currentTurn = 0;
  let anchorTurn = 0;
  let lastDedupKey: string | null = null;
  const turnAssistantIndices = new Map<number, number[]>();

  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if ((e.seqStart ?? 0) > keptEndSeq) break;
    if (e.item.type === "provider_switch") {
      lastDedupKey = null;
      continue;
    }
    if (e.rejected) continue;
    if (e.item.type === "user_message") {
      const dedupKey =
        (typeof e.item.clientMessageId === "string" && e.item.clientMessageId) ||
        (typeof e.item.messageId === "string" && e.item.messageId) ||
        null;
      if (!(dedupKey && dedupKey === lastDedupKey)) {
        currentTurn += 1;
        lastDedupKey = dedupKey;
      }
      if (i === anchorIdx) anchorTurn = currentTurn;
      continue;
    }
    if (e.item.type === "assistant_message" && currentTurn > 0) {
      const list = turnAssistantIndices.get(currentTurn) ?? [];
      list.push(i);
      turnAssistantIndices.set(currentTurn, list);
      if (i === anchorIdx) anchorTurn = currentTurn;
    }
  }

  let assistantOrdinalFromEnd = 0;
  if (anchor.kind === "assistant" && anchorTurn > 0) {
    const list = turnAssistantIndices.get(anchorTurn) ?? [];
    const pos = list.indexOf(anchorIdx);
    if (pos !== -1) {
      assistantOrdinalFromEnd = list.length - 1 - pos;
    }
  }

  return {
    anchor,
    seqStart,
    seqEnd,
    turnNumber: anchorTurn,
    assistantOrdinalFromEnd,
  };
}

function inheritArchivedTurnMetricsToBranch(
  sourceAgentId: string,
  targetAgentId: string,
  keptTurns: number,
  targetIndex: ReturnType<typeof readStoredAgentTurnIndex>,
): void {
  if (keptTurns <= 0 || targetIndex.turns.length === 0) return;
  const boundaries = targetIndex.turns
    .filter((t) => t.turnNumber <= keptTurns)
    .map((t) => {
      const boundary =
        t.assistants.length > 0 ? t.assistants[t.assistants.length - 1]! : t.lastTool;
      const userMs = t.user.timestamp ? Date.parse(t.user.timestamp) : Number.NaN;
      return {
        turnNumber: t.turnNumber,
        ...(boundary ? { boundarySeq: boundary.seqEnd, boundarySeqStart: boundary.seqStart } : {}),
        ...(boundary?.timestamp ? { boundaryTimestamp: boundary.timestamp } : {}),
        userTimestampMs: Number.isFinite(userMs) ? userMs : null,
      };
    });
  inheritTurnMetricsArchiveOnFork({
    sourceAgentId,
    targetAgentId,
    keptTurns,
    targetTurnBoundaries: boundaries,
  });
}

/**
 * Forks a single resolved segment up to `targetGlobalTurn` while preserving full `paseo.db`
 * chat history and Context Start state across pre-reset, post-reset, and multi-reset sessions.
 */
async function forkSegmentAtTurn(params: {
  parent: AuthoritativeAgentLike;
  entries: readonly TimelineEntryLike[];
  previousSessions: readonly AgentPersistenceLike[];
  logicalTurns: readonly LogicalUserTurn[];
  segments: readonly HarnessSegment[];
  segment: HarnessSegment;
  segmentIndex: number;
  localTurn: number;
  targetGlobalTurn: number;
  liveSelection: ResolvedLiveSelection;
  targetTitle: string | null | undefined;
  labelKey: string;
  inheritedTimestamps: InheritedTimestamps;
  promptMetaBySeq: ReadonlyMap<number, SourceTurnPromptMeta>;
}): Promise<{ agentId: string; stagedProviderSwitch: StagedProviderSwitch | null }> {
  const {
    parent,
    entries,
    previousSessions,
    logicalTurns,
    segments,
    segment,
    segmentIndex,
    localTurn,
    targetGlobalTurn,
    liveSelection,
    targetTitle,
    labelKey,
    inheritedTimestamps,
    promptMetaBySeq,
  } = params;

  const ctxRecord = getStoredContextRecord(parent.id);
  const targetTurn = logicalTurns[targetGlobalTurn - 1];
  const targetTurnFullEndSeq = computeTurnFullEndSeq(entries, logicalTurns, targetGlobalTurn);
  const anchorPos = locateSelectedAnchorPosition(
    entries,
    ctxRecord?.selectedAnchor,
    targetTurnFullEndSeq,
  );
  const resetOnSegment = Boolean(
    ctxRecord &&
      ctxRecord.appliedAtSeq > 0 &&
      (ctxRecord.appliedSessionId === segment.rawSessionId ||
        (ctxRecord.appliedSessionId === null && segmentIndex === segments.length - 1)),
  );
  const isPostReset = Boolean(
    resetOnSegment &&
      targetTurn?.seqStart !== undefined &&
      targetTurn.seqStart > ctxRecord!.appliedAtSeq,
  );
  const isPreReset = Boolean(
    resetOnSegment &&
      targetTurn?.seqStart !== undefined &&
      targetTurn.seqStart <= ctxRecord!.appliedAtSeq,
  );

  // Snapshot source rich Turn stats into archive before branching so synthetic/pre-reset branches inherit them.
  const sourceTargets = buildTimelineTurnTargets(entries, logicalTurns, segments);
  const collectedSourceMetrics = await collectAgentTurnMetrics({
    agentId: parent.id,
    cwd: parent.cwd,
    segments,
    timelineTurns: sourceTargets,
  }).catch(() => [] as TurnMetricsEntry[]);
  const sourceMetricsByTurn = new Map<number, TurnMetricsEntry>();
  for (const entry of collectedSourceMetrics) {
    sourceMetricsByTurn.set(entry.turnNumber, entry);
  }

  let preResetSegmentTurns = 0;
  if (isPostReset) {
    for (
      let i = segment.globalStartTurn - 1;
      i < Math.min(logicalTurns.length, segment.globalEndTurn);
      i += 1
    ) {
      if ((logicalTurns[i]?.seqStart ?? 0) <= ctxRecord!.appliedAtSeq) {
        preResetSegmentTurns += 1;
      }
    }
  }

  const nativeLocalTurn = isPostReset ? Math.max(1, localTurn - preResetSegmentTurns) : localTurn;
  const nativeExpectedTurns = isPostReset
    ? Math.max(1, segment.localTurnCount - preResetSegmentTurns)
    : segment.localTurnCount;

  const overrideSourceFile =
    isPreReset && segment.rawSessionId
      ? findPreResetBackup(parent.id, segment.provider, segment.rawSessionId)
      : undefined;

  let needsSyntheticFallback = isPreReset && !overrideSourceFile;
  let forkResult: NativeForkResult | null = null;

  if (!needsSyntheticFallback) {
    if (!segment.rawSessionId) {
      throw new Error("This chat has no persisted provider session yet. Send a message first.");
    }
    const cutoffHint: NativeCutoffHint = {
      targetText: targetTurn?.text,
      targetMessageId: targetTurn?.messageIds[0],
      expectedSegmentTurns: nativeExpectedTurns,
      ...(overrideSourceFile ? { overrideSourceFile, requireTargetInBackup: true } : {}),
    };
    try {
      forkResult = await runNativeForker(
        segment.provider,
        segment.rawSessionId,
        parent.cwd,
        segment.nativeHandle,
        nativeLocalTurn,
        cutoffHint,
      );
    } catch (err) {
      if (err instanceof BackupTurnOutOfRangeError) {
        needsSyntheticFallback = true;
      } else {
        throw err;
      }
    }
  }

  const priorPreviousSessions = selectPriorPreviousSessions(
    segments,
    segmentIndex,
    previousSessions,
  );

  if (needsSyntheticFallback || !forkResult) {
    // Target turn predates the latest Context Start reset and is not covered by the one-time
    // native backup: copy the full Paseo timeline prefix `1..targetTurn` and seed active context.
    const anchorInRange = anchorPos?.anchor ?? null;
    const entriesUpToTarget = entries.filter((e) => (e.seqStart ?? 0) <= targetTurnFullEndSeq);

    const newAgentId = await createCleanBranchAgent({
      selection: liveSelection,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      title: targetTitle,
      parentId: parent.id,
      labelKey,
      inheritedTimestamps,
      ...(priorPreviousSessions.length > 0 ? { priorPreviousSessions } : {}),
    });

    const prefixRes = preserveTimelinePrefix({
      sourceAgentId: parent.id,
      targetAgentId: newAgentId,
      prefixEndSeq: targetTurnFullEndSeq,
      switchSeq: null,
      trackSeq: anchorPos ? anchorPos.seqEnd : null,
    });

    const targetIndex = readStoredAgentTurnIndex(newAgentId);
    const remapped = anchorPos
      ? resolveRemappedAnchorInStoredTimeline({
          targetIndex,
          kind: anchorPos.anchor.kind,
          turnNumber: anchorPos.turnNumber,
          assistantOrdinalFromEnd: anchorPos.assistantOrdinalFromEnd,
          preferredSeqEnd: prefixRes?.remappedTrackedSeq,
        })
      : null;

    const { prompt: baseContextPrompt } = buildContextPromptFromEntries({
      entries: entriesUpToTarget,
      anchor: anchorInRange,
      agent: { title: targetTitle, cwd: parent.cwd },
      promptMetaBySeq,
    });

    saveSyntheticContextStateForFork({
      newAgentId,
      selectedAnchor: anchorInRange,
      appliedAtSeq: prefixRes?.prependedEndSeq ?? 0,
      baseContextPrompt,
      remappedAnchorSeq: remapped?.seq ?? prefixRes?.remappedTrackedSeq ?? null,
      ...(remapped?.messageId ? { remappedAnchorMessageId: remapped.messageId } : {}),
    });

    inheritArchivedTurnMetricsToBranch(parent.id, newAgentId, targetGlobalTurn, targetIndex);
    return { agentId: newAgentId, stagedProviderSwitch: null };
  }

  if (segment.provider === "opencode" && targetTitle) {
    await renameOpenCodeSessionBestEffort(forkResult.importSessionId, targetTitle);
  }

  const sameAsLiveHarness = segment.provider === liveSelection.provider;
  const prefixEndSeq = isPostReset
    ? Math.max(segment.switchSeq ?? 0, ctxRecord!.appliedAtSeq)
    : (segment.switchSeq ?? 0);
  const trackAnchorSeq =
    prefixEndSeq > 0 && anchorPos && anchorPos.seqStart <= prefixEndSeq ? anchorPos.seqEnd : null;

  const imported = await importAndMirrorAgent({
    provider: segment.provider,
    importSessionId: forkResult.importSessionId,
    cwd: parent.cwd,
    workspaceId: parent.workspaceId,
    parentId: parent.id,
    mirrorSettings: sameAsLiveHarness ? liveSelection : null,
    title: targetTitle,
    labelKey,
    inheritedTimestamps,
    ...(prefixEndSeq > 0
      ? {
          preserveHistoryFrom: {
            sourceAgentId: parent.id,
            prefixEndSeq,
            switchSeq: segment.switchSeq,
            trackSeq: trackAnchorSeq,
          },
        }
      : {}),
    ...(priorPreviousSessions.length > 0 ? { priorPreviousSessions } : {}),
    sourceTurnAttachments: extractSegmentUserAttachments(
      entries,
      logicalTurns,
      segment,
      nativeLocalTurn,
      promptMetaBySeq,
      preResetSegmentTurns,
      sourceMetricsByTurn,
    ),
  });

  const targetIndex = readStoredAgentTurnIndex(imported.agentId);
  const remapped = anchorPos
    ? resolveRemappedAnchorInStoredTimeline({
        targetIndex,
        kind: anchorPos.anchor.kind,
        turnNumber: anchorPos.turnNumber,
        assistantOrdinalFromEnd: anchorPos.assistantOrdinalFromEnd,
        preferredSeqEnd: imported.remappedTrackedSeq,
      })
    : null;

  inheritContextStateOnFork({
    sourceAgentId: parent.id,
    newAgentId: imported.agentId,
    isPostReset,
    anchorInRange: Boolean(anchorPos),
    remappedAnchorSeq: remapped?.seq ?? imported.remappedTrackedSeq,
    ...(remapped?.messageId ? { remappedAnchorMessageId: remapped.messageId } : {}),
    ...(isPostReset
      ? {
          remappedAppliedAtSeq: imported.prependedEndSeq,
          newRawSessionId: imported.newRawSessionId,
        }
      : {}),
  });

  inheritArchivedTurnMetricsToBranch(parent.id, imported.agentId, targetGlobalTurn, targetIndex);

  if (isPostReset) {
    await inheritPreResetBackup({
      sourceAgentId: parent.id,
      targetAgentId: imported.agentId,
      provider: segment.provider,
      sourceRawSessionId: segment.rawSessionId,
      targetRawSessionId: imported.newRawSessionId,
    });
  }

  // Carry forward warm prefix refresh timestamps and warm-epoch slice history ONLY on providers
  // whose prefix cache survives a new local session ID (Claude Code, Pi, OpenCode) when staying
  // within the active harness segment without crossing a Context Start reset.
  const isActiveSegment = segmentIndex === segments.length - 1;
  if (isActiveSegment && !isPreReset && !doesSessionIdChangeInvalidateCache(segment.provider)) {
    const providerSwitchCount = entries.reduce(
      (count, e) => count + (e.item.type === "provider_switch" ? 1 : 0),
      0,
    );
    const warmActivity = await computeInheritedWarmActivityForFork({
      sourceAgentId: parent.id,
      provider: segment.provider,
      rawSessionId: segment.rawSessionId,
      nativeHandle: segment.nativeHandle,
      cwd: parent.cwd,
      targetLocalTurn: nativeLocalTurn,
      sourceAppliedAtSeq: isPostReset ? (ctxRecord?.appliedAtSeq ?? 0) : 0,
      targetAppliedAtSeq: isPostReset ? imported.prependedEndSeq : 0,
      providerSwitchCount,
      isActiveSegment,
      isPreReset,
    }).catch(() => null);
    inheritCacheAwarenessOnFork({
      sourceAgentId: parent.id,
      targetAgentId: imported.agentId,
      inheritSliceEpoch: true,
      warmActivity,
    });
  }

  return {
    agentId: imported.agentId,
    stagedProviderSwitch: sameAsLiveHarness ? null : toStagedProviderSwitch(liveSelection),
  };
}

export async function listTurns(
  { agentId }: RpcInput<typeof listTurnsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const agent = await fetchAuthoritativeAgent(agentId);
  const [entries, previousSessions] = await Promise.all([
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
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
  const [entries, previousSessions] = await Promise.all([
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const logicalTurns = extractLogicalUserTurns(entries);
  const totalGlobalTurns = logicalTurns.length;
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

  const segments = buildHarnessSegments(entries, parent, previousSessions);
  const { segment, segmentIndex, localTurn } = resolveSegmentForGlobalTurn(
    segments,
    resolvedCutoff,
  );
  if (!isSupportedProvider(segment.provider)) {
    throw new Error(
      `Message #${resolvedCutoff} belongs to provider "${segment.provider}", which Forkly does not support. Supported: antigravity, antigravitly, pi, codex, claude, opencode.`,
    );
  }

  const forkTitle = formatForkTitle(parent.title, resolvedCutoff, title);
  const inheritedTimestamps = extractInheritedTimestamps(parent);
  const promptMetaBySeq = readSourceTurnPromptMetadata(agentId);

  const { agentId: importedId, stagedProviderSwitch } = await forkSegmentAtTurn({
    parent,
    entries,
    previousSessions,
    logicalTurns,
    segments,
    segment,
    segmentIndex,
    localTurn,
    targetGlobalTurn: resolvedCutoff,
    liveSelection,
    targetTitle: forkTitle,
    labelKey: "forkly.source-agent-id",
    inheritedTimestamps,
    promptMetaBySeq,
  });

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

async function branchBeforeUserMessage(
  {
    agentId,
    seq,
    messageId,
    timestamp,
    rewoundText,
    selectedConfig,
  }: RpcInput<typeof rewindToMessageRpc>,
  { paseo }: PluginHandlerContext,
  mode: "rewind" | "fork",
) {
  const isFork = mode === "fork";
  let parent: AuthoritativeAgentLike;
  let entries: TimelineEntryLike[];
  let previousSessions: AgentPersistenceLike[];

  if (isFork) {
    // Forking leaves the source chat untouched, so fetch agent state, timeline, and session history in parallel.
    [parent, entries, previousSessions] = await Promise.all([
      fetchAuthoritativeAgent(agentId),
      fetchCanonicalTimeline(paseo, agentId),
      loadStoredAgentPreviousSessions(agentId),
    ]);
  } else {
    parent = await fetchAuthoritativeAgent(agentId);
    // Stop any active turn so the provider session file is quiescent before replacing the source chat.
    if (parent.status === "running") {
      await withLocalDaemon((daemon) => daemon.cancelAgent(parent.id)).catch(() => undefined);
    }
    [entries, previousSessions] = await Promise.all([
      fetchCanonicalTimeline(paseo, agentId),
      loadStoredAgentPreviousSessions(agentId),
    ]);
  }

  const liveSelection = resolveLiveSelection(parent, selectedConfig);
  const logicalTurns = extractLogicalUserTurns(entries);
  const { turnIndex: rewoundTurn, totalTurns, turn: matchedTurn } = findUserTurnEntry(
    entries,
    { seq, messageId, timestamp, rewoundText },
    logicalTurns,
  );

  const keepTurns = rewoundTurn - 1;
  const rewoundImages = matchedTurn.images;
  const rewoundAttachments = [...matchedTurn.attachments];
  let effectiveRewoundText = rewoundText || matchedTurn.text || "";

  const promptMetaBySeq = readSourceTurnPromptMetadata(agentId);
  const matchedPromptMeta =
    matchedTurn.seqStart !== undefined ? promptMetaBySeq.get(matchedTurn.seqStart) : undefined;

  const existingTextSet = new Set(
    rewoundAttachments
      .filter((a) => a.type === "text" && typeof a.text === "string")
      .map((a) => (a.text as string).trim()),
  );
  const appendUniqueTextAttachments = (incoming: readonly Record<string, unknown>[]) => {
    for (const att of incoming) {
      const text = att.type === "text" && typeof att.text === "string" ? att.text.trim() : "";
      if (text && existingTextSet.has(text)) continue;
      if (text) existingTextSet.add(text);
      rewoundAttachments.push(att);
    }
  };

  const recoveredFromProvider = extractAppendedTextAttachments(
    matchedTurn.text,
    matchedPromptMeta?.providerPromptText,
  );
  if (recoveredFromProvider.length > 0) {
    appendUniqueTextAttachments(recoveredFromProvider);
  } else if (effectiveRewoundText) {
    const split = splitFlattenedTextAttachments(effectiveRewoundText);
    if (split && split.attachments.length > 0) {
      effectiveRewoundText = split.cleanText;
      appendUniqueTextAttachments(split.attachments);
    }
  }

  const inheritedTimestamps = extractInheritedTimestamps(parent);
  const targetTitle = isFork ? formatForkTitle(parent.title, rewoundTurn) : parent.title;
  const labelKey = isFork ? "forkly.source-agent-id" : "forkly.rewound-from-agent-id";
  let newAgentId: string;
  let stagedProviderSwitch: StagedProviderSwitch | null = null;

  if (keepTurns === 0) {
    // Branching before message #1 starts a clean idle chat directly on the currently selected harness & settings.
    newAgentId = await createCleanBranchAgent({
      selection: liveSelection,
      cwd: parent.cwd,
      workspaceId: parent.workspaceId,
      title: targetTitle,
      parentId: parent.id,
      labelKey,
      inheritedTimestamps,
    });
  } else {
    const segments = buildHarnessSegments(entries, parent, previousSessions);
    const { segment, segmentIndex, localTurn } = resolveSegmentForGlobalTurn(segments, keepTurns);
    if (!isSupportedProvider(segment.provider)) {
      throw new Error(
        `Cannot ${isFork ? "fork" : "rewind"} before message #${rewoundTurn}: prior turn #${keepTurns} belongs to unsupported provider "${segment.provider}".`,
      );
    }

    const branched = await forkSegmentAtTurn({
      parent,
      entries,
      previousSessions,
      logicalTurns,
      segments,
      segment,
      segmentIndex,
      localTurn,
      targetGlobalTurn: keepTurns,
      liveSelection,
      targetTitle,
      labelKey,
      inheritedTimestamps,
      promptMetaBySeq,
    });
    newAgentId = branched.agentId;
    stagedProviderSwitch = branched.stagedProviderSwitch;
  }

  if (!isFork) {
    registerRewindDeletion(parent.id);
  }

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
    ...(targetTitle ? { title: targetTitle } : {}),
  };
}

export async function rewindToMessage(
  input: RpcInput<typeof rewindToMessageRpc>,
  ctx: PluginHandlerContext,
) {
  return branchBeforeUserMessage(input, ctx, "rewind");
}

export async function forkFromUserMessage(
  input: RpcInput<typeof forkFromUserMessageRpc>,
  ctx: PluginHandlerContext,
) {
  return branchBeforeUserMessage(input, ctx, "fork");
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
  deleteAgentContextState(sourceAgentId);
  invalidateContextPrewarm(sourceAgentId);
  deleteAgentTurnMetricsArchive(sourceAgentId);
  clearAgentCacheAwarenessState(sourceAgentId);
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

interface ContextPrewarmCore {
  anchorKey: string | null;
  nextSeq: number | null;
  agent: AuthoritativeAgentLike;
  entries: TimelineEntryLike[];
  previousSessions: AgentPersistenceLike[];
  sameProviderPrompt: { prompt: string; includedItems: number; maxSeq: number };
  switchProviderPrompt: { prompt: string; includedItems: number; maxSeq: number };
  preResolvedFilePath: string | null;
  createdAt: number;
}

interface ContextPrewarmSlot {
  anchorKey: string | null;
  corePromise: Promise<ContextPrewarmCore | null>;
  metricsDone: boolean;
}

const CONTEXT_PREWARM_TTL_MS = 10 * 60_000;
const contextPrewarmMap = new Map<string, ContextPrewarmSlot>();

export function invalidateContextPrewarm(agentId: string): void {
  contextPrewarmMap.delete(agentId);
}

function scheduleMetricsSnapshot(params: {
  agentId: string;
  agent: AuthoritativeAgentLike;
  entries: readonly TimelineEntryLike[];
  previousSessions: readonly AgentPersistenceLike[];
  onDone?: () => void;
}): void {
  const { agentId, agent, entries, previousSessions, onDone } = params;
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  if (!segments.some((seg) => isSupportedProvider(seg.provider))) {
    onDone?.();
    return;
  }
  const logicalTurns = extractLogicalUserTurns(entries);
  const timelineTurns = buildTimelineTurnTargets(entries, logicalTurns, segments);
  void collectAgentTurnMetrics({
    agentId,
    cwd: agent.cwd,
    segments,
    timelineTurns,
  })
    .then(() => {
      onDone?.();
    })
    .catch(() => undefined);
}

/**
 * Warms timeline, prompt payload, native session file path, and Turn stats archive in the
 * background as soon as the user pins a Context Start anchor (zero session mutation).
 */
function startContextPrewarm(
  agentId: string,
  anchorKey: string | null,
  paseo: PluginHandlerContext["paseo"],
): void {
  const slot: ContextPrewarmSlot = {
    anchorKey,
    metricsDone: false,
    corePromise: (async (): Promise<ContextPrewarmCore | null> => {
      try {
        const nextSeqBefore = readTimelineNextSeq(agentId);
        const [agent, entries, previousSessions] = await Promise.all([
          fetchAuthoritativeAgent(agentId),
          fetchCanonicalTimeline(paseo, agentId),
          loadStoredAgentPreviousSessions(agentId),
        ]);
        const nextSeqAfter = readTimelineNextSeq(agentId);
        // Bail cleanly if the anchor changed while we were fetching.
        const stored = getStoredContextRecord(agentId);
        if ((stored?.selectedAnchor?.anchorKey ?? null) !== anchorKey || !computeNeedsSync(stored)) {
          return null;
        }
        const selectedAnchor = stored?.selectedAnchor ?? null;
        const promptMetaBySeq = readSourceTurnPromptMetadata(agentId);
        const sameProviderPrompt = buildContextPromptFromEntries({
          entries,
          anchor: selectedAnchor,
          agent,
          forProviderSwitch: false,
          promptMetaBySeq,
        });
        const switchProviderPrompt = buildContextPromptFromEntries({
          entries,
          anchor: selectedAnchor,
          agent,
          forProviderSwitch: true,
          promptMetaBySeq,
        });
        const rawSid =
          extractRawSessionId(agent.provider, agent.persistence) ??
          (agent.runtimeInfo?.sessionId
            ? extractRawSessionId(agent.provider, { sessionId: agent.runtimeInfo.sessionId })
            : null);
        const preResolvedFilePath = rawSid
          ? await resolveProviderSessionFilePath({
              provider: agent.provider,
              rawSessionId: rawSid,
              nativeHandle: agent.persistence?.nativeHandle ?? null,
              cwd: agent.cwd,
            })
          : null;

        // Snapshot Turn stats asynchronously off the Send critical path while the user types.
        scheduleMetricsSnapshot({
          agentId,
          agent,
          entries,
          previousSessions,
          onDone: () => {
            if (contextPrewarmMap.get(agentId) === slot) {
              slot.metricsDone = true;
            }
          },
        });

        return {
          anchorKey,
          nextSeq: nextSeqBefore !== null && nextSeqBefore === nextSeqAfter ? nextSeqAfter : null,
          agent,
          entries,
          previousSessions,
          sameProviderPrompt,
          switchProviderPrompt,
          preResolvedFilePath,
          createdAt: Date.now(),
        };
      } catch {
        return null;
      }
    })(),
  };

  contextPrewarmMap.set(agentId, slot);
}

export async function getContextState({ agentId }: RpcInput<typeof getContextStateRpc>) {
  return getAgentContextState(agentId);
}

export async function setContextAnchor(
  { agentId, anchor }: RpcInput<typeof setContextAnchorRpc>,
  { paseo }: PluginHandlerContext,
) {
  const result = setAgentContextAnchor(agentId, anchor);
  invalidateContextPrewarm(agentId);
  if (result.needsSync) {
    startContextPrewarm(agentId, result.anchor?.anchorKey ?? null, paseo);
  }
  return result;
}

export async function applyContextWindow(
  { agentId, stagedProviderSwitch }: RpcInput<typeof applyContextWindowRpc>,
  { paseo }: PluginHandlerContext,
) {
  const priorState = getStoredContextRecord(agentId);
  const selectedKey = priorState?.selectedAnchor?.anchorKey ?? null;
  const needsSync = computeNeedsSync(priorState);
  const prewarmSlot = contextPrewarmMap.get(agentId);
  contextPrewarmMap.delete(agentId);

  let agent: AuthoritativeAgentLike;
  let entries: TimelineEntryLike[];
  let previousSessions: AgentPersistenceLike[];
  let precomputedPrompt: { prompt: string; includedItems: number; maxSeq: number } | null = null;
  let preResolvedFilePath: string | null = null;
  let metricsAlreadySnapshotted = false;

  const prewarmCore =
    needsSync && prewarmSlot && prewarmSlot.anchorKey === selectedKey
      ? await prewarmSlot.corePromise.catch(() => null)
      : null;
  const currentNextSeq = prewarmCore ? readTimelineNextSeq(agentId) : null;
  const prewarmValid = Boolean(
    prewarmCore &&
      Date.now() - prewarmCore.createdAt < CONTEXT_PREWARM_TTL_MS &&
      prewarmCore.nextSeq !== null &&
      currentNextSeq !== null &&
      prewarmCore.nextSeq === currentNextSeq,
  );

  if (prewarmValid && prewarmCore) {
    // Re-fetch only the lightweight agent snapshot on the warm pooled socket so status/persistence are exact.
    agent = await fetchAuthoritativeAgent(agentId);
    entries = prewarmCore.entries;
    previousSessions = prewarmCore.previousSessions;
    const isSwitching = Boolean(
      stagedProviderSwitch?.provider && stagedProviderSwitch.provider !== agent.provider,
    );
    if (agent.provider === prewarmCore.agent.provider) {
      precomputedPrompt = isSwitching
        ? prewarmCore.switchProviderPrompt
        : prewarmCore.sameProviderPrompt;
      preResolvedFilePath = prewarmCore.preResolvedFilePath;
    }
    metricsAlreadySnapshotted = Boolean(prewarmSlot?.metricsDone);
  } else {
    [agent, entries, previousSessions] = await Promise.all([
      fetchAuthoritativeAgent(agentId),
      fetchCanonicalTimeline(paseo, agentId),
      loadStoredAgentPreviousSessions(agentId),
    ]);
  }

  const hadSelectedAnchor = Boolean(priorState?.selectedAnchor);
  const hadAppliedAnchor = Boolean(priorState?.appliedAnchorKey);
  const res = await applyContextWindowForAgent({
    agentId,
    agent,
    entries,
    stagedProviderSwitch,
    precomputedPrompt,
    preResolvedFilePath,
  });

  // Never stall Send on disk-heavy Turn stats parsing; resetProviderSessionToEmpty already saved
  // a pre-reset backup via backupFileOnce, so archive metrics asynchronously after send unblocks.
  if (needsSync && !metricsAlreadySnapshotted) {
    scheduleMetricsSnapshot({ agentId, agent, entries, previousSessions });
  }

  const isProviderSwitchSlice = Boolean(
    stagedProviderSwitch?.provider && stagedProviderSwitch.provider !== agent.provider,
  );
  if (res.resetPerformed) {
    clearInheritedWarmActivity(agentId);
  }
  if (!isProviderSwitchSlice && (hadSelectedAnchor || hadAppliedAnchor) && res.resetPerformed) {
    const providerSwitchCount = entries.reduce(
      (count, e) => count + (e.item.type === "provider_switch" ? 1 : 0),
      0,
    );
    recordCacheBustSlice(agentId, {
      provider: agent.provider,
      providerSwitchCount,
    });
  }
  return res;
}

function buildTimelineTurnTargets(
  entries: readonly TimelineEntryLike[],
  logicalTurns: readonly LogicalUserTurn[],
  segments: readonly HarnessSegment[],
): TimelineTurnTarget[] {
  if (logicalTurns.length === 0) {
    // Subagents or compacted histories may have assistant replies without user_message rows.
    const fallbackProvider = segments[segments.length - 1]?.provider ?? "";
    const fallbackSegIdx = Math.max(0, segments.length - 1);
    const targets: TimelineTurnTarget[] = [];
    for (const entry of entries) {
      if (entry.rejected || entry.item.type !== "assistant_message") continue;
      const boundarySeq =
        typeof entry.seqEnd === "number"
          ? entry.seqEnd
          : typeof entry.seqStart === "number"
            ? entry.seqStart
            : undefined;
      const tsMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
      targets.push({
        turnNumber: targets.length + 1,
        provider: fallbackProvider,
        segmentIndex: fallbackSegIdx,
        ...(boundarySeq !== undefined ? { boundarySeq } : {}),
        ...(typeof entry.seqStart === "number" ? { boundarySeqStart: entry.seqStart } : {}),
        ...(typeof entry.item.messageId === "string" && entry.item.messageId
          ? { boundaryMessageId: entry.item.messageId }
          : {}),
        ...(typeof entry.timestamp === "string" && entry.timestamp
          ? { boundaryTimestamp: entry.timestamp }
          : {}),
        userText: "",
        userMessageIds: [],
        userTimestampMs: Number.isFinite(tsMs) ? tsMs : null,
        ...(Array.isArray(entry.turnMetrics) && entry.turnMetrics.length > 0
          ? { existingMetrics: entry.turnMetrics }
          : {}),
      });
    }
    return targets;
  }

  const targets: TimelineTurnTarget[] = [];
  let turnIdx = -1;
  let lastDedupKey: string | null = null;
  let lastAssistant: TimelineEntryLike | null = null;
  let lastTool: TimelineEntryLike | null = null;
  let existingMetrics: readonly unknown[] | undefined;

  const findSegmentIndex = (turnNumber: number): number => {
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i]!;
      if (
        seg.localTurnCount > 0 &&
        turnNumber >= seg.globalStartTurn &&
        turnNumber <= seg.globalEndTurn
      ) {
        return i;
      }
    }
    return Math.max(0, segments.length - 1);
  };

  const flushCurrent = () => {
    if (turnIdx < 0 || turnIdx >= logicalTurns.length) return;
    const boundary = lastAssistant ?? lastTool;
    if (!boundary) return;
    const turn = logicalTurns[turnIdx]!;
    const segIdx = findSegmentIndex(turn.turnNumber);
    const seg = segments[segIdx];
    const provider = seg?.provider ?? "";
    const tsMs = turn.timestamp ? Date.parse(turn.timestamp) : Number.NaN;
    const boundarySeq =
      typeof boundary.seqEnd === "number"
        ? boundary.seqEnd
        : typeof boundary.seqStart === "number"
          ? boundary.seqStart
          : undefined;
    targets.push({
      turnNumber: turn.turnNumber,
      provider,
      segmentIndex: segIdx,
      ...(boundarySeq !== undefined ? { boundarySeq } : {}),
      ...(typeof boundary.seqStart === "number" ? { boundarySeqStart: boundary.seqStart } : {}),
      ...(typeof boundary.item.messageId === "string" && boundary.item.messageId
        ? { boundaryMessageId: boundary.item.messageId }
        : {}),
      ...(typeof boundary.timestamp === "string" && boundary.timestamp
        ? { boundaryTimestamp: boundary.timestamp }
        : {}),
      userText: turn.text,
      userMessageIds: turn.messageIds,
      userTimestampMs: Number.isFinite(tsMs) ? tsMs : null,
      ...(existingMetrics ? { existingMetrics } : {}),
    });
  };

  for (const entry of entries) {
    if (entry.item.type === "provider_switch") {
      flushCurrent();
      lastDedupKey = null;
      lastAssistant = null;
      lastTool = null;
      existingMetrics = undefined;
      continue;
    }

    if (entry.item.type === "user_message" && !entry.rejected) {
      const dedupKey =
        (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
        (typeof entry.item.messageId === "string" && entry.item.messageId) ||
        null;
      if (!(dedupKey && dedupKey === lastDedupKey)) {
        flushCurrent();
        turnIdx += 1;
        lastDedupKey = dedupKey;
        lastAssistant = null;
        lastTool = null;
        existingMetrics = undefined;
      }
      continue;
    }

    if (turnIdx < 0 || entry.rejected) continue;
    if (Array.isArray(entry.turnMetrics) && entry.turnMetrics.length > 0) {
      existingMetrics = entry.turnMetrics;
    }
    if (entry.item.type === "assistant_message") {
      lastAssistant = entry;
    } else if (entry.item.type === "tool_call") {
      lastTool = entry;
    }
  }

  flushCurrent();
  return targets;
}

export async function getTurnMetrics(
  { agentId }: RpcInput<typeof getTurnMetricsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries, previousSessions] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  if (!segments.some((seg) => isSupportedProvider(seg.provider))) {
    return { turns: [] };
  }
  const logicalTurns = extractLogicalUserTurns(entries);
  const timelineTurns = buildTimelineTurnTargets(entries, logicalTurns, segments);
  const turns = await collectAgentTurnMetrics({
    agentId,
    cwd: agent.cwd,
    segments,
    timelineTurns,
  });
  return { turns };
}

async function detectLiveAgySessionAccountId(
  agent: Pick<AuthoritativeAgentLike, "id" | "provider" | "status">,
): Promise<string | null> {
  if (agent.provider !== "antigravity") return null;
  if (agent.status !== "running" && agent.status !== "idle") return null;
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const safeAgentId = agent.id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cliLink = path.join(
    paseoHome,
    "plugin-data",
    "antigravitly",
    "agy-sessions",
    safeAgentId,
    "gemini",
    "antigravity-cli",
  );
  try {
    const target = await readlink(cliLink);
    return extractAgyAccountIdFromSessionLink(target);
  } catch {
    return null;
  }
}

async function resolveAgentAccountMeta(
  agent: AuthoritativeAgentLike,
  providerOverride?: string | null,
) {
  const effectiveProvider = providerOverride?.trim() || agent.provider;
  const [liveDetectedAgyAccountId, defaults] = await Promise.all([
    effectiveProvider === "antigravity"
      ? detectLiveAgySessionAccountId(agent)
      : Promise.resolve(null),
    readAntigravitlyPluginAccountDefaults(),
  ]);
  const resolved = resolveAgentAccountIds({
    agentProvider: agent.provider,
    effectiveProvider,
    metadata: agent.metadata,
    optionAccountId:
      typeof agent.options?.accountId === "string" ? agent.options.accountId : null,
    liveDetectedAgyAccountId,
    defaultAccountUpdatedAt: defaults.defaultAccountUpdatedAt,
    activeAgyAccountUpdatedAt: defaults.activeAgyAccountUpdatedAt,
  });

  // Resolve the effective starred default account ID for warm-cache comparison when no manual override is active.
  let effectiveConfiguredAccountId = resolved.configuredAccountId;
  if (!effectiveConfiguredAccountId) {
    if (effectiveProvider === "antigravity") {
      if (defaults.activeAgyAccountId) {
        effectiveConfiguredAccountId = defaults.activeAgyAccountId;
      } else {
        const [hostEmail, saved] = await Promise.all([
          resolveHostAntigravityAccountLabel().catch(() => null),
          listAntigravitlySavedAccounts().catch(() => []),
        ]);
        const hostMatch = hostEmail
          ? saved.find((acc) => acc.email.toLowerCase() === hostEmail.toLowerCase())
          : undefined;
        effectiveConfiguredAccountId = hostMatch?.id ?? null;
      }
    } else if (
      effectiveProvider === "antigravitly" ||
      effectiveProvider === "pi" ||
      effectiveProvider === "opencode" ||
      effectiveProvider === "codex"
    ) {
      effectiveConfiguredAccountId = defaults.defaultAccountId;
    }
  }

  return {
    ...resolved,
    configuredAccountId: effectiveConfiguredAccountId,
  };
}

export async function getContextWindowData(
  { agentId, selectedProvider, selectedModel }: RpcInput<typeof getContextWindowDataRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries, previousSessions] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  const logicalTurns = extractLogicalUserTurns(entries);
  const timelineTurns = buildTimelineTurnTargets(entries, logicalTurns, segments);
  const trimmedSelectedProvider =
    typeof selectedProvider === "string" && selectedProvider.trim() ? selectedProvider.trim() : null;
  const effectiveProvider = trimmedSelectedProvider ?? agent.provider;
  const isStagedSwitch = Boolean(trimmedSelectedProvider && trimmedSelectedProvider !== agent.provider);
  // Always resolve quotaAccountId authoritatively on the server from fresh agent.metadata + Antigravitly
  // settings.json so a stale client selectedAccountId can never show the wrong account's quota.
  const { quotaAccountId } = await resolveAgentAccountMeta(agent, effectiveProvider);
  const effectiveModel =
    (typeof selectedModel === "string" && selectedModel.trim() ? selectedModel.trim() : null) ??
    (!isStagedSwitch ? (agent.model ?? agent.runtimeInfo?.model ?? null) : null);
  return collectAgentContextWindowData({
    agentId,
    provider: agent.provider,
    selectedProvider: effectiveProvider,
    model: effectiveModel,
    title: agent.title,
    cwd: agent.cwd,
    selectedAccountId: quotaAccountId,
    lastUsage: agent.lastUsage,
    liveSessionMetrics: agent.sessionMetrics,
    segments,
    entries,
    timelineTurns,
  });
}

export async function getDraftContextWindowData({
  provider,
  model,
  contextWindowMaxTokens,
  selectedAccountId,
}: RpcInput<typeof getDraftContextWindowDataRpc>) {
  return collectDraftContextWindowData({
    provider,
    model,
    contextWindowMaxTokens,
    selectedAccountId,
  });
}

export async function refreshUsageReport({
  reportId,
  provider,
}: RpcInput<typeof refreshUsageReportRpc>) {
  const report = await refreshFallbackUsageReport({ reportId, provider });
  return { report };
}

export async function getCacheAwareness(
  { agentId }: RpcInput<typeof getCacheAwarenessRpc>,
  { paseo }: PluginHandlerContext,
) {
  const [agent, entries, previousSessions] = await Promise.all([
    fetchAuthoritativeAgent(agentId),
    fetchCanonicalTimeline(paseo, agentId),
    loadStoredAgentPreviousSessions(agentId),
  ]);
  const segments = buildHarnessSegments(entries, agent, previousSessions);
  const labels = agent.labels ?? {};
  const isForkOrRewind = Boolean(
    labels["forkly.source-agent-id"] || labels["forkly.rewound-from-agent-id"],
  );
  const setupCompletedIso = isForkOrRewind ? labels["forkly.setupCompletedAt"] : undefined;
  const setupCompletedMs =
    typeof setupCompletedIso === "string" && setupCompletedIso.trim()
      ? Date.parse(setupCompletedIso)
      : Number.NaN;

  const { configuredAccountId, activeAccountId } = await resolveAgentAccountMeta(agent);

  return collectAgentCacheAwarenessSnapshot({
    agentId,
    provider: agent.provider,
    explicitAgentModel: agent.model ?? null,
    runtimeModel: agent.runtimeInfo?.model ?? null,
    activeAccountId,
    configuredAccountId,
    isRunning: agent.status === "running",
    forkSetupCompletedAtMs: Number.isFinite(setupCompletedMs) ? Math.round(setupCompletedMs) : null,
    cwd: agent.cwd,
    lastUsage: agent.lastUsage,
    segments,
    entries,
  });
}
