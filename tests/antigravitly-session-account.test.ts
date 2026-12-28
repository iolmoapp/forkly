import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AGY_ACCOUNT_META_KEY,
  extractAgyAccountIdFromSessionLink,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveAgentAccountIds,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_META_KEY,
} from "../shared/antigravitly-account.ts";

const ACC_INFO = "0dadb3d4-99a8-4e8a-8a43-a876c631a4a4";
const ACC_IOLMO = "9b3d04d1-7354-4c50-99b1-c1b9c3b691d0";
const ACC_OLMO = "c64fd76f-0580-4204-8351-717268c1e0fb";

describe("Forkly Antigravitly quota counter & warm-cache account resolution", () => {
  it("resolves quotaAccountId to latest-used or currently-running account when agyAccountId is unset", () => {
    // Legacy running/idle Antigravity agent with only lastTurnAccountId -> quota stays on iolmoapp.
    const legacyUsed = resolveAgentAccountIds({
      agentProvider: "antigravity",
      metadata: { [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO },
    });
    assert.equal(legacyUsed.quotaAccountId, ACC_IOLMO);
    assert.equal(legacyUsed.configuredAccountId, ACC_IOLMO);
    assert.equal(legacyUsed.activeAccountId, ACC_IOLMO);

    // Currently running Antigravity turn on info.adsvantedge after an earlier turn on iolmoapp ->
    // quota counter follows the currently running account (info.adsvantedge).
    const runningOverridesStaleLastTurn = resolveAgentAccountIds({
      agentProvider: "antigravity",
      metadata: {
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(runningOverridesStaleLastTurn.quotaAccountId, ACC_INFO);
    assert.equal(runningOverridesStaleLastTurn.agyAccountId, ACC_INFO);
    assert.equal(runningOverridesStaleLastTurn.activeAccountId, ACC_IOLMO);

    // First-turn pre-existing agent with empty metadata detected via live session symlink ->
    // quota counter shows the live running isolated account instead of falling back to starred default.
    const fromLiveSymlink = resolveAgentAccountIds({
      agentProvider: "antigravity",
      metadata: {},
      liveDetectedAgyAccountId: ACC_INFO,
    });
    assert.equal(fromLiveSymlink.quotaAccountId, ACC_INFO);
    assert.equal(fromLiveSymlink.agyAccountId, ACC_INFO);
  });

  it("preserves warm-cache invalidation when explicitly switching account on an existing chat", () => {
    const switched = resolveAgentAccountIds({
      agentProvider: "antigravity",
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(switched.quotaAccountId, ACC_OLMO);
    assert.equal(switched.configuredAccountId, ACC_OLMO);
    assert.equal(switched.activeAccountId, ACC_IOLMO);
    assert.notEqual(switched.configuredAccountId, switched.activeAccountId);
  });

  it("resolves Gemini Web & gateway harness accounts without bleeding legacy cross-provider metadata", () => {
    const webRunning = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      metadata: {
        [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_OLMO,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(webRunning.quotaAccountId, ACC_OLMO);
    assert.equal(webRunning.webAccountId, ACC_OLMO);
    assert.equal(webRunning.activeAccountId, ACC_IOLMO);

    const webFromOption = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      metadata: { [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_IOLMO },
      optionAccountId: ACC_INFO,
    });
    assert.equal(webFromOption.quotaAccountId, ACC_INFO);

    // Staged switch from Antigravity chat (iolmoapp) to Gemini (never used in this chat) ->
    // quotaAccountId is null so Forkly uses Gemini's starred default.
    const stagedAgyToGemini = resolveAgentAccountIds({
      agentProvider: "antigravity",
      effectiveProvider: "antigravitly",
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_INFO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_INFO,
      },
    });
    assert.equal(stagedAgyToGemini.quotaAccountId, null);
    assert.equal(stagedAgyToGemini.webAccountId, null);
    assert.equal(stagedAgyToGemini.agyAccountId, ACC_INFO);

    // Staged switch from Gemini chat (iolmoapp) to Antigravity (never used in this chat) ->
    // quotaAccountId is null so Forkly uses Antigravity's starred default.
    const stagedGeminiToAgy = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      effectiveProvider: "antigravity",
      metadata: {
        [WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(stagedGeminiToAgy.quotaAccountId, null);
    assert.equal(stagedGeminiToAgy.agyAccountId, null);
    assert.equal(stagedGeminiToAgy.webAccountId, ACC_IOLMO);
  });

  it("extracts isolated account UUID from Antigravitly session symlink targets", () => {
    assert.equal(
      extractAgyAccountIdFromSessionLink(
        `/Users/alice/.paseo/plugin-data/antigravitly/accounts/${ACC_INFO}/agy-home/.gemini/antigravity-cli`,
      ),
      ACC_INFO,
    );
    assert.equal(
      extractAgyAccountIdFromSessionLink("/Users/alice/.gemini/antigravity-cli"),
      null,
    );
  });
});
