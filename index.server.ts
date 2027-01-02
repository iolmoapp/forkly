import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getListingAssets } from "./server/assets";
import { setServerCacheSettings } from "./server/cache-awareness";
import {
  cleanupPostSwitchHandoffIfNeeded,
  getActiveContextPromptForOpen,
} from "./server/context-window";
import {
  applyContextWindow,
  finalizeRewind,
  forkAtTurn,
  forkFromUserMessage,
  getCacheAwareness,
  getContextState,
  getContextWindowData,
  getDraftContextWindowData,
  getTurnMetrics,
  invalidateContextPrewarm,
  listTurns,
  refreshUsageReport,
  rewindToMessage,
  setContextAnchor,
  syncSettings,
} from "./server/handlers";
import { closeLocalDaemonPool } from "./server/local-daemon";
import {
  cancelScheduledSend,
  createScheduledSend,
  getScheduleDefaults,
  listScheduledSends,
  runScheduledSendNow,
  startScheduledSendRunner,
  stopScheduledSendRunner,
  updateScheduledSend,
} from "./server/scheduled-sends";
import { DEFAULT_FORKLY_SETTINGS, forklySettings } from "./shared/cacheAwareness";
import {
  applyContextWindowRpc,
  cancelScheduledSendRpc,
  createScheduledSendRpc,
  finalizeRewindRpc,
  forkAtTurnRpc,
  forkFromUserMessageRpc,
  getCacheAwarenessRpc,
  getContextStateRpc,
  getContextWindowDataRpc,
  getDraftContextWindowDataRpc,
  getListingAssetsRpc,
  getScheduleDefaultsRpc,
  getTurnMetricsRpc,
  listScheduledSendsRpc,
  listTurnsRpc,
  refreshUsageReportRpc,
  rewindToMessageRpc,
  runScheduledSendNowRpc,
  setContextAnchorRpc,
  syncSettingsRpc,
  updateScheduledSendRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(forklySettings);
  const applySettingsState = (state: Awaited<ReturnType<typeof settings.read>>) => {
    if (state.status === "ready") {
      setServerCacheSettings(state.values);
    } else {
      setServerCacheSettings(DEFAULT_FORKLY_SETTINGS);
    }
  };
  void settings.read().then(applySettingsState).catch(() => undefined);
  const stopSettingsSub = settings.subscribe(applySettingsState);

  server.handle(listTurnsRpc, listTurns);
  server.handle(forkAtTurnRpc, forkAtTurn);
  server.handle(forkFromUserMessageRpc, forkFromUserMessage);
  server.handle(rewindToMessageRpc, rewindToMessage);
  server.handle(finalizeRewindRpc, finalizeRewind);
  server.handle(syncSettingsRpc, syncSettings);
  server.handle(getContextStateRpc, getContextState);
  server.handle(setContextAnchorRpc, setContextAnchor);
  server.handle(applyContextWindowRpc, applyContextWindow);
  server.handle(getTurnMetricsRpc, getTurnMetrics);
  server.handle(getContextWindowDataRpc, getContextWindowData);
  server.handle(getDraftContextWindowDataRpc, getDraftContextWindowData);
  server.handle(refreshUsageReportRpc, refreshUsageReport);
  server.handle(getCacheAwarenessRpc, getCacheAwareness);
  server.handle(getListingAssetsRpc, getListingAssets);
  server.handle(getScheduleDefaultsRpc, getScheduleDefaults);
  server.handle(listScheduledSendsRpc, listScheduledSends);
  server.handle(createScheduledSendRpc, createScheduledSend);
  server.handle(updateScheduledSendRpc, updateScheduledSend);
  server.handle(cancelScheduledSendRpc, cancelScheduledSend);
  server.handle(runScheduledSendNowRpc, runScheduledSendNow);

  startScheduledSendRunner(server.notifications);

  const stopOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background || request.purpose !== "interactive") return;
    const contextPrompt = getActiveContextPromptForOpen(request.agentId);
    if (!contextPrompt) return;
    const caps = (request as { capabilities?: { appendSystemPrompt?: boolean } }).capabilities;
    if (caps?.appendSystemPrompt === false) return;
    const existing = (request.appendSystemPrompt ?? []).filter(
      (block) => !block.includes("<attachly-switch-attachments>"),
    );
    return {
      ...request,
      appendSystemPrompt: [...existing, contextPrompt],
    };
  });

  const stopTurnAfterHook = server.addHook("agent.turn.after", async ({ agent }) => {
    invalidateContextPrewarm(agent.id);
    await cleanupPostSwitchHandoffIfNeeded(agent.id);
  });

  const stopArchiveAfterHook = server.addHook("agent.archive.after", async ({ agent }) => {
    invalidateContextPrewarm(agent.id);
  });

  return async () => {
    stopScheduledSendRunner();
    stopSettingsSub();
    stopOpenHook();
    stopTurnAfterHook();
    stopArchiveAfterHook();
    await closeLocalDaemonPool();
  };
}
