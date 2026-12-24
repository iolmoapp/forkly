import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { alignToolCallBoundaries, type ToolBoundaryItem } from "../shared/cacheAwareness";
import type { ContextAnchor, StagedProviderSwitch } from "../shared/contracts";
import {
  extractAppendedTextAttachments,
  extractRawSessionId,
  readSourceTurnPromptMetadata,
  resetProviderSessionToEmpty,
  stripSwitchHandoffFromSession,
  type AgentPersistenceLike,
  type SourceTurnPromptMeta,
} from "./forkers";
import { withLocalDaemon } from "./local-daemon";

export interface ContextTimelineEntry {
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  rejected?: boolean;
  provider?: string | null;
  item: {
    type: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
    name?: string;
    status?: string;
    images?: unknown[];
    attachments?: unknown[];
  };
}

export interface ContextAgentSnapshot {
  id: string;
  provider: string;
  cwd: string;
  title?: string | null;
  status?: string | null;
  persistence?: AgentPersistenceLike | null;
  runtimeInfo?: {
    provider?: string | null;
    sessionId?: string | null;
  } | null;
}

export interface StoredAgentContextState {
  selectedAnchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  appliedAtSeq: number;
  appliedSessionId: string | null;
  baseContextPrompt: string | null;
  suppressSwitchHandoff: boolean;
  updatedAt: string;
}

const MAX_CONTEXT_PROMPT_CHARS = 120_000;
const MAX_SINGLE_MESSAGE_CHARS = 32_000;

let stateCache: Map<string, StoredAgentContextState> | null = null;
const applyInFlight = new Map<string, Promise<{
  applied: boolean;
  resetPerformed: boolean;
  includedItems: number;
  appliedAnchorKey: string | null;
}>>();

function getStateFilePath(): string {
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "forkly", "context-state.json");
}

function loadStateMap(): Map<string, StoredAgentContextState> {
  if (stateCache) return stateCache;
  const map = new Map<string, StoredAgentContextState>();
  const filePath = getStateFilePath();
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, StoredAgentContextState>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [agentId, entry] of Object.entries(parsed)) {
          if (entry && typeof entry === "object") {
            map.set(agentId, {
              selectedAnchor: entry.selectedAnchor ?? null,
              appliedAnchorKey: typeof entry.appliedAnchorKey === "string" ? entry.appliedAnchorKey : null,
              appliedAtSeq: typeof entry.appliedAtSeq === "number" ? entry.appliedAtSeq : 0,
              appliedSessionId: typeof entry.appliedSessionId === "string" ? entry.appliedSessionId : null,
              baseContextPrompt: typeof entry.baseContextPrompt === "string" ? entry.baseContextPrompt : null,
              suppressSwitchHandoff: Boolean(entry.suppressSwitchHandoff),
              updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
            });
          }
        }
      }
    } catch {
      // Start clean if persisted state file is corrupted.
    }
  }
  stateCache = map;
  return map;
}

function persistStateMap(): void {
  const map = loadStateMap();
  const filePath = getStateFilePath();
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const obj: Record<string, StoredAgentContextState> = {};
    for (const [k, v] of map.entries()) {
      if (v.selectedAnchor || v.appliedAnchorKey || v.baseContextPrompt) {
        obj[k] = v;
      }
    }
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Keep in-memory state even if disk persistence fails.
  }
}

export function computeNeedsSync(state: StoredAgentContextState | undefined): boolean {
  if (!state) return false;
  const selectedKey = state.selectedAnchor?.anchorKey ?? null;
  const appliedKey = state.appliedAnchorKey ?? null;
  return selectedKey !== appliedKey;
}

export function getAgentContextState(agentId: string): {
  anchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  needsSync: boolean;
} {
  const state = loadStateMap().get(agentId);
  return {
    anchor: state?.selectedAnchor ?? null,
    appliedAnchorKey: state?.appliedAnchorKey ?? null,
    needsSync: computeNeedsSync(state),
  };
}

