import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { createHostClient } from "@getpaseo/client/node";

export type LocalDaemon = ReturnType<typeof createHostClient>;

const CONNECT_TIMEOUT_MS = 4_000;
const POOL_IDLE_TIMEOUT_MS = 5 * 60_000;

let sharedDaemon: LocalDaemon | null = null;
let connectingPromise: Promise<LocalDaemon> | null = null;
let idleCloseTimer: ReturnType<typeof setTimeout> | null = null;
let activeBorrows = 0;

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

function normalizeOwnerEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (/^(?:unix|pipe|tcp|wss?):\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith("\\\\.\\pipe\\")) return `pipe://${trimmed}`;
  return `unix://${trimmed}`;
}

async function readOwnerEndpoint(filePath: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as {
      ownerEndpoint?: unknown;
    };
    if (typeof parsed.ownerEndpoint === "string" && parsed.ownerEndpoint.trim()) {
      return normalizeOwnerEndpoint(parsed.ownerEndpoint);
    }
  } catch {
    // Missing or unreadable on older daemons or before worker startup.
  }
  return null;
}

async function readLegacyLocalCredential(home: string): Promise<string | undefined> {
  try {
    const token = (await readFile(path.join(home, "local-credential"), "utf8")).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
}

async function tryConnect(
  endpoint: string,
  legacyLocalCredential?: string,
): Promise<LocalDaemon> {
  const daemon = createHostClient(endpoint, {
    clientId: "forkly-plugin-daemon",
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    reconnect: { enabled: false },
    ...(legacyLocalCredential ? { localCredential: async () => legacyLocalCredential } : {}),
  });
  try {
    await daemon.connect();
    return daemon;
  } catch (err) {
    await daemon.close().catch(() => {});
    throw err;
  }
}

async function openFreshDaemon(): Promise<LocalDaemon> {
  const home = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const candidates: { endpoint: string; legacyLocalCredential?: string }[] = [];
  const seen = new Set<string>();

  // Prefer Paseo 0.21.4+ / 0.22.0+ owner IPC socket/pipe (local-credential was removed in 0.22.0).
  for (const file of ["worker-owner-endpoint.json", "paseo.pid"]) {
    const ownerEndpoint = await readOwnerEndpoint(path.join(home, file));
    if (ownerEndpoint && !seen.has(ownerEndpoint)) {
      seen.add(ownerEndpoint);
      candidates.push({ endpoint: ownerEndpoint });
    }
  }

  // Fallback to config.json daemon.listen (+ optional legacy local-credential on pre-0.22 daemons).
  try {
    const configPath = path.join(home, "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      daemon?: { listen?: unknown };
    };
    const listen = config.daemon?.listen;
    if (typeof listen === "string" && listen.trim()) {
      const endpoint = pickLocalEndpoint(listen);
      if (!seen.has(endpoint)) {
        seen.add(endpoint);
        const legacyLocalCredential = await readLegacyLocalCredential(home);
        candidates.push({ endpoint, legacyLocalCredential });
      }
    }
  } catch {
    // Ignore missing/unreadable config.json when owner IPC already supplied an endpoint.
  }

  if (candidates.length === 0) {
    throw new Error(`Could not resolve local Paseo daemon endpoint in ${home}`);
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return await tryConnect(candidate.endpoint, candidate.legacyLocalCredential);
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Failed to connect to local Paseo daemon");
}

function clearIdleTimer(): void {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
}

function scheduleIdleClose(): void {
  clearIdleTimer();
  if (activeBorrows > 0 || !sharedDaemon) return;
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null;
    if (activeBorrows === 0) {
      void closeLocalDaemonPool();
    }
  }, POOL_IDLE_TIMEOUT_MS);
  idleCloseTimer.unref?.();
}

function isTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /(?:not connected|closed|disposed|socket|econnreset|epipe|broken pipe|eof|transport)/i.test(
    msg,
  );
}

async function getPooledDaemon(): Promise<LocalDaemon> {
  clearIdleTimer();
  if (sharedDaemon) return sharedDaemon;
  if (connectingPromise) return connectingPromise;

  const task = openFreshDaemon()
    .then((daemon) => {
      sharedDaemon = daemon;
      return daemon;
    })
    .finally(() => {
      if (connectingPromise === task) {
        connectingPromise = null;
      }
    });
  connectingPromise = task;
  return task;
}

function dropPooledDaemon(target: LocalDaemon): void {
  if (sharedDaemon === target) {
    sharedDaemon = null;
  }
  clearIdleTimer();
  void target.close().catch(() => {});
}

/** Closes the pooled local daemon client (called on plugin shutdown or idle timeout). */
export async function closeLocalDaemonPool(): Promise<void> {
  clearIdleTimer();
  const target = sharedDaemon;
  sharedDaemon = null;
  if (target) {
    await target.close().catch(() => {});
  }
}

// Reuses a pooled local daemon client because PluginServerContext.paseo omits importAgent, usage reports, and model/mode setters.
export async function withLocalDaemon<T>(work: (daemon: LocalDaemon) => Promise<T>): Promise<T> {
  const hadWarm = Boolean(sharedDaemon);
  const daemon = await getPooledDaemon();
  activeBorrows += 1;
  try {
    return await work(daemon);
  } catch (err) {
    if (hadWarm && isTransportError(err)) {
      dropPooledDaemon(daemon);
      const fresh = await getPooledDaemon();
      try {
        return await work(fresh);
      } catch (retryErr) {
        if (isTransportError(retryErr)) {
          dropPooledDaemon(fresh);
        }
        throw retryErr;
      }
    }
    if (isTransportError(err)) {
      dropPooledDaemon(daemon);
    }
    throw err;
  } finally {
    activeBorrows = Math.max(0, activeBorrows - 1);
    scheduleIdleClose();
  }
}
