import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getContextWindowDataRpc,
  getListingAssetsRpc,
  shouldAttemptNativeRewind,
} from "../shared/contracts.ts";
import {
  canonicalizeGoogleEmailForMatch,
  extractEmailOnlyLabel,
  findUnlabeledHostAgyPropKind,
  formatHostAntigravityAccountLabel,
  isSafeUsageWrapperTarget,
  patchHostAgyLabelInProps,
} from "../shared/host-agy-usage.ts";

describe("Host Antigravity usage labeling, email-only normalization & Antigravitly ordering", () => {
  it("formats host Antigravity account label as email-only and strips wrapped labels", () => {
    assert.equal(
      canonicalizeGoogleEmailForMatch("i.olmo.app+test@googlemail.com"),
      "iolmoapp@gmail.com",
    );
    assert.equal(
      formatHostAntigravityAccountLabel("iolmoapp@gmail.com", [
        { email: "info.adsvantedge@gmail.com", label: "info.adsvantedge" },
        { email: "i.olmoapp@gmail.com", label: "iolmoapp" },
      ]),
      "iolmoapp@gmail.com",
    );
    assert.equal(
      formatHostAntigravityAccountLabel("Alice.Dev@Example.com", []),
      "alice.dev@example.com",
    );
    assert.equal(formatHostAntigravityAccountLabel("not-an-email", []), null);
    assert.equal(
      extractEmailOnlyLabel("iolmoapp (iolmoapp@gmail.com)"),
      "iolmoapp@gmail.com",
    );
    assert.equal(
      extractEmailOnlyLabel("info.adsvantedge@gmail.com"),
      "info.adsvantedge@gmail.com",
    );
  });

  it("injects email-only host Antigravity label across top-level, nested, array, view, and flat card props", () => {
    const label = "iolmoapp@gmail.com";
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

    // 3. Flat destructured UsageCard props
    const flatProps = {
      reportId: "antigravity:d7ad856b4f46",
      sourceLabel: "Antigravity",
      accountLabel: null,
    };
    assert.deepEqual(findUnlabeledHostAgyPropKind(flatProps), { kind: "flat" });
    const patchedFlat = patchHostAgyLabelInProps(flatProps, label);
    assert.equal(patchedFlat.accountLabel, label);

    // 4. Already email-only single card is untouched
    const alreadyClean = { ...baseEntry, account: { label: "iolmoapp@gmail.com" } };
    assert.equal(findUnlabeledHostAgyPropKind(alreadyClean), null);
    assert.equal(patchHostAgyLabelInProps(alreadyClean, label), alreadyClean);

    // 5. Legacy wrapped "name (email)" label on single card is normalized to email-only
    const legacyWrapped = {
      ...baseEntry,
      account: { label: "iolmoapp (iolmoapp@gmail.com)" },
    };
    assert.deepEqual(findUnlabeledHostAgyPropKind(legacyWrapped), { kind: "top" });
    const unwrapped = patchHostAgyLabelInProps(legacyWrapped, label);
    assert.equal((unwrapped.account as { label?: string }).label, "iolmoapp@gmail.com");
  });

  it("orders all Antigravity accounts first then all Gemini accounts matching Antigravitly account order", () => {
    const accountOrder = [
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ];
    const claudeCard = {
      id: "claude:1",
      sourceId: "claude",
      sourceLabel: "Claude",
      account: { label: "user@anthropic.test" },
      report: { status: "available", windows: [] },
    };
    const hostAgy = {
      id: "antigravity:d7ad856b4f46",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };
    const agyInfo = {
      id: "antigravitly-agy-accounts:info",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "info.adsvantedge (info.adsvantedge@gmail.com)" },
      report: { status: "available", windows: [] },
    };
    const agyOlmo = {
      id: "antigravitly-agy-accounts:olmo",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "olmopallaroni@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemOlmo = {
      id: "antigravitly-gemini-web:olmo",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "olmopallaroni@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemIolmo = {
      id: "antigravitly-gemini-web:iolmo",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "iolmoapp@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const gemInfo = {
      id: "antigravitly-gemini-web:info",
      sourceId: "antigravitly-gemini-web",
      sourceLabel: "Gemini",
      account: { label: "info.adsvantedge@gmail.com" },
      report: { status: "available", windows: [] },
    };

    // Scrambled input (hostAgy unlabeled first, Gemini mixed before Antigravity, unrelated Claude preserved)
    const arrayProps = {
      reports: [hostAgy, gemOlmo, agyOlmo, claudeCard, gemInfo, agyInfo, gemIolmo],
    };
    assert.deepEqual(findUnlabeledHostAgyPropKind(arrayProps), { kind: "array", key: "reports" });
    const patched = patchHostAgyLabelInProps(arrayProps, "iolmoapp@gmail.com", accountOrder);
    const out = patched.reports as Array<{ sourceId: string; account?: { label?: string } }>;
    assert.deepEqual(
      out.map((r) => `${r.sourceId}:${r.account?.label}`),
      [
        "antigravitly-agy-accounts:info.adsvantedge@gmail.com",
        "antigravity:iolmoapp@gmail.com",
        "antigravitly-agy-accounts:olmopallaroni@gmail.com",
        "antigravitly-gemini-web:info.adsvantedge@gmail.com",
        "antigravitly-gemini-web:iolmoapp@gmail.com",
        "antigravitly-gemini-web:olmopallaroni@gmail.com",
        "claude:user@anthropic.test",
      ],
    );

    // Calling again on already-ordered & normalized props preserves referential identity.
    const secondPass = patchHostAgyLabelInProps(patched, "iolmoapp@gmail.com", accountOrder);
    assert.equal(secondPass, patched);

    // Works inside UsageBody/UsageSection `view: { kind: "ready", reports }` props too.
    const viewProps = { view: { kind: "ready", reports: [hostAgy, agyInfo, gemIolmo, gemInfo] } };
    assert.deepEqual(findUnlabeledHostAgyPropKind(viewProps), { kind: "view" });
    const patchedView = patchHostAgyLabelInProps(viewProps, "iolmoapp@gmail.com", accountOrder);
    const viewOut = (
      patchedView.view as { reports: Array<{ sourceId: string; account?: { label?: string } }> }
    ).reports;
    assert.deepEqual(
      viewOut.map((r) => `${r.sourceId}:${r.account?.label}`),
      [
        "antigravitly-agy-accounts:info.adsvantedge@gmail.com",
        "antigravity:iolmoapp@gmail.com",
        "antigravitly-gemini-web:info.adsvantedge@gmail.com",
        "antigravitly-gemini-web:iolmoapp@gmail.com",
      ],
    );

    // Respects non-alphabetical custom Antigravitly order (e.g. olmopallaroni first).
    const customOrder = [
      "olmopallaroni@gmail.com",
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
    ];
    const customPatched = patchHostAgyLabelInProps(
      { reports: [hostAgy, agyInfo, agyOlmo, gemInfo, gemIolmo, gemOlmo] },
      "iolmoapp@gmail.com",
      customOrder,
    );
    const customOut = customPatched.reports as Array<{
      sourceId: string;
      account?: { label?: string };
    }>;
    assert.deepEqual(
      customOut.map((r) => `${r.sourceId}:${r.account?.label}`),
      [
        "antigravitly-agy-accounts:olmopallaroni@gmail.com",
        "antigravitly-agy-accounts:info.adsvantedge@gmail.com",
        "antigravity:iolmoapp@gmail.com",
        "antigravitly-gemini-web:olmopallaroni@gmail.com",
        "antigravitly-gemini-web:info.adsvantedge@gmail.com",
        "antigravitly-gemini-web:iolmoapp@gmail.com",
      ],
    );
  });

  it("never wraps ScrollView, FlatList, DraggableList, forwardRef, or ref-bearing elements inside Gesture Handler", () => {
    const hostAgy = {
      id: "antigravity:host",
      sourceId: "antigravity",
      sourceLabel: "Antigravity",
      account: {},
      report: { status: "available", windows: [] },
    };
    const agyInfo = {
      id: "antigravitly-agy-accounts:info",
      sourceId: "antigravitly-agy-accounts",
      sourceLabel: "Antigravity",
      account: { label: "info.adsvantedge@gmail.com" },
      report: { status: "available", windows: [] },
    };
    const reports = [hostAgy, agyInfo];

    // FlatList/DraggableList `data` and CellRenderer `item` are excluded.
    assert.equal(findUnlabeledHostAgyPropKind({ data: reports, testID: "usage-list" }), null);
    assert.equal(findUnlabeledHostAgyPropKind({ item: hostAgy, index: 0 }), null);

    class FakeScrollView {}
    (FakeScrollView.prototype as { isReactComponent?: object }).isReactComponent = {};
    const FakeForwardRef = { $$typeof: Symbol.for("react.forward_ref"), render: () => null };
    const FakeMemoFn = { $$typeof: Symbol.for("react.memo"), type: () => null };
    const PlainUsageList = () => null;

    assert.equal(isSafeUsageWrapperTarget(FakeScrollView, { reports }), false);
    assert.equal(isSafeUsageWrapperTarget(FakeForwardRef, { reports }), false);
    assert.equal(isSafeUsageWrapperTarget(PlainUsageList, { reports, ref: { current: null } }), false);
    assert.equal(isSafeUsageWrapperTarget(PlainUsageList, { reports, onScroll: () => {} }), false);
    assert.equal(isSafeUsageWrapperTarget(PlainUsageList, { reports, renderItem: () => null }), false);
    assert.equal(isSafeUsageWrapperTarget(PlainUsageList, { reports, collapsable: false }), false);
    assert.equal(isSafeUsageWrapperTarget(PlainUsageList, { serverId: "srv_1", reports }), true);
    assert.equal(isSafeUsageWrapperTarget(FakeMemoFn, { serverId: "srv_1", entry: hostAgy }), true);
  });

  it("validates selectedProvider on getContextWindowDataRpc and hostAgyAccountLabel/antigravitlyAccountOrder on getListingAssetsRpc", () => {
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
      version: "1.5.8",
      description: "Forkly",
      hostAgyAccountLabel: "iolmoapp@gmail.com",
      antigravitlyAccountOrder: [
        "info.adsvantedge@gmail.com",
        "iolmoapp@gmail.com",
        "olmopallaroni@gmail.com",
      ],
    });
    assert.equal(parsedAssets.hostAgyAccountLabel, "iolmoapp@gmail.com");
    assert.deepEqual(parsedAssets.antigravitlyAccountOrder, [
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ]);
  });

  it("routes Antigravity, Gemini, Codex, Claude Code, pre-switch, and closed chats directly to Forkly rewind (preventing native error toast)", () => {
    for (const provider of ["antigravity", "antigravitly", "codex", "claude"]) {
      assert.equal(
        shouldAttemptNativeRewind({
          provider,
          supportsRewindConversation: true,
          hasNativeMessageId: true,
        }),
        false,
      );
    }
    // Active Pi and OpenCode chats with native rewind capability use native-first rewind.
    assert.equal(
      shouldAttemptNativeRewind({
        provider: "pi",
        supportsRewindConversation: true,
        hasNativeMessageId: true,
      }),
      true,
    );
    assert.equal(
      shouldAttemptNativeRewind({
        provider: "opencode",
        supportsRewindConversation: true,
        hasNativeMessageId: true,
      }),
      true,
    );
    // Hibernated/closed or pre-switch Pi/OpenCode messages also route straight to Forkly.
    assert.equal(
      shouldAttemptNativeRewind({
        provider: "pi",
        isClosed: true,
        supportsRewindConversation: true,
        hasNativeMessageId: true,
      }),
      false,
    );
    assert.equal(
      shouldAttemptNativeRewind({
        provider: "opencode",
        isPreSwitch: true,
        supportsRewindConversation: true,
        hasNativeMessageId: true,
      }),
      false,
    );
  });

  it("prevents duplicate host Antigravity email labels and repairs cross-host collisions from accountOrder", () => {
    const order = [
      "info.adsvantedge@gmail.com",
      "iolmoapp@gmail.com",
      "olmopallaroni@gmail.com",
    ];
    const viewProps = {
      serverId: "srv_mac",
      view: {
        kind: "ready",
        reports: [
          {
            id: "antigravity:host",
            sourceId: "antigravity",
            account: { label: "info.adsvantedge@gmail.com" },
            report: { status: "available", windows: [] },
          },
          {
            id: "antigravitly-agy-accounts:info",
            sourceId: "antigravitly-agy-accounts",
            account: { label: "info.adsvantedge@gmail.com" },
            report: { status: "available", windows: [] },
          },
          {
            id: "antigravitly-agy-accounts:olmo",
            sourceId: "antigravitly-agy-accounts",
            account: { label: "olmopallaroni@gmail.com" },
            report: { status: "available", windows: [] },
          },
        ],
      },
    };
    const patched = patchHostAgyLabelInProps(viewProps, "info.adsvantedge@gmail.com", order);
    const reports = (patched.view as { reports: Array<{ account?: { label?: string } }> }).reports;
    assert.deepEqual(
      reports.map((r) => r.account?.label),
      [
        "info.adsvantedge@gmail.com",
        "iolmoapp@gmail.com",
        "olmopallaroni@gmail.com",
      ],
    );
  });
});