export function getStoredContextRecord(agentId: string): StoredAgentContextState | undefined {
  return loadStateMap().get(agentId);
}

/** Fast synchronous lookup for `agent.open.before`. */
export function getActiveContextPromptForOpen(agentId: string): string | null {
  const state = loadStateMap().get(agentId);
  if (!state?.baseContextPrompt) return null;
  return state.baseContextPrompt;
}

/**
 * Sets, switches, or toggles off the single active Context Start anchor for an agent.
 * Clicking the already-selected button unselects it; clicking another button switches to it.
 */
export function setAgentContextAnchor(
  agentId: string,
  anchor: ContextAnchor | null,
): {
  anchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  needsSync: boolean;
} {
  const map = loadStateMap();
  const existing = map.get(agentId);
  const nextAnchor =
    anchor && existing?.selectedAnchor?.anchorKey === anchor.anchorKey ? null : anchor;

  const next: StoredAgentContextState = {
    selectedAnchor: nextAnchor,
    appliedAnchorKey: existing?.appliedAnchorKey ?? null,
    appliedAtSeq: existing?.appliedAtSeq ?? 0,
    appliedSessionId: existing?.appliedSessionId ?? null,
    baseContextPrompt: existing?.baseContextPrompt ?? null,
    suppressSwitchHandoff: existing?.suppressSwitchHandoff ?? false,
    updatedAt: new Date().toISOString(),
  };

  if (!next.selectedAnchor && !next.appliedAnchorKey && !next.baseContextPrompt) {
    map.delete(agentId);
  } else {
    map.set(agentId, next);
  }
  persistStateMap();

  return {
    anchor: next.selectedAnchor,
    appliedAnchorKey: next.appliedAnchorKey,
    needsSync: computeNeedsSync(next),
  };
}

function remapAnchorSeq(
  anchor: ContextAnchor | null,
  remappedSeq: number | null | undefined,
  remappedMessageId?: string,
): ContextAnchor | null {
  if (!anchor) return null;
  if (typeof remappedSeq !== "number" || !Number.isFinite(remappedSeq) || remappedSeq <= 0) {
    return anchor;
  }
  return {
    ...anchor,
    seq: remappedSeq,
    anchorKey: `${anchor.kind}:seq:${remappedSeq}`,
    ...(remappedMessageId ? { messageId: remappedMessageId } : {}),
  };
}

/**
 * Copies Context Start state onto a forked/rewound agent whenever the source chat's selected
 * Context Start pin falls within the kept history (or when the branch point follows an applied
 * reset), remapping anchor and reset sequence numbers to the new agent's timeline scope.
 */
