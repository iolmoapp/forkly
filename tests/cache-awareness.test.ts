import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alignToolCallBoundaries,
  computeBreakEvenTurns,
  doesSessionIdChangeInvalidateCache,
  evaluateCacheState,
  evaluateWarmCacheAdvisory,
  evaluateWarmCacheSnapshot,
  formatCacheCountdown,
  formatCompactCacheCountdown,
  isTargetCacheCompatible,
  normalizeModelKey,
  resolveActiveCacheAwarenessSnapshot,
  resolveComposerCacheSnapshot,
  resolveProviderCacheFamily,
  resolveProviderCacheProfile,
  type CacheAwarenessSnapshot,
  type CacheNativeTurnLike,
  type CacheTimelineEntryLike,
} from "../shared/cacheAwareness.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

describe("Warm-Cache Gatekeeper (strict cold/unavailable suppression)", () => {
  it("returns zero warnings, zero break-even nudges, and zero epoch flags when cache is expired (cold)", () => {
    // Anthropic default TTL = 5m; last activity was 6m ago -> expired.
    const advisory = evaluateWarmCacheAdvisory({
      provider: "claude",
      lastActivityTimestampMs: NOW - 6 * MIN,
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 90_000,
      droppedTokens: 1_000, // Would be huge break-even if warm!
      lastCacheBustSliceTimestampMs: NOW - 60_000, // Would trigger epoch thrash if warm!
    });

    assert.equal(advisory.active, false);
    assert.equal(advisory.cacheState, "cold");
    assert.equal(advisory.remainingMs, 0);
    assert.equal(advisory.remainingLabel, null);
    assert.equal(advisory.breakEvenTurns, null);
    assert.equal(advisory.breakEvenRounded, null);
    assert.equal(advisory.tier, null);
    assert.equal(advisory.tone, null);
    assert.equal(advisory.headline, null);
    assert.equal(advisory.epochThrashingWarning, null);
  });

  it("treats missing timestamp as cold with zero warnings or guards", () => {
    const advisory = evaluateWarmCacheAdvisory({
      provider: "codex",
      lastActivityTimestampMs: null,
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 50_000,
      droppedTokens: 5_000,
      lastCacheBustSliceTimestampMs: NOW - 30_000,
    });

    assert.equal(advisory.active, false);
    assert.equal(advisory.cacheState, "cold");
    assert.equal(advisory.headline, null);
    assert.equal(advisory.breakEvenTurns, null);
    assert.equal(advisory.epochThrashingWarning, null);
  });

  it("bypasses all warm-cache logic for local / unknown / uncached providers", () => {
    for (const provider of ["ollama", "local", "custom-endpoint", "lmstudio"]) {
      const advisory = evaluateWarmCacheAdvisory({
        provider,
        lastActivityTimestampMs: NOW - 10_000,
        nowMs: NOW,
        operation: "head_cut",
        keptTokens: 40_000,
        droppedTokens: 2_000,
        lastCacheBustSliceTimestampMs: NOW - 5_000,
      });

      assert.equal(advisory.active, false, `provider=${provider} must be inactive`);
      assert.equal(advisory.cacheState, "unavailable");
      assert.equal(advisory.family, null);
      assert.equal(advisory.headline, null);
      assert.equal(advisory.breakEvenTurns, null);
      assert.equal(advisory.epochThrashingWarning, null);
    }
  });

  it("bypasses all warm-cache logic when disabled in settings", () => {
    const advisory = evaluateWarmCacheAdvisory({
      provider: "claude",
      lastActivityTimestampMs: NOW - 30_000,
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 50_000,
      droppedTokens: 5_000,
      settings: { warmCacheAwarenessEnabled: false },
    });

    assert.equal(advisory.active, false);
    assert.equal(advisory.cacheState, "unavailable");
    assert.equal(advisory.headline, null);
    assert.equal(advisory.epochThrashingWarning, null);
  });
});

