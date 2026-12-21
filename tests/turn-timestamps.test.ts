import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeRestoredTurnTimestamps,
  resolveEffectiveTurnTiming,
} from "../shared/turn-metrics.ts";

describe("Worked-for Turn Timestamp Restoration on Fork & Rewind", () => {
  it("restores monotonic non-user timestamps ending at exact source endMs (prevents 91h 3m import drift)", () => {
    // Reproduces the exact reported bug: user turn on Dec 17 23:18:02, finished 5m 50.8s later,
    // imported 91h 3m later on Dec 21 18:22:02.
    const startMs = Date.parse("2026-12-17T23:18:02.864Z");
    const endMs = Date.parse("2026-12-17T23:23:53.673Z");
    const importStamp = Date.parse("2026-12-21T18:22:02.455Z");

    const restored = computeRestoredTurnTimestamps({
      startMs,
      endMs,
      nonUserItemTypes: ["reasoning", "tool_call", "tool_call", "assistant_message"],
      sourceAssistantMs: [endMs],
      existingNonUserMs: [importStamp, importStamp, importStamp, importStamp],
    });

    assert.equal(restored.length, 4);
    assert.equal(restored[3], endMs);
    for (let i = 0; i < restored.length; i += 1) {
      const ts = restored[i]!;
      assert.ok(ts >= startMs && ts <= endMs, `index ${i} out of [startMs, endMs]`);
      if (i > 0) assert.ok(ts >= restored[i - 1]!, `index ${i} must be monotonic`);
    }
    assert.equal(restored[3]! - startMs, endMs - startMs);
  });

  it("preserves exact timestamps for multiple assistant_message rows within a turn", () => {
    const startMs = 1_700_000_000_000;
    const asst1Ms = startMs + 10_000;
    const asst2Ms = startMs + 45_000;

    const restored = computeRestoredTurnTimestamps({
      startMs,
      endMs: asst2Ms,
      nonUserItemTypes: ["reasoning", "assistant_message", "tool_call", "assistant_message"],
      sourceAssistantMs: [asst1Ms, asst2Ms],
    });

    assert.equal(restored[1], asst1Ms);
    assert.equal(restored[3], asst2Ms);
    assert.ok(restored[0]! > startMs && restored[0]! < asst1Ms);
    assert.ok(restored[2]! > asst1Ms && restored[2]! < asst2Ms);
  });

  it("clamps batch-stamped import rows to startMs when endMs is missing so duration never explodes", () => {
    const startMs = Date.parse("2026-12-17T23:18:02.864Z");
    const importStamp = Date.parse("2026-12-21T18:22:02.455Z");

    const restored = computeRestoredTurnTimestamps({
      startMs,
      endMs: null,
      nonUserItemTypes: ["reasoning", "assistant_message"],
      existingNonUserMs: [importStamp, importStamp],
    });

    assert.deepEqual(restored, [startMs, startMs]);
  });

  it("repairs corrupted 91h 3m footer duration live from native elapsedMs while leaving healthy turns untouched", () => {
    const corruptedDurationMs = 91 * 3600_000 + 3 * 60_000;
    const nativeElapsedMs = 5 * 60_000 + 50_809;
    const trueCompletedAt = Date.parse("2026-12-17T23:23:53.673Z");
    const bogusCompletedAt = Date.parse("2026-12-21T18:22:02.455Z");

    const repaired = resolveEffectiveTurnTiming({
      durationMs: corruptedDurationMs,
      completedAtMs: bogusCompletedAt,
      nativeElapsedMs,
      nativeCompletedAtMs: trueCompletedAt,
    });
    assert.equal(repaired.corrected, true);
    assert.equal(repaired.durationMs, nativeElapsedMs);
    assert.equal(repaired.completedAtMs, trueCompletedAt);

    // Healthy live turn (2s difference) stays untouched.
    const healthy = resolveEffectiveTurnTiming({
      durationMs: nativeElapsedMs + 2_000,
      completedAtMs: trueCompletedAt + 2_000,
      nativeElapsedMs,
      nativeCompletedAtMs: trueCompletedAt,
    });
    assert.equal(healthy.corrected, false);
    assert.equal(healthy.durationMs, nativeElapsedMs + 2_000);
  });
});