export function inheritContextStateOnFork(params: {
  sourceAgentId: string;
  newAgentId: string;
  isPostReset: boolean;
  anchorInRange: boolean;
  remappedAnchorSeq?: number | null;
  remappedAnchorMessageId?: string;
  remappedAppliedAtSeq?: number;
  newRawSessionId?: string | null;
}): void {
  const {
    sourceAgentId,
    newAgentId,
    isPostReset,
    anchorInRange,
    remappedAnchorSeq,
    remappedAnchorMessageId,
    remappedAppliedAtSeq,
    newRawSessionId,
  } = params;
  const src = loadStateMap().get(sourceAgentId);
  if (!src) return;

  const hadReset = Boolean(src.baseContextPrompt && src.appliedAnchorKey);
  const wasSelectedApplied = Boolean(
    src.selectedAnchor &&
      src.appliedAnchorKey &&
      src.selectedAnchor.anchorKey === src.appliedAnchorKey,
  );
  const remappedAnchor =
    anchorInRange && src.selectedAnchor
      ? remapAnchorSeq(src.selectedAnchor, remappedAnchorSeq, remappedAnchorMessageId)
      : null;

  const map = loadStateMap();

  if (isPostReset && hadReset) {
    const nextAppliedKey = remappedAnchor
      ? wasSelectedApplied
        ? remappedAnchor.anchorKey
        : src.appliedAnchorKey !== remappedAnchor.anchorKey
          ? src.appliedAnchorKey
          : "__forkly_needs_sync__"
      : src.appliedAnchorKey;
    map.set(newAgentId, {
      selectedAnchor: remappedAnchor,
      appliedAnchorKey: nextAppliedKey,
      appliedAtSeq:
        typeof remappedAppliedAtSeq === "number" && remappedAppliedAtSeq > 0
          ? remappedAppliedAtSeq
          : 0,
      appliedSessionId: newRawSessionId ?? null,
      baseContextPrompt: src.baseContextPrompt,
      suppressSwitchHandoff: false,
      updatedAt: new Date().toISOString(),
    });
    persistStateMap();
    return;
  }

  // Non-reset chat or pre-reset backup fork/rewind: full native history 1..K is present, so only
  // carry over the selected Context Start pin if it precedes/matches the branch point.
  if (!remappedAnchor) return;
  const preserveTurn1Applied = !src.baseContextPrompt && src.appliedAtSeq === 0 && wasSelectedApplied;
  map.set(newAgentId, {
    selectedAnchor: remappedAnchor,
    appliedAnchorKey: preserveTurn1Applied ? remappedAnchor.anchorKey : null,
    appliedAtSeq: 0,
    appliedSessionId: null,
    baseContextPrompt: null,
    suppressSwitchHandoff: false,
    updatedAt: new Date().toISOString(),
  });
  persistStateMap();
}

/**
 * Persists a synthetic context-window prompt onto a forked/rewound agent whose history prefix was
 * copied from `paseo.db` because earlier turns were no longer present in the provider's native
 * backup (e.g. turns between multiple Context Start resets).
 */
export function saveSyntheticContextStateForFork(params: {
  newAgentId: string;
  selectedAnchor: ContextAnchor | null;
  appliedAtSeq: number;
  baseContextPrompt: string;
  remappedAnchorSeq?: number | null;
  remappedAnchorMessageId?: string;
}): void {
  const {
    newAgentId,
    selectedAnchor,
    appliedAtSeq,
    baseContextPrompt,
    remappedAnchorSeq,
    remappedAnchorMessageId,
  } = params;
  const nextAnchor = remapAnchorSeq(selectedAnchor, remappedAnchorSeq, remappedAnchorMessageId);
  const map = loadStateMap();
  map.set(newAgentId, {
    selectedAnchor: nextAnchor,
    appliedAnchorKey: nextAnchor?.anchorKey ?? null,
    appliedAtSeq: appliedAtSeq > 0 ? appliedAtSeq : 0,
    appliedSessionId: null,
    baseContextPrompt,
    suppressSwitchHandoff: false,
    updatedAt: new Date().toISOString(),
  });
  persistStateMap();
}

export function deleteAgentContextState(agentId: string): void {
  const map = loadStateMap();
  if (map.delete(agentId)) {
    persistStateMap();
  }
}

function normalizeText(text: string | undefined): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = "\n...[truncated]...\n";
  const avail = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(avail * 0.6);
  const tail = avail - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

