import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import {
  canonicalizeGoogleEmail,
  isGeminiWebModelForHarness,
  resolveAgentAccountIds,
} from "../shared/antigravitly-account";
import {
  scheduledSendRecordSchema,
  type cancelScheduledSendRpc,
  type createScheduledSendRpc,
  type getScheduleDefaultsRpc,
  type listScheduledSendsRpc,
  type runScheduledSendNowRpc,
  type updateScheduledSendRpc,
  type ScheduledSendAccountKind,
  type ScheduledSendAccountOption,
  type ScheduledSendConfig,
  type ScheduledSendRecord,
} from "../shared/contracts";
import {
  applyScheduledSendUpdate,
  buildScheduledAccountPinMetadata,
} from "../shared/scheduled-send";
import {
  applyContextWindowForAgent,
  getStoredContextRecord,
  type ContextAgentSnapshot,
  type ContextTimelineEntry,
} from "./context-window";
import { type LocalDaemon, withLocalDaemon } from "./local-daemon";
import {
  fetchHostFallbackUsageState,
  listAntigravitlySavedAccounts,
  readAntigravitlyAccountInfo,
  readAntigravitlyPluginAccountDefaults,
  resolveHostAntigravityAccountLabel,
} from "./turn-metrics";

const MAX_RETAINED_FINISHED = 30;
const MAX_TIMER_SLICE_MS = 30_000;
const RUNNING_WAIT_POLL_MS = 2_000;
const RUNNING_WAIT_MAX_MS = 5 * 60_000;

type NotificationSink = PluginNotifications;

interface StoredAgentLike {
  id: string;
  provider: string;
  cwd: string;
  workspaceId?: string | null;
  title?: string | null;
  status?: string | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  runtimeInfo?: {
    provider?: string | null;
    model?: string | null;
    modeId?: string | null;
    thinkingOptionId?: string | null;
  } | null;
  metadata?: Record<string, unknown> | null;
}

let recordsCache: ScheduledSendRecord[] | null = null;
let writeQueue: Promise<void> = Promise.resolve();
let schedulerTimer: ReturnType<typeof setTimeout> | null = null;
let schedulerRunning = false;
let notificationsSink: NotificationSink | null = null;
const executingIds = new Set<string>();

function resolveStorePath(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  return path.join(paseoHome, "plugin-data", "forkly", "scheduled-sends.json");
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirPath, 0o700).catch(() => {});
  }
}

async function writePrivateAtomic(filePath: string, content: string): Promise<void> {
  await ensurePrivateDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600).catch(() => {});
    }
    await rename(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => {});
  }
}

function pruneRecords(items: ScheduledSendRecord[]): ScheduledSendRecord[] {
  const active = items.filter((r) => r.status === "pending" || r.status === "running");
  const finished = items
    .filter((r) => r.status !== "pending" && r.status !== "running")
    .sort((a, b) => (b.executedAtMs ?? b.scheduledForMs) - (a.executedAtMs ?? a.scheduledForMs))
    .slice(0, MAX_RETAINED_FINISHED);
  return [...active, ...finished].sort((a, b) => a.scheduledForMs - b.scheduledForMs);
}

async function loadRecords(): Promise<ScheduledSendRecord[]> {
  if (recordsCache) return recordsCache;
  try {
    const raw = await readFile(resolveStorePath(), "utf8");
    const parsed = JSON.parse(raw) as { items?: unknown[] };
    const loaded: ScheduledSendRecord[] = [];
    for (const item of Array.isArray(parsed.items) ? parsed.items : []) {
      const res = scheduledSendRecordSchema.safeParse(item);
      if (res.success) {
        // Recover any record left in `"running"` after an unexpected daemon restart back to `"pending"`.
        loaded.push(
          res.data.status === "running" ? { ...res.data, status: "pending" } : res.data,
        );
      }
    }
    recordsCache = pruneRecords(loaded);
  } catch {
    recordsCache = [];
  }
  return recordsCache;
}

