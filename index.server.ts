import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getListingAssets } from "./server/assets";
import {
  finalizeRewind,
  forkAtTurn,
  listTurns,
  rewindToMessage,
  syncSettings,
} from "./server/handlers";
import {
  finalizeRewindRpc,
  forkAtTurnRpc,
  getListingAssetsRpc,
  listTurnsRpc,
  rewindToMessageRpc,
  syncSettingsRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  server.handle(listTurnsRpc, listTurns);
  server.handle(forkAtTurnRpc, forkAtTurn);
  server.handle(rewindToMessageRpc, rewindToMessage);
  server.handle(finalizeRewindRpc, finalizeRewind);
  server.handle(syncSettingsRpc, syncSettings);
  server.handle(getListingAssetsRpc, getListingAssets);
  return () => {};
}