/** Resolves the 0-based index in `entries` where the selected anchor begins (inclusive). */
export function resolveAnchorStartIndex(
  entries: readonly ContextTimelineEntry[],
  anchor: ContextAnchor | null,
): number {
  if (!anchor || entries.length === 0) return 0;
  const targetType = anchor.kind === "user" ? "user_message" : "assistant_message";

  // 1. Exact sequence range match.
  if (typeof anchor.seq === "number" && Number.isFinite(anchor.seq)) {
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      if (
        typeof e.seqStart === "number" &&
        typeof e.seqEnd === "number" &&
        anchor.seq >= e.seqStart &&
        anchor.seq <= e.seqEnd
      ) {
        return i;
      }
      if (e.seqStart === anchor.seq || e.seqEnd === anchor.seq) {
        return i;
      }
    }
    // Nearest entry of targetType at or just before seq.
    let nearestBefore = -1;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (typeof e.seqStart === "number" && e.seqStart > anchor.seq) break;
      if (e.item.type === targetType) nearestBefore = i;
    }
    if (nearestBefore !== -1) return nearestBefore;
  }

  // 2. Exact messageId match.
  if (anchor.messageId) {
    const byId = entries.findIndex(
      (e) => e.item.type === targetType && e.item.messageId === anchor.messageId,
    );
    if (byId !== -1) return byId;
  }

  // 3. Timestamp + preview text match.
  const targetMs = anchor.timestamp ? Date.parse(anchor.timestamp) : Number.NaN;
  const targetPreview = normalizeText(anchor.preview);
  if (Number.isFinite(targetMs)) {
    let bestIdx = -1;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      const ms = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
      if (!Number.isFinite(ms)) continue;
      const delta = Math.abs(ms - targetMs);
      if (delta <= 5000 && delta < bestDelta) {
        bestDelta = delta;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) return bestIdx;
  }

  if (targetPreview.length > 0) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i]!;
      if (e.item.type !== targetType) continue;
      const norm = normalizeText(e.item.text);
      if (norm === targetPreview || (targetPreview.length >= 16 && norm.startsWith(targetPreview.slice(0, 60)))) {
        return i;
      }
    }
  }

  throw new Error("Could not locate the selected context start message in this conversation.");
}

function formatImageNotes(images: readonly unknown[] | undefined): string {
  if (!Array.isArray(images) || images.length === 0) return "";
  const lines: string[] = [];
  for (const raw of images) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const img = raw as Record<string, unknown>;
    const name = typeof img.fileName === "string" && img.fileName ? img.fileName : "image";
    const filePath = typeof img.path === "string" && img.path ? img.path : null;
    lines.push(filePath ? `[Attached image: ${name} (${filePath})]` : `[Attached image: ${name}]`);
  }
  return lines.join("\n");
}

function stripEmbeddedSwitchSummary(text: string): string {
  return text.replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "").trim();
}