async function saveRecords(next: ScheduledSendRecord[]): Promise<void> {
  const pruned = pruneRecords(next);
  recordsCache = pruned;
  const payload = JSON.stringify({ version: 1, items: pruned }, null, 2) + "\n";
  writeQueue = writeQueue
    .then(() => writePrivateAtomic(resolveStorePath(), payload))
    .catch((err) => {
      console.error("[forkly] Failed to persist scheduled sends:", err);
    });
  await writeQueue;
}

function updateRecordInMemory(
  id: string,
  updater: (rec: ScheduledSendRecord) => ScheduledSendRecord,
): ScheduledSendRecord | null {
  if (!recordsCache) return null;
  let updated: ScheduledSendRecord | null = null;
  recordsCache = recordsCache.map((rec) => {
    if (rec.id !== id) return rec;
    updated = updater(rec);
    return updated;
  });
  return updated;
}

async function resolveFrozenAccountBinding(params: {
  provider: string;
  model: string | null;
  agent: StoredAgentLike | null;
  selectedAccountId?: string | null;
}): Promise<{
  accountId: string | null;
  accountKind: ScheduledSendAccountKind | null;
  accountLabel: string | null;
  accountEmail: string | null;
}> {
  const prov = params.provider.trim().toLowerCase();
  const isAgy = prov === "antigravity";
  const isWeb = isGeminiWebModelForHarness(prov, params.model);
  if (!isAgy && !isWeb) {
    return { accountId: null, accountKind: null, accountLabel: null, accountEmail: null };
  }

  const accountKind: ScheduledSendAccountKind = isAgy ? "antigravity" : "gemini-web";
  const defaults = await readAntigravitlyPluginAccountDefaults();
  let resolvedId: string | null = null;

  // An explicit account ID (manual override in create/edit modal or draft selection) always wins.
  if (params.selectedAccountId?.trim()) {
    resolvedId = params.selectedAccountId.trim();
  } else if (params.agent) {
    const metaResolved = resolveAgentAccountIds({
      agentProvider: params.agent.provider,
      effectiveProvider: params.provider,
      metadata: params.agent.metadata,
      optionAccountId:
        typeof params.agent.options?.accountId === "string"
          ? params.agent.options.accountId
          : null,
      defaultAccountUpdatedAt: defaults.defaultAccountUpdatedAt,
      activeAgyAccountUpdatedAt: defaults.activeAgyAccountUpdatedAt,
    });
    resolvedId = metaResolved.quotaAccountId;
  }

  if (!resolvedId) {
    if (isAgy) {
      if (defaults.activeAgyAccountId) {
        resolvedId = defaults.activeAgyAccountId;
      } else {
        // Freeze the concrete UUID of the host system Antigravity account so starring another
        // account later NEVER redirects this scheduled send away from the host account.
        const [hostEmail, saved] = await Promise.all([
          resolveHostAntigravityAccountLabel().catch(() => null),
          listAntigravitlySavedAccounts().catch(() => []),
        ]);
        if (hostEmail) {
          const canonHost = canonicalizeGoogleEmail(hostEmail);
          const match = saved.find((acc) => canonicalizeGoogleEmail(acc.email) === canonHost);
          if (match) {
            return {
              accountId: match.id,
              accountKind,
              accountLabel: match.label,
              accountEmail: match.email,
            };
          }
          return {
            accountId: null,
            accountKind,
            accountLabel: hostEmail.split("@")[0] || hostEmail,
            accountEmail: hostEmail,
          };
        }
      }
    } else {
      resolvedId = defaults.defaultAccountId;
      if (!resolvedId) {
        const saved = await listAntigravitlySavedAccounts().catch(() => []);
        const first = saved.find((a) => a.connected) ?? saved[0];
        if (first) resolvedId = first.id;
      }
    }
  }

  if (!resolvedId) {
    return { accountId: null, accountKind, accountLabel: null, accountEmail: null };
  }

  const info = await readAntigravitlyAccountInfo(resolvedId);
  return {
    accountId: resolvedId,
    accountKind,
    accountLabel: info?.label ?? resolvedId.slice(0, 8),
    accountEmail: info?.email ?? null,
  };
}

