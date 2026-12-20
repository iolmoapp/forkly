import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getListingAssets } from "./server/assets";
import {
  cleanupPostSwitchHandoffIfNeeded,
  getActiveContextPromptForOpen,
} from "./server/context-window";
import {
  applyContextWindow,
  finalizeRewind,
  forkAtTurn,
  forkFromUserMessage,
  getContextState,
  getContextWindowData,
  getDraftContextWindowData,
  getTurnMetrics,
  listTurns,
  refreshUsageReport,
  rewindToMessage,
  setContextAnchor,
  syncSettings,
} from "./server/handlers";
import {
  applyContextWindowRpc,
  finalizeRewindRpc,
  forkAtTurnRpc,
  forkFromUserMessageRpc,
  getContextStateRpc,
  getContextWindowDataRpc,
  getDraftContextWindowDataRpc,
  getListingAssetsRpc,
  getTurnMetricsRpc,
  listTurnsRpc,
  refreshUsageReportRpc,
  rewindToMessageRpc,
  setContextAnchorRpc,
  syncSettingsRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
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
  server.handle(getListingAssetsRpc, getListingAssets);

  const stopOpenHook = server.addHook("agent.open.before", async ({ request }) => {
    if (request.background || request.purpose !== "interactive") return;
    const contextPrompt = getActiveContextPromptForOpen(request.agentId);
    if (!contextPrompt) return;
    const caps = (request as { capabilities?: { appendSystemPrompt?: boolean } }).capabilities;
    if (caps?.appendSystemPrompt === false) return;
    return {
      ...request,
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), contextPrompt],
    };
  });

  const stopTurnAfterHook = server.addHook("agent.turn.after", async ({ agent }) => {
    await cleanupPostSwitchHandoffIfNeeded(agent.id);
  });

  return () => {
    stopOpenHook();
    stopTurnAfterHook();
  };
}