describe("Warm-Cache Break-Even ROI Math", () => {
  it("computes exact break-even turns for Anthropic (1.25x / 0.10x => factor 11.5)", () => {
    const profile = resolveProviderCacheProfile({ provider: "claude" })!;
    assert.equal(profile.family, "anthropic");
    assert.equal(profile.ttlMs, 5 * MIN);
    assert.equal(profile.writeMultiplier, 1.25);
    assert.equal(profile.readMultiplier, 0.1);

    // K/D = 0.2 => 11.5 * 0.2 = 2.3 (high ROI <= 3)
    const highRoi = computeBreakEvenTurns({
      keptTokens: 20_000,
      droppedTokens: 100_000,
      writeMultiplier: profile.writeMultiplier,
      readMultiplier: profile.readMultiplier,
    });
    assert.ok(Math.abs(highRoi - 2.3) < 1e-9);

    // K/D = 0.5 => 11.5 * 0.5 = 5.75 (moderate 3 < x <= 10)
    const moderate = computeBreakEvenTurns({
      keptTokens: 50_000,
      droppedTokens: 100_000,
      writeMultiplier: profile.writeMultiplier,
      readMultiplier: profile.readMultiplier,
    });
    assert.ok(Math.abs(moderate - 5.75) < 1e-9);

    // K/D = 2.0 => 11.5 * 2.0 = 23.0 (low ROI > 10)
    const lowRoi = computeBreakEvenTurns({
      keptTokens: 80_000,
      droppedTokens: 40_000,
      writeMultiplier: profile.writeMultiplier,
      readMultiplier: profile.readMultiplier,
    });
    assert.ok(Math.abs(lowRoi - 23) < 1e-9);
  });

  it("defaults OpenAI pre-5.6 to 5m TTL and 1x write", () => {
    const profile = resolveProviderCacheProfile({ provider: "codex", model: "gpt-5.4" })!;
    assert.equal(profile.ttlMs, 5 * MIN);
    assert.equal(profile.writeMultiplier, 1.0);
  });

  it("computes exact break-even turns for OpenAI GPT-5.6+ (1.25x / 0.10x, 30m TTL)", () => {
    const profile = resolveProviderCacheProfile({ provider: "codex", model: "gpt-5.6" })!;
    assert.equal(profile.family, "openai");
    assert.equal(profile.ttlMs, 30 * MIN);
    assert.equal(profile.writeMultiplier, 1.25);
    assert.equal(profile.readMultiplier, 0.1);

    const advisory = evaluateWarmCacheAdvisory({
      provider: "codex",
      model: "gpt-5.6",
      lastActivityTimestampMs: NOW - 15 * MIN, // Still warm at 15m remaining!
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 60_000,
      droppedTokens: 100_000,
    });
    assert.equal(advisory.active, true);
    assert.equal(advisory.cacheState, "warm");
    assert.equal(advisory.remainingMs, 15 * MIN);
    assert.ok(Math.abs((advisory.breakEvenTurns ?? 0) - 6.9) < 1e-9);
    assert.equal(advisory.tier, "moderate");
    assert.equal(advisory.tone, "info");
    assert.match(advisory.headline ?? "", /Warm cache \(15m 0s left\) · Breaks even in ~7 turns/);
  });

  it("computes exact break-even turns for Google implicit (1.00x / 0.05x => factor 19) and Gemini 4 write pricing (1.25x / 0.05x => factor 24)", () => {
    const implicitProfile = resolveProviderCacheProfile({ provider: "antigravity" })!;
    assert.equal(implicitProfile.family, "google");
    assert.equal(implicitProfile.ttlMs, 5 * MIN);
    assert.equal(implicitProfile.writeMultiplier, 1.0);
    assert.equal(implicitProfile.readMultiplier, 0.05);

    const implicitTurns = computeBreakEvenTurns({
      keptTokens: 50_000,
      droppedTokens: 50_000,
      writeMultiplier: implicitProfile.writeMultiplier,
      readMultiplier: implicitProfile.readMultiplier,
    });
    assert.ok(Math.abs(implicitTurns - 19) < 1e-9);

    const writeProfile = resolveProviderCacheProfile(
      { provider: "antigravity" },
      { googleWritePricingMode: "write_1_25x" },
    )!;
    assert.equal(writeProfile.writeMultiplier, 1.25);
    assert.equal(writeProfile.readMultiplier, 0.05);

    const writeTurns = computeBreakEvenTurns({
      keptTokens: 50_000,
      droppedTokens: 50_000,
      writeMultiplier: writeProfile.writeMultiplier,
      readMultiplier: writeProfile.readMultiplier,
    });
    assert.ok(Math.abs(writeTurns - 24) < 1e-9);

    // Check low-ROI amber hint copy when warm with 2m 40s left
    const lowRoiAdvisory = evaluateWarmCacheAdvisory({
      provider: "antigravity",
      lastActivityTimestampMs: NOW - (5 * MIN - 160_000), // 2m 40s left
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 50_000,
      droppedTokens: 50_000,
      settings: { googleWritePricingMode: "write_1_25x" },
    });
    assert.equal(lowRoiAdvisory.active, true);
    assert.equal(lowRoiAdvisory.tier, "low_roi");
    assert.equal(lowRoiAdvisory.tone, "warning");
    assert.equal(
      lowRoiAdvisory.headline,
      "Warm cache (2m 40s left) · Needs ~24 turns to break even — cut deeper or wait 2m 40s for free slice",
    );
  });

  it("classifies high-ROI cuts (<= 3 turns) with positive badge copy", () => {
    const highRoi = evaluateWarmCacheAdvisory({
      provider: "claude",
      lastActivityTimestampMs: NOW - (5 * MIN - 160_000), // 2m 40s left
      nowMs: NOW,
      operation: "head_cut",
      keptTokens: 15_000,
      droppedTokens: 85_000, // 11.5 * (15/85) = 2.029 -> ~2 turns
    });
    assert.equal(highRoi.active, true);
    assert.equal(highRoi.tier, "high_roi");
    assert.equal(highRoi.tone, "good");
    assert.equal(
      highRoi.headline,
      "Warm cache (2m 40s left) · Deep cut: breaks even in ~2 turns",
    );
  });

  it("respects per-provider TTL overrides (e.g. 1h Anthropic and 12h OpenAI)", () => {
    // 45 minutes elapsed: cold on default 5m Anthropic, warm on 60m extended TTL.
    const defaultState = evaluateCacheState({
      provider: "claude",
      lastActivityTimestampMs: NOW - 45 * MIN,
      nowMs: NOW,
    });
    assert.equal(defaultState.state, "cold");

    const extendedAnthropic = evaluateCacheState({
      provider: "claude",
      lastActivityTimestampMs: NOW - 45 * MIN,
      nowMs: NOW,
      settings: { anthropicTtlMinutes: 60 },
    });
    assert.equal(extendedAnthropic.state, "warm");
    assert.equal(extendedAnthropic.remainingMs, 15 * MIN);

    // 6 hours elapsed: warm on 12h (720m) OpenAI extended retention.
    const extendedOpenAi = evaluateCacheState({
      provider: "codex",
      lastActivityTimestampMs: NOW - 6 * 60 * MIN,
      nowMs: NOW,
      settings: { openaiTtlMinutes: 720 },
    });
    assert.equal(extendedOpenAi.state, "warm");
    assert.equal(formatCacheCountdown(extendedOpenAi.remainingMs), "6h");
  });
});

