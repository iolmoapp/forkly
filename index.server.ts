import type { PluginServerContext } from "@getpaseo/plugin/server";
import { forkAtTurn, listTurns } from "./server/handlers";
import { forkAtTurnRpc, listTurnsRpc } from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  server.handle(listTurnsRpc, listTurns);
  server.handle(forkAtTurnRpc, forkAtTurn);
  return () => {};
}
