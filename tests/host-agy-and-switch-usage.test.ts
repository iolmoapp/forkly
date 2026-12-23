import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getContextWindowDataRpc,
  getListingAssetsRpc,
} from "../shared/contracts.ts";
import {
  canonicalizeGoogleEmailForMatch,
  findUnlabeledHostAgyPropKind,
  formatHostAntigravityAccountLabel,
  patchHostAgyLabelInProps,
} from "../shared/host-agy-usage.ts";

describe("Host Antigravity usage labeling & staged provider switch RPCs", () => {
  it("formats host Antigravity account label using canonical Google email matching", () => {
    assert.equal(
      canonicalizeGoogleEmailForMatch("i.olmo.app+test@googlemail.com"),
      "iolmoapp@gmail.com",
    );
    assert.equal(
      formatHostAntigravityAccountLabel("iolmoapp@gmail.com", [
        { email: "info.adsvantedge@gmail.com", label: "info.adsvantedge" },
        { email: "i.olmoapp@gmail.com", label: "iolmoapp" },
      ]),
      "iolmoapp (iolmoapp@gmail.com)",
    );
    assert.equal(
      formatHostAntigravityAccountLabel("alice.dev@example.com", []),
      "alice.dev (alice.dev@example.com)",
    );
    assert.equal(formatHostAntigravityAccountLabel("not-an-email", []), null);
  });

  it("injects host Antigravity label across top-level, nested, array, and flat card prop shapes", () => {
    const label = "iolmoapp (iolmoapp@gmail.com)";
    const baseEntry = {
      id: "antigravity:d7ad856b4f46",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };

    // 1. Top-level UsageReportEntry props
    assert.deepEqual(findUnlabeledHostAgyPropKind(baseEntry), { kind: "top" });
    const patchedTop = patchHostAgyLabelInProps(baseEntry, label);
    assert.equal((patchedTop.account as { label?: string }).label, label);

    // 2. Nested entry prop (e.g. UsageCard({ entry }))
    const nestedProps = { entry: baseEntry, refreshable: true };
    assert.deepEqual(findUnlabeledHostAgyPropKind(nestedProps), { kind: "nested", key: "entry" });
    const patchedNested = patchHostAgyLabelInProps(nestedProps, label);
    assert.equal(
      ((patchedNested.entry as { account?: { label?: string } }).account)?.label,
      label,
    );

    // 3. Array of usage reports (e.g. UsageSection({ reports }))
    const extraEntry = {
      id: "antigravitly-agy-accounts:abc123",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "info.adsvantedge (info.adsvantedge@gmail.com)" },
      report: { status: "available", windows: [] },
    };
    const arrayProps = { reports: [baseEntry, extraEntry] };
    assert.deepEqual(findUnlabeledHostAgyPropKind(arrayProps), { kind: "array", key: "reports" });
    const patchedArray = patchHostAgyLabelInProps(arrayProps, label);
    const reports = patchedArray.reports as Array<{ account?: { label?: string } }>;
    assert.equal(reports[0]?.account?.label, label);
    assert.equal(reports[1]?.account?.label, "info.adsvantedge (info.adsvantedge@gmail.com)");

    // 4. Flat destructured UsageCard props
    const flatProps = {
      reportId: "antigravity:d7ad856b4f46",
      sourceLabel: "Antigravity",
      accountLabel: null,
    };
    assert.deepEqual(findUnlabeledHostAgyPropKind(flatProps), { kind: "flat" });
    const patchedFlat = patchHostAgyLabelInProps(flatProps, label);
    assert.equal(patchedFlat.accountLabel, label);

    // 5. Already-labeled or non-antigravity entries are untouched
    const alreadyLabeled = { ...baseEntry, account: { label: "Existing (a@b.com)" } };
    assert.equal(findUnlabeledHostAgyPropKind(alreadyLabeled), null);
    assert.equal(patchHostAgyLabelInProps(alreadyLabeled, label), alreadyLabeled);
    assert.equal(findUnlabeledHostAgyPropKind(extraEntry), null);
  });

  it("validates selectedProvider on getContextWindowDataRpc and hostAgyAccountLabel on getListingAssetsRpc", () => {
    const parsedInput = getContextWindowDataRpc.input.parse({
      agentId: "agent-123",
      selectedProvider: "antigravity",
      selectedAccountId: "acc-1",
      selectedModel: "gemini-neon",
    });
    assert.equal(parsedInput.selectedProvider, "antigravity");

    const parsedAssets = getListingAssetsRpc.output.parse({
      iconUri: null,
      media: [],
      overview: "",
      version: "1.5.5",
      description: "Forkly",
      hostAgyAccountLabel: "iolmoapp (iolmoapp@gmail.com)",
    });
    assert.equal(parsedAssets.hostAgyAccountLabel, "iolmoapp (iolmoapp@gmail.com)");
  });
});