function findNextQuotaResetIso(
  reports: Awaited<ReturnType<typeof fetchHostFallbackUsageState>>["fallbackUsageReports"],
  nowMs: number,
): string | null {
  let earliestLimited: number | null = null;
  let earliestAny: number | null = null;

  for (const rep of reports) {
    for (const win of rep.windows) {
      if (!win.resetsAt) continue;
      const ms = Date.parse(win.resetsAt);
      if (!Number.isFinite(ms) || ms <= nowMs + 15_000) continue;
      const isDepleted =
        (typeof win.remainingPct === "number" && win.remainingPct <= 5) ||
        (typeof win.usedPct === "number" && win.usedPct >= 95);
      if (isDepleted && (earliestLimited === null || ms < earliestLimited)) {
        earliestLimited = ms;
      }
      if (earliestAny === null || ms < earliestAny) {
        earliestAny = ms;
      }
    }
  }

  const chosen = earliestLimited ?? earliestAny;
  return chosen !== null ? new Date(chosen).toISOString() : null;
}

async function listEligibleScheduleAccounts(
  accountKind: ScheduledSendAccountKind | null,
): Promise<ScheduledSendAccountOption[]> {
  if (!accountKind) return [];

  const fromPlugin = await withLocalDaemon(async (daemon) => {
    const res = (await daemon.invokePluginRpc("antigravitly", "accounts.list", {})) as {
      accounts?: Array<{
        id?: string;
        label?: string;
        email?: string;
        connected?: boolean;
        antigravity?: {
          mode?: string;
          connected?: boolean;
          signedInEmail?: string | null;
        } | null;
      }>;
    } | null;
    if (!Array.isArray(res?.accounts)) return null;

    if (accountKind === "antigravity") {
      return res.accounts
        .filter((acc) =>
          Boolean(
            acc.id &&
              acc.antigravity &&
              (acc.antigravity.connected || acc.antigravity.mode !== "unlinked"),
          ),
        )
        .map((acc) => ({
          id: acc.id!,
          label: acc.label?.trim() || acc.email?.trim() || acc.id!,
          email: acc.antigravity?.signedInEmail?.trim() || acc.email?.trim() || null,
          connected: Boolean(acc.antigravity?.connected),
          isHost: acc.antigravity?.mode === "system",
        }));
    }

    return res.accounts
      .filter((acc) => Boolean(acc.id))
      .map((acc) => ({
        id: acc.id!,
        label: acc.label?.trim() || acc.email?.trim() || acc.id!,
        email: acc.email?.trim() || null,
        connected: Boolean(acc.connected),
        isHost: false,
      }));
  }).catch(() => null);

  if (fromPlugin && fromPlugin.length > 0) {
    return fromPlugin;
  }

  const saved = await listAntigravitlySavedAccounts().catch(() => []);
  return saved.map((acc) => ({
    id: acc.id,
    label: acc.label,
    email: acc.email,
    connected: acc.connected,
    isHost: false,
  }));
}

export async function getScheduleDefaults({
  agentId,
  provider,
  model,
  selectedAccountId,
}: RpcInput<typeof getScheduleDefaultsRpc>) {
  let agent: StoredAgentLike | null = null;
  if (agentId) {
    agent = await withLocalDaemon(async (daemon) => {
      const res = await daemon.fetchAgent(agentId);
      return (res?.agent as unknown as StoredAgentLike) ?? null;
    }).catch(() => null);
  }

  const effectiveModel =
    model !== undefined
      ? model
      : agent && agent.provider === provider
        ? (agent.model ?? agent.runtimeInfo?.model ?? null)
        : null;

  const binding = await resolveFrozenAccountBinding({
    provider,
    model: effectiveModel,
    agent,
    selectedAccountId,
  });

  const [usageResult, availableAccounts] = await Promise.all([
    fetchHostFallbackUsageState(provider, binding.accountId, effectiveModel).catch(() => null),
    listEligibleScheduleAccounts(binding.accountKind).catch(() => []),
  ]);

  const nextQuotaResetAt = usageResult
    ? findNextQuotaResetIso(usageResult.fallbackUsageReports, Date.now())
    : null;

  return {
    accountId: binding.accountId,
    accountKind: binding.accountKind,
    accountLabel: binding.accountLabel,
    accountEmail: binding.accountEmail,
    nextQuotaResetAt,
    availableAccounts,
  };
}