export function buildContextPromptFromEntries(params: {
  entries: readonly ContextTimelineEntry[];
  anchor: ContextAnchor | null;
  agent: Pick<ContextAgentSnapshot, "title" | "cwd">;
  forProviderSwitch?: boolean;
  promptMetaBySeq?: ReadonlyMap<number, SourceTurnPromptMeta>;
}): { prompt: string; includedItems: number; maxSeq: number; startIndex: number } {
  const { entries, anchor, agent, forProviderSwitch, promptMetaBySeq } = params;
  const rawStartIndex = resolveAnchorStartIndex(entries, anchor);

  // Enforce clean tool-call/result turn boundaries so slicing never orphans a tool_call from its tool_result.
  const boundaryItems: ToolBoundaryItem[] = entries.map((e) => {
    const item = e.item as Record<string, unknown>;
    if (item.type === "user_message") return { isUserTurn: true };
    if (item.type === "tool_call") {
      const id =
        (typeof item.toolCallId === "string" && item.toolCallId) ||
        (typeof item.callId === "string" && item.callId) ||
        (typeof item.id === "string" && item.id) ||
        null;
      const status = typeof item.status === "string" ? item.status.toLowerCase() : "completed";
      const isPending = status === "running" || status === "pending" || status === "in_progress";
      if (isPending) {
        return { toolCallIds: [id ?? "__pending_tool_call__"] };
      }
      return id ? { toolCallIds: [id], toolResultIds: [id] } : {};
    }
    if (item.type === "tool_result") {
      const id =
        (typeof item.toolCallId === "string" && item.toolCallId) ||
        (typeof item.callId === "string" && item.callId) ||
        (typeof item.toolUseId === "string" && item.toolUseId) ||
        null;
      return id ? { toolResultIds: [id] } : {};
    }
    return {};
  });
  const aligned = alignToolCallBoundaries(boundaryItems, rawStartIndex, entries.length);
  const startIndex = aligned.startIndex;
  const sliced = entries.slice(startIndex, aligned.endIndex);
  const maxSeq = entries.reduce(
    (max, e) => Math.max(max, typeof e.seqEnd === "number" ? e.seqEnd : (e.seqStart ?? 0)),
    0,
  );

  // Deduplicate chunked duplicate user_message entries sharing a messageId, and skip rejected turns.
  const blocks: string[] = [];
  let lastUserMsgId: string | null = null;
  let lastUserBlockIdx = -1;

  for (const entry of sliced) {
    if (entry.rejected) continue;
    const item = entry.item;

    if (item.type === "user_message") {
      const cleaned = stripEmbeddedSwitchSummary(item.text ?? "");
      const imgNotes = formatImageNotes(item.images);
      const promptMeta =
        entry.seqStart !== undefined ? promptMetaBySeq?.get(entry.seqStart) : undefined;
      const appendedAtts = extractAppendedTextAttachments(
        item.text ?? "",
        promptMeta?.providerPromptText,
      );
      const attNotes = appendedAtts
        .map((a) => (typeof a.text === "string" ? a.text.trim() : ""))
        .filter(Boolean)
        .join("\n\n");
      const body = [cleaned, imgNotes, attNotes].filter(Boolean).join("\n\n").trim();
      if (!body) continue;

      const msgId = typeof item.messageId === "string" && item.messageId ? item.messageId : null;
      if (msgId && msgId === lastUserMsgId && lastUserBlockIdx >= 0) {
        // Keep the more complete chunk when ACP replays a split user_message_chunk.
        if (body.length > blocks[lastUserBlockIdx]!.length) {
          blocks[lastUserBlockIdx] = `User:\n${truncateMiddle(body, MAX_SINGLE_MESSAGE_CHARS)}`;
        }
        continue;
      }

      lastUserMsgId = msgId;
      lastUserBlockIdx = blocks.length;
      blocks.push(`User:\n${truncateMiddle(body, MAX_SINGLE_MESSAGE_CHARS)}`);
      continue;
    }

    lastUserMsgId = null;
    lastUserBlockIdx = -1;

    if (item.type === "assistant_message") {
      const text = (item.text ?? "").trim();
      if (!text) continue;
      blocks.push(`Assistant:\n${truncateMiddle(text, MAX_SINGLE_MESSAGE_CHARS)}`);
      continue;
    }

    if (item.type === "tool_call" && typeof item.name === "string" && item.name) {
      const status = typeof item.status === "string" && item.status ? item.status : "completed";
      const lowerStatus = status.toLowerCase();
      if (lowerStatus === "running" || lowerStatus === "pending" || lowerStatus === "in_progress") {
        continue;
      }
      blocks.push(`[Tool ${item.name}: ${status}]`);
    }
  }

  // Fit within MAX_CONTEXT_PROMPT_CHARS while always preserving the anchor block and newest blocks.
  let fittedBlocks = blocks;
  const totalLen = blocks.reduce((acc, b) => acc + b.length + 2, 0);
  if (totalLen > MAX_CONTEXT_PROMPT_CHARS && blocks.length > 1) {
    const anchorBlock = blocks[0]!;
    const keptTail: string[] = [];
    let remaining = MAX_CONTEXT_PROMPT_CHARS - anchorBlock.length - 80;
    for (let i = blocks.length - 1; i >= 1; i -= 1) {
      const block = blocks[i]!;
      if (block.length + 2 > remaining) break;
      keptTail.push(block);
      remaining -= block.length + 2;
    }
    keptTail.reverse();
    fittedBlocks = [anchorBlock, "[...middle turns truncated to fit context budget...]", ...keptTail];
  }

  // Keep static session metadata at the very top of the block so immutable prefix bytes stay stable.
  const headerLines: string[] = [];
  if (agent.title?.trim()) {
    headerLines.push(`Conversation: ${agent.title.trim()}`);
  }
  if (agent.cwd?.trim()) {
    headerLines.push(`Directory: ${agent.cwd.trim()}`);
  }
  headerLines.push(
    anchor
      ? "The user explicitly pinned the active conversation context to start from the message below."
      : "The user restored full conversation context for this session.",
    anchor
      ? "All earlier messages before this point were intentionally excluded. Treat ONLY the conversation below (plus any subsequent messages in this session) as active context, and do not reference or rely on omitted earlier messages."
      : "Treat the conversation below (plus any subsequent messages in this session) as the active conversation context.",
  );
  if (forProviderSwitch) {
    headerLines.push(
      "IMPORTANT: If a <chat-history-summary> block is also attached to the next prompt by a harness switch, ignore any earlier turns in it that precede the messages listed inside this <forkly-active-context> block.",
    );
  }

  const prompt = [
    "<forkly-active-context>",
    headerLines.join("\n"),
    "",
    fittedBlocks.join("\n\n"),
    "</forkly-active-context>",
  ].join("\n");

  return { prompt, includedItems: fittedBlocks.length, maxSeq, startIndex };
}

