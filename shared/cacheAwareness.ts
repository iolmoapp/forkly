import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export type CacheProviderFamily = "anthropic" | "openai" | "google";
export type CacheState = "warm" | "cold" | "unavailable";
export type SliceOperationKind =
  | "tail_fork"
  | "head_cut"
  | "middle_cut"
  | "range_slice"
  | "restore_full";
export type BreakEvenTier = "preserved" | "high_roi" | "moderate" | "low_roi";
export type AdvisoryTone = "good" | "info" | "warning" | "neutral";

export const DEFAULT_TTL_MINUTES: Record<CacheProviderFamily, number> = {
  anthropic: 5,
  openai: 5,
  google: 5,
};

// GPT-5.6+ documents a 30-minute minimum TTL with a 1.25x write surcharge; earlier models write at 1x.
const OPENAI_EXPLICIT_CACHE_MODEL_RE = /gpt-(?:5\.(?:[6-9]|\d{2,})|[6-9])/i;
const GEMINI_4_MODEL_RE = /gemini-4/i;
const GEMINI_4_WRITE_SURCHARGE_FROM_MS = Date.UTC(2027, 0, 12);

export const forklySettingsSchema = z.object({
  warmCacheAwarenessEnabled: z.boolean().default(true),
  scheduledSendEnabled: z.boolean().default(true),
  anthropicTtlMinutes: z.number().int().min(1).max(1440).default(DEFAULT_TTL_MINUTES.anthropic),
  openaiTtlMinutes: z.number().int().min(1).max(1440).default(DEFAULT_TTL_MINUTES.openai),
  googleTtlMinutes: z.number().int().min(1).max(1440).default(DEFAULT_TTL_MINUTES.google),
  googleWritePricingMode: z.enum(["implicit_1x", "write_1_25x"]).default("implicit_1x"),
});

export type ForklySettingsValues = z.infer<typeof forklySettingsSchema>;

export const DEFAULT_FORKLY_SETTINGS: ForklySettingsValues = {
  warmCacheAwarenessEnabled: true,
  scheduledSendEnabled: true,
  anthropicTtlMinutes: DEFAULT_TTL_MINUTES.anthropic,
  openaiTtlMinutes: DEFAULT_TTL_MINUTES.openai,
  googleTtlMinutes: DEFAULT_TTL_MINUTES.google,
  googleWritePricingMode: "implicit_1x",
};

export const forklySettings = defineSettings({
  id: "forkly-settings",
  scope: "host",
  version: 1,
  schema: forklySettingsSchema,
});

export interface ProviderCacheProfile {
  family: CacheProviderFamily;
  label: string;
  ttlMs: number;
  writeMultiplier: number;
  readMultiplier: number;
}

export interface ProviderInferenceInput {
  provider: string | null | undefined;
  sessionProvider?: string | null;
  sessionApi?: string | null;
  model?: string | null;
}

export interface CacheStateEvaluation {
  state: CacheState;
  family: CacheProviderFamily | null;
  profile: ProviderCacheProfile | null;
  lastActivityTimestampMs: number | null;
  elapsedMs: number | null;
  remainingMs: number;
  expiresAtMs: number | null;
}

export interface BreakEvenInput {
  keptTokens: number;
  droppedTokens: number;
  writeMultiplier: number;
  readMultiplier: number;
}

export interface WarmCacheAdvisoryInput {
  enabled?: boolean;
  provider: string | null | undefined;
  sessionProvider?: string | null;
  sessionApi?: string | null;
  model?: string | null;
  lastActivityTimestampMs: number | null | undefined;
  nowMs?: number;
  operation: SliceOperationKind;
  keptTokens?: number;
  droppedTokens?: number;
  lastCacheBustSliceTimestampMs?: number | null;
  settings?: Partial<ForklySettingsValues> | null;
  profileOverride?: Partial<Pick<ProviderCacheProfile, "ttlMs" | "writeMultiplier" | "readMultiplier">> | null;
}

export interface WarmCacheAdvisory {
  /** Strictly true ONLY when cache state is `"warm"` (`remainingMs > 0`). */
  active: boolean;
  cacheState: CacheState;
  family: CacheProviderFamily | null;
  remainingMs: number;
  remainingLabel: string | null;
  expiresAtMs: number | null;
  cachePreserved: boolean;
  breakEvenTurns: number | null;
  breakEvenRounded: number | null;
  tier: BreakEvenTier | null;
  tone: AdvisoryTone | null;
  headline: string | null;
  epochThrashingWarning: string | null;
}

export interface CacheAwarenessSnapshot {
  enabled: boolean;
  family: CacheProviderFamily | null;
  providerLabel: string | null;
  activeProvider?: string | null;
  activeModel?: string | null;
  activeConfiguredModel?: string | null;
  activeSessionProvider?: string | null;
  configuredModel?: string | null;
  activeAccountId?: string | null;
  configuredAccountId?: string | null;
  turnInProgress?: boolean;
  ttlMs: number;
  writeMultiplier: number;
  readMultiplier: number;
  lastActivityTimestampMs: number | null;
  lastCacheBustSliceTimestampMs: number | null;
  sliceOperation: SliceOperationKind | null;
  keptTokens: number;
  droppedTokens: number;
}

const LOCAL_OR_UNCACHED_PROVIDER_RE =
  /(?:^|[-_/.:])(ollama|lm[-_]?studio|llama\.?cpp|llamafile|vllm|sglang|mlx|jan|kobold|local|localhost|127\.0\.0\.1|0\.0\.0\.0|freellmapi|custom|mock|huggingface|together|groq|cerebras|fireworks|perplexity|deepseek|mistral|xai|cohere)(?:$|[-_/.:])/i;

const ANTHROPIC_PROVIDER_RE = /(?:^|[-_/.:])(anthropic|claude|claude-code)(?:$|[-_/.:])/i;
const OPENAI_PROVIDER_RE = /(?:^|[-_/.:])(openai|openai-codex|codex|chatgpt)(?:$|[-_/.:])/i;
const GOOGLE_PROVIDER_RE = /(?:^|[-_/.:])(google|gemini|vertex|antigravity|antigravitly)(?:$|[-_/.:])/i;

const ANTHROPIC_MODEL_RE = /(?:^|\/)claude(?:[-_.\s]|$)/i;
const OPENAI_MODEL_RE = /(?:^|\/)(?:gpt-[3456]|gpt-?4o|o[134](?:[-_.]|$)|codex(?:[-_.]|$)|chatgpt)/i;
const GOOGLE_MODEL_RE = /(?:^|\/)gemini(?:[-_.\s]|$)/i;

function normalizeToken(raw: string | null | undefined): string {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function splitModelPrefix(raw: string | null | undefined): { prefix: string; bare: string } {
  const norm = normalizeToken(raw);
  if (!norm) return { prefix: "", bare: "" };
  const slash = norm.indexOf("/");
  if (slash <= 0) return { prefix: "", bare: norm };
  return {
    prefix: norm.slice(0, slash).trim(),
    bare: norm.slice(slash + 1).trim(),
  };
}

/**
 * Normalizes a provider model identifier for cross-source cache compatibility checks by stripping
 * effort/thinking tags (`-low`, `-medium`, `-high`, `-xhigh`, `(High)`), context tags (`[1m]`),
 * and 8-digit release date suffixes (`-20250929`).
 */
export function normalizeModelKey(raw: string | null | undefined): string {
  const { bare } = splitModelPrefix(raw);
  if (!bare) return "";
  return bare
    .replace(/\s*\([^()]+\)\s*$/g, "")
    .replace(/\[[^\]]+\]$/g, "")
    .replace(/-(?:20\d{6})$/g, "")
    .replace(/-(?:minimal|low|medium|high|xhigh|max|default)$/g, "")
    .replace(/\s+/g, "-")
    .trim();
}

