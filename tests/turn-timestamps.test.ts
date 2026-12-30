import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeRestoredTurnTimestamps,
  padZeroHourInTimeString,
  resolveEffectiveTurnTiming,
  resolveSwappedTurnTimingLabels,
  shouldInterceptTurnTimingPressable,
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

  it("swaps default timestamp and hovered Worked-for labels exactly once across Unistyles -> RNW Pressable forwarding", () => {
    const marked = new WeakSet<object>();
    const isTimingLabel = (node: unknown): boolean =>
      Boolean(
        node &&
          typeof node === "object" &&
          (node as { props?: { testID?: string } }).props?.testID === "turn-footer-timing-label",
      );
    const isAlreadySwapped = (node: unknown): boolean =>
      typeof node === "object" && node !== null && marked.has(node);

    function simulateRender(hovered: boolean, formattedTimestamp: string | null) {
      // Paseo AssistantTurnFooter constructs [defaultChild, hoverChild] with hidden/visible toggled by `hovered`.
      const rawChildren = [
        {
          props: {
            testID: hovered ? undefined : "turn-footer-timing-label",
            "aria-hidden": hovered,
            children: "Worked for 10m 55s",
          },
        },
        {
          props: {
            testID: hovered ? "turn-footer-timing-label" : undefined,
            "aria-hidden": !hovered,
            children: "5:46",
          },
        },
      ];

      // Pass 1: outer Unistyles.Pressable MUST be intercepted and swapped.
      assert.equal(
        shouldInterceptTurnTimingPressable({
          hasOnHoverIn: true,
          children: rawChildren,
          isTimingLabel,
          isAlreadySwapped,
        }),
        true,
      );

      const swapped = resolveSwappedTurnTimingLabels({
        firstText: rawChildren[0]!.props.children,
        secondText: rawChildren[1]!.props.children,
        formattedTimestamp,
        accessibilityLabel: "Worked for 10m 55s, ended 5:46",
        padZeroHour: padZeroHourInTimeString,
      });
      assert.ok(swapped);

      const nextFirst = { props: { ...rawChildren[0]!.props, children: swapped.firstLabel } };
      const nextSecond = { props: { ...rawChildren[1]!.props, children: swapped.secondLabel } };
      marked.add(nextFirst);
      marked.add(nextSecond);
      const forwardedChildren = [nextFirst, nextSecond];

      // Pass 2: Unistyles.Pressable forwards { ...t, children: forwardedChildren } into RNW.Pressable.
      // MUST NOT be intercepted a second time (which previously overwrote both slots with the timestamp).
      assert.equal(
        shouldInterceptTurnTimingPressable({
          hasOnHoverIn: true,
          children: forwardedChildren,
          isTimingLabel,
          isAlreadySwapped,
        }),
        false,
      );

      const visibleChild = forwardedChildren.find((c) => c.props["aria-hidden"] === false)!;
      const hiddenChild = forwardedChildren.find((c) => c.props["aria-hidden"] === true)!;
      return {
        visibleText: visibleChild.props.children,
        hiddenText: hiddenChild.props.children,
        accessibilityLabel: swapped.accessibilityLabel,
      };
    }

    // With formatted DD/MM/YYYY HH:MM timestamp from FooterTimestampCtx:
    const unhovered = simulateRender(false, "30/12/2026 17:46");
    assert.equal(unhovered.visibleText, "30/12/2026 17:46");
    assert.equal(unhovered.hiddenText, "Worked for 10m 55s");
    assert.equal(unhovered.accessibilityLabel, "Worked for 10m 55s, ended 30/12/2026 17:46");

    const hovered = simulateRender(true, "30/12/2026 17:46");
    assert.equal(hovered.visibleText, "Worked for 10m 55s");
    assert.equal(hovered.hiddenText, "30/12/2026 17:46");

    // Without FooterTimestampCtx (fallback zero-padded timestamp):
    const fallbackUnhovered = simulateRender(false, null);
    assert.equal(fallbackUnhovered.visibleText, "05:46");
    assert.equal(fallbackUnhovered.hiddenText, "Worked for 10m 55s");
    assert.equal(fallbackUnhovered.accessibilityLabel, "Worked for 10m 55s, ended 05:46");

    const fallbackHovered = simulateRender(true, null);
    assert.equal(fallbackHovered.visibleText, "Worked for 10m 55s");
    assert.equal(fallbackHovered.hiddenText, "05:46");
  });
});