export async function applyContextWindowForAgent(params: {
  agentId: string;
  agent: ContextAgentSnapshot;
  entries: readonly ContextTimelineEntry[];
  stagedProviderSwitch?: StagedProviderSwitch | null;
  precomputedPrompt?: {
    prompt: string;
    includedItems: number;
    maxSeq: number;
  } | null;
  preResolvedFilePath?: string | null;
}): Promise<{
  applied: boolean;
  resetPerformed: boolean;
  includedItems: number;
  appliedAnchorKey: string | null;
}> {
  const {
    agentId,
    agent,
    entries,
    stagedProviderSwitch,
    precomputedPrompt,
    preResolvedFilePath,
  } = params;
  const inflight = applyInFlight.get(agentId);
  if (inflight) return inflight;

  const task = (async () => {
    const map = loadStateMap();
    const existing = map.get(agentId);
    if (!computeNeedsSync(existing)) {
      return {
        applied: true,
        resetPerformed: false,
        includedItems: 0,
        appliedAnchorKey: existing?.appliedAnchorKey ?? null,
      };
    }

    const selectedAnchor = existing?.selectedAnchor ?? null;
    const selectedKey = selectedAnchor?.anchorKey ?? null;
    const firstUserIndex = entries.findIndex((e) => !e.rejected && e.item.type === "user_message");

    // Optimization: pinning the very first message on an untouched session needs no reset.
    if (selectedAnchor && !existing?.appliedAnchorKey) {
      const startIndex = resolveAnchorStartIndex(entries, selectedAnchor);
      if (firstUserIndex >= 0 && startIndex <= firstUserIndex) {
        const next: StoredAgentContextState = {
          selectedAnchor,
          appliedAnchorKey: selectedKey,
          appliedAtSeq: 0,
          appliedSessionId: existing?.appliedSessionId ?? null,
          baseContextPrompt: null,
          suppressSwitchHandoff: false,
          updatedAt: new Date().toISOString(),
        };
        map.set(agentId, next);
        persistStateMap();
        return {
          applied: true,
          resetPerformed: false,
          includedItems: entries.length,
          appliedAnchorKey: selectedKey,
        };
      }
    }

    const isSwitchingProvider = Boolean(
      stagedProviderSwitch?.provider && stagedProviderSwitch.provider !== agent.provider,
    );

    const { prompt, includedItems, maxSeq } = precomputedPrompt
      ? precomputedPrompt
      : buildContextPromptFromEntries({
          entries,
          anchor: selectedAnchor,
          agent,
          forProviderSwitch: isSwitchingProvider,
          promptMetaBySeq: readSourceTurnPromptMetadata(agentId),
        });

    if (isSwitchingProvider) {
      // Paseo's switchAgentProvider will launch a brand-new session on the target provider
      // and invoke `agent.open.before`, which injects `baseContextPrompt`.
      const next: StoredAgentContextState = {
        selectedAnchor,
        appliedAnchorKey: selectedKey,
        appliedAtSeq: maxSeq,
        appliedSessionId: null,
        baseContextPrompt: prompt,
        suppressSwitchHandoff: true,
        updatedAt: new Date().toISOString(),
      };
      map.set(agentId, next);
      persistStateMap();
      return {
        applied: true,
        resetPerformed: false,
        includedItems,
        appliedAnchorKey: selectedKey,
      };
    }

    const rawSid =
      extractRawSessionId(agent.provider, agent.persistence) ??
      (agent.runtimeInfo?.sessionId
        ? extractRawSessionId(agent.provider, { sessionId: agent.runtimeInfo.sessionId })
        : null);

    let resetPerformed = false;
    if (rawSid) {
      if (agent.status === "running") {
        await withLocalDaemon((d) => d.cancelAgent(agentId)).catch(() => undefined);
      }
      resetPerformed = await resetProviderSessionToEmpty({
        agentId,
        provider: agent.provider,
        rawSessionId: rawSid,
        nativeHandle: agent.persistence?.nativeHandle ?? null,
        cwd: agent.cwd,
        preResolvedFilePath,
      });
    }

    const next: StoredAgentContextState = {
      selectedAnchor,
      appliedAnchorKey: selectedKey,
      appliedAtSeq: maxSeq,
      appliedSessionId: rawSid,
      baseContextPrompt: prompt,
      suppressSwitchHandoff: false,
      updatedAt: new Date().toISOString(),
    };
    map.set(agentId, next);
    persistStateMap();

    // Closed agents have no live runtime in memory; the imminent send opens them once via
    // `agent.open.before` with our sliced context, avoiding a redundant spawn + reconcile cycle.
    if (agent.status !== "closed") {
      await withLocalDaemon((d) => d.refreshAgent(agentId));
    }

    return {
      applied: true,
      resetPerformed,
      includedItems,
      appliedAnchorKey: selectedKey,
    };
  })().finally(() => {
    applyInFlight.delete(agentId);
  });

  applyInFlight.set(agentId, task);
  return task;
}