describe("Tail-Cut vs. Head/Middle-Cut Distinction & Warm Epoch Guard", () => {
  it("marks tail_fork as cachePreserved: true with passive tag and zero epoch warning", () => {
    const advisory = evaluateWarmCacheAdvisory({
      provider: "claude",
      lastActivityTimestampMs: NOW - (5 * MIN - 160_000),
      nowMs: NOW,
      operation: "tail_fork",
      lastCacheBustSliceTimestampMs: NOW - 30_000,
    });

    assert.equal(advisory.active, true);
    assert.equal(advisory.cachePreserved, true);
    assert.equal(advisory.tier, "preserved");
    assert.equal(advisory.breakEvenTurns, null);
    assert.equal(advisory.headline, "Cache warm (2m 40s) · Prefix preserved");
    assert.equal(advisory.epochThrashingWarning, null);
  });

  it("marks head_cut, middle_cut, and range_slice as cachePreserved: false and triggers epoch guard only while warm", () => {
    for (const op of ["head_cut", "middle_cut", "range_slice"] as const) {
      const warm = evaluateWarmCacheAdvisory({
        provider: "claude",
        lastActivityTimestampMs: NOW - 60_000,
        nowMs: NOW,
        operation: op,
        keptTokens: 30_000,
        droppedTokens: 70_000,
        lastCacheBustSliceTimestampMs: NOW - 45_000, // Within 5m warm window
      });
      assert.equal(warm.active, true);
      assert.equal(warm.cachePreserved, false);
      assert.equal(
        warm.epochThrashingWarning,
        "Already sliced during this warm window — batching cuts preserves cache hits",
      );

      // Same slice when cache has expired: epoch guard MUST disappear.
      const cold = evaluateWarmCacheAdvisory({
        provider: "claude",
        lastActivityTimestampMs: NOW - 6 * MIN,
        nowMs: NOW,
        operation: op,
        keptTokens: 30_000,
        droppedTokens: 70_000,
        lastCacheBustSliceTimestampMs: NOW - 45_000,
      });
      assert.equal(cold.active, false);
      assert.equal(cold.epochThrashingWarning, null);
    }
  });
});

describe("Live TTL Countdown Expiration Transition (warm -> cold)", () => {
  it("transitions cleanly from warm to cold at exact TTL boundary (0:00)", () => {
    const snapshot: CacheAwarenessSnapshot = {
      enabled: true,
      family: "anthropic",
      providerLabel: "Anthropic",
      ttlMs: 5 * MIN,
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      lastActivityTimestampMs: NOW,
      lastCacheBustSliceTimestampMs: NOW + 10_000,
      sliceOperation: "head_cut",
      keptTokens: 80_000,
      droppedTokens: 20_000,
    };

    // 1 second before expiration: still warm with 1s left.
    const almostExpired = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW + 5 * MIN - 1_000,
    });
    assert.equal(almostExpired.active, true);
    assert.equal(almostExpired.cacheState, "warm");
    assert.equal(almostExpired.remainingLabel, "1s");
    assert.equal(almostExpired.tier, "low_roi");
    assert.ok(almostExpired.epochThrashingWarning !== null);

    // Exactly at expiration (remainingMs === 0): cleanly cold, zero warnings/nudges/epoch flags.
    const expiredAtBoundary = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW + 5 * MIN,
    });
    assert.equal(expiredAtBoundary.active, false);
    assert.equal(expiredAtBoundary.cacheState, "cold");
    assert.equal(expiredAtBoundary.remainingMs, 0);
    assert.equal(expiredAtBoundary.headline, null);
    assert.equal(expiredAtBoundary.breakEvenTurns, null);
    assert.equal(expiredAtBoundary.epochThrashingWarning, null);

    // After expiration: remains cleanly cold.
    const afterExpired = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW + 5 * MIN + 5_000,
    });
    assert.equal(afterExpired.active, false);
    assert.equal(afterExpired.cacheState, "cold");
    assert.equal(afterExpired.headline, null);
  });
});

describe("Pi & Multi-Provider Inference", () => {
  it("detects Anthropic, OpenAI, and Google models in Pi session metadata", () => {
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "anthropic",
        model: "claude-sonnet-4-5",
      }),
      "anthropic",
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "openai-codex",
        sessionApi: "openai-codex-responses",
        model: "gpt-5.4",
      }),
      "openai",
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "google",
        model: "gemini-2.5-pro",
      }),
      "google",
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "cliproxyapi-google",
        model: "gemini-4-hydrogen",
      }),
      "google",
    );
    // Model-only fallback when sessionProvider is omitted or a cloud router.
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "claude-opus-4-6" }),
      "anthropic",
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "gpt-5-codex" }),
      "openai",
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "google/gemini-3-pro" }),
      "google",
    );
  });

  it("classifies local, gateway, and unknown Pi backends as unavailable (null)", () => {
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "ollama",
        sessionApi: "openai-completions",
        model: "qwen3:32b",
      }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "lmstudio",
        sessionApi: "openai-completions",
        model: "claude-like-local-70b",
      }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "FreeLLMAPI",
        sessionApi: "openai-completions",
        model: "auto",
      }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        sessionProvider: "FreeLLMAPI",
        sessionApi: "openai-completions",
        model: "gemini-3.5-flash-lite",
      }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({
        provider: "pi",
        model: "deepseek-r1-local",
      }),
      null,
    );
  });
});

describe("Clean Tool-Call Boundary Alignment", () => {
  it("pulls leading tool_result back to include its matching tool_call", () => {
    const items = [
      { isUserTurn: true }, // 0: user
      { toolCallIds: ["call_1"] }, // 1: assistant tool_use
      { toolResultIds: ["call_1"] }, // 2: tool_result
      {}, // 3: assistant reply
    ];
    const aligned = alignToolCallBoundaries(items, 2, 4);
    assert.equal(aligned.startIndex, 1);
    assert.equal(aligned.endIndex, 4);
    assert.equal(aligned.adjustedStart, true);
    assert.equal(aligned.adjustedEnd, false);
  });

  it("trims dangling trailing tool_call including multi-call partial tool_results", () => {
    const items = [
      { isUserTurn: true }, // 0: user
      {}, // 1: assistant text
      { toolCallIds: ["call_a", "call_b"] }, // 2: assistant calls A and B
      { toolResultIds: ["call_a"] }, // 3: only A answered; B is dangling
    ];
    const aligned = alignToolCallBoundaries(items, 0, 4);
    assert.equal(aligned.startIndex, 0);
    assert.equal(aligned.endIndex, 2);
    assert.equal(aligned.adjustedEnd, true);
  });

  it("skips leading orphaned tool_result with no matching caller", () => {
    const items = [
      { toolResultIds: ["missing_call"] }, // 0: orphaned result
      { isUserTurn: true }, // 1: next user turn
      {}, // 2: assistant reply
    ];
    const aligned = alignToolCallBoundaries(items, 0, 3);
    assert.equal(aligned.startIndex, 1);
    assert.equal(aligned.endIndex, 3);
    assert.equal(aligned.adjustedStart, true);
  });
});

