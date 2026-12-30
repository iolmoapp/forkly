import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  AGY_ACCOUNT_META_KEY,
  AGY_ACCOUNT_SELECTED_AT_META_KEY,
  extractAgyAccountIdFromSessionLink,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  resolveAgentAccountIds,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  selectExactAccountHostReports,
  WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_SELECTED_AT_META_KEY,
} from "../shared/antigravitly-account.ts";

const ACC_INFO = "0dadb3d4-99a8-4e8a-8a43-a876c631a4a4";
const ACC_IOLMO = "9b3d04d1-7354-4c50-99b1-c1b9c3b691d0";
const ACC_OLMO = "c64fd76f-0580-4204-8351-717268c1e0fb";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("Forkly Antigravitly starred-default quota sync & strict single-account invariant", () => {
  it("follows the starred default (quotaAccountId=null) for both new and old sessions unless manually selected after last star", () => {
    const oldSession = resolveAgentAccountIds({
      agentProvider: "antigravity",
      activeAgyAccountUpdatedAt: 1000,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(oldSession.quotaAccountId, null);
    assert.equal(oldSession.configuredAccountId, null);
    assert.equal(oldSession.activeAccountId, ACC_IOLMO);

    const manualPick = resolveAgentAccountIds({
      agentProvider: "antigravity",
      activeAgyAccountUpdatedAt: 1000,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
        [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2000,
        [RUNNING_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
    });
    assert.equal(manualPick.quotaAccountId, ACC_OLMO);
    assert.equal(manualPick.configuredAccountId, ACC_OLMO);
    assert.equal(manualPick.activeAccountId, ACC_IOLMO);

    const supersededByStar = resolveAgentAccountIds({
      agentProvider: "antigravity",
      activeAgyAccountUpdatedAt: 3000,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: ACC_OLMO,
        [AGY_ACCOUNT_SELECTED_AT_META_KEY]: 2000,
      },
    });
    assert.equal(supersededByStar.quotaAccountId, null);
    assert.equal(supersededByStar.configuredAccountId, null);
  });

  it("handles Gemini Web manual picks and ignores un-timestamped providerOptions", () => {
    const oldWeb = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      defaultAccountUpdatedAt: 1000,
      metadata: {
        [RUNNING_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
      optionAccountId: ACC_IOLMO,
    });
    assert.equal(oldWeb.quotaAccountId, null);
    assert.equal(oldWeb.activeAccountId, ACC_IOLMO);

    const manualWeb = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      defaultAccountUpdatedAt: 1000,
      metadata: {
        [WEB_ACCOUNT_META_KEY]: ACC_INFO,
        [WEB_ACCOUNT_SELECTED_AT_META_KEY]: 2500,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: ACC_IOLMO,
      },
      optionAccountId: ACC_INFO,
    });
    assert.equal(manualWeb.quotaAccountId, ACC_INFO);
    assert.equal(manualWeb.activeAccountId, ACC_IOLMO);
  });

  it("NEVER falls back to host Antigravity account (iolmoapp) when selected account is a different isolated account (info.adsvantedge)", () => {
    const hostAgyReport = {
      id: "antigravity:host-key",
      sourceId: "antigravity",
      account: { label: "iolmoapp@gmail.com" },
    };
    const infoReportId = `antigravitly-agy-accounts:${sha256(`antigravitly:agy:${ACC_INFO}`)}`;
    const infoIsolatedReport = {
      id: infoReportId,
      sourceId: "antigravitly-agy-accounts",
      account: { label: "info.adsvantedge@gmail.com" },
    };

    const exactHit = selectExactAccountHostReports({
      hostReports: [hostAgyReport, infoIsolatedReport],
      provider: "antigravity",
      targetAccountId: ACC_INFO,
      expectedReportId: infoReportId,
      targetAccountEmail: "info.adsvantedge@gmail.com",
      hostAgyEmail: "iolmoapp@gmail.com",
    });
    assert.equal(exactHit.length, 1);
    assert.equal(exactHit[0]?.id, infoReportId);

    // Screenshot 2 regression: missing isolated report MUST return [], NEVER iolmoapp!
    const cacheMiss = selectExactAccountHostReports({
      hostReports: [hostAgyReport],
      provider: "antigravity",
      targetAccountId: ACC_INFO,
      expectedReportId: infoReportId,
      targetAccountEmail: "info.adsvantedge@gmail.com",
      hostAgyEmail: "iolmoapp@gmail.com",
    });
    assert.equal(cacheMiss.length, 0);

    // When iolmoapp IS selected, hostAgy matches canonically.
    const hostMatch = selectExactAccountHostReports({
      hostReports: [hostAgyReport, infoIsolatedReport],
      provider: "antigravity",
      targetAccountId: ACC_IOLMO,
      expectedReportId: `antigravitly-agy-accounts:${sha256(`antigravitly:agy:${ACC_IOLMO}`)}`,
      targetAccountEmail: "i.olmo.app@googlemail.com",
      hostAgyEmail: "iolmoapp@gmail.com",
    });
    assert.equal(hostMatch.length, 1);
    assert.equal(hostMatch[0]?.id, hostAgyReport.id);
  });

  it("NEVER falls back to a different Gemini Web account when target account report is missing", () => {
    const iolmoGeminiReport = {
      id: `antigravitly-gemini-web:${sha256(`antigravitly:gemini-web:${ACC_IOLMO}`)}`,
      sourceId: "antigravitly-gemini-web",
      account: { label: "iolmoapp@gmail.com" },
    };

    const miss = selectExactAccountHostReports({
      hostReports: [iolmoGeminiReport],
      provider: "antigravitly",
      targetAccountId: ACC_INFO,
      expectedReportId: `antigravitly-gemini-web:${sha256(`antigravitly:gemini-web:${ACC_INFO}`)}`,
      targetAccountEmail: "info.adsvantedge@gmail.com",
      hostAgyEmail: null,
    });
    assert.equal(miss.length, 0);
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