/**
 * Cleans Paseo's unfiltered `<chat-history-summary>` from turn 1 on disk after a provider switch
 * completes when a Forkly context anchor was active during the switch.
 */
export async function cleanupPostSwitchHandoffIfNeeded(agentId: string): Promise<void> {
  const map = loadStateMap();
  const state = map.get(agentId);
  if (!state?.suppressSwitchHandoff) return;

  try {
    const agent = await withLocalDaemon(async (d) => {
      const res = await d.fetchAgent(agentId);
      return res?.agent as unknown as ContextAgentSnapshot | undefined;
    });
    if (!agent) return;
    const rawSid =
      extractRawSessionId(agent.provider, agent.persistence) ??
      (agent.runtimeInfo?.sessionId
        ? extractRawSessionId(agent.provider, { sessionId: agent.runtimeInfo.sessionId })
        : null);
    if (!rawSid) return;

    const stripped = await stripSwitchHandoffFromSession({
      provider: agent.provider,
      rawSessionId: rawSid,
      nativeHandle: agent.persistence?.nativeHandle ?? null,
      cwd: agent.cwd,
    });

    state.suppressSwitchHandoff = false;
    state.appliedSessionId = rawSid;
    state.updatedAt = new Date().toISOString();
    map.set(agentId, state);
    persistStateMap();

    if (stripped) {
      await withLocalDaemon((d) => d.refreshAgent(agentId)).catch(() => undefined);
    }
  } catch {
    // Non-fatal; `<forkly-active-context>` system prompt still governs model behavior.
  }
}
