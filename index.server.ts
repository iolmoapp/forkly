import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getListingAssets } from "./server/assets";
import { forkAtTurn, listTurns, rewindToMessage } from "./server/handlers";
import {
  forkAtTurnRpc,
  getListingAssetsRpc,
  listTurnsRpc,
  rewindToMessageRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  server.handle(listTurnsRpc, listTurns);
  server.handle(forkAtTurnRpc, forkAtTurn);
  server.handle(rewindToMessageRpc, rewindToMessage);
  server.handle(getListingAssetsRpc, getListingAssets);
  return () => {};
}