export async function listScheduledSends({
  agentId,
  includeCompleted,
}: RpcInput<typeof listScheduledSendsRpc>) {
  const items = await loadRecords();
  const filtered = items.filter((item) => {
    if (agentId && item.agentId !== agentId && item.draftKey !== agentId) return false;
    if (!includeCompleted) {
      if (item.status === "pending" || item.status === "running") return true;
      // Show recent failed sends for 10 minutes so the user sees why it failed.
      if (
        item.status === "failed" &&
        Date.now() - (item.executedAtMs ?? item.scheduledForMs) < 10 * 60_000
      ) {
        return true;
      }
      return false;
    }
    return true;
  });
  return { items: filtered };
}

export async function createScheduledSend(input: RpcInput<typeof createScheduledSendRpc>) {
  const cleanText = input.text.trim();
  const images = input.images ?? [];
  const attachments = input.attachments ?? [];
  if (!cleanText && images.length === 0 && attachments.length === 0) {
    throw new Error("Add a message or attachment before scheduling.");
  }

  const now = Date.now();
  if (!Number.isFinite(input.scheduledForMs) || input.scheduledForMs < now - 5_000) {
    throw new Error("Scheduled send time must be in the future.");
  }

  let agent: StoredAgentLike | null = null;
  const cleanAgentId = input.agentId?.trim() || null;
  if (cleanAgentId) {
    agent = await withLocalDaemon(async (daemon) => {
      const res = await daemon.fetchAgent(cleanAgentId);
      return (res?.agent as unknown as StoredAgentLike) ?? null;
    }).catch(() => null);
  }

  const sel = input.selectedConfig;
  const provider = sel?.provider?.trim() || agent?.provider || "";
  if (!provider) {
    throw new Error("Could not determine the target harness for this scheduled send.");
  }
  const sameProvider = Boolean(agent && provider === agent.provider);

  const model =
    sel?.model !== undefined && (sel.model !== null || !sameProvider)
      ? sel.model
      : sameProvider
        ? (agent!.model ?? agent!.runtimeInfo?.model ?? null)
        : null;
  const modeId =
    sel?.modeId !== undefined && (sel.modeId !== null || !sameProvider)
      ? sel.modeId
      : sameProvider
        ? (agent!.currentModeId ?? agent!.runtimeInfo?.modeId ?? null)
        : null;
  const thinkingOptionId =
    sel?.thinkingOptionId !== undefined && (sel.thinkingOptionId !== null || !sameProvider)
      ? sel.thinkingOptionId
      : sameProvider
        ? (agent!.thinkingOptionId ??
          agent!.effectiveThinkingOptionId ??
          agent!.runtimeInfo?.thinkingOptionId ??
          null)
        : null;
  const rawOptions =
    sel?.options !== undefined &&
    ((sel.options !== null && Object.keys(sel.options).length > 0) || !sameProvider)
      ? sel.options
      : sameProvider
        ? (agent!.options ?? null)
        : null;
  const providerOptions: Record<string, unknown> = rawOptions ? { ...rawOptions } : {};

  const binding = await resolveFrozenAccountBinding({
    provider,
    model,
    agent,
    selectedAccountId: input.selectedAccountId,
  });

  if (provider === "antigravitly" && binding.accountId) {
    providerOptions.accountId = binding.accountId;
  }

  const config: ScheduledSendConfig = {
    provider,
    model,
    modeId,
    thinkingOptionId,
    providerOptions,
    antigravitlyAccountId: binding.accountId,
    antigravitlyAccountKind: binding.accountKind,
    antigravitlyAccountLabel: binding.accountLabel,
  };

  const record: ScheduledSendRecord = {
    id: randomUUID(),
    agentId: agent ? agent.id : null,
    draftKey: !agent ? (input.draftKey?.trim() || cleanAgentId || null) : null,
    agentTitle: agent?.title?.trim() || null,
    workspaceId: input.workspaceId?.trim() || agent?.workspaceId || null,
    cwd: input.cwd.trim() || agent?.cwd || "/",
    text: input.text,
    images,
    attachments,
    config,
    scheduledForMs: Math.round(input.scheduledForMs),
    createdAtMs: now,
    status: "pending",
    executedAtMs: null,
    createdAgentId: null,
    error: null,
  };

  const existing = await loadRecords();
  await saveRecords([...existing, record]);
  armSchedulerTimer();
  return { item: record };
}