function isClaudeFamilyAliasMatch(alias: string, full: string): boolean {
  if (alias === "opus" && full.startsWith("claude-opus")) return true;
  if (alias === "sonnet" && full.startsWith("claude-sonnet")) return true;
  if (alias === "haiku" && full.startsWith("claude-haiku")) return true;
  if (alias === "opusplan" && (full.startsWith("claude-opus") || full.startsWith("claude-sonnet"))) {
    return true;
  }
  return false;
}

function bareModelsMatch(aRaw: string | null | undefined, bRaw: string | null | undefined): boolean {
  const a = normalizeModelKey(aRaw);
  const b = normalizeModelKey(bRaw);
  if (!a || !b) return true;
  if (a === "default" || b === "default") return true;
  if (a === b) return true;
  if (isClaudeFamilyAliasMatch(a, b) || isClaudeFamilyAliasMatch(b, a)) return true;
  return false;
}

/**
 * Returns `true` when the target composer selection (`selectedProvider` / `selectedModel`)
 * can still hit the prompt cache warmed by the active session's last completed turn.
 * Any harness change or incompatible model change invalidates cache reuse.
 */
export function isTargetCacheCompatible(params: {
  activeProvider: string | null | undefined;
  activeModel?: string | null;
  activeConfiguredModel?: string | null;
  activeSessionProvider?: string | null;
  activeAccountId?: string | null;
  selectedProvider?: string | null;
  selectedModel?: string | null;
  selectedAccountId?: string | null;
}): boolean {
  const activeProv = normalizeToken(params.activeProvider);
  const selectedProv = normalizeToken(params.selectedProvider);

  // Any harness switch (e.g. claude -> codex, antigravity -> pi) starts a fresh cold session.
  if (activeProv && selectedProv && activeProv !== selectedProv) {
    return false;
  }

  // Switching Google accounts on Antigravity or Gemini invalidates the prior account's prompt cache.
  const activeAcc = normalizeToken(params.activeAccountId);
  const selectedAcc = normalizeToken(params.selectedAccountId);
  if (activeAcc && selectedAcc && activeAcc !== selectedAcc) {
    return false;
  }

  const selModelRaw = normalizeToken(params.selectedModel);
  if (!selModelRaw || selModelRaw === "default") {
    return true;
  }

  const selSplit = splitModelPrefix(selModelRaw);
  const activeSessProv = normalizeToken(params.activeSessionProvider);

  // For multi-provider harnesses (Pi/OpenCode), changing the `provider/` prefix changes the backend.
  if (selSplit.prefix && activeSessProv && selSplit.prefix !== activeSessProv) {
    return false;
  }

  const candidates = [params.activeConfiguredModel, params.activeModel].filter(
    (m): m is string => typeof m === "string" && m.trim().length > 0,
  );
  if (candidates.length === 0) return true;

  for (const candidate of candidates) {
    const candSplit = splitModelPrefix(candidate);
    if (selSplit.prefix && candSplit.prefix && selSplit.prefix !== candSplit.prefix) {
      continue;
    }
    if (bareModelsMatch(selModelRaw, candidate)) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the prompt-caching vendor family from Paseo's harness provider and optional
 * session-level provider/API/model metadata (e.g. Pi or OpenCode multi-provider sessions).
 * Returns `null` (`"unavailable"`) for local, custom, or non-cached endpoints.
 */
export function resolveProviderCacheFamily(
  input: ProviderInferenceInput,
): CacheProviderFamily | null {
  const provider = normalizeToken(input.provider);
  const sessionProvider = normalizeToken(input.sessionProvider);
  const sessionApi = normalizeToken(input.sessionApi);
  const model = normalizeToken(input.model);
  const { prefix: modelPrefix } = splitModelPrefix(model);

  if (!provider) return null;
  if (LOCAL_OR_UNCACHED_PROVIDER_RE.test(provider)) return null;

  if (provider === "claude" || provider === "claude-code") return "anthropic";
  if (provider === "codex") return "openai";
  if (provider === "antigravity" || provider === "antigravitly" || provider === "gemini") {
    return "google";
  }

  if (provider === "pi" || provider === "opencode") {
    // Reject explicitly local/custom/non-cached backends even if a model ID looks vendor-like
    // (including `FreeLLMAPI/gemini-...` or `ollama/claude-...` when sessionProvider is omitted).
    if (
      (sessionProvider && LOCAL_OR_UNCACHED_PROVIDER_RE.test(sessionProvider)) ||
      (modelPrefix && LOCAL_OR_UNCACHED_PROVIDER_RE.test(modelPrefix))
    ) {
      return null;
    }

    const effectiveSubProvider = sessionProvider || modelPrefix;
    if (effectiveSubProvider) {
      if (ANTHROPIC_PROVIDER_RE.test(effectiveSubProvider)) return "anthropic";
      if (OPENAI_PROVIDER_RE.test(effectiveSubProvider)) return "openai";
      if (GOOGLE_PROVIDER_RE.test(effectiveSubProvider)) return "google";
    }

    // Only match vendor-specific wire APIs; generic `openai-completions` is shared by local servers.
    if (sessionApi) {
      if (sessionApi.includes("anthropic")) return "anthropic";
      if (sessionApi.includes("openai-responses") || sessionApi.includes("openai-codex")) {
        return "openai";
      }
      if (sessionApi.includes("google") || sessionApi.includes("gemini")) return "google";
    }

    // Infer from model ID when sessionProvider is omitted or a multi-vendor cloud router.
    if (model) {
      if (ANTHROPIC_MODEL_RE.test(model)) return "anthropic";
      if (OPENAI_MODEL_RE.test(model)) return "openai";
      if (GOOGLE_MODEL_RE.test(model)) return "google";
    }
    return null;
  }

  return null;
}

export function resolveProviderCacheProfile(
  input: ProviderInferenceInput,
  settings?: Partial<ForklySettingsValues> | null,
  override?: Partial<Pick<ProviderCacheProfile, "ttlMs" | "writeMultiplier" | "readMultiplier">> | null,
): ProviderCacheProfile | null {
  const family = resolveProviderCacheFamily(input);
  if (!family) return null;

  const modelLower = normalizeToken(input.model);

  let base: ProviderCacheProfile;
  if (family === "anthropic") {
    const ttlMin =
      typeof settings?.anthropicTtlMinutes === "number" &&
      Number.isFinite(settings.anthropicTtlMinutes) &&
      settings.anthropicTtlMinutes > 0
        ? settings.anthropicTtlMinutes
        : DEFAULT_TTL_MINUTES.anthropic;
    base = {
      family: "anthropic",
      label: "Anthropic",
      ttlMs: Math.round(ttlMin * 60_000),
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
    };
  } else if (family === "openai") {
    const ttlMin =
      typeof settings?.openaiTtlMinutes === "number" &&
      Number.isFinite(settings.openaiTtlMinutes) &&
      settings.openaiTtlMinutes > 0
        ? settings.openaiTtlMinutes
        : DEFAULT_TTL_MINUTES.openai;
    const explicit = OPENAI_EXPLICIT_CACHE_MODEL_RE.test(modelLower);
    base = {
      family: "openai",
      label: "OpenAI",
      ttlMs: Math.round((explicit ? Math.max(ttlMin, 30) : ttlMin) * 60_000),
      writeMultiplier: explicit ? 1.25 : 1.0,
      readMultiplier: 0.1,
    };
  } else {
    const ttlMin =
      typeof settings?.googleTtlMinutes === "number" &&
      Number.isFinite(settings.googleTtlMinutes) &&
      settings.googleTtlMinutes > 0
        ? settings.googleTtlMinutes
        : DEFAULT_TTL_MINUTES.google;
    const gemini4 = GEMINI_4_MODEL_RE.test(modelLower);
    const writeMult =
      settings?.googleWritePricingMode === "write_1_25x" ||
      (gemini4 && Date.now() >= GEMINI_4_WRITE_SURCHARGE_FROM_MS)
        ? 1.25
        : 1.0;
    base = {
      family: "google",
      label: "Google",
      ttlMs: Math.round(ttlMin * 60_000),
      writeMultiplier: writeMult,
      // Gemini 4 implicit reads bill 0.05x; Gemini 3 / 2.5 bill 0.1x.
      readMultiplier: gemini4 || !modelLower ? 0.05 : 0.1,
    };
  }

  return {
    ...base,
    ...(typeof override?.ttlMs === "number" && Number.isFinite(override.ttlMs) && override.ttlMs > 0
      ? { ttlMs: Math.round(override.ttlMs) }
      : {}),
    ...(typeof override?.writeMultiplier === "number" &&
    Number.isFinite(override.writeMultiplier) &&
    override.writeMultiplier >= 0
      ? { writeMultiplier: override.writeMultiplier }
      : {}),
    ...(typeof override?.readMultiplier === "number" &&
    Number.isFinite(override.readMultiplier) &&
    override.readMultiplier > 0
      ? { readMultiplier: override.readMultiplier }
      : {}),
  };
}

/**
 * Pure gatekeeper determining whether the provider prompt cache is currently `"warm"`, `"cold"`,
 * or `"unavailable"`. Any warm-cache UI, break-even math, or guard MUST abort when `state !== "warm"`.
 */
export function evaluateCacheState(params: {
  enabled?: boolean;
  provider: string | null | undefined;
  sessionProvider?: string | null;
  sessionApi?: string | null;
  model?: string | null;
  lastActivityTimestampMs: number | null | undefined;
  nowMs?: number;
  settings?: Partial<ForklySettingsValues> | null;
  profileOverride?: Partial<Pick<ProviderCacheProfile, "ttlMs" | "writeMultiplier" | "readMultiplier">> | null;
}): CacheStateEvaluation {
  const isEnabled =
    params.enabled ?? params.settings?.warmCacheAwarenessEnabled ?? true;
  if (!isEnabled) {
    return {
      state: "unavailable",
      family: null,
      profile: null,
      lastActivityTimestampMs: null,
      elapsedMs: null,
      remainingMs: 0,
      expiresAtMs: null,
    };
  }

  const profile = resolveProviderCacheProfile(
    {
      provider: params.provider,
      sessionProvider: params.sessionProvider,
      sessionApi: params.sessionApi,
      model: params.model,
    },
    params.settings,
    params.profileOverride,
  );

  if (!profile) {
    return {
      state: "unavailable",
      family: null,
      profile: null,
      lastActivityTimestampMs: null,
      elapsedMs: null,
      remainingMs: 0,
      expiresAtMs: null,
    };
  }

  const lastTs = params.lastActivityTimestampMs;
  if (typeof lastTs !== "number" || !Number.isFinite(lastTs) || lastTs <= 0) {
    return {
      state: "cold",
      family: profile.family,
      profile,
      lastActivityTimestampMs: null,
      elapsedMs: null,
      remainingMs: 0,
      expiresAtMs: null,
    };
  }

  const nowMs =
    typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const elapsedMs = Math.max(0, nowMs - lastTs);
  const remainingMs = profile.ttlMs - elapsedMs;
  const expiresAtMs = lastTs + profile.ttlMs;

  if (remainingMs <= 0) {
    return {
      state: "cold",
      family: profile.family,
      profile,
      lastActivityTimestampMs: lastTs,
      elapsedMs,
      remainingMs: 0,
      expiresAtMs,
    };
  }

  return {
    state: "warm",
    family: profile.family,
    profile,
    lastActivityTimestampMs: lastTs,
    elapsedMs,
    remainingMs,
    expiresAtMs,
  };
}

/**
 * Computes how many subsequent turns a cache-busting cut needs to break even:
 * `breakEvenTurns = ((W_mult - R_mult) / R_mult) * (K / D)`
 */
export function computeBreakEvenTurns(input: BreakEvenInput): number {
  const { keptTokens, droppedTokens, writeMultiplier, readMultiplier } = input;
  if (
    !Number.isFinite(keptTokens) ||
    !Number.isFinite(droppedTokens) ||
    !Number.isFinite(writeMultiplier) ||
    !Number.isFinite(readMultiplier)
  ) {
    return Number.POSITIVE_INFINITY;
  }
  if (keptTokens <= 0) return 0;
  if (droppedTokens <= 0) return Number.POSITIVE_INFINITY;
  if (readMultiplier <= 0 || writeMultiplier <= readMultiplier) return 0;
  return ((writeMultiplier - readMultiplier) / readMultiplier) * (keptTokens / droppedTokens);
}

export function formatCacheCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0s";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

/**
 * Compact tabular countdown for the composer toolbar pill next to the context window ring
 * (e.g. `4:32`, `0:45`, `29:10`, or `5h 42m` for multi-hour extended TTLs).
 */
export function formatCompactCacheCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return "0:00";
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${String(minutes).padStart(2, "0")}m` : `${hours}h`;
  }
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * Returns `true` when cloning a session onto a brand-new native session ID (during Fork or Rewind)
 * invalidates the provider's conversation KV cache:
 * - `antigravity`: embeds `Conversation ID: <cascade_id>` and `Artifact Directory Path` inside
 *   `<user_information>` in the system prompt, busting cached conversation turns on new IDs.
 * - `codex`: sends `session_id` as OpenAI Responses `prompt_cache_key` for shard routing.
 * Claude Code, Pi, and OpenCode cache strictly by prefix content (`0..N` byte-identical).
 */
export function doesSessionIdChangeInvalidateCache(provider: string | null | undefined): boolean {
  const norm = normalizeToken(provider);
  return norm === "antigravity" || norm === "codex";
}

export function isTailForkCachePreserving(operation: SliceOperationKind): boolean {
  return operation === "tail_fork";
}

function buildColdOrUnavailableAdvisory(
  state: Exclude<CacheState, "warm">,
  family: CacheProviderFamily | null,
  operation: SliceOperationKind,
): WarmCacheAdvisory {
  return {
    active: false,
    cacheState: state,
    family,
    remainingMs: 0,
    remainingLabel: null,
    expiresAtMs: null,
    cachePreserved: isTailForkCachePreserving(operation),
    breakEvenTurns: null,
    breakEvenRounded: null,
    tier: null,
    tone: null,
    headline: null,
    epochThrashingWarning: null,
  };
}

function evaluateWarmAdvisoryFromProfile(params: {
  profile: ProviderCacheProfile;
  remainingMs: number;
  expiresAtMs: number;
  nowMs: number;
  operation: SliceOperationKind;
  keptTokens: number;
  droppedTokens: number;
  lastCacheBustSliceTimestampMs: number | null;
}): WarmCacheAdvisory {
  const {
    profile,
    remainingMs,
    expiresAtMs,
    nowMs,
    operation,
    keptTokens,
    droppedTokens,
    lastCacheBustSliceTimestampMs,
  } = params;

  const remainingLabel = formatCacheCountdown(remainingMs);
  const cachePreserved = isTailForkCachePreserving(operation);

  if (cachePreserved) {
    return {
      active: true,
      cacheState: "warm",
      family: profile.family,
      remainingMs,
      remainingLabel,
      expiresAtMs,
      cachePreserved: true,
      breakEvenTurns: null,
      breakEvenRounded: null,
      tier: "preserved",
      tone: "good",
      headline: `Cache warm (${remainingLabel}) · Prefix preserved`,
      epochThrashingWarning: null,
    };
  }

  const breakEvenTurns = computeBreakEvenTurns({
    keptTokens,
    droppedTokens,
    writeMultiplier: profile.writeMultiplier,
    readMultiplier: profile.readMultiplier,
  });
  const breakEvenRounded = Number.isFinite(breakEvenTurns)
    ? Math.max(1, Math.round(breakEvenTurns))
    : null;

  let tier: BreakEvenTier;
  let tone: AdvisoryTone;
  let headline: string;

  if (operation === "restore_full") {
    tier = "low_roi";
    tone = "warning";
    headline = `Warm cache (${remainingLabel} left) · Restoring full context resets cache — wait ${remainingLabel} for free restore`;
  } else if (breakEvenTurns <= 3) {
    tier = "high_roi";
    tone = "good";
    const turns = breakEvenRounded ?? 1;
    headline = `Warm cache (${remainingLabel} left) · Deep cut: breaks even in ~${turns} turn${turns === 1 ? "" : "s"}`;
  } else if (breakEvenTurns <= 10) {
    tier = "moderate";
    tone = "info";
    const turns = breakEvenRounded ?? Math.round(breakEvenTurns);
    headline = `Warm cache (${remainingLabel} left) · Breaks even in ~${turns} turns`;
  } else {
    tier = "low_roi";
    tone = "warning";
    headline =
      breakEvenRounded !== null
        ? `Warm cache (${remainingLabel} left) · Needs ~${breakEvenRounded} turns to break even — cut deeper or wait ${remainingLabel} for free slice`
        : `Warm cache (${remainingLabel} left) · Minimal cut — cut deeper or wait ${remainingLabel} for free slice`;
  }

  const slicedInSameWarmWindow =
    typeof lastCacheBustSliceTimestampMs === "number" &&
    Number.isFinite(lastCacheBustSliceTimestampMs) &&
    lastCacheBustSliceTimestampMs > 0 &&
    nowMs >= lastCacheBustSliceTimestampMs &&
    nowMs - lastCacheBustSliceTimestampMs < profile.ttlMs;

  return {
    active: true,
    cacheState: "warm",
    family: profile.family,
    remainingMs,
    remainingLabel,
    expiresAtMs,
    cachePreserved: false,
    breakEvenTurns,
    breakEvenRounded,
    tier,
    tone,
    headline,
    epochThrashingWarning: slicedInSameWarmWindow
      ? "Already sliced during this warm window — batching cuts preserves cache hits"
      : null,
  };
}

/**
 * Evaluates full warm-cache guidance for a fork or context slice.
 * Strictly returns an inert advisory (`active: false`, all hints/warnings `null`)
 * whenever the cache is cold, expired, disabled, or from an uncached/local provider.
 */
export function evaluateWarmCacheAdvisory(input: WarmCacheAdvisoryInput): WarmCacheAdvisory {
  const nowMs =
    typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
  const state = evaluateCacheState({
    enabled: input.enabled,
    provider: input.provider,
    sessionProvider: input.sessionProvider,
    sessionApi: input.sessionApi,
    model: input.model,
    lastActivityTimestampMs: input.lastActivityTimestampMs,
    nowMs,
    settings: input.settings,
    profileOverride: input.profileOverride,
  });

  if (state.state !== "warm" || !state.profile || state.expiresAtMs === null) {
    return buildColdOrUnavailableAdvisory(
      state.state === "unavailable" ? "unavailable" : "cold",
      state.family,
      input.operation,
    );
  }

  return evaluateWarmAdvisoryFromProfile({
    profile: state.profile,
    remainingMs: state.remainingMs,
    expiresAtMs: state.expiresAtMs,
    nowMs,
    operation: input.operation,
    keptTokens: Math.max(0, input.keptTokens ?? 0),
    droppedTokens: Math.max(0, input.droppedTokens ?? 0),
    lastCacheBustSliceTimestampMs: input.lastCacheBustSliceTimestampMs ?? null,
  });
}

/**
 * Evaluates a server-produced `CacheAwarenessSnapshot` at client clock `nowMs` without polling
 * the daemon, enabling live 1-second countdowns that auto-clear cleanly at `0:00`.
 */
export function evaluateWarmCacheSnapshot(
  snapshot: CacheAwarenessSnapshot | null | undefined,
  options: {
    nowMs?: number;
    operationOverride?: SliceOperationKind;
    selectedProvider?: string | null;
    selectedModel?: string | null;
    selectedAccountId?: string | null;
  } = {},
): WarmCacheAdvisory {
  const operation = options.operationOverride ?? snapshot?.sliceOperation ?? "tail_fork";
  if (!snapshot || !snapshot.enabled || !snapshot.family || snapshot.ttlMs <= 0) {
    return buildColdOrUnavailableAdvisory("unavailable", snapshot?.family ?? null, operation);
  }
  if (snapshot.turnInProgress) {
    return buildColdOrUnavailableAdvisory("cold", snapshot.family, operation);
  }

  // If the user staged a harness, model, or account change in the composer
  // (or via setAgentModel before sending), the target has no warm cache from previous turns.
  const effectiveSelectedModel =
    options.selectedModel !== undefined ? options.selectedModel : snapshot.configuredModel;
  const effectiveSelectedAccountId =
    options.selectedAccountId !== undefined ? options.selectedAccountId : snapshot.configuredAccountId;
  if (
    !isTargetCacheCompatible({
      activeProvider: snapshot.activeProvider,
      activeModel: snapshot.activeModel,
      activeConfiguredModel: snapshot.activeConfiguredModel,
      activeSessionProvider: snapshot.activeSessionProvider,
      activeAccountId: snapshot.activeAccountId,
      selectedProvider: options.selectedProvider,
      selectedModel: effectiveSelectedModel,
      selectedAccountId: effectiveSelectedAccountId,
    })
  ) {
    const targetProvider = options.selectedProvider || snapshot.activeProvider;
    const targetFamily = resolveProviderCacheFamily({
      provider: targetProvider,
      model: effectiveSelectedModel,
    });
    return buildColdOrUnavailableAdvisory(
      targetFamily ? "cold" : "unavailable",
      targetFamily,
      operation,
    );
  }

  const lastTs = snapshot.lastActivityTimestampMs;
  if (typeof lastTs !== "number" || !Number.isFinite(lastTs) || lastTs <= 0) {
    return buildColdOrUnavailableAdvisory("cold", snapshot.family, operation);
  }

  const nowMs =
    typeof options.nowMs === "number" && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const elapsedMs = Math.max(0, nowMs - lastTs);
  const remainingMs = snapshot.ttlMs - elapsedMs;
  if (remainingMs <= 0) {
    return buildColdOrUnavailableAdvisory("cold", snapshot.family, operation);
  }

  const profile: ProviderCacheProfile = {
    family: snapshot.family,
    label: snapshot.providerLabel ?? snapshot.family,
    ttlMs: snapshot.ttlMs,
    writeMultiplier: snapshot.writeMultiplier,
    readMultiplier: snapshot.readMultiplier,
  };

  return evaluateWarmAdvisoryFromProfile({
    profile,
    remainingMs,
    expiresAtMs: lastTs + snapshot.ttlMs,
    nowMs,
    operation,
    keptTokens: snapshot.keptTokens,
    droppedTokens: snapshot.droppedTokens,
    lastCacheBustSliceTimestampMs: snapshot.lastCacheBustSliceTimestampMs,
  });
}

export interface ComposerTurnFinishedContext {
  finishedAtMs: number;
  turnStartedAtMs?: number | null;
  provider?: string | null;
  model?: string | null;
  accountId?: string | null;
}

/**
 * Resolves the effective `CacheAwarenessSnapshot` for the composer countdown pill:
 * - While a turn is actively running (`frozen: true`), resets and freezes the countdown at full
 *   TTL for the active running provider/model (even before the server snapshot arrives or after a
 *   tab switch/reload), returning `null` for uncached/local providers or when disabled.
 * - Immediately after a turn finishes (`lastFinished`), starts ticking from `finishedAtMs` so the
 *   frozen timer seamlessly resumes counting down before the post-turn server snapshot flushes.
 * - When idle with an up-to-date server snapshot, returns it unchanged with client settings applied.
 */
export function resolveComposerCacheSnapshot(params: {
  snapshot: CacheAwarenessSnapshot | null | undefined;
  settings?: Partial<ForklySettingsValues> | null;
  frozen?: boolean;
  nowMs: number;
  lastFinished?: ComposerTurnFinishedContext | null;
  fallbackProvider?: string | null;
  fallbackModel?: string | null;
  selectedProvider?: string | null;
  selectedModel?: string | null;
  selectedAccountId?: string | null;
  activeAccountIdOverride?: string | null;
}): CacheAwarenessSnapshot | null {
  const {
    snapshot,
    settings,
    frozen = false,
    nowMs,
    lastFinished = null,
    fallbackProvider = null,
    fallbackModel = null,
    selectedProvider = null,
    selectedModel = null,
    selectedAccountId = null,
    activeAccountIdOverride = null,
  } = params;

  if (settings?.warmCacheAwarenessEnabled === false) {
    return null;
  }

  const buildSyntheticSnapshot = (opts: {
    provider: string | null;
    model: string | null;
    accountId: string | null;
    timestampMs: number;
  }): CacheAwarenessSnapshot | null => {
    const effectiveProvider = opts.provider || snapshot?.activeProvider || null;
    const isSameProvider =
      !opts.provider ||
      !snapshot?.activeProvider ||
      normalizeToken(opts.provider) === normalizeToken(snapshot.activeProvider);
    const effectiveSessionProvider = isSameProvider
      ? (snapshot?.activeSessionProvider ?? null)
      : null;
    const effectiveModel =
      opts.model ||
      (isSameProvider
        ? (snapshot?.configuredModel ?? snapshot?.activeConfiguredModel ?? snapshot?.activeModel ?? null)
        : null);

    let profile = resolveProviderCacheProfile(
      {
        provider: effectiveProvider,
        sessionProvider: effectiveSessionProvider,
        model: effectiveModel,
      },
      settings,
    );

    if (!profile) {
      const modelPrefix = splitModelPrefix(effectiveModel).prefix;
      const explicitlyUncached =
        Boolean(effectiveProvider && LOCAL_OR_UNCACHED_PROVIDER_RE.test(effectiveProvider)) ||
        Boolean(modelPrefix && LOCAL_OR_UNCACHED_PROVIDER_RE.test(modelPrefix));
      if (
        !explicitlyUncached &&
        isSameProvider &&
        snapshot?.enabled &&
        snapshot.family &&
        snapshot.ttlMs > 0
      ) {
        const ttlMin =
          snapshot.family === "anthropic"
            ? (settings?.anthropicTtlMinutes ?? DEFAULT_TTL_MINUTES.anthropic)
            : snapshot.family === "openai"
              ? (settings?.openaiTtlMinutes ?? DEFAULT_TTL_MINUTES.openai)
              : (settings?.googleTtlMinutes ?? DEFAULT_TTL_MINUTES.google);
        const explicitOpenAi =
          snapshot.family === "openai" &&
          OPENAI_EXPLICIT_CACHE_MODEL_RE.test(normalizeToken(effectiveModel));
        profile = {
          family: snapshot.family,
          label: snapshot.providerLabel ?? snapshot.family,
          ttlMs: Math.round((explicitOpenAi ? Math.max(ttlMin, 30) : ttlMin) * 60_000),
          writeMultiplier:
            snapshot.family === "google"
              ? settings?.googleWritePricingMode === "write_1_25x"
                ? 1.25
                : snapshot.writeMultiplier
              : snapshot.writeMultiplier,
          readMultiplier: snapshot.readMultiplier,
        };
      }
    }

    if (!profile) return null;

    return {
      enabled: true,
      family: profile.family,
      providerLabel: profile.label,
      activeProvider: effectiveProvider,
      activeModel: effectiveModel,
      activeConfiguredModel: effectiveModel,
      activeSessionProvider: effectiveSessionProvider,
      configuredModel: effectiveModel,
      activeAccountId: opts.accountId,
      configuredAccountId: opts.accountId,
      turnInProgress: false,
      ttlMs: profile.ttlMs,
      writeMultiplier: profile.writeMultiplier,
      readMultiplier: profile.readMultiplier,
      lastActivityTimestampMs: opts.timestampMs,
      lastCacheBustSliceTimestampMs: snapshot?.lastCacheBustSliceTimestampMs ?? null,
      sliceOperation: "tail_fork",
      keptTokens: snapshot?.keptTokens ?? 0,
      droppedTokens: snapshot?.droppedTokens ?? 0,
    };
  };

  if (frozen) {
    return buildSyntheticSnapshot({
      provider: selectedProvider || fallbackProvider || snapshot?.activeProvider || null,
      model: selectedModel || fallbackModel || null,
      accountId:
        selectedAccountId ??
        snapshot?.configuredAccountId ??
        activeAccountIdOverride ??
        snapshot?.activeAccountId ??
        null,
      timestampMs: nowMs,
    });
  }

  if (lastFinished && Number.isFinite(lastFinished.finishedAtMs) && lastFinished.finishedAtMs > 0) {
    const freshThreshold = (lastFinished.turnStartedAtMs ?? lastFinished.finishedAtMs) - 1500;
    const hasFreshServerSnapshot = Boolean(
      snapshot &&
        !snapshot.turnInProgress &&
        typeof snapshot.lastActivityTimestampMs === "number" &&
        snapshot.lastActivityTimestampMs >= freshThreshold,
    );
    if (!hasFreshServerSnapshot) {
      return buildSyntheticSnapshot({
        provider: lastFinished.provider ?? fallbackProvider ?? snapshot?.activeProvider ?? null,
        model: lastFinished.model ?? fallbackModel ?? null,
        accountId:
          lastFinished.accountId ??
          activeAccountIdOverride ??
          snapshot?.activeAccountId ??
          null,
        timestampMs: lastFinished.finishedAtMs,
      });
    }
  }

  if (!snapshot) return null;
  if (!snapshot.enabled || !snapshot.family) return snapshot;

  const modelForProfile =
    snapshot.activeConfiguredModel ??
    snapshot.activeModel ??
    snapshot.configuredModel ??
    fallbackModel ??
    null;
  const resolved = snapshot.activeProvider
    ? resolveProviderCacheProfile(
        {
          provider: snapshot.activeProvider,
          sessionProvider: snapshot.activeSessionProvider ?? null,
          model: modelForProfile,
        },
        settings,
      )
    : null;

  const ttlMs =
    resolved?.ttlMs ??
    (snapshot.family === "anthropic"
      ? (settings?.anthropicTtlMinutes ?? DEFAULT_TTL_MINUTES.anthropic) * 60_000
      : snapshot.family === "openai"
        ? (settings?.openaiTtlMinutes ?? DEFAULT_TTL_MINUTES.openai) * 60_000
        : (settings?.googleTtlMinutes ?? DEFAULT_TTL_MINUTES.google) * 60_000);
  const writeMultiplier =
    resolved?.writeMultiplier ??
    (snapshot.family === "google"
      ? settings?.googleWritePricingMode === "write_1_25x"
        ? 1.25
        : 1.0
      : snapshot.writeMultiplier);
  const readMultiplier = resolved?.readMultiplier ?? snapshot.readMultiplier;

  return {
    ...snapshot,
    enabled: true,
    ttlMs,
    writeMultiplier,
    readMultiplier,
    ...(activeAccountIdOverride && snapshot.activeAccountId !== activeAccountIdOverride
      ? { activeAccountId: activeAccountIdOverride }
      : {}),
  };
}

export interface ToolBoundaryItem {
  toolCallIds?: readonly string[];
  toolResultIds?: readonly string[];
  isUserTurn?: boolean;
}

export interface AlignedSliceBounds {
  startIndex: number;
  endIndex: number;
  adjustedStart: boolean;
  adjustedEnd: boolean;
}

/**
 * Adjusts `[startIndex, endIndex)` so a fork or context slice never orphans an assistant
 * `tool_call` / `tool_use` from its matching `tool_result` (which breaks prompt caching and
 * upstream tool-protocol validation).
 */
export function alignToolCallBoundaries(
  items: readonly ToolBoundaryItem[],
  requestedStart: number,
  requestedEnd: number = items.length,
): AlignedSliceBounds {
  const len = items.length;
  let start = Math.max(0, Math.min(len, Math.floor(requestedStart)));
  let end = Math.max(start, Math.min(len, Math.floor(requestedEnd)));
  const origStart = start;
  const origEnd = end;

  // Map each toolCallId to its earliest index so leading tool_result entries can pull in their caller.
  const callIndexById = new Map<string, number>();
  for (let i = 0; i < len; i += 1) {
    for (const id of items[i]!.toolCallIds ?? []) {
      if (id && !callIndexById.has(id)) {
        callIndexById.set(id, i);
      }
    }
  }

  // 1. Clean leading boundary: never begin on a tool_result whose tool_call was cut off.
  let progress = true;
  while (progress && start < end) {
    progress = false;
    const headResults = items[start]!.toolResultIds ?? [];
    if (headResults.length === 0) break;

    let earliestCaller = start;
    let hasUnmatchedOrphan = false;
    for (const resId of headResults) {
      if (!resId) continue;
      const callerIdx = callIndexById.get(resId);
      if (callerIdx === undefined) {
        hasUnmatchedOrphan = true;
      } else if (callerIdx < earliestCaller) {
        earliestCaller = callerIdx;
      }
    }

    if (earliestCaller < start) {
      start = earliestCaller;
      progress = true;
    } else if (hasUnmatchedOrphan) {
      start += 1;
      progress = true;
    }
  }

  // 2. Clean trailing boundary: never end with assistant tool_call(s) missing matching tool_result(s).
  while (end > start) {
    const answeredIds = new Set<string>();
    for (let i = start; i < end; i += 1) {
      for (const resId of items[i]!.toolResultIds ?? []) {
        if (resId) answeredIds.add(resId);
      }
    }

    let earliestUnansweredCall = -1;
    for (let i = end - 1; i >= start; i -= 1) {
      const item = items[i]!;
      if (item.isUserTurn) break;
      const calls = item.toolCallIds ?? [];
      if (calls.some((id) => id && !answeredIds.has(id))) {
        earliestUnansweredCall = i;
      }
    }

    if (earliestUnansweredCall !== -1) {
      end = earliestUnansweredCall;
    } else {
      break;
    }
  }

  return {
    startIndex: start,
    endIndex: end,
    adjustedStart: start !== origStart,
    adjustedEnd: end !== origEnd,
  };
}

// ============================================================================
// Pure Active-Segment Cache Resolver (Fork / Rewind / Harness-Switch / Reset)
// ============================================================================

export interface InheritedWarmActivity {
  timestampMs: number;
  provider: string;
  sessionProvider: string | null;
  model: string | null;
  configuredModel: string | null;
  appliedAtSeq: number;
  providerSwitchCount: number;
}

export interface CacheTimelineEntryLike {
  seqStart?: number;
  seqEnd?: number;
  timestamp?: string | null;
  rejected?: boolean;
  item: {
    type: string;
    text?: string;
    messageId?: string;
    clientMessageId?: string;
  };
}

export interface CacheNativeTurnLike {
  userText?: string;
  endedAtMs?: number | null;
  hasOutput: boolean;
  configuredModel?: string | null;
  sessionProvider?: string | null;
  sessionApi?: string | null;
  lastStepContextTokens?: number | null;
  firstStepPromptTokens?: number | null;
  data: {
    model?: string | null;
  };
}

export interface CacheUsageLike {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  contextWindowUsedTokens?: number | null;
}

export interface CacheContextStateLike {
  selectedAnchor: { anchorKey: string } | null;
  appliedAnchorKey: string | null;
  appliedAtSeq: number;
  baseContextPrompt: string | null;
}

/**
 * Extracts only the canonical timeline entries belonging to the active harness segment
 * (strictly after the last `provider_switch`) and, if a Context Start reset has been applied,
 * strictly after `appliedAtSeq`.
 */
export function sliceActiveSegmentTimelineEntries<T extends CacheTimelineEntryLike>(
  entries: readonly T[],
  appliedAtSeq: number,
  hasAppliedReset: boolean,
): T[] {
  let startIdx = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]!.item.type === "provider_switch") {
      startIdx = i + 1;
      break;
    }
  }
  const postSwitch = startIdx > 0 ? entries.slice(startIdx) : [...entries];
  if (!hasAppliedReset || appliedAtSeq <= 0) return postSwitch;
  return postSwitch.filter((e) => (e.seqStart ?? e.seqEnd ?? 0) > appliedAtSeq);
}

export function countProviderSwitches(entries: readonly CacheTimelineEntryLike[]): number {
  let count = 0;
  for (const e of entries) {
    if (e.item.type === "provider_switch") count += 1;
  }
  return count;
}

function estimateEntriesCharsPure(entries: readonly CacheTimelineEntryLike[]): number {
  let chars = 0;
  for (const e of entries) {
    if (e.rejected) continue;
    if (e.item.type === "user_message" || e.item.type === "assistant_message") {
      chars += (e.item.text ?? "").length;
    } else if (e.item.type === "tool_call") {
      chars += 64;
    }
  }
  return chars;
}

function findLatestTurnPure<T extends CacheNativeTurnLike>(turns: readonly T[]): T | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.hasOutput || (typeof turn.endedAtMs === "number" && turn.endedAtMs > 0)) {
      return turn;
    }
  }
  return turns.length > 0 ? turns[turns.length - 1]! : null;
}

function countLogicalUserTurnsPure(entries: readonly CacheTimelineEntryLike[]): number {
  let count = 0;
  let lastDedupKey: string | null = null;
  for (const entry of entries) {
    if (entry.rejected) continue;
    if (entry.item.type !== "user_message") continue;
    const dedupKey =
      (typeof entry.item.clientMessageId === "string" && entry.item.clientMessageId) ||
      (typeof entry.item.messageId === "string" && entry.item.messageId) ||
      null;
    if (!(dedupKey && dedupKey === lastDedupKey)) {
      count += 1;
      lastDedupKey = dedupKey;
    }
  }
  return count;
}

function findTimelineFallbackActivityMsPure(entries: readonly CacheTimelineEntryLike[]): number | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.rejected) continue;
    if (entry.item.type !== "assistant_message" && entry.item.type !== "tool_call") continue;
    if (typeof entry.timestamp === "string" && entry.timestamp.trim()) {
      const ms = Date.parse(entry.timestamp);
      if (Number.isFinite(ms) && ms > 0) return Math.round(ms);
    }
  }
  return null;
}

function resolveMeasuredContextTokensPure(
  turns: readonly CacheNativeTurnLike[],
  lastUsage: CacheUsageLike | null | undefined,
): { fullUsedTokens: number | null; baseOverheadTokens: number } {
  let lastStepContext: number | null = null;
  let firstStepPrompt: number | null = null;
  let firstUserChars = 0;

  for (const t of turns) {
    if (
      firstStepPrompt === null &&
      typeof t.firstStepPromptTokens === "number" &&
      t.firstStepPromptTokens > 0
    ) {
      firstStepPrompt = t.firstStepPromptTokens;
      firstUserChars = t.userText?.length ?? 0;
    }
    if (typeof t.lastStepContextTokens === "number" && t.lastStepContextTokens > 0) {
      lastStepContext = t.lastStepContextTokens;
    }
  }

  const liveUsed =
    typeof lastUsage?.contextWindowUsedTokens === "number" &&
    Number.isFinite(lastUsage.contextWindowUsedTokens) &&
    lastUsage.contextWindowUsedTokens > 0
      ? Math.round(lastUsage.contextWindowUsedTokens)
      : null;

  const liveSum =
    (typeof lastUsage?.inputTokens === "number" ? lastUsage.inputTokens : 0) +
    (typeof lastUsage?.cachedInputTokens === "number" ? lastUsage.cachedInputTokens : 0) +
    (typeof lastUsage?.outputTokens === "number" ? lastUsage.outputTokens : 0);

  const fullUsedTokens =
    liveUsed ??
    (lastStepContext !== null ? Math.round(lastStepContext) : null) ??
    (liveSum > 0 ? Math.round(liveSum) : null);

  let baseOverheadTokens = 0;
  const overheadUpperBound =
    fullUsedTokens !== null && fullUsedTokens > 0 ? fullUsedTokens : 500_000;
  if (firstStepPrompt !== null) {
    const approx = firstStepPrompt - Math.ceil(firstUserChars / 3.5);
    if (approx >= 500) {
      baseOverheadTokens = Math.min(overheadUpperBound, Math.round(approx));
    }
  }
  if (baseOverheadTokens === 0 && fullUsedTokens !== null && fullUsedTokens > 0) {
    baseOverheadTokens = Math.min(overheadUpperBound, Math.max(1_500, Math.round(fullUsedTokens * 0.25)));
  }

  return { fullUsedTokens, baseOverheadTokens };
}

export function buildUnavailableCacheSnapshot(
  enabled: boolean,
  activeProvider: string | null = null,
): CacheAwarenessSnapshot {
  return {
    enabled,
    family: null,
    providerLabel: null,
    activeProvider,
    activeModel: null,
    activeConfiguredModel: null,
    activeSessionProvider: null,
    configuredModel: null,
    activeAccountId: null,
    configuredAccountId: null,
    turnInProgress: false,
    ttlMs: 0,
    writeMultiplier: 0,
    readMultiplier: 0,
    lastActivityTimestampMs: null,
    lastCacheBustSliceTimestampMs: null,
    sliceOperation: null,
    keptTokens: 0,
    droppedTokens: 0,
  };
}

export interface ResolveActiveCacheSnapshotInput {
  provider: string;
  explicitAgentModel?: string | null;
  runtimeModel?: string | null;
  activeAccountId?: string | null;
  configuredAccountId?: string | null;
  isRunning?: boolean;
  /** Timestamp when a Forkly fork/rewind created this agent (used for session-ID-keyed providers). */
  forkSetupCompletedAtMs?: number | null;
  lastUsage: CacheUsageLike | null | undefined;
  liveTurns: readonly CacheNativeTurnLike[];
  mergedTurns: readonly CacheNativeTurnLike[];
  entries: readonly CacheTimelineEntryLike[];
  ctxRecord?: CacheContextStateLike | null;
  /** Resolved 0-based start index of `ctxRecord.selectedAnchor` inside `entries`, if any. */
  anchorStartIndex?: number | null;
  inheritedWarm?: InheritedWarmActivity | null;
  lastCacheBustSliceTimestampMs: number | null;
  settings?: ForklySettingsValues;
}

/**
 * Pure active-segment cache snapshot resolver. Enforces strict isolation across:
 * - Completed harness switches (`provider_switch` boundaries),
 * - Context Start session resets & synthetic fallback forks (`appliedAtSeq`),
 * - Pi/OpenCode native in-place rewinds (reconciling canonical timeline turn count vs EOF),
 * - Tail-fork / rewind warm-prefix inheritance within the same segment & compatible model,
 * - Same-harness model changes (`explicitAgentModel` vs last completed turn model).
 */
export function resolveActiveCacheAwarenessSnapshot(
  input: ResolveActiveCacheSnapshotInput,
): { snapshot: CacheAwarenessSnapshot; supersededInheritedWarm: boolean } {
  const {
    provider,
    explicitAgentModel = null,
    runtimeModel = null,
    activeAccountId = null,
    configuredAccountId = null,
    isRunning = false,
    forkSetupCompletedAtMs = null,
    lastUsage,
    liveTurns,
    mergedTurns,
    entries,
    ctxRecord = null,
    anchorStartIndex = null,
    inheritedWarm = null,
    lastCacheBustSliceTimestampMs,
    settings = DEFAULT_FORKLY_SETTINGS,
  } = input;

  if (!settings.warmCacheAwarenessEnabled) {
    return {
      snapshot: buildUnavailableCacheSnapshot(false, provider || null),
      supersededInheritedWarm: false,
    };
  }

  const appliedAtSeq = ctxRecord?.appliedAtSeq ?? 0;
  const hasAppliedReset = Boolean(ctxRecord?.baseContextPrompt && appliedAtSeq > 0);
  const providerSwitchCount = countProviderSwitches(entries);
  const activeEntries = sliceActiveSegmentTimelineEntries(entries, appliedAtSeq, hasAppliedReset);
  const activeTimelineUserTurns = countLogicalUserTurnsPure(activeEntries);
  const hasActiveAssistantOrTool = activeEntries.some(
    (e) => !e.rejected && (e.item.type === "assistant_message" || e.item.type === "tool_call"),
  );
  const hasActiveConversation = activeTimelineUserTurns > 0 || hasActiveAssistantOrTool;

  let activeTurn: CacheNativeTurnLike | null = null;
  let nativeLastActivityMs: number | null = null;

  if (hasActiveConversation) {
    // Never leak pre-reset backup turns after a Context Start reset has emptied the live session.
    const candidateTurns = hasAppliedReset
      ? liveTurns
      : liveTurns.length > 0
        ? liveTurns
        : mergedTurns;

    if (activeTimelineUserTurns > 0 && candidateTurns.length > activeTimelineUserTurns) {
      // Native in-place rewind (e.g. Pi navigateTree) truncated Paseo's canonical timeline to K
      // while the JSONL file on disk still ends at a newer rewound leaf N > K.
      const keptTurn = candidateTurns[activeTimelineUserTurns - 1] ?? null;
      const eofTurn = findLatestTurnPure(candidateTurns);
      activeTurn = keptTurn;

      const keptEndMs =
        typeof keptTurn?.endedAtMs === "number" &&
        Number.isFinite(keptTurn.endedAtMs) &&
        keptTurn.endedAtMs > 0
          ? Math.round(keptTurn.endedAtMs)
          : null;
      const eofEndMs =
        typeof eofTurn?.endedAtMs === "number" &&
        Number.isFinite(eofTurn.endedAtMs) &&
        eofTurn.endedAtMs > 0
          ? Math.round(eofTurn.endedAtMs)
          : null;

      // Only treat EOF turn as a warm-prefix refresh for turn K if both used the same backend & model.
      const eofRefreshedPrefix =
        keptTurn !== null &&
        eofTurn !== null &&
        eofEndMs !== null &&
        isTargetCacheCompatible({
          activeProvider: provider,
          activeModel: keptTurn.data.model,
          activeConfiguredModel: keptTurn.configuredModel,
          activeSessionProvider: keptTurn.sessionProvider,
          selectedProvider: provider,
          selectedModel: eofTurn.configuredModel ?? eofTurn.data.model,
        }) &&
        (keptTurn.sessionProvider ?? null) === (eofTurn.sessionProvider ?? null);

      nativeLastActivityMs =
        eofRefreshedPrefix && eofEndMs !== null && (keptEndMs === null || eofEndMs > keptEndMs)
          ? eofEndMs
          : keptEndMs;
    } else {
      activeTurn = findLatestTurnPure(candidateTurns);
      if (
        typeof activeTurn?.endedAtMs === "number" &&
        Number.isFinite(activeTurn.endedAtMs) &&
        activeTurn.endedAtMs > 0
      ) {
        nativeLastActivityMs = Math.round(activeTurn.endedAtMs);
      }
    }

    // Fallback strictly within the active segment's post-switch / post-reset canonical entries:
    // also prefer the canonical timeline's newest assistant/tool timestamp when the timeline already
    // has a freshly finished turn that hasn't flushed to the native SQLite/JSONL file yet.
    const timelineFallbackMs = findTimelineFallbackActivityMsPure(activeEntries);
    if (nativeLastActivityMs === null) {
      nativeLastActivityMs = timelineFallbackMs;
    } else if (
      !isRunning &&
      activeTimelineUserTurns > candidateTurns.length &&
      timelineFallbackMs !== null &&
      timelineFallbackMs > nativeLastActivityMs
    ) {
      nativeLastActivityMs = timelineFallbackMs;
    }
  }

  // Validate inherited warm prefix timestamp from a tail-fork or rewind on the same segment & model.
  const inheritedMatchesContext =
    hasActiveConversation &&
    inheritedWarm !== null &&
    inheritedWarm.provider === provider &&
    inheritedWarm.appliedAtSeq === appliedAtSeq &&
    inheritedWarm.providerSwitchCount === providerSwitchCount &&
    (activeTurn === null ||
      (isTargetCacheCompatible({
        activeProvider: provider,
        activeModel: activeTurn.data.model,
        activeConfiguredModel: activeTurn.configuredModel,
        activeSessionProvider: activeTurn.sessionProvider,
        selectedProvider: inheritedWarm.provider,
        selectedModel: inheritedWarm.configuredModel ?? inheritedWarm.model,
      }) &&
        ((activeTurn.sessionProvider ?? null) === null ||
          inheritedWarm.sessionProvider === null ||
          activeTurn.sessionProvider === inheritedWarm.sessionProvider)));

  const supersededInheritedWarm = Boolean(
    inheritedWarm !== null &&
      nativeLastActivityMs !== null &&
      nativeLastActivityMs > inheritedWarm.timestampMs,
  );

  let lastActivityTimestampMs: number | null =
    inheritedMatchesContext &&
    inheritedWarm !== null &&
    (nativeLastActivityMs === null || inheritedWarm.timestampMs > nativeLastActivityMs)
      ? inheritedWarm.timestampMs
      : nativeLastActivityMs;

  // Never start or keep a countdown while a turn is actively running.
  if (isRunning) {
    lastActivityTimestampMs = null;
  }

  // On providers whose native session ID is embedded in the prompt/cache key (Antigravity, Codex),
  // a newly forked/rewound session starts cold until its first post-fork turn completes.
  if (
    lastActivityTimestampMs !== null &&
    typeof forkSetupCompletedAtMs === "number" &&
    Number.isFinite(forkSetupCompletedAtMs) &&
    forkSetupCompletedAtMs > 0 &&
    doesSessionIdChangeInvalidateCache(provider) &&
    lastActivityTimestampMs <= forkSetupCompletedAtMs
  ) {
    lastActivityTimestampMs = null;
  }

  const activeSessionProvider =
    activeTurn?.sessionProvider ??
    (inheritedMatchesContext ? inheritedWarm?.sessionProvider ?? null : null);
  const activeSessionApi = activeTurn?.sessionApi ?? null;
  const activeModel =
    activeTurn?.data.model ??
    (inheritedMatchesContext ? inheritedWarm?.model ?? null : null);
  const activeConfiguredModel =
    activeTurn?.configuredModel ??
    (inheritedMatchesContext ? inheritedWarm?.configuredModel ?? null : null);

  const modelForProfile = isRunning
    ? (explicitAgentModel ?? runtimeModel ?? activeConfiguredModel ?? activeModel ?? null)
    : (activeConfiguredModel ?? activeModel ?? explicitAgentModel ?? runtimeModel ?? null);

  const profile = resolveProviderCacheProfile(
    {
      provider,
      sessionProvider: activeSessionProvider,
      sessionApi: activeSessionApi,
      model: modelForProfile,
    },
    settings,
  );

  if (!profile) {
    return {
      snapshot: buildUnavailableCacheSnapshot(true, provider || null),
      supersededInheritedWarm,
    };
  }

  const selectedAnchor = ctxRecord?.selectedAnchor ?? null;
  const hasAppliedAnchor = Boolean(ctxRecord?.appliedAnchorKey);
  const needsSync = (selectedAnchor?.anchorKey ?? null) !== (ctxRecord?.appliedAnchorKey ?? null);

  let sliceOperation: SliceOperationKind | null = null;
  let keptTokens = 0;
  let droppedTokens = 0;

  if (needsSync && entries.length > 0) {
    const tokenTurns = hasAppliedReset ? liveTurns : mergedTurns;
    const { fullUsedTokens, baseOverheadTokens } = resolveMeasuredContextTokensPure(
      tokenTurns,
      lastUsage,
    );

    if (selectedAnchor) {
      const startIndex =
        typeof anchorStartIndex === "number" &&
        Number.isFinite(anchorStartIndex) &&
        anchorStartIndex >= 0
          ? Math.min(entries.length, Math.floor(anchorStartIndex))
          : 0;
      const firstUserIndex = entries.findIndex(
        (e) => !e.rejected && e.item.type === "user_message",
      );
      const isUntouchedFirstPin =
        !hasAppliedAnchor && firstUserIndex >= 0 && startIndex <= firstUserIndex;

      const keptChars = estimateEntriesCharsPure(entries.slice(startIndex));
      const droppedChars = estimateEntriesCharsPure(entries.slice(0, startIndex));
      const totalChars = keptChars + droppedChars;

      if (isUntouchedFirstPin || (!hasAppliedAnchor && droppedChars === 0)) {
        sliceOperation = "tail_fork";
        keptTokens =
          fullUsedTokens !== null && fullUsedTokens > 0
            ? Math.max(1, fullUsedTokens - baseOverheadTokens)
            : Math.max(1, Math.ceil(totalChars / 4));
        droppedTokens = 0;
      } else {
        sliceOperation = "head_cut";
        const convTokens =
          fullUsedTokens !== null && fullUsedTokens > baseOverheadTokens
            ? fullUsedTokens - baseOverheadTokens
            : Math.max(2, Math.ceil(totalChars / 4));
        const keptShare = totalChars > 0 ? keptChars / totalChars : 0.5;
        keptTokens = Math.max(1, Math.round(convTokens * keptShare));
        droppedTokens = droppedChars > 0 ? Math.max(1, convTokens - keptTokens) : 0;
      }
    } else if (hasAppliedAnchor) {
      // Unpinning an already-applied Context Start pin resets the live session to restore full context.
      sliceOperation = "restore_full";
      const totalChars = estimateEntriesCharsPure(entries);
      keptTokens =
        fullUsedTokens !== null && fullUsedTokens > baseOverheadTokens
          ? fullUsedTokens - baseOverheadTokens
          : Math.max(1, Math.ceil(totalChars / 4));
      droppedTokens = 0;
    }
  }

  return {
    snapshot: {
      enabled: true,
      family: profile.family,
      providerLabel: profile.label,
      activeProvider: provider || null,
      activeModel,
      activeConfiguredModel,
      activeSessionProvider,
      configuredModel: explicitAgentModel ?? null,
      activeAccountId,
      configuredAccountId,
      turnInProgress: isRunning,
      ttlMs: profile.ttlMs,
      writeMultiplier: profile.writeMultiplier,
      readMultiplier: profile.readMultiplier,
      lastActivityTimestampMs,
      lastCacheBustSliceTimestampMs,
      sliceOperation,
      keptTokens,
      droppedTokens,
    },
    supersededInheritedWarm,
  };
}