describe("Fork, Rewind, Context Start Reset & Harness-Change Proofing", () => {
  const mkUser = (seq: number, tsMs: number, text = "hi"): CacheTimelineEntryLike => ({
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(tsMs).toISOString(),
    item: { type: "user_message", text },
  });
  const mkAsst = (seq: number, tsMs: number, text = "ok"): CacheTimelineEntryLike => ({
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(tsMs).toISOString(),
    item: { type: "assistant_message", text },
  });
  const mkSwitch = (seq: number, tsMs: number): CacheTimelineEntryLike => ({
    seqStart: seq,
    seqEnd: seq,
    timestamp: new Date(tsMs).toISOString(),
    item: { type: "provider_switch" },
  });

  it("blocks local/uncached provider prefixes inside model IDs even when sessionProvider is omitted", () => {
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "FreeLLMAPI/gemini-3.5-flash-lite" }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "ollama/claude-3-7-sonnet" }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "opencode", model: "FreeLLMAPI/auto:flash" }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "opencode", model: "opencode/deepseek-v4.1-flash-free" }),
      null,
    );
    assert.equal(
      resolveProviderCacheFamily({ provider: "pi", model: "anthropic/claude-sonnet-4-5" }),
      "anthropic",
    );
  });

  it("normalizes effort/date suffixes and Claude aliases without false model mismatches", () => {
    assert.equal(normalizeModelKey("claude-opus-5-5-medium"), "claude-opus-5-5");
    assert.equal(normalizeModelKey("Gemini 4 Neon (XHigh)"), "gemini-4-neon");
    assert.equal(normalizeModelKey("claude-sonnet-4-5-20250929"), "claude-sonnet-4-5");

    // Antigravity effort suffix matches bare runtimeModel
    assert.equal(
      isTargetCacheCompatible({
        activeProvider: "antigravity",
        activeModel: "claude-opus-5-5-medium",
        selectedProvider: "antigravity",
        selectedModel: "claude-opus-5-5",
      }),
      true,
    );
    // Antigravity switching between Gemini and Claude models invalidates cache
    assert.equal(
      isTargetCacheCompatible({
        activeProvider: "antigravity",
        activeModel: "gemini-4-neon",
        selectedProvider: "antigravity",
        selectedModel: "claude-opus-5-5",
      }),
      false,
    );
    // Claude Code alias matches family, rejects different family
    assert.equal(
      isTargetCacheCompatible({
        activeProvider: "claude",
        activeModel: "claude-opus-4-6",
        selectedProvider: "claude",
        selectedModel: "opus",
      }),
      true,
    );
    assert.equal(
      isTargetCacheCompatible({
        activeProvider: "claude",
        activeModel: "claude-opus-4-6",
        selectedProvider: "claude",
        selectedModel: "sonnet",
      }),
      false,
    );
  });

  it("suppresses warm countdown & banner immediately when a harness switch is staged, and restores if cancelled", () => {
    const snapshot: CacheAwarenessSnapshot = {
      enabled: true,
      family: "anthropic",
      providerLabel: "Anthropic",
      activeProvider: "claude",
      activeModel: "claude-opus-4-6",
      activeConfiguredModel: "claude-opus-4-6",
      activeSessionProvider: null,
      ttlMs: 5 * MIN,
      writeMultiplier: 1.25,
      readMultiplier: 0.1,
      lastActivityTimestampMs: NOW - 60_000, // 4m left
      lastCacheBustSliceTimestampMs: null,
      sliceOperation: "head_cut",
      keptTokens: 60_000,
      droppedTokens: 20_000,
    };

    // Baseline on same harness: warm
    const sameHarness = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW,
      selectedProvider: "claude",
      selectedModel: "claude-opus-4-6",
    });
    assert.equal(sameHarness.active, true);
    assert.equal(sameHarness.remainingMs, 4 * MIN);

    // User stages switch to codex in composer dropdown: immediately cold (0 warnings, 0 countdown)
    const stagedCodex = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW,
      selectedProvider: "codex",
      selectedModel: "gpt-6.3-astra",
    });
    assert.equal(stagedCodex.active, false);
    assert.equal(stagedCodex.cacheState, "cold");
    assert.equal(stagedCodex.headline, null);

    // User stages switch to local/uncached harness: unavailable
    const stagedOllama = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW,
      selectedProvider: "ollama",
      selectedModel: "qwen3:32b",
    });
    assert.equal(stagedOllama.active, false);
    assert.equal(stagedOllama.cacheState, "unavailable");

    // User switches dropdown back to claude before TTL expires: immediately warm again!
    const cancelledSwitch = evaluateWarmCacheSnapshot(snapshot, {
      nowMs: NOW + 10_000,
      selectedProvider: "claude",
      selectedModel: "claude-opus-4-6",
    });
    assert.equal(cancelledSwitch.active, true);
    assert.equal(cancelledSwitch.remainingMs, 4 * MIN - 10_000);
  });

  it("never leaks pre-switch timestamps across a completed provider_switch before the new harness replies", () => {
    const entries: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 90_000),
      mkAsst(2, NOW - 30_000), // Claude replied 30s ago!
      mkSwitch(3, NOW - 10_000), // Switched harness to Codex, 0 turns on Codex yet
    ];

    const { snapshot } = resolveActiveCacheAwarenessSnapshot({
      provider: "codex",
      runtimeModel: "gpt-6.3-astra",
      lastUsage: null,
      liveTurns: [],
      mergedTurns: [],
      entries,
      lastCacheBustSliceTimestampMs: null,
    });

    assert.equal(snapshot.lastActivityTimestampMs, null);
    const advisory = evaluateWarmCacheSnapshot(snapshot, { nowMs: NOW });
    assert.equal(advisory.active, false);
    assert.equal(advisory.cacheState, "cold");
  });

  it("never leaks pre-reset backup turns or copied synthetic fork entries after a Context Start reset", () => {
    const preResetBackup: CacheNativeTurnLike[] = [
      {
        endedAtMs: NOW - 30_000,
        hasOutput: true,
        data: { model: "claude-opus-4-6" },
      },
    ];
    const entries: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 90_000),
      mkAsst(2, NOW - 30_000),
    ];

    // Live session was reset to empty (or synthetic fork created with appliedAtSeq = 2); no post-reset turn yet.
    const { snapshot } = resolveActiveCacheAwarenessSnapshot({
      provider: "claude",
      lastUsage: null,
      liveTurns: [],
      mergedTurns: preResetBackup,
      entries,
      ctxRecord: {
        selectedAnchor: { anchorKey: "user:seq:1" },
        appliedAnchorKey: "user:seq:1",
        appliedAtSeq: 2,
        baseContextPrompt: "<forkly-active-context>...</forkly-active-context>",
      },
      lastCacheBustSliceTimestampMs: null,
    });

    assert.equal(snapshot.lastActivityTimestampMs, null);
    const advisory = evaluateWarmCacheSnapshot(snapshot, { nowMs: NOW });
    assert.equal(advisory.active, false);
    assert.equal(advisory.cacheState, "cold");
  });

  it("preserves warm prefix countdown on earlier-turn fork/rewind via inheritedWarm, and invalidates on switch/reset/model change", () => {
    // Forked/rewound to turn 1 (from 12m ago), while turn 3 refreshed prefix 30s ago on same segment & model.
    const keptTurn1: CacheNativeTurnLike[] = [
      {
        endedAtMs: NOW - 12 * MIN,
        hasOutput: true,
        configuredModel: "claude-sonnet-4-5",
        data: { model: "claude-sonnet-4-5" },
      },
    ];
    const entries: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 13 * MIN),
      mkAsst(2, NOW - 12 * MIN),
    ];

    const { snapshot } = resolveActiveCacheAwarenessSnapshot({
      provider: "claude",
      lastUsage: null,
      liveTurns: keptTurn1,
      mergedTurns: keptTurn1,
      entries,
      inheritedWarm: {
        timestampMs: NOW - 30_000,
        provider: "claude",
        sessionProvider: null,
        model: "claude-sonnet-4-5",
        configuredModel: "claude-sonnet-4-5",
        appliedAtSeq: 0,
        providerSwitchCount: 0,
      },
      lastCacheBustSliceTimestampMs: null,
    });

    assert.equal(snapshot.lastActivityTimestampMs, NOW - 30_000);
    const warm = evaluateWarmCacheSnapshot(snapshot, { nowMs: NOW });
    assert.equal(warm.active, true);
    assert.equal(warm.remainingMs, 4 * MIN + 30_000);

    // If a subsequent provider_switch occurred (providerSwitchCount changed), inheritedWarm is rejected.
    const switchedEntries: CacheTimelineEntryLike[] = [
      ...entries,
      mkSwitch(3, NOW - 20_000),
      mkUser(4, NOW - 15_000),
    ];
    const { snapshot: afterSwitch } = resolveActiveCacheAwarenessSnapshot({
      provider: "claude",
      lastUsage: null,
      liveTurns: keptTurn1,
      mergedTurns: keptTurn1,
      entries: switchedEntries,
      inheritedWarm: {
        timestampMs: NOW - 30_000,
        provider: "claude",
        sessionProvider: null,
        model: "claude-sonnet-4-5",
        configuredModel: "claude-sonnet-4-5",
        appliedAtSeq: 0,
        providerSwitchCount: 0,
      },
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(afterSwitch.lastActivityTimestampMs, NOW - 12 * MIN);
    assert.equal(evaluateWarmCacheSnapshot(afterSwitch, { nowMs: NOW }).active, false);
  });

  it("handles Pi native in-place rewind: empty timeline -> cold, model-crossing rewind -> uses kept turn's model/timestamp", () => {
    const piFileTurns: CacheNativeTurnLike[] = [
      {
        endedAtMs: NOW - 10 * MIN,
        hasOutput: true,
        sessionProvider: "anthropic",
        configuredModel: "claude-sonnet-4-5",
        data: { model: "claude-sonnet-4-5" },
      },
      {
        endedAtMs: NOW - 20_000,
        hasOutput: true,
        sessionProvider: "openai-codex",
        configuredModel: "gpt-5.4",
        data: { model: "gpt-5.4" },
      },
    ];

    // Case 1: Native rewind all the way before message #1 -> canonical timeline is empty -> strictly cold!
    const { snapshot: emptyRewind } = resolveActiveCacheAwarenessSnapshot({
      provider: "pi",
      lastUsage: null,
      liveTurns: piFileTurns,
      mergedTurns: piFileTurns,
      entries: [],
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(emptyRewind.lastActivityTimestampMs, null);
    assert.equal(evaluateWarmCacheSnapshot(emptyRewind, { nowMs: NOW }).active, false);

    // Case 2: Native rewind back to turn 1 (Anthropic, 10m ago) from turn 2 (OpenAI, 20s ago):
    // MUST NOT inherit OpenAI's 20s timestamp onto Anthropic turn 1!
    const { snapshot: crossModelRewind } = resolveActiveCacheAwarenessSnapshot({
      provider: "pi",
      lastUsage: null,
      liveTurns: piFileTurns,
      mergedTurns: piFileTurns,
      entries: [mkUser(1, NOW - 11 * MIN), mkAsst(2, NOW - 10 * MIN)],
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(crossModelRewind.family, "anthropic");
    assert.equal(crossModelRewind.lastActivityTimestampMs, NOW - 10 * MIN);
    assert.equal(evaluateWarmCacheSnapshot(crossModelRewind, { nowMs: NOW }).active, false);

    // Case 3: Native rewind back to turn 1 when turn 2 used the SAME Anthropic model 20s ago:
    // Prefix up to turn 1 WAS refreshed 20s ago!
    const sameModelPiTurns: CacheNativeTurnLike[] = [
      piFileTurns[0]!,
      {
        endedAtMs: NOW - 20_000,
        hasOutput: true,
        sessionProvider: "anthropic",
        configuredModel: "claude-sonnet-4-5",
        data: { model: "claude-sonnet-4-5" },
      },
    ];
    const { snapshot: sameModelRewind } = resolveActiveCacheAwarenessSnapshot({
      provider: "pi",
      lastUsage: null,
      liveTurns: sameModelPiTurns,
      mergedTurns: sameModelPiTurns,
      entries: [mkUser(1, NOW - 11 * MIN), mkAsst(2, NOW - 10 * MIN)],
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(sameModelRewind.family, "anthropic");
    assert.equal(sameModelRewind.lastActivityTimestampMs, NOW - 20_000);
    assert.equal(evaluateWarmCacheSnapshot(sameModelRewind, { nowMs: NOW }).active, true);
  });

  it("classifies unpinning an already-applied Context Start anchor as restore_full cache reset while warm", () => {
    const liveTurns: CacheNativeTurnLike[] = [
      { endedAtMs: NOW - 60_000, hasOutput: true, data: { model: "claude-opus-4-6" } },
    ];
    const entries: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 20 * MIN, "first message"),
      mkAsst(2, NOW - 19 * MIN, "first reply"),
      mkUser(3, NOW - 2 * MIN, "post-reset message"),
      mkAsst(4, NOW - 60_000, "post-reset reply"),
    ];

    const { snapshot } = resolveActiveCacheAwarenessSnapshot({
      provider: "claude",
      lastUsage: { contextWindowUsedTokens: 40_000 },
      liveTurns,
      mergedTurns: liveTurns,
      entries,
      ctxRecord: {
        selectedAnchor: null, // User clicked to unpin!
        appliedAnchorKey: "user:seq:3",
        appliedAtSeq: 2,
        baseContextPrompt: "<forkly-active-context>...</forkly-active-context>",
      },
      lastCacheBustSliceTimestampMs: null,
    });

    assert.equal(snapshot.sliceOperation, "restore_full");
    const advisory = evaluateWarmCacheSnapshot(snapshot, { nowMs: NOW });
    assert.equal(advisory.active, true);
    assert.equal(advisory.tier, "low_roi");
    assert.match(advisory.headline ?? "", /Restoring full context resets cache/);
  });

  it("formats compact composer countdown labels cleanly across seconds, minutes, and hours", () => {
    assert.equal(formatCompactCacheCountdown(0), "0:00");
    assert.equal(formatCompactCacheCountdown(5_000), "0:05");
    assert.equal(formatCompactCacheCountdown(160_000), "2:40");
    assert.equal(formatCompactCacheCountdown(30 * MIN), "30:00");
    assert.equal(formatCompactCacheCountdown(60 * MIN), "1h");
    assert.equal(formatCompactCacheCountdown(65 * MIN), "1h 05m");
    assert.equal(formatCompactCacheCountdown(12 * 60 * MIN), "12h");
  });

  it("suppresses countdown completely while a turn is running and starts fresh as soon as the agent finishes", () => {
    const turn1: CacheNativeTurnLike[] = [
      {
        endedAtMs: NOW - 30_000,
        hasOutput: true,
        configuredModel: "gemini-4-neon",
        data: { model: "gemini-4-neon" },
      },
    ];
    const entriesRunning: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 60_000, "first"),
      mkAsst(2, NOW - 30_000, "first reply"),
      mkUser(3, NOW - 5_000, "second"),
    ];

    // While running: turnInProgress=true, lastActivityTimestampMs=null -> countdown strictly hidden.
    const { snapshot: runningSnap } = resolveActiveCacheAwarenessSnapshot({
      provider: "antigravity",
      isRunning: true,
      lastUsage: null,
      liveTurns: turn1,
      mergedTurns: turn1,
      entries: entriesRunning,
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(runningSnap.turnInProgress, true);
    assert.equal(runningSnap.lastActivityTimestampMs, null);
    assert.equal(evaluateWarmCacheSnapshot(runningSnap, { nowMs: NOW }).active, false);

    // Immediately after agent finishes (even if native DB hasn't flushed turn 2 yet, canonical timeline has it):
    const entriesFinished: CacheTimelineEntryLike[] = [
      ...entriesRunning,
      mkAsst(4, NOW, "second reply"),
    ];
    const { snapshot: finishedSnap } = resolveActiveCacheAwarenessSnapshot({
      provider: "antigravity",
      isRunning: false,
      lastUsage: null,
      liveTurns: turn1, // still 1 turn on disk before WAL flush
      mergedTurns: turn1,
      entries: entriesFinished,
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(finishedSnap.turnInProgress, false);
    assert.equal(finishedSnap.lastActivityTimestampMs, NOW);
    const warmAfterFinish = evaluateWarmCacheSnapshot(finishedSnap, { nowMs: NOW });
    assert.equal(warmAfterFinish.active, true);
    assert.equal(warmAfterFinish.remainingMs, 5 * MIN);
  });

  it("clears warm countdown on Fork/Rewind for session-ID-keyed providers (Antigravity, Codex) until a new turn finishes, while preserving prefix cache on Claude/Pi/OpenCode", () => {
    assert.equal(doesSessionIdChangeInvalidateCache("antigravity"), true);
    assert.equal(doesSessionIdChangeInvalidateCache("codex"), true);
    assert.equal(doesSessionIdChangeInvalidateCache("claude"), false);
    assert.equal(doesSessionIdChangeInvalidateCache("pi"), false);
    assert.equal(doesSessionIdChangeInvalidateCache("opencode"), false);

    const preForkTurn: CacheNativeTurnLike[] = [
      {
        endedAtMs: NOW - 30_000,
        hasOutput: true,
        configuredModel: "gemini-4-neon",
        data: { model: "gemini-4-neon" },
      },
    ];
    const preForkEntries: CacheTimelineEntryLike[] = [
      mkUser(1, NOW - 60_000),
      mkAsst(2, NOW - 30_000),
    ];
    const forkSetupMs = NOW - 5_000;

    // Antigravity freshly forked/rewound: pre-fork turns ended before forkSetupMs -> COLD (countdown disappears).
    const { snapshot: agyForked } = resolveActiveCacheAwarenessSnapshot({
      provider: "antigravity",
      forkSetupCompletedAtMs: forkSetupMs,
      lastUsage: null,
      liveTurns: preForkTurn,
      mergedTurns: preForkTurn,
      entries: preForkEntries,
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(agyForked.lastActivityTimestampMs, null);
    assert.equal(evaluateWarmCacheSnapshot(agyForked, { nowMs: NOW }).active, false);

    // Antigravity after a NEW post-fork turn completes (> forkSetupMs) -> WARM (countdown starts fresh!).
    const postForkTurns: CacheNativeTurnLike[] = [
      ...preForkTurn,
      {
        endedAtMs: NOW,
        hasOutput: true,
        configuredModel: "gemini-4-neon",
        data: { model: "gemini-4-neon" },
      },
    ];
    const { snapshot: agyPostForkReply } = resolveActiveCacheAwarenessSnapshot({
      provider: "antigravity",
      forkSetupCompletedAtMs: forkSetupMs,
      lastUsage: null,
      liveTurns: postForkTurns,
      mergedTurns: postForkTurns,
      entries: [...preForkEntries, mkUser(3, NOW - 2_000), mkAsst(4, NOW)],
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(agyPostForkReply.lastActivityTimestampMs, NOW);
    assert.equal(evaluateWarmCacheSnapshot(agyPostForkReply, { nowMs: NOW }).active, true);

    // Claude freshly forked/rewound: prefix cache survives new local sessionId -> stays WARM!
    const { snapshot: claudeForked } = resolveActiveCacheAwarenessSnapshot({
      provider: "claude",
      forkSetupCompletedAtMs: forkSetupMs,
      lastUsage: null,
      liveTurns: [{ endedAtMs: NOW - 30_000, hasOutput: true, data: { model: "claude-opus-4-6" } }],
      mergedTurns: [{ endedAtMs: NOW - 30_000, hasOutput: true, data: { model: "claude-opus-4-6" } }],
      entries: preForkEntries,
      lastCacheBustSliceTimestampMs: null,
    });
    assert.equal(claudeForked.lastActivityTimestampMs, NOW - 30_000);
    assert.equal(evaluateWarmCacheSnapshot(claudeForked, { nowMs: NOW }).active, true);
  });

  it("tracks Google cache countdown for Gemini (antigravitly) and invalidates/restores consistently across Antigravity & Gemini account switches", () => {
    assert.equal(resolveProviderCacheFamily({ provider: "antigravitly" }), "google");
    assert.equal(resolveProviderCacheFamily({ provider: "gemini" }), "google");

    const accA = "11111111-1111-4111-8111-111111111111";
    const accB = "22222222-2222-4222-8222-222222222222";

    // Both Antigravity and Gemini (antigravitly) sessions warm up after a completed turn on Account A.
    for (const provider of ["antigravity", "antigravitly"] as const) {
      const { snapshot } = resolveActiveCacheAwarenessSnapshot({
        provider,
        explicitAgentModel: "gemini-neon",
        activeAccountId: accA,
        configuredAccountId: accA,
        lastUsage: null,
        liveTurns: [],
        mergedTurns: [],
        entries: [mkUser(1, NOW - 60_000), mkAsst(2, NOW - 30_000)],
        lastCacheBustSliceTimestampMs: null,
      });

      assert.equal(snapshot.family, "google");
      assert.equal(snapshot.activeAccountId, accA);
      assert.equal(snapshot.configuredAccountId, accA);

      // Same account -> warm (4m 30s left)
      const warmOnA = evaluateWarmCacheSnapshot(snapshot, {
        nowMs: NOW,
        selectedProvider: provider,
        selectedModel: "gemini-neon",
        selectedAccountId: accA,
      });
      assert.equal(warmOnA.active, true);
      assert.equal(warmOnA.remainingMs, 4 * MIN + 30_000);

      // User switches composer Account dropdown to Account B -> immediately cold (countdown hidden)
      const switchedToB = evaluateWarmCacheSnapshot(snapshot, {
        nowMs: NOW,
        selectedProvider: provider,
        selectedModel: "gemini-neon",
        selectedAccountId: accB,
      });
      assert.equal(switchedToB.active, false);
      assert.equal(switchedToB.cacheState, "cold");
      assert.equal(switchedToB.headline, null);

      // User switches back to Account A while still within TTL -> warm countdown immediately restored
      const restoredToA = evaluateWarmCacheSnapshot(snapshot, {
        nowMs: NOW + 10_000,
        selectedProvider: provider,
        selectedModel: "gemini-neon",
        selectedAccountId: accA,
      });
      assert.equal(restoredToA.active, true);
      assert.equal(restoredToA.remainingMs, 4 * MIN + 20_000);

      // After completing a new turn on Account B -> fresh 5m warm countdown on Account B
      const { snapshot: afterTurnOnB } = resolveActiveCacheAwarenessSnapshot({
        provider,
        explicitAgentModel: "gemini-neon",
        activeAccountId: accB,
        configuredAccountId: accB,
        lastUsage: null,
        liveTurns: [],
        mergedTurns: [],
        entries: [
          mkUser(1, NOW - 60_000),
          mkAsst(2, NOW - 30_000),
          mkUser(3, NOW - 5_000),
          mkAsst(4, NOW),
        ],
        lastCacheBustSliceTimestampMs: null,
      });
      const warmOnB = evaluateWarmCacheSnapshot(afterTurnOnB, {
        nowMs: NOW,
        selectedProvider: provider,
        selectedModel: "gemini-neon",
        selectedAccountId: accB,
      });
      assert.equal(warmOnB.active, true);
      assert.equal(warmOnB.remainingMs, 5 * MIN);
    }
  });

  it("keeps composer countdown reset and frozen while running (even with null snapshot on tab switch/reload) and ticks immediately on finish", () => {
    // 1. Tab opened/switched while already running (server snapshot not yet loaded -> null):
    //    Antigravity/Gemini Neon immediately renders frozen at full 5m TTL.
    const runningWithoutSnap = resolveComposerCacheSnapshot({
      snapshot: null,
      frozen: true,
      nowMs: NOW,
      fallbackProvider: "antigravity",
      fallbackModel: "gemini-4-neon",
    });
    assert.ok(runningWithoutSnap);
    assert.equal(runningWithoutSnap.ttlMs, 5 * MIN);
    const frozenAdv1 = evaluateWarmCacheSnapshot(runningWithoutSnap, { nowMs: NOW });
    assert.equal(frozenAdv1.active, true);
    assert.equal(frozenAdv1.remainingMs, 5 * MIN);

    // Still frozen at full 5m TTL 2m 53s later while running:
    const runningLater = resolveComposerCacheSnapshot({
      snapshot: null,
      frozen: true,
      nowMs: NOW + 173_000,
      fallbackProvider: "antigravity",
      fallbackModel: "gemini-4-neon",
    });
    const frozenAdv2 = evaluateWarmCacheSnapshot(runningLater, { nowMs: NOW + 173_000 });
    assert.equal(frozenAdv2.active, true);
    assert.equal(frozenAdv2.remainingMs, 5 * MIN);

    // 2. Running on GPT-5.6+ freezes at full 30m TTL (not clobbered by 5m default):
    const runningGpt56 = resolveComposerCacheSnapshot({
      snapshot: null,
      frozen: true,
      nowMs: NOW,
      fallbackProvider: "codex",
      fallbackModel: "gpt-5.6",
    });
    assert.ok(runningGpt56);
    assert.equal(runningGpt56.ttlMs, 30 * MIN);
    assert.equal(evaluateWarmCacheSnapshot(runningGpt56, { nowMs: NOW }).remainingMs, 30 * MIN);

    // 3. Running on local/uncached providers (Ollama, FreeLLMAPI) stays strictly hidden:
    assert.equal(
      resolveComposerCacheSnapshot({
        snapshot: null,
        frozen: true,
        nowMs: NOW,
        fallbackProvider: "ollama",
        fallbackModel: "qwen3",
      }),
      null,
    );
    assert.equal(
      resolveComposerCacheSnapshot({
        snapshot: null,
        frozen: true,
        nowMs: NOW,
        fallbackProvider: "pi",
        fallbackModel: "FreeLLMAPI/gemini-4-neon",
      }),
      null,
    );

    // 4. Server snapshot with turnInProgress=true while running still yields frozen full TTL:
    const { snapshot: serverRunningSnap } = resolveActiveCacheAwarenessSnapshot({
      provider: "antigravity",
      explicitAgentModel: "gemini-4-neon",
      isRunning: true,
      lastUsage: null,
      liveTurns: [],
      mergedTurns: [],
      entries: [mkUser(1, NOW - 10_000)],
      lastCacheBustSliceTimestampMs: null,
    });
    const resolvedFromServerRunning = resolveComposerCacheSnapshot({
      snapshot: serverRunningSnap,
      frozen: true,
      nowMs: NOW,
    });
    assert.ok(resolvedFromServerRunning);
    assert.equal(
      evaluateWarmCacheSnapshot(resolvedFromServerRunning, { nowMs: NOW }).remainingMs,
      5 * MIN,
    );

    // 5. Turn finishes -> ticks immediately from finishedAtMs even before server snapshot flushes:
    const finishMs = NOW + 180_000;
    const resumedSnap = resolveComposerCacheSnapshot({
      snapshot: serverRunningSnap, // still turnInProgress=true before flush
      frozen: false,
      nowMs: finishMs + 12_000,
      lastFinished: {
        finishedAtMs: finishMs,
        turnStartedAtMs: NOW,
        provider: "antigravity",
        model: "gemini-4-neon",
        accountId: "acc-b",
      },
      selectedProvider: "antigravity",
      selectedModel: "gemini-4-neon",
      selectedAccountId: "acc-b",
    });
    const tickingAdv = evaluateWarmCacheSnapshot(resumedSnap, {
      nowMs: finishMs + 12_000,
      selectedProvider: "antigravity",
      selectedModel: "gemini-4-neon",
      selectedAccountId: "acc-b",
    });
    assert.equal(tickingAdv.active, true);
    assert.equal(tickingAdv.remainingMs, 5 * MIN - 12_000);

    // Switching Google accounts after finish still invalidates immediately:
    const invalidatedAfterFinish = evaluateWarmCacheSnapshot(resumedSnap, {
      nowMs: finishMs + 12_000,
      selectedProvider: "antigravity",
      selectedModel: "gemini-4-neon",
      selectedAccountId: "acc-a",
    });
    assert.equal(invalidatedAfterFinish.active, false);

    // 6. Disabled in settings stays strictly hidden even while running:
    assert.equal(
      resolveComposerCacheSnapshot({
        snapshot: serverRunningSnap,
        settings: { warmCacheAwarenessEnabled: false },
        frozen: true,
        nowMs: NOW,
        fallbackProvider: "antigravity",
      }),
      null,
    );
  });
});