export async function cancelScheduledSend({ id }: RpcInput<typeof cancelScheduledSendRpc>) {
  const existing = await loadRecords();
  const target = existing.find((r) => r.id === id);
  if (!target || (target.status !== "pending" && target.status !== "failed")) {
    return { cancelled: false };
  }
  const next = existing.map((r) =>
    r.id === id ? { ...r, status: "cancelled" as const, executedAtMs: Date.now() } : r,
  );
  await saveRecords(next);
  armSchedulerTimer();
  return { cancelled: true };
}

export async function updateScheduledSend(input: RpcInput<typeof updateScheduledSendRpc>) {
  const existing = await loadRecords();
  const target = existing.find((r) => r.id === input.id);
  if (!target) {
    throw new Error("Scheduled send was not found.");
  }
  if (executingIds.has(target.id)) {
    throw new Error("Scheduled send is already sending and can no longer be edited.");
  }

  let accountPatch: { id: string; kind: ScheduledSendAccountKind; label: string } | undefined;
  const cleanAccountId = input.selectedAccountId?.trim();
  if (cleanAccountId) {
    const prov = target.config.provider.trim().toLowerCase();
    const accountKind: ScheduledSendAccountKind | null =
      prov === "antigravity"
        ? "antigravity"
        : isGeminiWebModelForHarness(prov, target.config.model)
          ? "gemini-web"
          : target.config.antigravitlyAccountKind;
    if (!accountKind) {
      throw new Error(
        "Manual account selection is only available for Antigravity and Gemini Web scheduled sends.",
      );
    }

    const eligible = await listEligibleScheduleAccounts(accountKind).catch(() => []);
    const matched = eligible.find((acc) => acc.id === cleanAccountId);
    if (matched) {
      accountPatch = { id: matched.id, kind: accountKind, label: matched.label };
    } else {
      const diskInfo = await readAntigravitlyAccountInfo(cleanAccountId);
      if (!diskInfo) {
        throw new Error("Selected account was not found.");
      }
      accountPatch = { id: diskInfo.id, kind: accountKind, label: diskInfo.label };
    }
  }

  const updated = applyScheduledSendUpdate(target, {
    ...(input.text !== undefined ? { text: input.text } : {}),
    ...(input.scheduledForMs !== undefined ? { scheduledForMs: input.scheduledForMs } : {}),
    ...(accountPatch ? { account: accountPatch } : {}),
    nowMs: Date.now(),
  });

  const next = existing.map((r) => (r.id === target.id ? updated : r));
  await saveRecords(next);
  armSchedulerTimer();
  return { item: updated };
}

