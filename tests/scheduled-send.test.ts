import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AGY_ACCOUNT_META_KEY,
  AGY_ACCOUNT_SELECTED_AT_META_KEY,
  resolveAgentAccountIds,
  WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_SELECTED_AT_META_KEY,
} from "../shared/antigravitly-account.ts";
import {
  applyScheduledSendUpdate,
  buildScheduledAccountPinMetadata,
  buildSchedulePresets,
  computeTargetMsForDelayMinutes,
  formatLocalDateInput,
  formatLocalTimeInput,
  formatRelativeScheduleCountdown,
  formatScheduleDelayMinutes,
  parseLocalDateTimeInputs,
  scheduleMinutesToRatio,
  scheduleRatioToMinutes,
  serializeComposerAttachmentsForSchedule,
  shouldTriggerScheduleShortcut,
  targetMsToDelayMinutes,
} from "../shared/scheduled-send.ts";
import { getScheduleDefaultsRpc, updateScheduledSendRpc } from "../shared/contracts.ts";

const ACC_INFO = "0dadb3d4-99a8-4e8a-8a43-a876c631a4a4";
const ACC_IOLMO = "9b3d04d1-7354-4c50-99b1-c1b9c3b691d0";

describe("Forkly Scheduled Send pure helpers & Antigravitly account pinning", () => {
  it("parses and round-trips local date and time inputs and rejects invalid calendar dates", () => {
    const sample = new Date(2026, 11, 30, 21, 45, 0, 0).getTime();
    const dStr = formatLocalDateInput(sample);
    const tStr = formatLocalTimeInput(sample);
    assert.equal(dStr, "2026-12-30");
    assert.equal(tStr, "21:45");
    assert.equal(parseLocalDateTimeInputs(dStr, tStr), sample);

    // Reject impossible dates like Feb 30 or hour 25.
    assert.equal(parseLocalDateTimeInputs("2026-02-30", "10:00"), null);
    assert.equal(parseLocalDateTimeInputs("2026-12-30", "25:00"), null);
    assert.equal(parseLocalDateTimeInputs("bad", "10:00"), null);
  });

  it("includes a highlighted Quota reset +1m preset when nextQuotaResetAt is in the future", () => {
    const now = new Date(2026, 11, 30, 17, 36, 0, 0).getTime();
    const resetIso = new Date(now + 61 * 60_000).toISOString();
    const presets = buildSchedulePresets(now, resetIso);
    assert.equal(presets[0]?.id, "quota-reset");
    assert.equal(presets[0]?.highlight, true);
    assert.equal(presets[0]?.targetMs, Date.parse(resetIso) + 60_000);

    // Past reset time is omitted cleanly.
    const pastPresets = buildSchedulePresets(now, new Date(now - 60_000).toISOString());
    assert.equal(pastPresets.some((p) => p.id === "quota-reset"), false);
  });

  it("formats relative countdown labels cleanly", () => {
    const now = 1_700_000_000_000;
    assert.equal(formatRelativeScheduleCountdown(now - 1000, now), "sending now");
    assert.equal(formatRelativeScheduleCountdown(now + 45_000, now), "in 45s");
    assert.equal(formatRelativeScheduleCountdown(now + 125_000, now), "in 2m 5s");
    assert.equal(formatRelativeScheduleCountdown(now + 20 * 60_000, now), "in 20m");
    assert.equal(formatRelativeScheduleCountdown(now + 90 * 60_000, now), "in 1h 30m");
  });

  it("matches Cmd/Ctrl+Enter when sendShortcut is enter and Cmd/Ctrl+Shift+Enter when mod-enter", () => {
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", metaKey: true }, "enter"),
      true,
    );
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", ctrlKey: true }, "enter"),
      true,
    );
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter" }, "enter"),
      false,
    );
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", metaKey: true, shiftKey: true }, "enter"),
      false,
    );

    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", metaKey: true }, "mod-enter"),
      false,
    );
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", metaKey: true, shiftKey: true }, "mod-enter"),
      true,
    );
    assert.equal(
      shouldTriggerScheduleShortcut({ key: "Enter", ctrlKey: true, shiftKey: true }, "mod-enter"),
      true,
    );
  });

  it("serializes workspace file, uploaded file, and inline image composer attachments", () => {
    const res = serializeComposerAttachmentsForSchedule([
      {
        kind: "workspace_file",
        path: "src/app.ts",
        selection: { kind: "line_range", startLine: 10, endLine: 25 },
      },
      {
        kind: "agent_attachment",
        attachment: { type: "uploaded_file", id: "u1", fileName: "shot.png", path: "/tmp/shot.png" },
      },
      {
        kind: "image",
        data: "YWJj",
        mimeType: "image/png",
      },
    ]);
    assert.equal(res.attachments.length, 2);
    assert.deepEqual(res.attachments[0], {
      type: "text",
      text: "Workspace file: src/app.ts\nLines: 10-25",
    });
    assert.equal(res.images.length, 1);
    assert.deepEqual(res.images[0], { data: "YWJj", mimeType: "image/png" });
  });

  it("pins frozen Antigravitly account with timestamp strictly newer than later starred default changes", () => {
    // Scheduled send froze ACC_IOLMO at t=1000; user starred ACC_INFO at t=5000; fires at t=4000 (clock skew) or t=6000.
    const agyPin = buildScheduledAccountPinMetadata({
      accountId: ACC_IOLMO,
      accountKind: "antigravity",
      defaultAccountUpdatedAt: 1000,
      activeAgyAccountUpdatedAt: 5000,
      nowMs: 4000,
    });
    assert.equal(agyPin[AGY_ACCOUNT_META_KEY], ACC_IOLMO);
    assert.ok(Number(agyPin[AGY_ACCOUNT_SELECTED_AT_META_KEY]) > 5000);

    // Verify Forkly/Antigravitly resolution honors the scheduled pin over the newer starred default!
    const resolvedAgy = resolveAgentAccountIds({
      agentProvider: "antigravity",
      activeAgyAccountUpdatedAt: 5000,
      metadata: agyPin,
    });
    assert.equal(resolvedAgy.quotaAccountId, ACC_IOLMO);

    const webPin = buildScheduledAccountPinMetadata({
      accountId: ACC_INFO,
      accountKind: "gemini-web",
      defaultAccountUpdatedAt: 8000,
      activeAgyAccountUpdatedAt: 1000,
      nowMs: 7500,
    });
    assert.equal(webPin[WEB_ACCOUNT_META_KEY], ACC_INFO);
    assert.ok(Number(webPin[WEB_ACCOUNT_SELECTED_AT_META_KEY]) > 8000);

    const resolvedWeb = resolveAgentAccountIds({
      agentProvider: "antigravitly",
      defaultAccountUpdatedAt: 8000,
      metadata: webPin,
    });
    assert.equal(resolvedWeb.quotaAccountId, ACC_INFO);
  });

  it("edits scheduled send text and time while preserving frozen config and attachments", () => {
    const now = 1_700_000_000_000;
    const base = {
      id: "sched-1",
      agentId: "agent-1",
      draftKey: null,
      agentTitle: "Main",
      workspaceId: "ws-1",
      cwd: "/repo",
      text: "original prompt",
      images: [{ data: "YWJj", mimeType: "image/png" }],
      attachments: [],
      config: {
        provider: "antigravity",
        model: "gemini-4-neon",
        modeId: "full-access",
        thinkingOptionId: "xhigh",
        providerOptions: {} as Record<string, unknown>,
        antigravitlyAccountId: ACC_IOLMO,
        antigravitlyAccountKind: "antigravity" as const,
        antigravitlyAccountLabel: "olmopallaroni",
      },
      scheduledForMs: now + 30 * 60_000,
      createdAtMs: now - 60_000,
      status: "pending" as const,
      executedAtMs: null,
      createdAgentId: null,
      error: null,
    };

    // Edit text only without altering scheduledForMs or frozen config.
    const textOnly = applyScheduledSendUpdate(base, { text: "edited prompt", nowMs: now });
    assert.equal(textOnly.text, "edited prompt");
    assert.equal(textOnly.scheduledForMs, base.scheduledForMs);
    assert.deepEqual(textOnly.config, base.config);
    assert.deepEqual(textOnly.images, base.images);

    // Reschedule time and clear text when image attachment is still present.
    const rescheduled = applyScheduledSendUpdate(base, {
      text: "",
      scheduledForMs: now + 60 * 60_000,
      nowMs: now,
    });
    assert.equal(rescheduled.text, "");
    assert.equal(rescheduled.scheduledForMs, now + 60 * 60_000);

    // Reject empty text when there are no attachments.
    assert.throws(
      () => applyScheduledSendUpdate({ ...base, images: [] }, { text: "   ", nowMs: now }),
      /Add a message or attachment/,
    );

    // Reject rescheduling into the past.
    assert.throws(
      () => applyScheduledSendUpdate(base, { scheduledForMs: now - 60_000, nowMs: now }),
      /must be in the future/,
    );

    // Reject editing running, sent, or cancelled records.
    for (const status of ["running", "sent", "cancelled"] as const) {
      assert.throws(
        () => applyScheduledSendUpdate({ ...base, status }, { text: "nope", nowMs: now }),
      );
    }

    // Re-arm a failed record back to pending with cleared error and a future schedule time.
    const failed = {
      ...base,
      status: "failed" as const,
      scheduledForMs: now - 10 * 60_000,
      executedAtMs: now - 10 * 60_000,
      error: "network timeout",
    };
    assert.throws(
      () => applyScheduledSendUpdate(failed, { text: "retry", nowMs: now }),
      /must be in the future/,
    );
    const rearmed = applyScheduledSendUpdate(failed, {
      text: "retry prompt",
      scheduledForMs: now + 15 * 60_000,
      nowMs: now,
    });
    assert.equal(rearmed.status, "pending");
    assert.equal(rearmed.error, null);
    assert.equal(rearmed.executedAtMs, null);
    assert.equal(rearmed.text, "retry prompt");
    assert.equal(rearmed.scheduledForMs, now + 15 * 60_000);

    // Manually changing the pinned Antigravitly account preserves all other frozen config fields.
    const switchedAgy = applyScheduledSendUpdate(base, {
      account: { id: ACC_INFO, kind: "antigravity", label: "info.adsvantedge" },
      nowMs: now,
    });
    assert.equal(switchedAgy.config.antigravitlyAccountId, ACC_INFO);
    assert.equal(switchedAgy.config.antigravitlyAccountKind, "antigravity");
    assert.equal(switchedAgy.config.antigravitlyAccountLabel, "info.adsvantedge");
    assert.equal(switchedAgy.config.model, base.config.model);
    assert.equal(switchedAgy.config.thinkingOptionId, base.config.thinkingOptionId);
    assert.equal(switchedAgy.config.modeId, base.config.modeId);
    assert.equal(switchedAgy.config.providerOptions.accountId, undefined);

    // Manually changing the pinned Gemini Web account also updates providerOptions.accountId.
    const geminiBase = {
      ...base,
      config: {
        ...base.config,
        provider: "antigravitly",
        providerOptions: { accountId: ACC_IOLMO, effort: "high" },
        antigravitlyAccountId: ACC_IOLMO,
        antigravitlyAccountKind: "gemini-web" as const,
        antigravitlyAccountLabel: "iolmoapp",
      },
    };
    const switchedWeb = applyScheduledSendUpdate(geminiBase, {
      account: { id: ACC_INFO, kind: "gemini-web", label: "info.adsvantedge" },
      nowMs: now,
    });
    assert.equal(switchedWeb.config.antigravitlyAccountId, ACC_INFO);
    assert.equal(switchedWeb.config.antigravitlyAccountLabel, "info.adsvantedge");
    assert.deepEqual(switchedWeb.config.providerOptions, {
      accountId: ACC_INFO,
      effort: "high",
    });
  });

  it("validates updateScheduledSendRpc and getScheduleDefaultsRpc account fields", () => {
    const parsedInput = updateScheduledSendRpc.input.parse({
      id: "sched-1",
      text: "updated text",
      scheduledForMs: 1_800_000_000_000,
      selectedAccountId: ACC_INFO,
    });
    assert.equal(parsedInput.id, "sched-1");
    assert.equal(parsedInput.text, "updated text");
    assert.equal(parsedInput.selectedAccountId, ACC_INFO);
    assert.equal(updateScheduledSendRpc.name, "fork.schedule_update");

    const parsedDefaults = getScheduleDefaultsRpc.output.parse({
      accountId: ACC_IOLMO,
      accountKind: "antigravity",
      accountLabel: "iolmoapp",
      accountEmail: "iolmoapp@gmail.com",
      nextQuotaResetAt: null,
      availableAccounts: [
        { id: ACC_IOLMO, label: "iolmoapp", email: "iolmoapp@gmail.com", connected: true, isHost: true },
        { id: ACC_INFO, label: "info.adsvantedge", email: "info@adsvantedge.com", connected: true, isHost: false },
      ],
    });
    assert.equal(parsedDefaults.availableAccounts?.length, 2);
  });

  it("maps every minute 1..1440 cleanly on the scheduled-send delay slider and computes future minute targets", () => {
    // Milestone ticks align cleanly to 0%, 25%, 50%, 75%, 100%.
    assert.equal(scheduleMinutesToRatio(1), 0);
    assert.equal(scheduleMinutesToRatio(30), 0.25);
    assert.equal(scheduleMinutesToRatio(60), 0.5);
    assert.equal(scheduleMinutesToRatio(360), 0.75);
    assert.equal(scheduleMinutesToRatio(1440), 1);

    // Every integer minute from 1..1440 is strictly monotonic and round-trips to itself.
    let prevRatio = -1;
    for (let m = 1; m <= 1440; m += 1) {
      const r = scheduleMinutesToRatio(m);
      assert.ok(r > prevRatio, `expected strictly increasing ratio at ${m}`);
      assert.equal(scheduleRatioToMinutes(r), m);
      prevRatio = r;
    }

    assert.equal(formatScheduleDelayMinutes(1), "+1m");
    assert.equal(formatScheduleDelayMinutes(47), "+47m");
    assert.equal(formatScheduleDelayMinutes(60), "+1h");
    assert.equal(formatScheduleDelayMinutes(83), "+1h 23m");
    assert.equal(formatScheduleDelayMinutes(1440), "+24h");
    assert.equal(formatScheduleDelayMinutes(2880), "+2d");

    // Near start of minute (17:07:05): +1m targets 17:08:00 (55s ahead) and round-trips through HH:MM.
    const earlySec = new Date(2027, 0, 2, 17, 7, 5, 0).getTime();
    const tEarly = computeTargetMsForDelayMinutes(earlySec, 1);
    assert.equal(formatLocalTimeInput(tEarly), "17:08");
    assert.equal(parseLocalDateTimeInputs(formatLocalDateInput(tEarly), formatLocalTimeInput(tEarly)), tEarly);
    assert.ok(tEarly >= earlySec + 15_000);
    assert.equal(targetMsToDelayMinutes(tEarly, earlySec), 1);

    // Near end of minute (17:07:55): +1m advances to 17:09:00 (>= 15s ahead) so submission is never rejected.
    const lateSec = new Date(2027, 0, 2, 17, 7, 55, 0).getTime();
    const tLate = computeTargetMsForDelayMinutes(lateSec, 1);
    assert.equal(formatLocalTimeInput(tLate), "17:09");
    assert.ok(tLate >= lateSec + 15_000);
    assert.equal(targetMsToDelayMinutes(tLate, lateSec), 1);

    // Arbitrary multi-hour delay (17:07:30 + 83m -> 18:30:00).
    const midSec = new Date(2027, 0, 2, 17, 7, 30, 0).getTime();
    const t83 = computeTargetMsForDelayMinutes(midSec, 83);
    assert.equal(formatLocalTimeInput(t83), "18:30");
    assert.equal(targetMsToDelayMinutes(t83, midSec), 83);
  });
});
