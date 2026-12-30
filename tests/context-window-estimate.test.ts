import assert from "node:assert/strict";
import test from "node:test";
import {
  computeStagedCutUsedTokens,
  estimateBaseOverheadTokens,
  estimateTextTokens,
  type ContextEstimateEntryLike,
  type FirstTurnUsageLike,
} from "../shared/context-window-estimate.ts";

function makeEntries(count: number, bodyLen = 400): ContextEstimateEntryLike[] {
  const out: ContextEstimateEntryLike[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push({
      item: { type: "user_message", text: `User turn ${i + 1}: ${"u".repeat(bodyLen)}` },
    });
    out.push({
      item: { type: "assistant_message", text: `Assistant turn ${i + 1}: ${"a".repeat(bodyLen)}` },
    });
  }
  return out;
}

test("estimateBaseOverheadTokens preserves high system prompt + MCP + skills overhead above 35k", () => {
  const entries = makeEntries(4, 350);
  const firstTurn: FirstTurnUsageLike = {
    userText: "User turn 1: " + "u".repeat(350),
    firstStepPromptTokens: 78_200,
  };

  const base = estimateBaseOverheadTokens({
    originalFirstTurn: firstTurn,
    entries,
    fullUsedTokens: 96_000,
    maxTokens: 200_000,
  });

  // Turn 1 user prompt is ~104 tokens; overhead must stay ~78k instead of dropping to 8k.
  assert.ok(base >= 77_000 && base <= 78_200, `expected ~78k overhead, got ${base}`);

  const cutUsed = computeStagedCutUsedTokens({
    baseOverheadTokens: base,
    slicedPromptTokens: estimateTextTokens("short kept turn"),
    fullUsedTokens: 96_000,
    appliedAnchorKey: null,
    entries,
    startIndex: 6,
    firstUserIndex: 0,
  });

  // Context wheel after cutting must retain the full 78k system/tool overhead + kept turns, never an unreal 10k!
  assert.ok(cutUsed >= 77_500 && cutUsed < 96_000, `expected realistic cutUsed ~78k, got ${cutUsed}`);
});

test("estimateBaseOverheadTokens falls back to token conservation when Turn 1 usage is missing", () => {
  const entries = makeEntries(3, 350); // ~750 tokens of conversation total
  const base = estimateBaseOverheadTokens({
    originalFirstTurn: undefined,
    entries,
    fullUsedTokens: 68_000,
    maxTokens: 200_000,
  });

  // Conservation: 68,000 total - ~750 conversation ≈ 67,250 fixed system/tool overhead.
  assert.ok(base >= 65_000 && base <= 68_000, `expected conserved overhead ~67k, got ${base}`);
});

test("estimateBaseOverheadTokens subtracts previously injected Forkly context prompt on re-cut", () => {
  const entries = makeEntries(3, 350);
  const prevPrompt = "x".repeat(35_000); // ~10,000 tokens of previously injected <forkly-active-context>
  const liveTurn1: FirstTurnUsageLike = {
    userText: "follow up",
    firstStepPromptTokens: 60_000, // 50k system + 10k prev context + tiny user msg
  };

  const base = estimateBaseOverheadTokens({
    originalFirstTurn: liveTurn1,
    entries,
    fullUsedTokens: 62_000,
    maxTokens: 200_000,
    previousAppliedPromptChars: prevPrompt.length,
  });

  assert.ok(base >= 49_500 && base <= 50_200, `expected ~50k pure system overhead, got ${base}`);
});