async function applyFrozenSameProviderConfig(
  daemon: LocalDaemon,
  agentId: string,
  config: ScheduledSendConfig,
  effectiveProviderOptions: Record<string, unknown>,
): Promise<void> {
  const expectedProvider = config.provider as Parameters<LocalDaemon["setAgentModel"]>[2] extends
    | { expectedProvider?: infer P }
    | undefined
    ? P
    : never;

  const hasOptions = Object.keys(effectiveProviderOptions).length > 0;
  try {
    await daemon.applyAgentConfig(
      agentId,
      {
        ...(config.model !== null ? { model: config.model } : {}),
        ...(config.modeId !== null ? { modeId: config.modeId } : {}),
        ...(config.thinkingOptionId !== null
          ? { thinkingOptionId: config.thinkingOptionId }
          : {}),
        ...(hasOptions ? { options: effectiveProviderOptions } : {}),
      },
      { expectedProvider },
    );
    return;
  } catch {
    // Fall back to individual setters for older daemons.
  }

  if (config.model) {
    await daemon.setAgentModel(agentId, config.model, { expectedProvider }).catch(() => undefined);
  }
  if (config.modeId) {
    await daemon.setAgentMode(agentId, config.modeId, { expectedProvider }).catch(() => undefined);
  }
  if (config.thinkingOptionId) {
    await daemon
      .setAgentThinkingOption(agentId, config.thinkingOptionId, { expectedProvider })
      .catch(() => undefined);
  }
  if (hasOptions) {
    await daemon
      .setAgentOptions(agentId, effectiveProviderOptions, { expectedProvider })
      .catch(() => undefined);
  }
}

async function waitUntilAgentIdle(
  daemon: LocalDaemon,
  agentId: string,
  jobId: string,
): Promise<StoredAgentLike> {
  const deadline = Date.now() + RUNNING_WAIT_MAX_MS;
  while (true) {
    const res = await daemon.fetchAgent(agentId);
    if (!res?.agent) {
      throw new Error(`Scheduled target agent ${agentId} no longer exists.`);
    }
    const snap = res.agent as unknown as StoredAgentLike;
    if (snap.status !== "running") return snap;
    const current = (await loadRecords()).find((r) => r.id === jobId);
    if (!current || current.status === "cancelled") {
      throw new Error("Scheduled send was cancelled while waiting for active turn.");
    }
    if (Date.now() >= deadline) return snap;
    await new Promise((resolve) => setTimeout(resolve, RUNNING_WAIT_POLL_MS));
  }
}

