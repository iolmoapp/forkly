import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createHostClient } from "@getpaseo/client/node";

export type LocalDaemon = ReturnType<typeof createHostClient>;

function pickLocalEndpoint(rawListen: string): string {
  const entries = rawListen
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error("Empty daemon.listen in config.json");
  }
  const loopback = entries.find((addr) =>
    /^(?:127\.0\.0\.1|localhost|\[::1\]|unix:\/\/|pipe:\/\/)/i.test(addr),
  );
  return loopback ?? entries[0]!;
}

// Uses local daemon credential because PluginServerContext.paseo omits importAgent and model/mode setters.
export async function withLocalDaemon<T>(work: (daemon: LocalDaemon) => Promise<T>): Promise<T> {
  const home = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const configPath = path.join(home, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8")) as {
    daemon?: { listen?: unknown };
  };
  const listen = config.daemon?.listen;
  if (typeof listen !== "string" || !listen) {
    throw new Error(`Missing daemon.listen in ${configPath}`);
  }
  const endpoint = pickLocalEndpoint(listen);
  const daemon = createHostClient(endpoint, {
    clientId: "forkly-plugin-daemon",
    localCredential: async () => (await readFile(path.join(home, "local-credential"), "utf8")).trim(),
  });
  await daemon.connect();
  try {
    return await work(daemon);
  } finally {
    await daemon.close();
  }
}
