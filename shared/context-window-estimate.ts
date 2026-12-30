export const CHARS_PER_TOKEN = 3.5;

export interface ContextEstimateEntryLike {
  readonly rejected?: boolean;
  readonly item: Record<string, unknown>;
}

export interface FirstTurnUsageLike {
  readonly userText?: string | null;
  readonly firstStepPromptTokens?: number | null;
}

export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

export function estimateTimelineConversationTokens(
  entries: readonly ContextEstimateEntryLike[],
): number {
  let tokens = 0;
  for (const e of entries) {
    if (e.rejected) continue;
    const item = e.item;
    const type = item.type;
    if (type === "user_message") {
      tokens += estimateTextTokens(typeof item.text === "string" ? item.text : "");
      if (Array.isArray(item.images)) tokens += item.images.length * 1_000;
      if (Array.isArray(item.attachments)) tokens += item.attachments.length * 400;
      tokens += 12;
    } else if (type === "assistant_message" || type === "reasoning" || type === "thought") {
      tokens += estimateTextTokens(typeof item.text === "string" ? item.text : "") + 12;
    } else if (type === "tool_call") {
      let rawChars = typeof item.name === "string" ? item.name.length : 16;
      for (const field of ["input", "arguments", "args", "output", "result", "text", "error"] as const) {
        const v = item[field];
        if (typeof v === "string") rawChars += v.length;
        else if (v && typeof v === "object") {
          try {
            rawChars += Math.min(24_000, JSON.stringify(v).length);
          } catch {
            rawChars += 120;
          }
        }
      }
      tokens += Math.max(180, Math.ceil(rawChars / CHARS_PER_TOKEN));
    } else if (type === "tool_result") {
      const textLen = typeof item.text === "string" ? item.text.length : 0;
      tokens += Math.max(150, Math.ceil(textLen / CHARS_PER_TOKEN));
    }
  }
  return tokens;
}

export function estimateBaseOverheadTokens(params: {
  originalFirstTurn: FirstTurnUsageLike | undefined;
  entries: readonly ContextEstimateEntryLike[];
  fullUsedTokens: number | null;
  maxTokens: number | null;
  previousAppliedPromptChars?: number;
}): number {
  const {
    originalFirstTurn,
    entries,
    fullUsedTokens,
    maxTokens,
    previousAppliedPromptChars = 0,
  } = params;

  const upperCap = Math.max(
    1_000,
    Math.min(
      maxTokens && maxTokens > 0 ? Math.round(maxTokens * 0.88) : 500_000,
      fullUsedTokens && fullUsedTokens > 0 ? fullUsedTokens : 500_000,
    ),
  );

  // 1. Direct measurement from Turn 1's first API step (captures real system prompt + MCPs + skills + tools).
  if (
    originalFirstTurn &&
    typeof originalFirstTurn.firstStepPromptTokens === "number" &&
    originalFirstTurn.firstStepPromptTokens > 0
  ) {
    const firstUserEntry = entries.find((e) => !e.rejected && e.item.type === "user_message");
    let turn1UserTokens = estimateTextTokens(
      originalFirstTurn.userText || (typeof firstUserEntry?.item.text === "string" ? firstUserEntry.item.text : ""),
    );
    if (Array.isArray(firstUserEntry?.item.images)) {
      turn1UserTokens += firstUserEntry.item.images.length * 1_000;
    }
    if (Array.isArray(firstUserEntry?.item.attachments)) {
      turn1UserTokens += firstUserEntry.item.attachments.length * 400;
    }
    const prevInjectedTokens =
      previousAppliedPromptChars > 0 ? Math.ceil(previousAppliedPromptChars / CHARS_PER_TOKEN) : 0;
    const measured = originalFirstTurn.firstStepPromptTokens - turn1UserTokens - prevInjectedTokens;
    if (measured >= 500) {
      return Math.min(upperCap, Math.round(measured));
    }
  }

  // 2. Conservation fallback: total live context minus estimated conversation turns = fixed system/tool overhead.
  if (typeof fullUsedTokens === "number" && fullUsedTokens > 0) {
    const convTokens = estimateTimelineConversationTokens(entries);
    const inferred = fullUsedTokens - convTokens;
    if (inferred >= 500) {
      return Math.min(upperCap, Math.round(inferred));
    }
    return Math.min(upperCap, Math.max(1_500, Math.round(fullUsedTokens * 0.25)));
  }

  return 8_000;
}

export function computeStagedCutUsedTokens(params: {
  baseOverheadTokens: number;
  slicedPromptTokens: number;
  fullUsedTokens: number | null;
  appliedAnchorKey: string | null;
  entries: readonly ContextEstimateEntryLike[];
  startIndex: number;
  firstUserIndex: number;
}): number {
  const {
    baseOverheadTokens,
    slicedPromptTokens,
    fullUsedTokens,
    appliedAnchorKey,
    entries,
    startIndex,
    firstUserIndex,
  } = params;

  let adjustedUsed = baseOverheadTokens + slicedPromptTokens;

  if (!appliedAnchorKey && fullUsedTokens !== null && fullUsedTokens > 0) {
    if (adjustedUsed >= fullUsedTokens && startIndex > Math.max(0, firstUserIndex)) {
      const fullTokens = Math.max(1, estimateTimelineConversationTokens(entries));
      const slicedTokens = estimateTimelineConversationTokens(entries.slice(startIndex));
      const ratio = Math.max(0.05, Math.min(0.95, slicedTokens / fullTokens));
      const conversationDelta = Math.max(0, fullUsedTokens - baseOverheadTokens);
      const scaled = Math.round(baseOverheadTokens + conversationDelta * ratio);
      const floor = Math.min(fullUsedTokens - 1, baseOverheadTokens + Math.min(slicedPromptTokens, conversationDelta));
      adjustedUsed = Math.min(fullUsedTokens - 1, Math.max(floor, scaled));
    } else {
      adjustedUsed = Math.min(adjustedUsed, fullUsedTokens);
    }
  }

  return Math.max(1, Math.round(adjustedUsed));
}