async function executeScheduledSendRecord(job: ScheduledSendRecord): Promise<ScheduledSendRecord> {
  if (executingIds.has(job.id)) {
    return job;
  }
  executingIds.add(job.id);

  try {
    const marked = updateRecordInMemory(job.id, (r) => ({
      ...r,
      status: "running",
      error: null,
    }));
    if (marked && recordsCache) {
      await saveRecords(recordsCache);
    }

    const defaults = await readAntigravitlyPluginAccountDefaults();
    const accountPinMeta = buildScheduledAccountPinMetadata({
      accountId: job.config.antigravitlyAccountId,
      accountKind: job.config.antigravitlyAccountKind,
      defaultAccountUpdatedAt: defaults.defaultAccountUpdatedAt,
      activeAgyAccountUpdatedAt: defaults.activeAgyAccountUpdatedAt,
    });
    const effectiveProviderOptions: Record<string, unknown> = {
      ...job.config.providerOptions,
      ...(job.config.provider === "antigravitly" && job.config.antigravitlyAccountId
        ? { accountId: job.config.antigravitlyAccountId }
        : {}),
    };

    const imagesArg = job.images.length > 0 ? job.images : undefined;
    const attachmentsArg =
      job.attachments.length > 0
        ? (job.attachments as unknown as Parameters<LocalDaemon["sendAgentMessage"]>[2] extends
            | { attachments?: infer A }
            | undefined
            ? A
            : never)
        : undefined;

    let finalAgentId: string | null = job.agentId;

    await withLocalDaemon(async (daemon) => {
      if (job.agentId) {
        const agent = await waitUntilAgentIdle(daemon, job.agentId, job.id);

        // Pin the frozen Antigravitly account with SelectedAt > latest starred default change.
        if (Object.keys(accountPinMeta).length > 0) {
          await daemon.setAgentMetadata(job.agentId, accountPinMeta);
        }

        // Sync gateway credentials for Pi/OpenCode/Codex Gemini Web models before firing.
        if (
          job.config.antigravitlyAccountKind === "gemini-web" &&
          job.config.antigravitlyAccountId &&
          job.config.provider !== "antigravitly"
        ) {
          await daemon
            .invokePluginRpc("antigravitly", "gateway.select-account", {
              accountId: job.config.antigravitlyAccountId,
            })
            .catch(() => undefined);
        }

        const isHarnessSwitch = job.config.provider !== agent.provider;

        // If staying on Antigravity, trigger account-switch reload so the running agy process
        // switches to the exact pinned account before receiving the prompt.
        if (!isHarnessSwitch && job.config.antigravitlyAccountKind === "antigravity") {
          await daemon
            .invokePluginRpc("antigravitly", "agy.sync-account-switch", {})
            .catch(() => undefined);
        }

        // Respect any pending Context Start anchor on the target chat.
        const ctxRec = getStoredContextRecord(job.agentId);
        if (
          ctxRec &&
          (ctxRec.selectedAnchor?.anchorKey ?? null) !== ctxRec.appliedAnchorKey
        ) {
          const timelineRes = await daemon
            .fetchAgentTimeline(job.agentId, {
              projection: "canonical",
              direction: "tail",
              limit: 500,
            })
            .catch(() => null);
          if (timelineRes?.entries) {
            await applyContextWindowForAgent({
              agentId: job.agentId,
              agent: agent as unknown as ContextAgentSnapshot,
              entries: timelineRes.entries as unknown as ContextTimelineEntry[],
              stagedProviderSwitch: isHarnessSwitch
                ? {
                    provider: job.config.provider,
                    model: job.config.model,
                    modeId: job.config.modeId,
                    thinkingOptionId: job.config.thinkingOptionId,
                    providerOptions: effectiveProviderOptions,
                  }
                : null,
            }).catch(() => undefined);
          }
        }

        if (isHarnessSwitch) {
          await daemon.switchAgentProvider(job.agentId, {
            provider: job.config.provider as Parameters<
              LocalDaemon["switchAgentProvider"]
            >[1]["provider"],
            model: job.config.model,
            modeId: job.config.modeId,
            thinkingOptionId: job.config.thinkingOptionId,
            providerOptions: effectiveProviderOptions,
            text: job.text,
            ...(imagesArg ? { images: imagesArg } : {}),
            ...(attachmentsArg ? { attachments: attachmentsArg } : {}),
            activeTurnBehavior: "queue",
          });
        } else {
          await applyFrozenSameProviderConfig(
            daemon,
            job.agentId,
            job.config,
            effectiveProviderOptions,
          );
          await daemon.sendAgentMessage(job.agentId, job.text, {
            ...(imagesArg ? { images: imagesArg } : {}),
            ...(attachmentsArg ? { attachments: attachmentsArg } : {}),
            activeTurnBehavior: "queue",
          });
        }
      } else {
        // Brand-new scheduled draft chat.
        if (
          job.config.antigravitlyAccountKind === "gemini-web" &&
          job.config.antigravitlyAccountId &&
          job.config.provider !== "antigravitly"
        ) {
          await daemon
            .invokePluginRpc("antigravitly", "gateway.select-account", {
              accountId: job.config.antigravitlyAccountId,
            })
            .catch(() => undefined);
        }

        const created = await daemon.createAgent({
          provider: job.config.provider as Parameters<LocalDaemon["createAgent"]>[0]["provider"],
          cwd: job.cwd,
          ...(job.workspaceId ? { workspaceId: job.workspaceId } : {}),
          ...(job.config.model ? { model: job.config.model } : {}),
          ...(job.config.modeId ? { modeId: job.config.modeId } : {}),
          ...(job.config.thinkingOptionId
            ? { thinkingOptionId: job.config.thinkingOptionId }
            : {}),
          ...(Object.keys(effectiveProviderOptions).length > 0
            ? { providerOptions: effectiveProviderOptions }
            : {}),
          ...(Object.keys(accountPinMeta).length > 0 ? { metadata: accountPinMeta } : {}),
          initialPrompt: job.text,
          ...(imagesArg ? { images: imagesArg } : {}),
          ...(attachmentsArg ? { attachments: attachmentsArg } : {}),
        });
        finalAgentId = created.id;
      }
    });

    const completed = updateRecordInMemory(job.id, (r) => ({
      ...r,
      status: "sent",
      executedAtMs: Date.now(),
      createdAgentId: !r.agentId ? finalAgentId : null,
      error: null,
    }));
    if (recordsCache) await saveRecords(recordsCache);

    const preview = job.text.trim().replace(/\s+/g, " ").slice(0, 80) || "(attachment)";
    const accNote = job.config.antigravitlyAccountLabel
      ? ` · ${job.config.antigravitlyAccountLabel}`
      : "";
    void notificationsSink
      ?.send({
        title: "Scheduled message sent",
        body: `${job.config.provider}${accNote}: ${preview}`,
        key: `forkly-scheduled-sent:${job.id}`,
        ...(finalAgentId ? { open: { type: "agent", agentId: finalAgentId } } : {}),
      })
      .catch(() => undefined);

    return completed ?? { ...job, status: "sent", executedAtMs: Date.now() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const failed = updateRecordInMemory(job.id, (r) => ({
      ...r,
      status: "failed",
      executedAtMs: Date.now(),
      error: message,
    }));
    if (recordsCache) await saveRecords(recordsCache);

    void notificationsSink
      ?.send({
        title: "Scheduled send failed",
        body: message.slice(0, 160),
        key: `forkly-scheduled-failed:${job.id}`,
        ...(job.agentId ? { open: { type: "agent", agentId: job.agentId } } : {}),
      })
      .catch(() => undefined);

    return failed ?? { ...job, status: "failed", executedAtMs: Date.now(), error: message };
  } finally {
    executingIds.delete(job.id);
    armSchedulerTimer();
  }
}

export async function runScheduledSendNow({ id }: RpcInput<typeof runScheduledSendNowRpc>) {
  const existing = await loadRecords();
  const target = existing.find((r) => r.id === id);
  if (!target) {
    throw new Error("Scheduled send was not found.");
  }
  if (target.status !== "pending" && target.status !== "failed") {
    return { item: target };
  }
  const result = await executeScheduledSendRecord(target);
  return { item: result };
}

function clearSchedulerTimer(): void {
  if (schedulerTimer) {
    clearTimeout(schedulerTimer);
    schedulerTimer = null;
  }
}

function armSchedulerTimer(): void {
  clearSchedulerTimer();
  if (!schedulerRunning || !recordsCache) return;
  const pending = recordsCache
    .filter((r) => r.status === "pending" && !executingIds.has(r.id))
    .sort((a, b) => a.scheduledForMs - b.scheduledForMs);
  if (pending.length === 0) return;

  const now = Date.now();
  const nextDue = pending[0]!;
  // Cap sleep interval to 30s so wake-from-sleep on macOS catches due jobs immediately.
  const delayMs = Math.max(0, Math.min(nextDue.scheduledForMs - now, MAX_TIMER_SLICE_MS));

  schedulerTimer = setTimeout(() => {
    schedulerTimer = null;
    void tickScheduledSends();
  }, delayMs);
  schedulerTimer.unref?.();
}

async function tickScheduledSends(): Promise<void> {
  if (!schedulerRunning) return;
  const items = await loadRecords();
  const now = Date.now();
  const due = items.filter(
    (r) => r.status === "pending" && r.scheduledForMs <= now && !executingIds.has(r.id),
  );
  for (const job of due) {
    void executeScheduledSendRecord(job);
  }
  armSchedulerTimer();
}

export function startScheduledSendRunner(notifications?: NotificationSink | null): void {
  notificationsSink = notifications ?? null;
  schedulerRunning = true;
  void loadRecords()
    .then(() => tickScheduledSends())
    .catch((err) => {
      console.error("[forkly] Failed to start scheduled send runner:", err);
    });
}

export function stopScheduledSendRunner(): void {
  schedulerRunning = false;
  clearSchedulerTimer();
  notificationsSink = null;
}
