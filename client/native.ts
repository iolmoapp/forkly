import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  Component,
  Fragment,
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";
import { Platform, Pressable, View } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import { isGeminiWebModelForHarness } from "../shared/antigravitly-account";
import {
  DEFAULT_FORKLY_SETTINGS,
  type CacheAwarenessSnapshot,
  type ComposerTurnFinishedContext,
  type ForklySettingsValues,
} from "../shared/cacheAwareness";
import {
  buildComposerAttachments,
  mergeComposerAttachments,
} from "../shared/composer-attachments";
export { buildComposerAttachments, mergeComposerAttachments };
import {
  findUnlabeledHostAgyPropKind,
  isSafeUsageWrapperTarget,
  patchHostAgyLabelInProps,
} from "../shared/host-agy-usage";
export { patchHostAgyLabelInProps };
import {
  isSupportedProvider,
  shouldAttemptNativeRewind,
  type ContextAnchor,
  type ContextWindowData,
  type FallbackUsageReport,
  type ScheduledSendRecord,
  type SelectedAgentConfig,
  type StagedProviderSwitch,
  type TurnMetricsEntry,
} from "../shared/contracts";
import {
  formatLocalTimeInput,
  shouldTriggerScheduleShortcut,
} from "../shared/scheduled-send";
import {
  formatDateTimeDdMmYyyyHhMm,
  mergePiTurnMetrics,
  normalizeSessionMetricsToOpenCode,
  normalizeTurnMetricsToPi,
  padZeroHourInTimeString,
  parseDurationLabelMs,
  resolveEffectiveTurnTiming,
  resolveSwappedTurnTimingLabels,
  shouldInterceptTurnTimingPressable,
} from "../shared/turn-metrics";
import { ForklyComposerCacheCountdown } from "./cache-countdown";
import {
  installForklyChatNav,
} from "./chat-nav";
import {
  ForklyColdDraftContextMeter,
  ForklyFallbackUsageSection,
  useLivePluginTheme,
} from "./context-usage-card";
import {
  ForklyScheduledSendModal,
  type ScheduleDefaultsSnapshot,
} from "./scheduled-send";
import type { HostToastLike, NativeForkClickTarget } from "./web";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

interface AgentContextValue {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  isClosed: boolean;
  hasSupportedSegment: boolean;
  preSwitchItemIds: ReadonlySet<string>;
  userSeqByItemId: ReadonlyMap<string, number>;
  toast?: HostToastLike;
}

interface BoundaryContextValue {
  boundarySeq?: number;
  boundaryMessageId?: string;
  boundaryTimestamp?: string;
  boundaryPreview?: string;
  inFlight?: boolean;
}

interface UserMessageContextValue {
  injected: boolean;
  seq?: number;
  messageId?: string;
  itemId: string;
  timestamp: number;
  message: string;
  images: readonly unknown[];
  attachments: readonly unknown[];
}

export interface AgentContextAnchorState {
  anchor: ContextAnchor | null;
  appliedAnchorKey: string | null;
  needsSync: boolean;
}

export interface NativeRewindRequest {
  agentId: string;
  serverId?: string;
  workspaceId?: string;
  provider: string;
  seq?: number;
  messageId?: string;
  timestamp: number;
  rewoundText: string;
  composerAttachments: unknown[];
  selectedConfig?: SelectedAgentConfig;
  toast?: HostToastLike;
}

export interface AfterNativeRewindInfo {
  agentId: string;
  serverId?: string;
  provider: string;
  seq?: number;
  rewoundText: string;
  composerAttachments: unknown[];
  selectedConfig?: SelectedAgentConfig;
}

interface RegisteredForkHandler {
  getOwnServerId: () => string | null;
  onFork: (target: NativeForkClickTarget) => Promise<void>;
  onForkUserMessage?: (request: NativeRewindRequest) => Promise<void>;
  onRewind: (request: NativeRewindRequest) => Promise<void>;
  onAfterNativeRewind?: (info: AfterNativeRewindInfo) => Promise<void>;
  onLoadContextState?: (agentId: string) => Promise<AgentContextAnchorState>;
  onSetContextAnchor?: (
    agentId: string,
    anchor: ContextAnchor | null,
    toast?: HostToastLike,
  ) => Promise<AgentContextAnchorState>;
  onApplyContextWindow?: (
    agentId: string,
    activeProvider: string | undefined,
    toast?: HostToastLike,
  ) => Promise<void>;
  onLoadTurnMetrics?: (agentId: string) => Promise<{ turns: TurnMetricsEntry[] }>;
  onLoadContextWindow?: (
    agentId: string,
    options?: {
      selectedProvider?: string | null;
      selectedAccountId?: string | null;
      selectedModel?: string | null;
    },
  ) => Promise<ContextWindowData>;
  onLoadCacheAwareness?: (agentId: string) => Promise<CacheAwarenessSnapshot>;
  onLoadDraftContextWindow?: (input: {
    provider: string;
    model?: string | null;
    contextWindowMaxTokens?: number | null;
    selectedAccountId?: string | null;
  }) => Promise<ContextWindowData>;
  onRefreshUsageReport?: (
    reportId: string,
    provider: string,
  ) => Promise<{ report: FallbackUsageReport | null }>;
  onGetScheduleDefaults?: (input: {
    agentId?: string | null;
    provider: string;
    model?: string | null;
    selectedAccountId?: string | null;
  }) => Promise<ScheduleDefaultsSnapshot>;
  onCreateScheduledSend?: (input: {
    agentId?: string | null;
    draftKey?: string | null;
    workspaceId?: string | null;
    cwd: string;
    text: string;
    images?: Array<{ data: string; mimeType: string }>;
    attachments?: Array<Record<string, unknown>>;
    scheduledForMs: number;
    selectedConfig?: SelectedAgentConfig;
    selectedAccountId?: string | null;
  }) => Promise<{ item: ScheduledSendRecord }>;
}

interface ScheduledSendComposerContextValue {
  sendShortcut: string;
  clearNonce: number;
  openModal: () => boolean;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  restoreJsx?: JsxFn;
  restoreJsxs?: JsxFn;
  wrappedJsx?: JsxFn;
  wrappedJsxs?: JsxFn;
  handlers: Set<RegisteredForkHandler>;
  ownHandlers?: Set<RegisteredForkHandler>;
  prevStates?: PatchedRuntimeState[];
  migratedFromPrev?: Map<PatchedRuntimeState, Set<RegisteredForkHandler>>;
}

interface ComposerRestorePayload {
  text: string;
  attachments: unknown[];
  providerSwitch?: StagedProviderSwitch | null;
}

type ComposerRestoreFn = (payload: ComposerRestorePayload) => void;
type AttachmentsSetterFn = (attachments: unknown[]) => void;

const PATCH_STATE_KEY = Symbol.for("forkly.jsxRuntimePatch.v19");
const PREV_PATCH_STATE_KEYS = [
  Symbol.for("forkly.jsxRuntimePatch.v18"),
  Symbol.for("forkly.jsxRuntimePatch.v17"),
  Symbol.for("forkly.jsxRuntimePatch.v16"),
  Symbol.for("forkly.jsxRuntimePatch.v15"),
  Symbol.for("forkly.jsxRuntimePatch.v14"),
  Symbol.for("forkly.jsxRuntimePatch.v13"),
];
const SWAPPED_TIMING_ELEMENTS_KEY = Symbol.for("forkly.swappedTimingElements.v1");
const MAX_CACHED_AGENTS = 100;

// Clean Lucide-style "context starts from here onwards" icon (top cutoff bar + downward context arrow + lines).
const CONTEXT_START_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5h18"/><path d="M7 9v10"/><path d="m4 16 3 3 3-3"/><path d="M13 11h8"/><path d="M13 16h6"/></svg>';

const SHARED_CONTEXTS_KEY = Symbol.for("forkly.sharedContexts.v1");

interface SharedForklyContexts {
  AgentCtx: ReturnType<typeof createContext<AgentContextValue | null>>;
  BoundaryCtx: ReturnType<typeof createContext<BoundaryContextValue | null>>;
  UserMsgCtx: ReturnType<typeof createContext<UserMessageContextValue | null>>;
  UserTimestampCtx: ReturnType<typeof createContext<number | null>>;
  FooterTimestampCtx: ReturnType<typeof createContext<string | null>>;
  ScheduledSendCtx?: ReturnType<typeof createContext<ScheduledSendComposerContextValue | null>>;
}

function getSharedForklyContexts(): Required<SharedForklyContexts> {
  const host = globalThis as Record<symbol, SharedForklyContexts | undefined>;
  let existing = host[SHARED_CONTEXTS_KEY];
  if (!existing) {
    existing = {
      AgentCtx: createContext<AgentContextValue | null>(null),
      BoundaryCtx: createContext<BoundaryContextValue | null>(null),
      UserMsgCtx: createContext<UserMessageContextValue | null>(null),
      UserTimestampCtx: createContext<number | null>(null),
      FooterTimestampCtx: createContext<string | null>(null),
      ScheduledSendCtx: createContext<ScheduledSendComposerContextValue | null>(null),
    };
    host[SHARED_CONTEXTS_KEY] = existing;
  } else if (!existing.ScheduledSendCtx) {
    existing.ScheduledSendCtx = createContext<ScheduledSendComposerContextValue | null>(null);
  }
  return existing as Required<SharedForklyContexts>;
}

// Keep Context identities stable across hot plugin reloads so already-mounted tabs never lose Context Start or Turn stats.
const {
  AgentCtx,
  BoundaryCtx,
  UserMsgCtx,
  UserTimestampCtx,
  FooterTimestampCtx,
  ScheduledSendCtx,
} = getSharedForklyContexts();

// Live per-agent registries populated from Paseo's AgentControls and Composer props.
const liveControlsByAgent = new Map<string, SelectedAgentConfig>();
const liveControlsListeners = new Set<() => void>();
let liveControlsNotifyQueued = false;

function scheduleLiveControlsNotify(): void {
  if (liveControlsNotifyQueued) return;
  liveControlsNotifyQueued = true;
  queueMicrotask(() => {
    liveControlsNotifyQueued = false;
    for (const listener of liveControlsListeners) listener();
  });
}

export function subscribeLiveControls(listener: () => void): () => void {
  liveControlsListeners.add(listener);
  return () => liveControlsListeners.delete(listener);
}

/** Referentially stable read for `useSyncExternalStore`. */
export function getCachedLiveSelectedConfig(agentId: string): SelectedAgentConfig | undefined {
  return liveControlsByAgent.get(agentId);
}

/** Pre-seeds staged provider/model controls immediately after Fork/Rewind so countdown never flashes. */
export function preseedLiveSelectedConfig(agentId: string, config: SelectedAgentConfig): void {
  if (!agentId) return;
  setBoundedMap(liveControlsByAgent, agentId, { ...config });
  scheduleLiveControlsNotify();
}

/** Syncs live composer provider/model/mode/thinking controls only when values actually change. */
export function syncLiveSelectedConfigFromComposer(
  agentId: string,
  config: SelectedAgentConfig,
): void {
  if (!agentId) return;
  const prev = liveControlsByAgent.get(agentId);
  const next: SelectedAgentConfig = {
    ...(config.provider !== undefined
      ? { provider: config.provider }
      : prev?.provider !== undefined
        ? { provider: prev.provider }
        : {}),
    ...(config.model !== undefined
      ? { model: config.model }
      : prev?.model !== undefined
        ? { model: prev.model }
        : {}),
    ...(config.modeId !== undefined
      ? { modeId: config.modeId }
      : prev?.modeId !== undefined
        ? { modeId: prev.modeId }
        : {}),
    ...(config.thinkingOptionId !== undefined
      ? { thinkingOptionId: config.thinkingOptionId }
      : prev?.thinkingOptionId !== undefined
        ? { thinkingOptionId: prev.thinkingOptionId }
        : {}),
    ...(config.options !== undefined
      ? { options: config.options }
      : prev?.options !== undefined
        ? { options: prev.options }
        : {}),
  };
  const providerOrModelChanged =
    !prev || prev.provider !== next.provider || prev.model !== next.model;
  const unchanged =
    !providerOrModelChanged &&
    prev.modeId === next.modeId &&
    prev.thinkingOptionId === next.thinkingOptionId &&
    JSON.stringify(prev.options ?? null) === JSON.stringify(next.options ?? null);
  if (unchanged) return;
  setBoundedMap(liveControlsByAgent, agentId, next);
  if (providerOrModelChanged) {
    scheduleLiveControlsNotify();
  }
}

const liveProviderByAgent = new Map<string, string>();
const liveToastByAgent = new Map<string, HostToastLike>();
const composerRestoreByAgent = new Map<string, ComposerRestoreFn>();
const composerAttachmentsSetterByAgent = new Map<string, AttachmentsSetterFn>();
const composerClearDraftByAgent = new Map<string, () => void>();
const composerWorkspaceIdByAgent = new Map<string, string>();

// Live per-agent Google account metadata (Antigravity / Gemini) bridged from Paseo's client state
// so Forkly's warm-cache countdown invalidates immediately on account switches.
export interface LiveAgentAccountState {
  selectedAccountId: string | null;
  lastTurnAccountId: string | null;
  provider?: string | null;
  model?: string | null;
  agyAccountId?: string | null;
  webAccountId?: string | null;
  agySelectedAt?: number;
  webSelectedAt?: number;
}
const liveAccountByAgent = new Map<string, LiveAgentAccountState>();
const liveAccountListeners = new Set<() => void>();

export function subscribeLiveAccount(listener: () => void): () => void {
  liveAccountListeners.add(listener);
  return () => liveAccountListeners.delete(listener);
}

export function getCachedLiveAgentAccounts(agentId: string): LiveAgentAccountState | undefined {
  return liveAccountByAgent.get(agentId);
}

export function setLiveAgentAccounts(
  agentId: string,
  selectedAccountId: string | null,
  lastTurnAccountId: string | null,
  provider?: string | null,
  model?: string | null,
  agyAccountId?: string | null,
  webAccountId?: string | null,
  agySelectedAt?: number,
  webSelectedAt?: number,
): void {
  if (!agentId) return;
  const prev = liveAccountByAgent.get(agentId);
  const nextProvider = provider !== undefined ? provider : (prev?.provider ?? null);
  const nextModel = model !== undefined ? model : (prev?.model ?? null);
  const nextAgyAccountId = agyAccountId !== undefined ? agyAccountId : (prev?.agyAccountId ?? null);
  const nextWebAccountId = webAccountId !== undefined ? webAccountId : (prev?.webAccountId ?? null);
  const nextAgySelectedAt = agySelectedAt !== undefined ? agySelectedAt : (prev?.agySelectedAt ?? 0);
  const nextWebSelectedAt = webSelectedAt !== undefined ? webSelectedAt : (prev?.webSelectedAt ?? 0);
  if (
    prev &&
    prev.selectedAccountId === selectedAccountId &&
    prev.lastTurnAccountId === lastTurnAccountId &&
    (prev.provider ?? null) === (nextProvider ?? null) &&
    (prev.model ?? null) === (nextModel ?? null) &&
    (prev.agyAccountId ?? null) === (nextAgyAccountId ?? null) &&
    (prev.webAccountId ?? null) === (nextWebAccountId ?? null) &&
    (prev.agySelectedAt ?? 0) === nextAgySelectedAt &&
    (prev.webSelectedAt ?? 0) === nextWebSelectedAt
  ) {
    return;
  }
  if (nextProvider) {
    setBoundedMap(liveProviderByAgent, agentId, nextProvider);
  }
  setBoundedMap(liveAccountByAgent, agentId, {
    selectedAccountId,
    lastTurnAccountId,
    provider: nextProvider,
    model: nextModel,
    agyAccountId: nextAgyAccountId,
    webAccountId: nextWebAccountId,
    agySelectedAt: nextAgySelectedAt,
    webSelectedAt: nextWebSelectedAt,
  });
  for (const listener of liveAccountListeners) listener();
}

// Tracks live composer account selection broadcasts from Antigravitly across ALL platforms
// (Desktop, Web, iOS, Android) via a shared globalThis pubsub bus plus window events on Web.
interface CrossPluginAccountBus {
  selectedByKind: Record<string, string>;
  listeners: Set<() => void>;
}
interface ExternalAccountWindowLike {
  __antigravitlySelectedAccount?: Record<string, string>;
  addEventListener?: (type: string, listener: () => void) => void;
}
const ANTIGRAVITLY_ACCOUNT_BUS_KEY = Symbol.for("antigravitly.accountEvents.v1");
let externalAccountSelectionVersion = 0;
const externalAccountSelectionListeners = new Set<() => void>();
let externalAccountSelectionAttached = false;

function getCrossPluginAccountBus(): CrossPluginAccountBus {
  const host = globalThis as Record<symbol, CrossPluginAccountBus | undefined>;
  let bus = host[ANTIGRAVITLY_ACCOUNT_BUS_KEY];
  if (!bus) {
    bus = { selectedByKind: {}, listeners: new Set() };
    host[ANTIGRAVITLY_ACCOUNT_BUS_KEY] = bus;
  }
  return bus;
}

function getExternalAccountWindow(): ExternalAccountWindowLike | null {
  const g = globalThis as unknown as { window?: ExternalAccountWindowLike };
  return g.window ?? null;
}

function onExternalAccountSelectionChanged(): void {
  externalAccountSelectionVersion += 1;
  // Clear cached draft reports so starring a new default never flashes the previous default's quota.
  draftContextCache.clear();
  for (const listener of externalAccountSelectionListeners) listener();
}

function ensureExternalAccountSelectionListener(): void {
  if (externalAccountSelectionAttached) return;
  externalAccountSelectionAttached = true;
  const bus = getCrossPluginAccountBus();
  bus.listeners.add(onExternalAccountSelectionChanged);

  const win = getExternalAccountWindow();
  if (win?.addEventListener) {
    try {
      win.addEventListener("antigravitly:account-selected", onExternalAccountSelectionChanged);
    } catch {
      // Ignore non-DOM environments.
    }
  }
}

function subscribeExternalAccountSelection(listener: () => void): () => void {
  ensureExternalAccountSelectionListener();
  externalAccountSelectionListeners.add(listener);
  return () => externalAccountSelectionListeners.delete(listener);
}

function getExternalAccountSelectionVersion(): number {
  ensureExternalAccountSelectionListener();
  return externalAccountSelectionVersion;
}

function readExternalSelectedAccountId(provider: string): string | null {
  const key = provider === "antigravity" ? "antigravity" : "gemini-web";
  const busVal = getCrossPluginAccountBus().selectedByKind[key];
  if (typeof busVal === "string" && busVal.trim()) return busVal.trim();
  const win = getExternalAccountWindow();
  if (!win) return null;
  try {
    const map = win.__antigravitlySelectedAccount;
    if (!map) return null;
    const val = map[key];
    return typeof val === "string" && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

// Per-agent run / submit state: keeps composer countdown reset & frozen while running, then ticks on finish.
interface AgentRunFlags {
  streamRunning: boolean;
  inputRunning: boolean;
  footerRunning: boolean;
}
const agentRunFlagsByAgent = new Map<string, AgentRunFlags>();
const agentSubmittingTimers = new Map<string, ReturnType<typeof setTimeout>>();
const agentTurnStartedAtByAgent = new Map<string, number>();
const agentLastFinishedByAgent = new Map<string, ComposerTurnFinishedContext>();
const agentRunningListeners = new Set<() => void>();
let agentRunningNotifyQueued = false;

function scheduleAgentRunningNotify(): void {
  if (agentRunningNotifyQueued) return;
  agentRunningNotifyQueued = true;
  queueMicrotask(() => {
    agentRunningNotifyQueued = false;
    for (const listener of agentRunningListeners) listener();
  });
}

export function subscribeAgentRunning(listener: () => void): () => void {
  agentRunningListeners.add(listener);
  return () => agentRunningListeners.delete(listener);
}

export function isAgentBusy(agentId: string): boolean {
  if (!agentId) return false;
  const flags = agentRunFlagsByAgent.get(agentId);
  return Boolean(
    flags?.streamRunning ||
      flags?.inputRunning ||
      flags?.footerRunning ||
      agentSubmittingTimers.has(agentId),
  );
}

function getAgentTurnStartedAt(agentId: string): number | null {
  return agentTurnStartedAtByAgent.get(agentId) ?? null;
}

function getAgentLastFinished(agentId: string): ComposerTurnFinishedContext | null {
  return agentLastFinishedByAgent.get(agentId) ?? null;
}

function clearAgentSubmitting(agentId: string): void {
  const timer = agentSubmittingTimers.get(agentId);
  if (timer !== undefined) {
    clearTimeout(timer);
    agentSubmittingTimers.delete(agentId);
    scheduleAgentRunningNotify();
  }
}

function markAgentSubmitting(agentId: string): void {
  if (!agentId) return;
  const prevTimer = agentSubmittingTimers.get(agentId);
  if (prevTimer !== undefined) clearTimeout(prevTimer);
  setBoundedMap(agentTurnStartedAtByAgent, agentId, Date.now());
  const timer = setTimeout(() => {
    agentSubmittingTimers.delete(agentId);
    scheduleAgentRunningNotify();
  }, 2500);
  agentSubmittingTimers.set(agentId, timer);
  scheduleAgentRunningNotify();
}

export function syncAgentRunSource(
  agentId: string,
  source: "stream" | "input" | "footer",
  running: boolean,
  options: { isCleanup?: boolean } = {},
): { transitionedToIdle: boolean; turnStartedAtMs: number | null } {
  if (!agentId) return { transitionedToIdle: false, turnStartedAtMs: null };
  const prevFlags = agentRunFlagsByAgent.get(agentId) ?? {
    streamRunning: false,
    inputRunning: false,
    footerRunning: false,
  };
  const wasRunning = prevFlags.streamRunning || prevFlags.inputRunning || prevFlags.footerRunning;
  const nextFlags: AgentRunFlags = {
    streamRunning: source === "stream" ? running : prevFlags.streamRunning,
    inputRunning: source === "input" ? running : prevFlags.inputRunning,
    footerRunning: source === "footer" ? running : prevFlags.footerRunning,
  };
  const nowRunning = nextFlags.streamRunning || nextFlags.inputRunning || nextFlags.footerRunning;
  const changed =
    prevFlags.streamRunning !== nextFlags.streamRunning ||
    prevFlags.inputRunning !== nextFlags.inputRunning ||
    prevFlags.footerRunning !== nextFlags.footerRunning;

  if (changed) {
    setBoundedMap(agentRunFlagsByAgent, agentId, nextFlags);
  }

  if (nowRunning) {
    // Real daemon running state took over from optimistic submitting timer.
    clearAgentSubmitting(agentId);
    if (!wasRunning) {
      const existingStart = agentTurnStartedAtByAgent.get(agentId);
      const now = Date.now();
      if (!existingStart || now - existingStart > 10_000) {
        setBoundedMap(agentTurnStartedAtByAgent, agentId, now);
      }
      agentLastFinishedByAgent.delete(agentId);
    }
    if (changed) scheduleAgentRunningNotify();
    return { transitionedToIdle: false, turnStartedAtMs: null };
  }

  if (wasRunning && !nowRunning) {
    clearAgentSubmitting(agentId);
    const startedAt = agentTurnStartedAtByAgent.get(agentId) ?? null;
    if (!options.isCleanup) {
      const controls = liveControlsByAgent.get(agentId);
      const acct = liveAccountByAgent.get(agentId);
      const snap = cacheAwarenessByAgent.get(agentId);
      setBoundedMap(agentLastFinishedByAgent, agentId, {
        finishedAtMs: Date.now(),
        turnStartedAtMs: startedAt,
        provider:
          controls?.provider ??
          acct?.provider ??
          liveProviderByAgent.get(agentId) ??
          snap?.activeProvider ??
          null,
        model:
          controls?.model ??
          acct?.model ??
          snap?.configuredModel ??
          snap?.activeConfiguredModel ??
          snap?.activeModel ??
          null,
        accountId:
          acct?.selectedAccountId ??
          snap?.configuredAccountId ??
          acct?.lastTurnAccountId ??
          snap?.activeAccountId ??
          null,
      });
    }
    if (changed) scheduleAgentRunningNotify();
    return { transitionedToIdle: !options.isCleanup, turnStartedAtMs: startedAt };
  }

  return { transitionedToIdle: false, turnStartedAtMs: null };
}

// Deduplicated refresh coordinator for warm-cache snapshots with post-turn flush retries.
const cacheRefreshSeqByAgent = new Map<string, number>();
const cacheRefreshTimerByAgent = new Map<string, ReturnType<typeof setTimeout>>();

function requestCacheAwarenessRefresh(
  agentId: string,
  handler: RegisteredForkHandler | null,
  options: { expectFreshAfterMs?: number | null; allowWhileRunning?: boolean } = {},
): void {
  if (!agentId || !handler?.onLoadCacheAwareness) return;
  const allowWhileRunning = options.allowWhileRunning === true;
  if (!allowWhileRunning && isAgentBusy(agentId)) return;

  const prevTimer = cacheRefreshTimerByAgent.get(agentId);
  if (prevTimer !== undefined) {
    clearTimeout(prevTimer);
    cacheRefreshTimerByAgent.delete(agentId);
  }

  const seq = (cacheRefreshSeqByAgent.get(agentId) ?? 0) + 1;
  setBoundedMap(cacheRefreshSeqByAgent, agentId, seq);
  const expectFreshAfterMs = options.expectFreshAfterMs ?? null;
  const retryDelays = [250, 650, 1300, 2200];

  const attempt = (retryIndex: number) => {
    if (cacheRefreshSeqByAgent.get(agentId) !== seq) return;
    if (!allowWhileRunning && isAgentBusy(agentId)) return;
    void handler
      .onLoadCacheAwareness!(agentId)
      .then((snap) => {
        if (cacheRefreshSeqByAgent.get(agentId) !== seq || !snap) return;
        if (allowWhileRunning) {
          setCachedCacheAwareness(agentId, snap);
          return;
        }
        if (isAgentBusy(agentId)) return;

        const stillRunningOnServer = snap.turnInProgress === true;
        const stalePreTurnTs =
          expectFreshAfterMs !== null &&
          snap.enabled &&
          snap.family !== null &&
          (snap.lastActivityTimestampMs === null ||
            snap.lastActivityTimestampMs < expectFreshAfterMs - 1500);

        if ((stillRunningOnServer || stalePreTurnTs) && retryIndex < retryDelays.length) {
          const timer = setTimeout(() => {
            cacheRefreshTimerByAgent.delete(agentId);
            attempt(retryIndex + 1);
          }, retryDelays[retryIndex]!);
          cacheRefreshTimerByAgent.set(agentId, timer);
          return;
        }

        if (!stillRunningOnServer) {
          const lastFinished = agentLastFinishedByAgent.get(agentId);
          if (
            lastFinished &&
            typeof snap.lastActivityTimestampMs === "number" &&
            snap.lastActivityTimestampMs >=
              (lastFinished.turnStartedAtMs ?? lastFinished.finishedAtMs) - 1500
          ) {
            agentLastFinishedByAgent.delete(agentId);
            scheduleAgentRunningNotify();
          }
          setCachedCacheAwareness(agentId, snap);
        }
      })
      .catch(() => undefined);
  };

  attempt(0);
}

// Shared reactive warm-cache snapshot store (synced across composer countdown, footer banner, and fork popover).
const cacheAwarenessByAgent = new Map<string, CacheAwarenessSnapshot>();
const cacheAwarenessListeners = new Set<() => void>();

function notifyCacheAwarenessListeners(): void {
  for (const listener of cacheAwarenessListeners) listener();
}

export function subscribeCacheAwareness(listener: () => void): () => void {
  cacheAwarenessListeners.add(listener);
  return () => cacheAwarenessListeners.delete(listener);
}

export function getCachedCacheAwareness(agentId: string): CacheAwarenessSnapshot | null {
  return cacheAwarenessByAgent.get(agentId) ?? null;
}

export function setCachedCacheAwareness(agentId: string, snapshot: CacheAwarenessSnapshot): void {
  const prev = cacheAwarenessByAgent.get(agentId);
  if (
    prev &&
    prev.enabled === snapshot.enabled &&
    prev.family === snapshot.family &&
    prev.providerLabel === snapshot.providerLabel &&
    prev.activeProvider === snapshot.activeProvider &&
    prev.activeModel === snapshot.activeModel &&
    prev.activeConfiguredModel === snapshot.activeConfiguredModel &&
    prev.activeSessionProvider === snapshot.activeSessionProvider &&
    prev.configuredModel === snapshot.configuredModel &&
    prev.activeAccountId === snapshot.activeAccountId &&
    prev.configuredAccountId === snapshot.configuredAccountId &&
    prev.turnInProgress === snapshot.turnInProgress &&
    prev.ttlMs === snapshot.ttlMs &&
    prev.writeMultiplier === snapshot.writeMultiplier &&
    prev.readMultiplier === snapshot.readMultiplier &&
    prev.lastActivityTimestampMs === snapshot.lastActivityTimestampMs &&
    prev.lastCacheBustSliceTimestampMs === snapshot.lastCacheBustSliceTimestampMs &&
    prev.sliceOperation === snapshot.sliceOperation &&
    prev.keptTokens === snapshot.keptTokens &&
    prev.droppedTokens === snapshot.droppedTokens
  ) {
    return;
  }
  setBoundedMap(cacheAwarenessByAgent, agentId, snapshot);
  notifyCacheAwarenessListeners();
}

export function clearCachedCacheAwareness(agentId: string): void {
  if (cacheAwarenessByAgent.delete(agentId)) {
    notifyCacheAwarenessListeners();
  }
}

// Live Forkly warm-cache settings bridged from plugin-context components (`useSettings`).
let liveForklySettings: ForklySettingsValues = DEFAULT_FORKLY_SETTINGS;
const liveSettingsListeners = new Set<() => void>();

export function subscribeLiveForklySettings(listener: () => void): () => void {
  liveSettingsListeners.add(listener);
  return () => liveSettingsListeners.delete(listener);
}

export function getLiveForklySettings(): ForklySettingsValues {
  return liveForklySettings;
}

export function setLiveForklySettings(next: ForklySettingsValues): void {
  const prev = liveForklySettings;
  if (
    prev.warmCacheAwarenessEnabled === next.warmCacheAwarenessEnabled &&
    prev.scheduledSendEnabled === next.scheduledSendEnabled &&
    prev.anthropicTtlMinutes === next.anthropicTtlMinutes &&
    prev.openaiTtlMinutes === next.openaiTtlMinutes &&
    prev.googleTtlMinutes === next.googleTtlMinutes &&
    prev.googleWritePricingMode === next.googleWritePricingMode
  ) {
    return;
  }
  liveForklySettings = next;
  for (const listener of liveSettingsListeners) listener();
}

// Reactive revision counter for scheduled sends so chat footers & Settings update immediately.
let scheduledSendsRevision = 0;
const scheduledSendsListeners = new Set<() => void>();

export function subscribeScheduledSends(listener: () => void): () => void {
  scheduledSendsListeners.add(listener);
  return () => scheduledSendsListeners.delete(listener);
}

export function getScheduledSendsRevision(): number {
  return scheduledSendsRevision;
}

export function bumpScheduledSendsRevision(): void {
  scheduledSendsRevision += 1;
  for (const listener of scheduledSendsListeners) listener();
}

// Reactive per-agent Context Start anchor state (shared across UserMessage, TurnFooter, and MessageInput).
const EMPTY_CONTEXT_STATE: AgentContextAnchorState = {
  anchor: null,
  appliedAnchorKey: null,
  needsSync: false,
};
const contextStateByAgent = new Map<string, AgentContextAnchorState>();
const contextHydratedAgents = new Set<string>();
const contextListeners = new Set<() => void>();

function notifyContextListeners(): void {
  for (const listener of contextListeners) listener();
}

export function subscribeContextState(listener: () => void): () => void {
  contextListeners.add(listener);
  return () => contextListeners.delete(listener);
}

export function getCachedContextState(agentId: string): AgentContextAnchorState {
  return contextStateByAgent.get(agentId) ?? EMPTY_CONTEXT_STATE;
}

export function setCachedContextState(agentId: string, state: AgentContextAnchorState): void {
  setBoundedMap(contextStateByAgent, agentId, state);
  notifyContextListeners();
}

// Reactive per-agent Pi-style turn metrics store populated by `fork.turn_metrics`.
const EMPTY_TURN_METRICS: readonly TurnMetricsEntry[] = [];
const turnMetricsByAgent = new Map<string, readonly TurnMetricsEntry[]>();
const turnMetricsListeners = new Set<() => void>();

function notifyTurnMetricsListeners(): void {
  for (const listener of turnMetricsListeners) listener();
}

function subscribeTurnMetrics(listener: () => void): () => void {
  turnMetricsListeners.add(listener);
  return () => turnMetricsListeners.delete(listener);
}

function getCachedTurnMetrics(agentId: string): readonly TurnMetricsEntry[] {
  return turnMetricsByAgent.get(agentId) ?? EMPTY_TURN_METRICS;
}

function setCachedTurnMetrics(agentId: string, turns: readonly TurnMetricsEntry[]): void {
  setBoundedMap(turnMetricsByAgent, agentId, turns);
  notifyTurnMetricsListeners();
}

// Reactive per-agent unified Context Window + subscription/credits usage store populated by `fork.context_window`.
const contextWindowByAgent = new Map<string, ContextWindowData>();
const contextWindowRevisionByAgent = new Map<string, number>();
const contextWindowListeners = new Set<() => void>();

function notifyContextWindowListeners(): void {
  for (const listener of contextWindowListeners) listener();
}

export function subscribeContextWindow(listener: () => void): () => void {
  contextWindowListeners.add(listener);
  return () => contextWindowListeners.delete(listener);
}

function getCachedContextWindow(agentId: string): ContextWindowData | null {
  return contextWindowByAgent.get(agentId) ?? null;
}

function setCachedContextWindow(agentId: string, data: ContextWindowData): void {
  setBoundedMap(contextWindowByAgent, agentId, data);
  if (data.provider) {
    setBoundedMap(liveProviderByAgent, agentId, data.provider);
  }
  notifyContextWindowListeners();
}

export function getContextWindowRevision(agentId: string): number {
  return contextWindowRevisionByAgent.get(agentId) ?? 0;
}

export function bumpContextWindowRevision(agentId: string): void {
  const next = (contextWindowRevisionByAgent.get(agentId) ?? 0) + 1;
  setBoundedMap(contextWindowRevisionByAgent, agentId, next);
  notifyContextWindowListeners();
}

function updateCachedFallbackUsageReport(agentId: string, updated: FallbackUsageReport): void {
  const existing = contextWindowByAgent.get(agentId);
  if (!existing) return;
  const idx = existing.fallbackUsageReports.findIndex(
    (r) => r.id === updated.id || r.id.startsWith("forkly-fallback:") || r.sourceId === updated.sourceId,
  );
  const nextReports =
    idx >= 0
      ? existing.fallbackUsageReports.map((r, i) => (i === idx ? updated : r))
      : [...existing.fallbackUsageReports, updated];
  setCachedContextWindow(agentId, {
    ...existing,
    fallbackUsageReports: nextReports,
  });
}

// Reactive registry of brand-new draft chats observed from Paseo's DraftAgentControls.
interface DraftSelectionSnapshot {
  serverId: string;
  provider: string;
  model: string | null;
  modeId: string | null;
  thinkingOptionId: string | null;
  options: Record<string, unknown> | null;
  workspaceId: string | null;
  contextWindowMaxTokens: number | null;
  isCompactLayout: boolean;
}

const draftSelectionById = new Map<string, DraftSelectionSnapshot>();
const draftContextCache = new Map<string, ContextWindowData>();
const draftSelectionListeners = new Set<() => void>();
let draftNotifyQueued = false;

function scheduleDraftSelectionNotify(): void {
  if (draftNotifyQueued) return;
  draftNotifyQueued = true;
  queueMicrotask(() => {
    draftNotifyQueued = false;
    for (const listener of draftSelectionListeners) listener();
  });
}

function subscribeDraftSelection(listener: () => void): () => void {
  draftSelectionListeners.add(listener);
  return () => draftSelectionListeners.delete(listener);
}

function getDraftSelection(draftId: string): DraftSelectionSnapshot | null {
  return draftSelectionById.get(draftId) ?? null;
}

function captureDraftControlsSnapshot(props: Record<string, unknown>): void {
  const draftId = typeof props.draftId === "string" ? props.draftId : "";
  const serverId = typeof props.serverId === "string" ? props.serverId : "";
  if (!draftId || !serverId) return;

  const provider =
    typeof props.selectedProvider === "string" ? props.selectedProvider.trim() : "";
  const model =
    (typeof props.effectiveModelId === "string" && props.effectiveModelId.trim()) ||
    (typeof props.selectedModel === "string" && props.selectedModel.trim()) ||
    null;
  const modeId =
    typeof props.selectedMode === "string" && props.selectedMode.trim()
      ? props.selectedMode.trim()
      : null;
  const thinkingOptionId =
    typeof props.selectedThinkingOptionId === "string" && props.selectedThinkingOptionId.trim()
      ? props.selectedThinkingOptionId.trim()
      : null;
  const options =
    props.options && typeof props.options === "object" && !Array.isArray(props.options)
      ? { ...(props.options as Record<string, unknown>) }
      : null;
  const workspaceId =
    typeof props.workspaceId === "string" && props.workspaceId.trim()
      ? props.workspaceId.trim()
      : null;

  let contextWindowMaxTokens: number | null = null;
  if (model && Array.isArray(props.models)) {
    for (const raw of props.models) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as {
        id?: unknown;
        contextWindowMaxTokens?: unknown;
        metadata?: { contextWindowMaxTokens?: unknown };
      };
      if (item.id !== model) continue;
      const cw =
        typeof item.contextWindowMaxTokens === "number" &&
        Number.isFinite(item.contextWindowMaxTokens) &&
        item.contextWindowMaxTokens > 0
          ? item.contextWindowMaxTokens
          : typeof item.metadata?.contextWindowMaxTokens === "number" &&
              Number.isFinite(item.metadata.contextWindowMaxTokens) &&
              item.metadata.contextWindowMaxTokens > 0
            ? item.metadata.contextWindowMaxTokens
            : null;
      if (cw !== null) {
        contextWindowMaxTokens = Math.round(cw);
      }
      break;
    }
  }

  const isCompactLayout = Boolean(props.isCompactLayout);
  const prev = draftSelectionById.get(draftId);
  if (
    prev &&
    prev.serverId === serverId &&
    prev.provider === provider &&
    prev.model === model &&
    prev.modeId === modeId &&
    prev.thinkingOptionId === thinkingOptionId &&
    prev.workspaceId === workspaceId &&
    prev.contextWindowMaxTokens === contextWindowMaxTokens &&
    prev.isCompactLayout === isCompactLayout &&
    JSON.stringify(prev.options ?? null) === JSON.stringify(options ?? null)
  ) {
    return;
  }

  setBoundedMap(draftSelectionById, draftId, {
    serverId,
    provider,
    model,
    modeId,
    thinkingOptionId,
    options,
    workspaceId,
    contextWindowMaxTokens,
    isCompactLayout,
  });
  scheduleDraftSelectionNotify();
}

// Captured reference to Paseo's native ContextWindowMeter so brand-new draft chats can use
// Paseo's exact HoverCard/DetailsSheet whenever available (falling back to ForklyColdDraftContextMeter on cold boot).
let nativeContextWindowMeterType: unknown = null;
let nativeToolbarRing: unknown = null;
const nativeMeterListeners = new Set<() => void>();
let nativeMeterNotifyQueued = false;

function captureNativeContextWindowMeter(type: unknown, toolbarRing: unknown): void {
  const changed = nativeContextWindowMeterType !== type;
  nativeContextWindowMeterType = type;
  if (toolbarRing !== undefined) {
    nativeToolbarRing = toolbarRing;
  }
  if (changed && !nativeMeterNotifyQueued) {
    nativeMeterNotifyQueued = true;
    queueMicrotask(() => {
      nativeMeterNotifyQueued = false;
      for (const listener of nativeMeterListeners) listener();
    });
  }
}

function subscribeNativeMeter(listener: () => void): () => void {
  nativeMeterListeners.add(listener);
  return () => nativeMeterListeners.delete(listener);
}

function getNativeMeterSnapshot(): unknown {
  return nativeContextWindowMeterType;
}

function updateDraftContextCacheReport(updated: FallbackUsageReport): void {
  for (const [key, entry] of draftContextCache.entries()) {
    if (entry.provider !== updated.provider) continue;
    const idx = entry.fallbackUsageReports.findIndex(
      (r) =>
        r.id === updated.id ||
        r.id.startsWith("forkly-fallback:") ||
        r.sourceId === updated.sourceId,
    );
    const nextReports =
      idx >= 0
        ? entry.fallbackUsageReports.map((r, i) => (i === idx ? updated : r))
        : [...entry.fallbackUsageReports, updated];
    draftContextCache.set(key, { ...entry, fallbackUsageReports: nextReports });
  }
}

function padTextElementHours(node: unknown): unknown {
  if (typeof node === "string") {
    return padZeroHourInTimeString(node);
  }
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<{ children?: unknown }>;
  const children = el.props?.children;
  if (typeof children === "string") {
    const padded = padZeroHourInTimeString(children);
    return padded === children ? node : cloneElement(el, { children: padded });
  }
  if (Array.isArray(children)) {
    let changed = false;
    const mapped = children.map((child) => {
      if (typeof child === "string") {
        const padded = padZeroHourInTimeString(child);
        if (padded !== child) changed = true;
        return padded;
      }
      return child;
    });
    return changed ? cloneElement(el, { children: mapped }) : node;
  }
  return node;
}

function getSwappedTimingElements(): WeakSet<object> {
  const host = globalThis as Record<symbol, WeakSet<object> | undefined>;
  let existing = host[SWAPPED_TIMING_ELEMENTS_KEY];
  if (!existing) {
    existing = new WeakSet<object>();
    host[SWAPPED_TIMING_ELEMENTS_KEY] = existing;
  }
  return existing;
}

function markSwappedTimingElement(node: unknown): void {
  if (typeof node === "object" && node !== null) {
    getSwappedTimingElements().add(node);
  }
}

function isSwappedTimingElement(node: unknown): boolean {
  return typeof node === "object" && node !== null && getSwappedTimingElements().has(node);
}

function cloneMarkedTimingElement(node: unknown, text: string): unknown {
  if (!isValidElement(node)) return node;
  // Always clone into a distinct element so marking it never pollutes Paseo's input elements.
  const cloned = cloneElement(node as ReactElement<{ children?: unknown }>, { children: text });
  markSwappedTimingElement(cloned);
  return cloned;
}

function replaceTextElementContent(node: unknown, text: string): unknown {
  if (!isValidElement(node)) return node;
  const el = node as ReactElement<{ children?: unknown }>;
  return el.props?.children === text ? node : cloneElement(el, { children: text });
}

function isTimingLabelElement(node: unknown): boolean {
  if (!isValidElement(node)) return false;
  const p = node.props as { testID?: unknown } | null | undefined;
  return p?.testID === "turn-footer-timing-label";
}

function contextAnchorsMatch(
  slotAnchor: ContextAnchor | null,
  savedAnchor: ContextAnchor | null,
): boolean {
  if (!slotAnchor || !savedAnchor) return false;
  if (slotAnchor.anchorKey === savedAnchor.anchorKey) return true;
  if (
    slotAnchor.kind === savedAnchor.kind &&
    slotAnchor.seq !== undefined &&
    savedAnchor.seq !== undefined &&
    slotAnchor.seq === savedAnchor.seq
  ) {
    return true;
  }
  return false;
}

function matchTurnMetricsEntry(
  entries: readonly TurnMetricsEntry[],
  boundary: BoundaryContextValue | null,
  completedAt: Date | null,
): TurnMetricsEntry | null {
  if (entries.length === 0) return null;
  if (boundary?.boundarySeq !== undefined) {
    const seq = boundary.boundarySeq;
    const bySeq = entries.find(
      (e) =>
        e.boundarySeq === seq ||
        e.boundarySeqStart === seq ||
        (e.boundarySeqStart !== undefined &&
          e.boundarySeq !== undefined &&
          seq >= e.boundarySeqStart &&
          seq <= e.boundarySeq),
    );
    if (bySeq) return bySeq;
  }
  const targetMs =
    completedAt && Number.isFinite(completedAt.getTime())
      ? completedAt.getTime()
      : boundary?.boundaryTimestamp
        ? Date.parse(boundary.boundaryTimestamp)
        : Number.NaN;
  // Provider messageIds (e.g. Antigravity "step-1") repeat across Context Start resets;
  // only short-circuit when unique, otherwise disambiguate with timestamp.
  if (boundary?.boundaryMessageId) {
    const idMatches = entries.filter((e) => e.boundaryMessageId === boundary.boundaryMessageId);
    if (idMatches.length === 1) return idMatches[0]!;
    if (idMatches.length > 1 && Number.isFinite(targetMs)) {
      let bestId: TurnMetricsEntry | null = null;
      let bestIdDelta = 60_000;
      for (const entry of idMatches) {
        if (!entry.boundaryTimestamp) continue;
        const entryMs = Date.parse(entry.boundaryTimestamp);
        if (!Number.isFinite(entryMs)) continue;
        const delta = Math.abs(entryMs - targetMs);
        if (delta <= bestIdDelta) {
          bestIdDelta = delta;
          bestId = entry;
        }
      }
      if (bestId) return bestId;
    }
  }
  if (Number.isFinite(targetMs)) {
    let best: TurnMetricsEntry | null = null;
    let bestDelta = 60_000;
    for (const entry of entries) {
      if (!entry.boundaryTimestamp) continue;
      const entryMs = Date.parse(entry.boundaryTimestamp);
      if (!Number.isFinite(entryMs)) continue;
      const delta = Math.abs(entryMs - targetMs);
      if (delta <= bestDelta) {
        bestDelta = delta;
        best = entry;
      }
    }
    if (best) return best;
  }
  return null;
}

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_CACHED_AGENTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function getLiveSelectedConfig(agentId: string): SelectedAgentConfig | undefined {
  const entry = liveControlsByAgent.get(agentId);
  if (!entry) return undefined;
  return {
    ...entry,
    ...(entry.options ? { options: { ...entry.options } } : {}),
  };
}

/**
 * Restores prompt text, attachments, and/or staged provider switch into an agent's composer
 * once it mounts, working across Desktop, Web, iOS, and Android.
 */
export function restoreAgentComposerState(
  client: PluginClientContext,
  agentId: string,
  payload: {
    text?: string;
    attachments?: unknown[];
    providerSwitch?: StagedProviderSwitch | null;
    initialDelayMs?: number;
  },
  pendingTimers: Set<ReturnType<typeof setTimeout>>,
): void {
  const text = payload.text ?? "";
  const attachments = payload.attachments ?? [];
  const providerSwitch = payload.providerSwitch ?? null;

  let attempts = 0;
  let fallbackTextApplied = false;
  let fallbackAttachmentsApplied = false;
  const maxAttempts = 40;

  const tryRestore = () => {
    const onRestore = composerRestoreByAgent.get(agentId);
    if (onRestore) {
      onRestore({
        text,
        attachments,
        ...(providerSwitch ? { providerSwitch } : {}),
      });
      return;
    }

    const composer = client.composers({ agentId })[0];
    const setAttachments = composerAttachmentsSetterByAgent.get(agentId);

    if (composer) {
      if (text && !fallbackTextApplied) {
        composer.setPrompt(text);
        fallbackTextApplied = true;
      }
      if (attachments.length > 0 && setAttachments && !fallbackAttachmentsApplied) {
        setAttachments(attachments);
        fallbackAttachmentsApplied = true;
      }

      const attachmentsDone = attachments.length === 0 || fallbackAttachmentsApplied;
      const switchDone = !providerSwitch;
      if (attachmentsDone && switchDone) {
        void composer
          .focus(text ? { selection: { start: text.length, end: text.length } } : undefined)
          .catch(() => undefined);
        return;
      }
    }

    attempts += 1;
    if (attempts >= maxAttempts) {
      if (composer && text) {
        void composer
          .focus({ selection: { start: text.length, end: text.length } })
          .catch(() => undefined);
      }
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      tryRestore();
    }, 90);
    pendingTimers.add(timer);
  };

  const initial = setTimeout(() => {
    pendingTimers.delete(initial);
    tryRestore();
  }, payload.initialDelayMs ?? 80);
  pendingTimers.add(initial);
}

// Shared reactive icon URI so local PluginTile("Forkly") renders the real icon immediately once fetched.
let forklyIconUri: string | null = null;
const iconListeners = new Set<() => void>();

export function setForklyIconUri(uri: string | null): void {
  if (forklyIconUri === uri) return;
  forklyIconUri = uri;
  for (const listener of iconListeners) listener();
}

function subscribeIcon(listener: () => void): () => void {
  iconListeners.add(listener);
  return () => iconListeners.delete(listener);
}

function getIconSnapshot(): string | null {
  return forklyIconUri;
}

// Per-host reactive Antigravity email label and Antigravitly account order so Paseo's
// Settings/Sidebar Usage renders email-only labels without cross-host email leakage.
interface HostAgyUsageMeta {
  label: string | null;
  accountOrder: readonly string[];
}

const EMPTY_HOST_AGY_META: HostAgyUsageMeta = { label: null, accountOrder: [] };
const hostAgyUsageMetaByServerId = new Map<string, HostAgyUsageMeta>();
let fallbackHostAgyUsageMeta: HostAgyUsageMeta = EMPTY_HOST_AGY_META;
const hostAgyLabelListeners = new Set<() => void>();

function notifyHostAgyLabelListeners(): void {
  for (const listener of hostAgyLabelListeners) listener();
}

export function setHostAgyAccountLabel(label: string | null, serverId?: string | null): void {
  const clean = label?.trim().toLowerCase() || null;
  const sid = serverId?.trim() || "";
  if (sid) {
    const prev = hostAgyUsageMetaByServerId.get(sid) ?? EMPTY_HOST_AGY_META;
    if (prev.label === clean) return;
    const next: HostAgyUsageMeta = { ...prev, label: clean };
    hostAgyUsageMetaByServerId.set(sid, next);
    if (hostAgyUsageMetaByServerId.size <= 1) {
      fallbackHostAgyUsageMeta = next;
    } else {
      fallbackHostAgyUsageMeta = EMPTY_HOST_AGY_META;
    }
    notifyHostAgyLabelListeners();
    return;
  }
  if (hostAgyUsageMetaByServerId.size > 0) return;
  if (fallbackHostAgyUsageMeta.label === clean) return;
  fallbackHostAgyUsageMeta = { ...fallbackHostAgyUsageMeta, label: clean };
  notifyHostAgyLabelListeners();
}

export function setAntigravitlyAccountOrder(
  order: readonly string[],
  serverId?: string | null,
): void {
  const clean = order.map((item) => item.trim().toLowerCase()).filter(Boolean);
  const sid = serverId?.trim() || "";
  if (sid) {
    const prev = hostAgyUsageMetaByServerId.get(sid) ?? EMPTY_HOST_AGY_META;
    if (
      clean.length === prev.accountOrder.length &&
      clean.every((item, idx) => item === prev.accountOrder[idx])
    ) {
      return;
    }
    const next: HostAgyUsageMeta = { ...prev, accountOrder: clean };
    hostAgyUsageMetaByServerId.set(sid, next);
    if (hostAgyUsageMetaByServerId.size <= 1) {
      fallbackHostAgyUsageMeta = next;
    } else {
      fallbackHostAgyUsageMeta = EMPTY_HOST_AGY_META;
    }
    notifyHostAgyLabelListeners();
    return;
  }
  if (hostAgyUsageMetaByServerId.size > 0) return;
  if (
    clean.length === fallbackHostAgyUsageMeta.accountOrder.length &&
    clean.every((item, idx) => item === fallbackHostAgyUsageMeta.accountOrder[idx])
  ) {
    return;
  }
  fallbackHostAgyUsageMeta = { ...fallbackHostAgyUsageMeta, accountOrder: clean };
  notifyHostAgyLabelListeners();
}

function subscribeHostAgyLabel(listener: () => void): () => void {
  hostAgyLabelListeners.add(listener);
  return () => hostAgyLabelListeners.delete(listener);
}

function getHostAgyUsageMetaSnapshot(serverId?: string): HostAgyUsageMeta {
  if (serverId) {
    return hostAgyUsageMetaByServerId.get(serverId) ?? EMPTY_HOST_AGY_META;
  }
  if (hostAgyUsageMetaByServerId.size === 1) {
    const only = hostAgyUsageMetaByServerId.values().next().value;
    if (only) return only;
  }
  if (hostAgyUsageMetaByServerId.size > 1) {
    for (const entry of hostAgyUsageMetaByServerId.values()) {
      if (entry.accountOrder.length > 0) {
        return { label: null, accountOrder: entry.accountOrder };
      }
    }
    return EMPTY_HOST_AGY_META;
  }
  return fallbackHostAgyUsageMeta;
}

function unwrapAssistantReply(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  if (item.kind === "assistant_message") return item;
  if (item.kind === "plugin" && item.source && typeof item.source === "object") {
    const src = item.source as Record<string, unknown>;
    if (src.kind === "assistant_message") return src;
  }
  return null;
}

function extractBoundary(
  items: readonly unknown[],
  startIndex: number,
  timing?: unknown,
): BoundaryContextValue {
  const raw = items[startIndex];
  const rawObj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
  const reply = unwrapAssistantReply(raw) ?? rawObj;
  if (!reply && !rawObj) return {};
  const cursor = ((rawObj?.timelineCursor ?? reply?.timelineCursor) as
    | { seq?: unknown }
    | undefined);
  const boundarySeq =
    typeof cursor?.seq === "number" && Number.isFinite(cursor.seq) ? cursor.seq : undefined;
  const boundaryMessageId =
    typeof reply?.messageId === "string" && reply.messageId ? reply.messageId : undefined;
  let boundaryTimestamp: string | undefined;
  const rawTs =
    reply?.timestamp ??
    rawObj?.timestamp ??
    (timing && typeof timing === "object"
      ? (timing as { completedAt?: unknown }).completedAt
      : undefined);
  if (rawTs instanceof Date && Number.isFinite(rawTs.getTime())) {
    boundaryTimestamp = rawTs.toISOString();
  } else if (typeof rawTs === "string" && rawTs) {
    boundaryTimestamp = rawTs;
  } else if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    boundaryTimestamp = new Date(rawTs).toISOString();
  }
  const boundaryPreview =
    typeof reply?.text === "string" && reply.text.trim()
      ? reply.text.replace(/\s+/g, " ").trim().slice(0, 120)
      : undefined;
  return { boundarySeq, boundaryMessageId, boundaryTimestamp, boundaryPreview };
}

function inspectStreamMultiHarness(
  streamItems: unknown,
  activeProvider: string,
  agentStatus?: string,
  streamHead?: unknown,
): {
  hasSupportedSegment: boolean;
  preSwitchItemIds: ReadonlySet<string>;
  userSeqByItemId: ReadonlyMap<string, number>;
  metricsRefreshKey: string;
  isRunning: boolean;
} {
  let hasSupportedSegment = isSupportedProvider(activeProvider);
  const preSwitchItemIds = new Set<string>();
  const userSeqByItemId = new Map<string, number>();
  const isRunning = agentStatus === "running";
  const allItems: unknown[] = [
    ...(Array.isArray(streamItems) ? streamItems : []),
    ...(Array.isArray(streamHead) ? streamHead : []),
  ];
  if (allItems.length === 0) {
    return {
      hasSupportedSegment,
      preSwitchItemIds,
      userSeqByItemId,
      metricsRefreshKey: `${activeProvider}:${isRunning ? "r" : "i"}:0`,
      isRunning,
    };
  }

  let lastSwitchIdx = -1;
  let userTurnCount = 0;
  let lastBoundaryKey = "";
  const seenUserMessageIds = new Set<string>();
  const duplicateUserMessageIds = new Set<string>();
  for (let i = 0; i < allItems.length; i += 1) {
    const rawItem = allItems[i] as Record<string, unknown> | null | undefined;
    if (!rawItem || typeof rawItem !== "object") continue;
    const item =
      rawItem.kind === "plugin" && rawItem.source && typeof rawItem.source === "object"
        ? (rawItem.source as Record<string, unknown>)
        : rawItem;
    if (item.kind === "user_message") {
      userTurnCount += 1;
      const cursor = ((rawItem.timelineCursor ?? item.timelineCursor) as
        | { seq?: unknown }
        | undefined);
      if (typeof cursor?.seq === "number" && Number.isFinite(cursor.seq)) {
        if (typeof item.id === "string" && item.id) userSeqByItemId.set(item.id, cursor.seq);
        if (typeof rawItem.id === "string" && rawItem.id) userSeqByItemId.set(rawItem.id, cursor.seq);
        if (typeof item.messageId === "string" && item.messageId) {
          if (seenUserMessageIds.has(item.messageId)) {
            duplicateUserMessageIds.add(item.messageId);
            userSeqByItemId.delete(item.messageId);
          } else {
            seenUserMessageIds.add(item.messageId);
            if (!duplicateUserMessageIds.has(item.messageId)) {
              userSeqByItemId.set(item.messageId, cursor.seq);
            }
          }
        }
      }
    } else if (item.kind === "assistant_message" || item.kind === "tool_call") {
      const cursor = ((rawItem.timelineCursor ?? item.timelineCursor) as
        | { seq?: unknown }
        | undefined);
      lastBoundaryKey =
        typeof cursor?.seq === "number"
          ? `seq:${cursor.seq}`
          : typeof item.id === "string"
            ? item.id
            : String(i);
    }
    if (item.kind === "provider_switch") {
      lastSwitchIdx = i;
      if (typeof item.fromProvider === "string" && isSupportedProvider(item.fromProvider)) {
        hasSupportedSegment = true;
      }
      if (typeof item.toProvider === "string" && isSupportedProvider(item.toProvider)) {
        hasSupportedSegment = true;
      }
    }
  }

  if (lastSwitchIdx > 0) {
    for (let i = 0; i < lastSwitchIdx; i += 1) {
      const item = allItems[i] as Record<string, unknown> | null | undefined;
      if (!item || typeof item !== "object") continue;
      if (typeof item.id === "string" && item.id) preSwitchItemIds.add(item.id);
      if (typeof item.itemId === "string" && item.itemId) preSwitchItemIds.add(item.itemId);
      if (typeof item.messageId === "string" && item.messageId) preSwitchItemIds.add(item.messageId);
    }
  }

  // Exclude live streaming delta churn; only bump when turn count, boundary, or running->idle state changes.
  const metricsRefreshKey = isRunning
    ? `${activeProvider}:r:${userTurnCount}`
    : `${activeProvider}:i:${userTurnCount}:${lastBoundaryKey}`;

  return { hasSupportedSegment, preSwitchItemIds, userSeqByItemId, metricsRefreshKey, isRunning };
}

function captureAgentControlsSnapshot(props: Record<string, unknown>): void {
  const sourceId = props.sourceId;
  const controls = props.controls as Record<string, unknown> | null | undefined;
  if (typeof sourceId !== "string" || !sourceId.startsWith("agent:") || !controls || typeof controls !== "object") {
    return;
  }
  const ownerKey =
    typeof controls.ownerKey === "string" && controls.ownerKey
      ? controls.ownerKey
      : sourceId.slice(sourceId.indexOf(":", 6) + 1);
  if (!ownerKey) return;

  const provider =
    typeof controls.provider === "string" && controls.provider.trim()
      ? controls.provider.trim()
      : undefined;
  const models = controls.models as { selectedModelId?: unknown } | undefined;
  const thinking = controls.thinking as { selectedId?: unknown } | undefined;
  const modes = controls.modes as { selectedId?: unknown } | undefined;
  const optionControls = controls.optionControls as { options?: unknown } | null | undefined;

  const model =
    typeof models?.selectedModelId === "string"
      ? models.selectedModelId
      : models?.selectedModelId === null
        ? null
        : undefined;
  const thinkingOptionId =
    typeof thinking?.selectedId === "string"
      ? thinking.selectedId
      : thinking?.selectedId === null
        ? null
        : undefined;
  const modeId =
    typeof modes?.selectedId === "string"
      ? modes.selectedId
      : modes?.selectedId === null
        ? null
        : undefined;
  const options =
    optionControls?.options &&
    typeof optionControls.options === "object" &&
    !Array.isArray(optionControls.options)
      ? { ...(optionControls.options as Record<string, unknown>) }
      : undefined;

  const nextConfig: SelectedAgentConfig = {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(modeId !== undefined ? { modeId } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(options !== undefined ? { options } : {}),
  };

  const prev = liveControlsByAgent.get(ownerKey);
  const providerOrModelChanged =
    !prev || prev.provider !== nextConfig.provider || prev.model !== nextConfig.model;
  const unchanged =
    !providerOrModelChanged &&
    prev.modeId === nextConfig.modeId &&
    prev.thinkingOptionId === nextConfig.thinkingOptionId &&
    JSON.stringify(prev.options ?? null) === JSON.stringify(nextConfig.options ?? null);
  if (unchanged) return;

  setBoundedMap(liveControlsByAgent, ownerKey, nextConfig);
  if (providerOrModelChanged) {
    scheduleLiveControlsNotify();
  }
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  // Check deepest first so we patch the real underlying module.exports (not an __toESM/Metro wrapper).
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function hasOwnServerHandler(
  state: PatchedRuntimeState,
  serverId: string | undefined,
): boolean {
  if (!serverId) return false;
  for (const h of state.handlers) {
    if (h.getOwnServerId() === serverId) return true;
  }
  return false;
}

function pickHandler(
  state: PatchedRuntimeState,
  serverId: string | undefined,
): RegisteredForkHandler | null {
  let fallback: RegisteredForkHandler | null = null;
  for (const h of state.handlers) {
    const own = h.getOwnServerId();
    if (own && serverId && own === serverId) return h;
    if (!own || !serverId) fallback = h;
  }
  if (state.prevStates) {
    for (const prev of state.prevStates) {
      for (const h of prev.handlers) {
        const own = h.getOwnServerId();
        if (own && serverId && own === serverId) return h;
        if (!fallback && (!own || !serverId)) fallback = h;
      }
    }
  }
  return fallback;
}

function isForklyLocalPluginTileProps(props: Record<string, unknown>): boolean {
  if (props.name !== "Forkly" || props.icon) return false;
  if (props.size !== undefined && props.size !== "lg" && props.size !== "md") return false;
  for (const key of Object.keys(props)) {
    if (key !== "name" && key !== "size" && key !== "icon" && key !== "key") return false;
  }
  return true;
}

function createForklyRuntimeComponents(state: PatchedRuntimeState) {
  const { origJsx, origJsxs } = state;

  function ForklyAgentProvider(props: {
    agentId: string;
    serverId?: string;
    workspaceId?: string;
    provider: string;
    isClosed: boolean;
    hasSupportedSegment: boolean;
    preSwitchItemIds: ReadonlySet<string>;
    userSeqByItemId: ReadonlyMap<string, number>;
    metricsRefreshKey: string;
    isRunning: boolean;
    toast?: HostToastLike;
    children: unknown;
  }) {
    const {
      agentId,
      serverId,
      workspaceId,
      provider,
      isClosed,
      hasSupportedSegment,
      preSwitchItemIds,
      userSeqByItemId,
      metricsRefreshKey,
      isRunning,
      toast,
      children,
    } = props;

    useEffect(() => {
      setBoundedMap(liveProviderByAgent, agentId, provider);
      if (toast) setBoundedMap(liveToastByAgent, agentId, toast);
      if (!hasSupportedSegment || contextHydratedAgents.has(agentId)) return;
      const handler = pickHandler(state, serverId);
      if (!handler?.onLoadContextState) return;
      contextHydratedAgents.add(agentId);
      void handler
        .onLoadContextState(agentId)
        .then((res) => setCachedContextState(agentId, res))
        .catch(() => {
          contextHydratedAgents.delete(agentId);
        });
    }, [agentId, serverId, provider, hasSupportedSegment, toast]);

    useEffect(() => {
      if (!hasSupportedSegment) return;
      bumpContextWindowRevision(agentId);
      const handler = pickHandler(state, serverId);
      if (!handler?.onLoadTurnMetrics) return;
      let cancelled = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;

      const retryDelays = [600, 1500, 3000];
      const load = (retryIndex: number) => {
        void handler
          .onLoadTurnMetrics!(agentId)
          .then((res) => {
            if (cancelled) return;
            const turns = Array.isArray(res?.turns) ? res.turns : [];
            setCachedTurnMetrics(agentId, turns);
            const last = turns[turns.length - 1];
            const needsFlushRetry =
              retryIndex < retryDelays.length && !isRunning && (!last || last.metrics.length <= 1);
            if (needsFlushRetry) {
              // Retry briefly in case the provider flushes SQLite WAL / JSONL after end_turn.
              retryTimer = setTimeout(() => {
                if (!cancelled) load(retryIndex + 1);
              }, retryDelays[retryIndex]!);
            }
          })
          .catch(() => undefined);
      };

      load(0);
      return () => {
        cancelled = true;
        if (retryTimer) clearTimeout(retryTimer);
      };
    }, [agentId, serverId, hasSupportedSegment, metricsRefreshKey, isRunning]);

    const revision = useSyncExternalStore(
      subscribeContextWindow,
      () => getContextWindowRevision(agentId),
      () => 0,
    );
    const prevMetricsKeyRef = useRef(metricsRefreshKey);

    useEffect(() => {
      const { transitionedToIdle, turnStartedAtMs } = syncAgentRunSource(
        agentId,
        "stream",
        isRunning,
      );
      const boundaryAdvanced = !isRunning && metricsRefreshKey !== prevMetricsKeyRef.current;
      prevMetricsKeyRef.current = metricsRefreshKey;

      if (!hasSupportedSegment) return;
      const handler = pickHandler(state, serverId);
      if (isRunning) {
        if (getCachedCacheAwareness(agentId) === null) {
          requestCacheAwarenessRefresh(agentId, handler, { allowWhileRunning: true });
        }
        return;
      }
      requestCacheAwarenessRefresh(agentId, handler, {
        expectFreshAfterMs:
          transitionedToIdle
            ? (turnStartedAtMs ?? getAgentTurnStartedAt(agentId))
            : boundaryAdvanced
              ? getAgentTurnStartedAt(agentId)
              : null,
      });
    }, [agentId, serverId, provider, hasSupportedSegment, metricsRefreshKey, isRunning, revision]);

    useEffect(
      () => () => {
        syncAgentRunSource(agentId, "stream", false, { isCleanup: true });
      },
      [agentId],
    );

    const value = useMemo<AgentContextValue>(
      () => ({
        agentId,
        serverId,
        workspaceId,
        provider,
        isClosed,
        hasSupportedSegment,
        preSwitchItemIds,
        userSeqByItemId,
        toast,
      }),
      [agentId, serverId, workspaceId, provider, isClosed, hasSupportedSegment, preSwitchItemIds, userSeqByItemId, toast],
    );
    return origJsx(AgentCtx.Provider, { value, children });
  }

  function ForklyBoundaryProvider(props: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
    boundaryPreview?: string;
    inFlight?: boolean;
    children: unknown;
  }) {
    const { boundarySeq, boundaryMessageId, boundaryTimestamp, boundaryPreview, inFlight, children } = props;
    const value = useMemo<BoundaryContextValue>(
      () => ({ boundarySeq, boundaryMessageId, boundaryTimestamp, boundaryPreview, inFlight }),
      [boundarySeq, boundaryMessageId, boundaryTimestamp, boundaryPreview, inFlight],
    );
    return origJsx(BoundaryCtx.Provider, { value, children });
  }

  function buildContextAnchorForSlot(
    kind: "user" | "assistant",
    userMsg: UserMessageContextValue | null,
    boundary: BoundaryContextValue | null,
  ): ContextAnchor | null {
    if (kind === "user") {
      if (!userMsg) return null;
      const keyPart =
        userMsg.seq !== undefined
          ? `seq:${userMsg.seq}`
          : userMsg.messageId || userMsg.itemId || String(userMsg.timestamp);
      if (!keyPart) return null;
      return {
        anchorKey: `user:${keyPart}`,
        kind: "user",
        ...(userMsg.seq !== undefined ? { seq: userMsg.seq } : {}),
        ...(userMsg.messageId ? { messageId: userMsg.messageId } : {}),
        timestamp: new Date(userMsg.timestamp).toISOString(),
        ...(userMsg.message.trim()
          ? { preview: userMsg.message.replace(/\s+/g, " ").trim().slice(0, 120) }
          : {}),
      };
    }

    if (!boundary || boundary.inFlight) return null;
    const keyPart =
      boundary.boundarySeq !== undefined
        ? `seq:${boundary.boundarySeq}`
        : boundary.boundaryMessageId || boundary.boundaryTimestamp || "";
    if (!keyPart) return null;
    return {
      anchorKey: `assistant:${keyPart}`,
      kind: "assistant",
      ...(boundary.boundarySeq !== undefined ? { seq: boundary.boundarySeq } : {}),
      ...(boundary.boundaryMessageId ? { messageId: boundary.boundaryMessageId } : {}),
      ...(boundary.boundaryTimestamp ? { timestamp: boundary.boundaryTimestamp } : {}),
      ...(boundary.boundaryPreview ? { preview: boundary.boundaryPreview } : {}),
    };
  }

  function ForklyContextToggleButton(props: { kind: "user" | "assistant" }) {
    const agent = useContext(AgentCtx);
    const userMsg = useContext(UserMsgCtx);
    const boundary = useContext(BoundaryCtx);
    const [hovered, setHovered] = useState(false);

    const anchor = buildContextAnchorForSlot(props.kind, userMsg, boundary);
    const agentId = agent?.agentId ?? "";
    const ctxState = useSyncExternalStore(
      subscribeContextState,
      () => (agentId ? getCachedContextState(agentId) : EMPTY_CONTEXT_STATE),
      () => EMPTY_CONTEXT_STATE,
    );

    const handler =
      agent && agent.hasSupportedSegment && anchor
        ? pickHandler(state, agent.serverId)
        : null;

    const isSelected = contextAnchorsMatch(anchor, ctxState.anchor);

    const handlePress = useCallback(() => {
      if (!handler?.onSetContextAnchor || !agent || !anchor) return;
      const prev = getCachedContextState(agent.agentId);
      const nextAnchor = contextAnchorsMatch(anchor, prev.anchor) ? null : anchor;
      const optimistic: AgentContextAnchorState = {
        anchor: nextAnchor,
        appliedAnchorKey: prev.appliedAnchorKey,
        needsSync: (nextAnchor?.anchorKey ?? null) !== prev.appliedAnchorKey,
      };
      setCachedContextState(agent.agentId, optimistic);
      void handler
        .onSetContextAnchor(agent.agentId, anchor, agent.toast)
        .then((confirmed) => {
          setCachedContextState(agent.agentId, confirmed);
          bumpContextWindowRevision(agent.agentId);
        })
        .catch(() => {
          setCachedContextState(agent.agentId, prev);
          bumpContextWindowRevision(agent.agentId);
        });
    }, [handler, agent, anchor]);

    if (!handler || !anchor) return null;

    const label = isSelected
      ? "Context starts here (click to clear)"
      : "Keep context from here onwards";
    const iconColor = isSelected ? "#f4f4f5" : hovered ? "#e4e4e7" : "#8e939e";

    return origJsx(Pressable, {
      onPress: handlePress,
      onHoverIn: () => setHovered(true),
      onHoverOut: () => setHovered(false),
      accessibilityRole: "button",
      accessibilityLabel: label,
      accessibilityState: { selected: isSelected },
      hitSlop: 4,
      testID:
        props.kind === "user"
          ? "forkly-context-user-button"
          : "forkly-context-assistant-button",
      ...(Platform.OS === "web" ? { title: label } : {}),
      style: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: isSelected
          ? "rgba(161, 161, 170, 0.26)"
          : hovered
            ? "rgba(161, 161, 170, 0.14)"
            : "transparent",
        borderWidth: isSelected ? 1 : 0,
        borderColor: isSelected ? "rgba(212, 212, 216, 0.48)" : "transparent",
      },
      children: origJsx(Icon, {
        icon: { svg: CONTEXT_START_SVG },
        size: 14,
        color: iconColor,
      }),
    });
  }

  function ForklyUserForkButton() {
    const agent = useContext(AgentCtx);
    const userMsg = useContext(UserMsgCtx);
    const theme = useLivePluginTheme();
    const [hovered, setHovered] = useState(false);
    const [busy, setBusy] = useState(false);

    const handler =
      agent && agent.hasSupportedSegment && userMsg
        ? pickHandler(state, agent.serverId)
        : null;

    const handlePress = useCallback(() => {
      if (!handler?.onForkUserMessage || !agent || !userMsg || busy) return;
      setBusy(true);
      const selectedConfig = getLiveSelectedConfig(agent.agentId);
      const composerAttachments = buildComposerAttachments(userMsg.images, userMsg.attachments);
      void handler
        .onForkUserMessage({
          agentId: agent.agentId,
          serverId: agent.serverId,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          seq: userMsg.seq,
          messageId: userMsg.messageId,
          timestamp: userMsg.timestamp,
          rewoundText: userMsg.message,
          composerAttachments,
          selectedConfig,
          toast: agent.toast,
        })
        .catch(() => undefined)
        .finally(() => setBusy(false));
    }, [handler, agent, userMsg, busy]);

    if (!handler?.onForkUserMessage || !agent || !userMsg) return null;

    const label = "Fork & edit from here";
    const iconColor = hovered ? theme.colors.foreground : theme.colors.foregroundMuted;

    return origJsx(Pressable, {
      onPress: handlePress,
      onHoverIn: () => setHovered(true),
      onHoverOut: () => setHovered(false),
      disabled: busy,
      accessibilityRole: "button",
      accessibilityLabel: label,
      hitSlop: 4,
      testID: "forkly-fork-user-button",
      ...(Platform.OS === "web" ? { title: label } : {}),
      style: {
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        opacity: busy ? 0.4 : 1,
        backgroundColor: hovered ? "rgba(161, 161, 170, 0.14)" : "transparent",
      },
      children: origJsx(Icon, {
        name: "Split",
        size: 14,
        color: iconColor,
      }),
    });
  }

  function hasForklyContextButton(node: unknown, depth = 0): boolean {
    if (!node || depth > 4) return false;
    if (Array.isArray(node)) {
      return node.some((item) => hasForklyContextButton(item, depth + 1));
    }
    if (typeof node === "object") {
      const el = node as { type?: unknown; key?: unknown; props?: { children?: unknown } };
      if (
        el.type === ForklyContextToggleButton ||
        el.key === "forkly-ctx-user" ||
        el.type === ForklyUserForkButton ||
        el.key === "forkly-fork-user"
      ) {
        return true;
      }
      if (el.props?.children !== undefined) {
        return hasForklyContextButton(el.props.children, depth + 1);
      }
    }
    return false;
  }

  function ForklyUserTrailingRowWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, children, style, pointerEvents, ...rest } = rawProps;
    const agent = useContext(AgentCtx);
    const userMsg = useContext(UserMsgCtx);
    const userTimestamp = useContext(UserTimestampCtx) ?? userMsg?.timestamp ?? null;
    const formattedUserTimestamp = formatDateTimeDdMmYyyyHhMm(userTimestamp);
    const anchor = buildContextAnchorForSlot("user", userMsg, null);
    const agentId = agent?.agentId ?? "";
    const ctxState = useSyncExternalStore(
      subscribeContextState,
      () => (agentId ? getCachedContextState(agentId) : EMPTY_CONTEXT_STATE),
      () => EMPTY_CONTEXT_STATE,
    );
    const isSelected = contextAnchorsMatch(anchor, ctxState.anchor);

    if (hasForklyContextButton(children)) {
      return origJsx(OrigType, { ...rest, style, pointerEvents, children });
    }

    const childArr = Array.isArray(children) ? [...children] : children ? [children] : [];
    const userForkBtn = origJsx(ForklyUserForkButton, {}, "forkly-fork-user");
    const contextBtn = origJsx(
      ForklyContextToggleButton,
      { kind: "user" },
      "forkly-ctx-user",
    );

    // Order user trailing row: [timestamp, Copy, Rewind, Fork, Context Start].
    let timestampEl: unknown = null;
    let copyEl: unknown = null;
    const otherEls: unknown[] = [];

    for (const child of childArr) {
      if (child === null || child === undefined || child === false) continue;
      if (isValidElement(child)) {
        const childProps = child.props as Record<string, unknown> | null | undefined;
        if (!timestampEl && childProps?.testID === "user-message-timestamp") {
          timestampEl = formattedUserTimestamp
            ? replaceTextElementContent(child, formattedUserTimestamp)
            : padTextElementHours(child);
          continue;
        }
        if (!copyEl && typeof childProps?.getContent === "function") {
          copyEl = child;
          continue;
        }
      }
      otherEls.push(child);
    }

    const activeHandler =
      agent && agent.hasSupportedSegment ? pickHandler(state, agent.serverId) : null;
    const willRenderForkBtn = Boolean(activeHandler?.onForkUserMessage && userMsg);
    const willRenderContextBtn = Boolean(activeHandler && anchor);
    const hasTrailingButtonsAfterCopy =
      otherEls.length > 0 || willRenderForkBtn || willRenderContextBtn;
    if (hasTrailingButtonsAfterCopy && isValidElement(copyEl)) {
      const copyProps = copyEl.props as { containerStyle?: unknown };
      // Clear Paseo's negative right-edge margin when Copy sits left of Rewind, Fork, and Context Start.
      copyEl = cloneElement(copyEl as ReactElement<Record<string, unknown>>, {
        containerStyle: [copyProps.containerStyle, { marginRight: 0 }],
      });
    }

    const reordered: unknown[] = [];
    if (timestampEl) reordered.push(timestampEl);
    if (copyEl) reordered.push(copyEl);
    for (const other of otherEls) reordered.push(other);
    reordered.push(userForkBtn);
    reordered.push(contextBtn);

    return origJsx(OrigType, {
      ...rest,
      style: isSelected ? [style, { opacity: 1 }] : style,
      pointerEvents: isSelected ? "auto" : pointerEvents,
      children: reordered,
    });
  }

  function ForklyAssistantTurnFooterWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, completedAt, durationMs, metrics, ...rest } = rawProps;
    const agent = useContext(AgentCtx);
    const boundary = useContext(BoundaryCtx);
    const agentId = agent?.agentId ?? "";

    const cachedTurns = useSyncExternalStore(
      subscribeTurnMetrics,
      () => (agentId ? getCachedTurnMetrics(agentId) : EMPTY_TURN_METRICS),
      () => EMPTY_TURN_METRICS,
    );

    const rawCompletedAt =
      completedAt instanceof Date && Number.isFinite(completedAt.getTime()) ? completedAt : null;
    const rawCompletedAtMs = rawCompletedAt?.getTime() ?? null;
    const rawDurationMs =
      typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : null;

    const matchedTurn = useMemo(
      () =>
        agent?.hasSupportedSegment
          ? matchTurnMetricsEntry(cachedTurns, boundary, rawCompletedAt)
          : null,
      [agent?.hasSupportedSegment, cachedTurns, boundary, rawCompletedAt],
    );

    const resolvedMetrics = useMemo(() => {
      const liveArr = Array.isArray(metrics) ? metrics : undefined;
      if (!agent?.hasSupportedSegment) return metrics;
      if (matchedTurn && matchedTurn.metrics.length > 0) {
        return mergePiTurnMetrics(liveArr, matchedTurn.metrics);
      }
      if (liveArr && liveArr.length > 0) {
        return normalizeTurnMetricsToPi(liveArr);
      }
      return metrics;
    }, [agent?.hasSupportedSegment, metrics, matchedTurn]);

    const effectiveTiming = useMemo(() => {
      let nativeElapsedMs: number | null =
        typeof matchedTurn?.elapsedMs === "number" && Number.isFinite(matchedTurn.elapsedMs)
          ? matchedTurn.elapsedMs
          : null;
      if (nativeElapsedMs === null && Array.isArray(resolvedMetrics)) {
        const elapsedRow = resolvedMetrics.find(
          (r) =>
            r &&
            typeof r === "object" &&
            typeof (r as { label?: unknown }).label === "string" &&
            (r as { label: string }).label.toLowerCase() === "elapsed",
        ) as { value?: string } | undefined;
        if (elapsedRow?.value) {
          nativeElapsedMs = parseDurationLabelMs(elapsedRow.value);
        }
      }
      const nativeCompletedAtMs =
        typeof matchedTurn?.completedAtMs === "number" && Number.isFinite(matchedTurn.completedAtMs)
          ? matchedTurn.completedAtMs
          : null;
      return resolveEffectiveTurnTiming({
        durationMs: rawDurationMs,
        completedAtMs: rawCompletedAtMs,
        nativeElapsedMs,
        nativeCompletedAtMs,
      });
    }, [matchedTurn, resolvedMetrics, rawDurationMs, rawCompletedAtMs]);

    const effectiveCompletedAt = useMemo(
      () =>
        effectiveTiming.corrected && typeof effectiveTiming.completedAtMs === "number"
          ? new Date(effectiveTiming.completedAtMs)
          : completedAt,
      [effectiveTiming.corrected, effectiveTiming.completedAtMs, completedAt],
    );
    const effectiveCompletedAtMs =
      effectiveCompletedAt instanceof Date && Number.isFinite(effectiveCompletedAt.getTime())
        ? effectiveCompletedAt.getTime()
        : null;

    // Format completedAt as "DD/MM/YYYY HH:MM" for AssistantTurnFooter's timing hover & fallback label.
    const formattedCompletedAt = useMemo(
      () => (effectiveCompletedAtMs !== null ? formatDateTimeDdMmYyyyHhMm(effectiveCompletedAtMs) : null),
      [effectiveCompletedAtMs],
    );

    const inner = origJsx(OrigType, {
      ...rest,
      completedAt: effectiveCompletedAt,
      durationMs: effectiveTiming.corrected ? effectiveTiming.durationMs : durationMs,
      metrics: resolvedMetrics,
    });
    return origJsx(FooterTimestampCtx.Provider, {
      value: formattedCompletedAt,
      children: inner,
    });
  }

  function ForklyTurnTimingPressableWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, children, accessibilityLabel, ...rest } = rawProps;
    const formattedTs = useContext(FooterTimestampCtx);

    if (Array.isArray(children) && children.length === 2) {
      if (children.some(isSwappedTimingElement)) {
        return state.origJsxs(OrigType, { ...rest, accessibilityLabel, children });
      }
      const [first, second] = children;
      if (isValidElement(first) && isValidElement(second)) {
        // Paseo puts duration ("Worked for ...") in child 0 (default) and completion timestamp in
        // child 1 (hover/tap); swap them once so timestamp shows by default and duration shows on hover/tap.
        const firstProps = first.props as { children?: unknown } | null | undefined;
        const secondProps = second.props as { children?: unknown } | null | undefined;
        const swapped = resolveSwappedTurnTimingLabels({
          firstText: typeof firstProps?.children === "string" ? firstProps.children : null,
          secondText: typeof secondProps?.children === "string" ? secondProps.children : null,
          formattedTimestamp: formattedTs,
          accessibilityLabel,
          padZeroHour: padZeroHourInTimeString,
        });
        if (swapped) {
          const nextFirst = cloneMarkedTimingElement(first, swapped.firstLabel);
          const nextSecond = cloneMarkedTimingElement(second, swapped.secondLabel);
          return state.origJsxs(OrigType, {
            ...rest,
            accessibilityLabel: swapped.accessibilityLabel,
            children: [nextFirst, nextSecond],
          });
        }
      }
      if (formattedTs) {
        // Timestamp-only footer (no duration): child 0 is the completion timestamp.
        const nextFirst = cloneMarkedTimingElement(first, formattedTs);
        return state.origJsxs(OrigType, {
          ...rest,
          accessibilityLabel: formattedTs,
          children: [nextFirst, second],
        });
      }

      const nextChildren = children.map((child) => {
        if (!isValidElement(child)) return child;
        const padded = padTextElementHours(child);
        const marked = padded === child ? cloneElement(child) : padded;
        markSwappedTimingElement(marked);
        return marked;
      });
      const nextA11y =
        typeof accessibilityLabel === "string"
          ? padZeroHourInTimeString(accessibilityLabel)
          : accessibilityLabel;
      return state.origJsxs(OrigType, {
        ...rest,
        accessibilityLabel: nextA11y,
        children: nextChildren,
      });
    }

    return origJsx(OrigType, { ...rest, accessibilityLabel, children });
  }

  function ForklyAssistantForkSlotWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, ...props } = rawProps;
    const agent = useContext(AgentCtx);
    const boundary = useContext(BoundaryCtx);
    const forkNode = origJsx(OrigType, props);
    if (!agent || !agent.hasSupportedSegment || !boundary || boundary.inFlight) {
      return forkNode;
    }
    return state.origJsxs(Fragment, {
      children: [
        forkNode,
        origJsx(ForklyContextToggleButton, { kind: "assistant" }, "forkly-ctx-assistant"),
      ],
    });
  }

  function ForklyDraftContextSlot(props: { draftId: string; serverId: string }) {
    const { draftId, serverId } = props;
    const draft = useSyncExternalStore(
      subscribeDraftSelection,
      () => getDraftSelection(draftId),
      () => null,
    );
    const cached = useSyncExternalStore(
      subscribeContextWindow,
      () => getCachedContextWindow(draftId),
      () => null,
    );
    const nativeMeter = useSyncExternalStore(
      subscribeNativeMeter,
      getNativeMeterSnapshot,
      getNativeMeterSnapshot,
    );
    const extAccountVersion = useSyncExternalStore(
      subscribeExternalAccountSelection,
      getExternalAccountSelectionVersion,
      () => 0,
    );

    const provider = draft?.provider ?? "";
    const model = draft?.model ?? null;
    const hintMaxTokens = draft?.contextWindowMaxTokens ?? null;
    const isCompact = draft?.isCompactLayout ?? false;
    const draftSelectedAccountId =
      provider === "antigravity" ||
      provider === "antigravitly" ||
      provider === "pi" ||
      provider === "opencode" ||
      provider === "codex"
        ? readExternalSelectedAccountId(provider)
        : null;
    const cacheKey = `${provider}::${model ?? ""}::${hintMaxTokens ?? ""}::${draftSelectedAccountId ?? ""}`;

    useEffect(() => {
      if (!draft || !provider) return;
      const memoHit = draftContextCache.get(cacheKey);
      if (memoHit) {
        setCachedContextWindow(draftId, memoHit);
      }
      const handler = pickHandler(state, serverId);
      if (!handler?.onLoadDraftContextWindow) return;
      let cancelled = false;
      void handler
        .onLoadDraftContextWindow({
          provider,
          model,
          ...(hintMaxTokens !== null ? { contextWindowMaxTokens: hintMaxTokens } : {}),
          ...(draftSelectedAccountId ? { selectedAccountId: draftSelectedAccountId } : {}),
        })
        .then((res) => {
          if (cancelled || !res) return;
          setBoundedMap(draftContextCache, cacheKey, res);
          setCachedContextWindow(draftId, res);
        })
        .catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }, [draft, draftId, serverId, provider, model, hintMaxTokens, draftSelectedAccountId, extAccountVersion, cacheKey]);

    const handleRefresh = useCallback(
      async (reportId: string, reportProvider: string) => {
        const handler = pickHandler(state, serverId);
        if (!handler?.onRefreshUsageReport) return;
        const res = await handler.onRefreshUsageReport(reportId, reportProvider);
        if (res?.report) {
          updateCachedFallbackUsageReport(draftId, res.report);
          updateDraftContextCacheReport(res.report);
        }
      },
      [serverId, draftId],
    );

    if (!draft) return null;

    const data: ContextWindowData =
      cached && cached.provider === provider
        ? cached
        : {
            supported: isSupportedProvider(provider),
            provider,
            maxTokens: hintMaxTokens,
            usedTokens: hintMaxTokens !== null ? 0 : null,
            totalCostUsd: null,
            sessionMetrics: isSupportedProvider(provider)
              ? [
                  { label: "Tokens", value: "0 ↑ · 0 ↓" },
                  { label: "Cache (last reply)", value: "0%" },
                ]
              : [],
            anchorActive: false,
            hasNativeAgentUsage: false,
            fallbackUsageReports: [],
          };

    if (nativeMeter) {
      const slotSize = isCompact ? 36 : 28;
      const ring = nativeToolbarRing ?? { size: isCompact ? 18 : 16, strokeWidth: 2 };
      return origJsx(View, {
        style: {
          width: slotSize,
          height: slotSize,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        },
        children: origJsx(nativeMeter, {
          serverId,
          agentId: draftId,
          maxTokens: data.maxTokens,
          usedTokens: data.usedTokens,
          totalCostUsd: null,
          sessionMetrics: data.sessionMetrics,
          toolbarRing: ring,
        }),
      });
    }

    return origJsx(ForklyColdDraftContextMeter, {
      data,
      isCompact,
      onRefresh: handleRefresh,
    });
  }

  function ForklyComposerCacheSlot(props: {
    agentId: string;
    serverId?: string;
    isAgentRunning: boolean;
  }) {
    const { agentId, serverId, isAgentRunning } = props;
    const snapshot = useSyncExternalStore(
      subscribeCacheAwareness,
      () => (agentId ? getCachedCacheAwareness(agentId) : null),
      () => null,
    );
    const liveControls = useSyncExternalStore(
      subscribeLiveControls,
      () => (agentId ? getCachedLiveSelectedConfig(agentId) : undefined),
      () => undefined,
    );
    const liveAccount = useSyncExternalStore(
      subscribeLiveAccount,
      () => (agentId ? getCachedLiveAgentAccounts(agentId) : undefined),
      () => undefined,
    );
    const settings = useSyncExternalStore(
      subscribeLiveForklySettings,
      getLiveForklySettings,
      getLiveForklySettings,
    );
    const revision = useSyncExternalStore(
      subscribeContextWindow,
      () => (agentId ? getContextWindowRevision(agentId) : 0),
      () => 0,
    );
    const storeBusy = useSyncExternalStore(
      subscribeAgentRunning,
      () => (agentId ? isAgentBusy(agentId) : false),
      () => false,
    );
    const lastFinished = useSyncExternalStore(
      subscribeAgentRunning,
      () => (agentId ? getAgentLastFinished(agentId) : null),
      () => null,
    );

    const busy = isAgentRunning || storeBusy;

    // Sync MessageInput's running flag independently of footer/stream sources.
    useEffect(() => {
      if (!agentId) return;
      syncAgentRunSource(agentId, "input", isAgentRunning);
    }, [agentId, isAgentRunning]);

    useEffect(
      () => () => {
        if (agentId) syncAgentRunSource(agentId, "input", false, { isCleanup: true });
      },
      [agentId],
    );

    // Keep countdown reset & frozen while running (including tabs mounted mid-turn)
    // and fetch the authoritative post-turn snapshot as soon as all run sources go idle.
    useEffect(() => {
      if (!agentId || !settings.warmCacheAwarenessEnabled) return;
      const handler = pickHandler(state, serverId);
      if (busy) {
        if (getCachedCacheAwareness(agentId) === null) {
          requestCacheAwarenessRefresh(agentId, handler, { allowWhileRunning: true });
        }
        return;
      }
      if (lastFinished) {
        requestCacheAwarenessRefresh(agentId, handler, {
          expectFreshAfterMs: lastFinished.turnStartedAtMs ?? lastFinished.finishedAtMs,
        });
      } else if (getCachedCacheAwareness(agentId) === null) {
        requestCacheAwarenessRefresh(agentId, handler);
      }
    }, [
      agentId,
      serverId,
      busy,
      lastFinished?.finishedAtMs,
      revision,
      settings.warmCacheAwarenessEnabled,
    ]);

    const fallbackProvider =
      liveAccount?.provider ?? (agentId ? liveProviderByAgent.get(agentId) : undefined) ?? null;
    const fallbackModel = liveAccount?.model ?? null;

    return origJsx(ForklyComposerCacheCountdown, {
      snapshot,
      settings,
      frozen: busy,
      lastFinished,
      fallbackProvider,
      fallbackModel,
      selectedProvider: liveControls?.provider,
      selectedModel: liveControls?.model,
      selectedAccountId: liveAccount?.selectedAccountId,
      activeAccountIdOverride: liveAccount?.lastTurnAccountId,
    });
  }

  class ForklySilentErrorBoundary extends Component<
    { resetKey?: string; children?: ReactNode },
    { crashed: boolean; lastResetKey?: string }
  > {
    state = { crashed: false, lastResetKey: this.props.resetKey };
    static getDerivedStateFromError() {
      return { crashed: true };
    }
    static getDerivedStateFromProps(
      nextProps: { resetKey?: string },
      prevState: { crashed: boolean; lastResetKey?: string },
    ) {
      if (nextProps.resetKey !== prevState.lastResetKey) {
        return { crashed: false, lastResetKey: nextProps.resetKey };
      }
      return null;
    }
    render() {
      return this.state.crashed ? null : (this.props.children ?? null);
    }
  }

  function ForklyMessageInputWrapper(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      onSubmit: origOnSubmit,
      onQueue: origOnQueue,
      onChangeText: origOnChangeText,
      beforeVoiceContent: origBeforeVoiceContent,
      ...props
    } = rawProps;
    const agentId = typeof props.voiceAgentId === "string" ? props.voiceAgentId : "";
    const serverId = typeof props.voiceServerId === "string" ? props.voiceServerId : undefined;
    const inputMode = typeof props.inputMode === "string" ? props.inputMode : "chat";
    const isReadOnly = props.readOnly === true;
    const isAgentRunning = props.isAgentRunning === true;
    const sendShortcut = typeof props.sendShortcut === "string" ? props.sendShortcut : "enter";
    const cwd = typeof props.cwd === "string" && props.cwd.trim() ? props.cwd.trim() : "/";
    const propValue = typeof props.value === "string" ? props.value : "";
    const propAttachments = Array.isArray(props.attachments) ? props.attachments : [];

    const agentCtx = useContext(AgentCtx);
    const applyingRef = useRef(false);
    const [isApplyingContext, setIsApplyingContext] = useState(false);

    // Track live composer text so long-hold Send or Cmd+Enter captures the latest keystroke immediately.
    const liveTextRef = useRef(propValue);
    liveTextRef.current = propValue;
    const liveAttachmentsRef = useRef<readonly unknown[]>(propAttachments);
    liveAttachmentsRef.current = propAttachments;

    const [scheduleModalState, setScheduleModalState] = useState<{
      text: string;
      attachments: unknown[];
      selectedConfig: SelectedAgentConfig;
      selectedAccountId: string | null;
      isDraft: boolean;
      workspaceId: string | null;
      cwd: string;
    } | null>(null);
    const [clearNonce, setClearNonce] = useState(0);

    const wrappedOnChangeText = useCallback(
      (nextText: string) => {
        liveTextRef.current = nextText;
        if (typeof origOnChangeText === "function") {
          (origOnChangeText as (t: string) => void)(nextText);
        }
      },
      [origOnChangeText],
    );

    const openScheduleModal = useCallback((): boolean => {
      if (isReadOnly || inputMode !== "chat" || !agentId) return false;
      const settings = getLiveForklySettings();
      if (!settings.scheduledSendEnabled) return false;
      const handler = pickHandler(state, serverId);
      if (!handler?.onCreateScheduledSend || !handler?.onGetScheduleDefaults) return false;

      const text = liveTextRef.current;
      const atts = [...liveAttachmentsRef.current];
      if (!text.trim() && atts.length === 0) {
        liveToastByAgent.get(agentId)?.show?.("Type a message first to schedule a send.", {
          variant: "info",
        });
        return true;
      }

      const draftSel = getDraftSelection(agentId);
      const isDraft = Boolean(draftSel);
      const liveControls = getLiveSelectedConfig(agentId);
      const liveAccount = getCachedLiveAgentAccounts(agentId);

      const selectedConfig: SelectedAgentConfig = isDraft && draftSel
        ? {
            provider: draftSel.provider || "antigravity",
            model: draftSel.model,
            modeId: draftSel.modeId,
            thinkingOptionId: draftSel.thinkingOptionId,
            options: draftSel.options,
          }
        : {
            provider:
              liveControls?.provider ??
              liveAccount?.provider ??
              liveProviderByAgent.get(agentId) ??
              agentCtx?.provider ??
              "antigravity",
            ...(liveControls?.model !== undefined ? { model: liveControls.model } : {}),
            ...(liveControls?.modeId !== undefined ? { modeId: liveControls.modeId } : {}),
            ...(liveControls?.thinkingOptionId !== undefined
              ? { thinkingOptionId: liveControls.thinkingOptionId }
              : {}),
            ...(liveControls?.options !== undefined ? { options: liveControls.options } : {}),
          };

      const selectedAccountId = isDraft
        ? readExternalSelectedAccountId(selectedConfig.provider || "antigravity")
        : null;

      setScheduleModalState({
        text,
        attachments: atts,
        selectedConfig,
        selectedAccountId,
        isDraft,
        workspaceId:
          agentCtx?.workspaceId ??
          draftSel?.workspaceId ??
          composerWorkspaceIdByAgent.get(agentId) ??
          null,
        cwd,
      });
      return true;
    }, [isReadOnly, inputMode, agentId, serverId, agentCtx?.provider, agentCtx?.workspaceId, cwd]);

    const scheduleCtxValue = useMemo<ScheduledSendComposerContextValue | null>(
      () =>
        !isReadOnly && inputMode === "chat" && agentId.length > 0
          ? { sendShortcut, clearNonce, openModal: openScheduleModal }
          : null,
      [isReadOnly, inputMode, agentId, sendShortcut, clearNonce, openScheduleModal],
    );

    const handleScheduledSuccess = useCallback(
      (item: ScheduledSendRecord) => {
        liveTextRef.current = "";
        liveAttachmentsRef.current = [];
        const clearDraftFn = composerClearDraftByAgent.get(agentId);
        const restorer = composerRestoreByAgent.get(agentId);
        if (restorer) {
          restorer({ text: "", attachments: [] });
        }
        if (clearDraftFn) {
          try {
            clearDraftFn();
          } catch {
            // Best-effort draft store reset.
          }
        }
        if (typeof origOnChangeText === "function") {
          (origOnChangeText as (t: string) => void)("");
        }
        composerAttachmentsSetterByAgent.get(agentId)?.([]);
        // Bump PromptEditor resetKey so native Android/iOS/Web TextInput clears immediately.
        setClearNonce((n) => n + 1);
        bumpScheduledSendsRevision();
        const timeStr = formatLocalTimeInput(item.scheduledForMs);
        const accSuffix = item.config.antigravitlyAccountLabel
          ? ` (${item.config.antigravitlyAccountLabel})`
          : "";
        liveToastByAgent.get(agentId)?.show?.(
          `Scheduled send for ${timeStr}${accSuffix}`,
          { variant: "success" },
        );
      },
      [agentId, origOnChangeText],
    );

    const wrapDispatch = useCallback(
      (origFn: unknown, hideCountdownOnSend: boolean) => {
        if (typeof origFn !== "function") return origFn;
        return async (arg: unknown) => {
          const fn = origFn as (payload: unknown) => unknown;
          if (!agentId) return fn(arg);
          const ctxState = getCachedContextState(agentId);
          if (ctxState.needsSync) {
            if (applyingRef.current) return;
            const handler = pickHandler(state, serverId);
            if (handler?.onApplyContextWindow) {
              applyingRef.current = true;
              setIsApplyingContext(true);
              try {
                await handler.onApplyContextWindow(
                  agentId,
                  liveProviderByAgent.get(agentId),
                  liveToastByAgent.get(agentId),
                );
              } catch (error) {
                liveToastByAgent
                  .get(agentId)
                  ?.error?.(
                    error instanceof Error ? error.message : "Failed to apply context window",
                  );
                return;
              } finally {
                applyingRef.current = false;
                setIsApplyingContext(false);
              }
            }
          }
          // The act of sending immediately hides the cache countdown until the agent finishes.
          if (hideCountdownOnSend) {
            markAgentSubmitting(agentId);
          }
          try {
            return await fn(arg);
          } catch (error) {
            if (hideCountdownOnSend) {
              clearAgentSubmitting(agentId);
            }
            throw error;
          }
        };
      },
      [agentId, serverId],
    );

    const wrappedOnSubmit = useMemo(
      () => wrapDispatch(origOnSubmit, true),
      [wrapDispatch, origOnSubmit],
    );
    const wrappedOnQueue = useMemo(
      () => wrapDispatch(origOnQueue, true),
      [wrapDispatch, origOnQueue],
    );

    // When an older Forkly bundle from another connected host wrapped MessageInput first,
    // replace its injected draft/cache slot whenever this bundle owns serverId.
    const ownsServer = hasOwnServerHandler(state, serverId);
    const { strippedBeforeVoiceContent, alreadyInjectedBeforeVoice } = useMemo(() => {
      const isForklySlotKey = (node: unknown): boolean => {
        if (!isValidElement(node)) return false;
        const k = typeof node.key === "string" ? node.key : "";
        return k.includes("forkly-draft-context") || k.includes("forkly-composer-cache");
      };
      const hasForklySlot = (node: unknown): boolean => {
        if (!isValidElement(node)) return false;
        if (isForklySlotKey(node)) return true;
        const ch = (node.props as { children?: unknown } | null)?.children;
        if (Array.isArray(ch)) return ch.some(hasForklySlot);
        return false;
      };
      if (!hasForklySlot(origBeforeVoiceContent)) {
        return {
          strippedBeforeVoiceContent: origBeforeVoiceContent,
          alreadyInjectedBeforeVoice: false,
        };
      }
      if (!ownsServer) {
        return {
          strippedBeforeVoiceContent: origBeforeVoiceContent,
          alreadyInjectedBeforeVoice: true,
        };
      }
      if (isForklySlotKey(origBeforeVoiceContent)) {
        return { strippedBeforeVoiceContent: null, alreadyInjectedBeforeVoice: false };
      }
      if (isValidElement(origBeforeVoiceContent)) {
        const ch = (origBeforeVoiceContent.props as { children?: unknown } | null)?.children;
        if (Array.isArray(ch)) {
          const remaining = ch.filter((c) => !hasForklySlot(c));
          const unwrapped =
            remaining.length === 0
              ? null
              : remaining.length === 1
                ? remaining[0]
                : state.origJsxs(Fragment, { children: remaining });
          return { strippedBeforeVoiceContent: unwrapped, alreadyInjectedBeforeVoice: false };
        }
      }
      return {
        strippedBeforeVoiceContent: origBeforeVoiceContent,
        alreadyInjectedBeforeVoice: true,
      };
    }, [origBeforeVoiceContent, ownsServer]);

    const shouldInjectDraftMeter =
      !alreadyInjectedBeforeVoice &&
      strippedBeforeVoiceContent == null &&
      inputMode === "chat" &&
      !isReadOnly &&
      agentId.length > 0 &&
      Boolean(serverId);

    const shouldInjectLiveCacheCountdown =
      !alreadyInjectedBeforeVoice &&
      !shouldInjectDraftMeter &&
      strippedBeforeVoiceContent != null &&
      inputMode === "chat" &&
      !isReadOnly &&
      agentId.length > 0;

    const resolvedBeforeVoiceContent = useMemo(
      () =>
        shouldInjectDraftMeter && serverId
          ? origJsx(
              ForklySilentErrorBoundary,
              {
                resetKey: agentId,
                children: origJsx(
                  ForklyDraftContextSlot,
                  { draftId: agentId, serverId },
                  "forkly-draft-context-meter",
                ),
              },
              "forkly-draft-context-boundary",
            )
          : shouldInjectLiveCacheCountdown
            ? state.origJsxs(Fragment, {
                children: [
                  origJsx(
                    ForklySilentErrorBoundary,
                    {
                      resetKey: agentId,
                      children: origJsx(
                        ForklyComposerCacheSlot,
                        { agentId, serverId, isAgentRunning },
                        `forkly-composer-cache-countdown:${agentId}`,
                      ),
                    },
                    `forkly-composer-cache-boundary:${agentId}`,
                  ),
                  strippedBeforeVoiceContent,
                ],
              })
            : strippedBeforeVoiceContent,
      [
        shouldInjectDraftMeter,
        shouldInjectLiveCacheCountdown,
        agentId,
        serverId,
        isAgentRunning,
        strippedBeforeVoiceContent,
      ],
    );

    const handler = pickHandler(state, serverId);
    if (typeof OrigType !== "function" && (typeof OrigType !== "object" || OrigType === null)) {
      return null;
    }
    const inputElement = origJsx(OrigType, {
      ...props,
      onChangeText: wrappedOnChangeText,
      isSubmitLoading: Boolean(props.isSubmitLoading || isApplyingContext),
      beforeVoiceContent: resolvedBeforeVoiceContent,
      onSubmit: wrappedOnSubmit,
      ...(origOnQueue !== undefined ? { onQueue: wrappedOnQueue } : {}),
    });

    const modalNode =
      scheduleModalState && handler?.onGetScheduleDefaults && handler?.onCreateScheduledSend
        ? origJsx(
            ForklySilentErrorBoundary,
            {
              resetKey: `sched:${agentId}`,
              children: origJsx(ForklyScheduledSendModal, {
                visible: true,
                onClose: () => setScheduleModalState(null),
                agentId: scheduleModalState.isDraft ? null : agentId,
                draftKey: scheduleModalState.isDraft ? agentId : null,
                workspaceId: scheduleModalState.workspaceId,
                cwd: scheduleModalState.cwd,
                text: scheduleModalState.text,
                rawAttachments: scheduleModalState.attachments,
                selectedConfig: scheduleModalState.selectedConfig,
                selectedAccountId: scheduleModalState.selectedAccountId,
                onLoadDefaults: handler.onGetScheduleDefaults,
                onCreateSchedule: handler.onCreateScheduledSend,
                onScheduled: handleScheduledSuccess,
              }),
            },
            `forkly-schedule-modal:${agentId}`,
          )
        : null;

    if (!scheduleCtxValue) {
      return inputElement;
    }

    return origJsx(ScheduledSendCtx.Provider, {
      value: scheduleCtxValue,
      children: modalNode
        ? state.origJsxs(Fragment, { children: [inputElement, modalNode] })
        : inputElement,
    });
  }

  function ForklySendButtonWrapper(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      onDefaultSendAction: origOnDefaultSendAction,
      onLongPressSend: origOnLongPressSend,
      sendTooltipLabel: origTooltipLabel,
      ...rest
    } = rawProps;
    const scheduleCtx = useContext(ScheduledSendCtx);
    const settings = useSyncExternalStore(
      subscribeLiveForklySettings,
      getLiveForklySettings,
      getLiveForklySettings,
    );
    const lastLongPressAtRef = useRef(0);
    const enabled = Boolean(scheduleCtx && settings.scheduledSendEnabled);

    const handleLongPress = useCallback(
      (event?: unknown) => {
        if (enabled && scheduleCtx) {
          lastLongPressAtRef.current = Date.now();
          if (scheduleCtx.openModal()) return;
        }
        if (typeof origOnLongPressSend === "function") {
          (origOnLongPressSend as (ev?: unknown) => void)(event);
        }
      },
      [enabled, scheduleCtx, origOnLongPressSend],
    );

    const handleDefaultSend = useCallback(
      (event?: unknown) => {
        // Guard against mouse-up / finger-lift accidentally triggering immediate send after long-hold.
        if (Date.now() - lastLongPressAtRef.current < 450) return;
        if (typeof origOnDefaultSendAction === "function") {
          (origOnDefaultSendAction as (ev?: unknown) => void)(event);
        }
      },
      [origOnDefaultSendAction],
    );

    const tooltipLabel = useMemo(() => {
      if (!enabled || !scheduleCtx || typeof origTooltipLabel !== "string") {
        return origTooltipLabel;
      }
      const keyHint = scheduleCtx.sendShortcut === "mod-enter" ? "⌘⇧↵" : "⌘↵";
      return `${origTooltipLabel} · Hold or ${keyHint} to schedule`;
    }, [enabled, scheduleCtx, origTooltipLabel]);

    if (typeof OrigType !== "function" && (typeof OrigType !== "object" || OrigType === null)) {
      return null;
    }

    return origJsx(OrigType, {
      ...rest,
      onDefaultSendAction: enabled ? handleDefaultSend : origOnDefaultSendAction,
      onLongPressSend: enabled ? handleLongPress : origOnLongPressSend,
      sendTooltipLabel: tooltipLabel,
    });
  }

  function ForklyPromptEditorWrapper(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      onKeyPress: origOnKeyPress,
      ...rest
    } = rawProps;
    const scheduleCtx = useContext(ScheduledSendCtx);
    const settings = useSyncExternalStore(
      subscribeLiveForklySettings,
      getLiveForklySettings,
      getLiveForklySettings,
    );
    const enabled = Boolean(scheduleCtx && settings.scheduledSendEnabled);
    const clearNonce = scheduleCtx?.clearNonce ?? 0;
    const lastClearedNonceRef = useRef(clearNonce);

    useEffect(() => {
      if (clearNonce <= 0 || clearNonce === lastClearedNonceRef.current) return;
      lastClearedNonceRef.current = clearNonce;
      const edRef = rest.editorRef as
        | {
            current?: {
              replaceText?: (text: string) => void;
              clear?: () => void;
              blur?: () => void;
            } | null;
          }
        | undefined;
      try {
        edRef?.current?.replaceText?.("");
        edRef?.current?.clear?.();
        edRef?.current?.blur?.();
      } catch {
        // Best-effort native/web editor reset after scheduling.
      }
    }, [clearNonce, rest.editorRef]);

    const handleKeyPress = useCallback(
      (event: {
        key?: string;
        metaKey?: boolean;
        ctrlKey?: boolean;
        shiftKey?: boolean;
        altKey?: boolean;
        preventDefault?: () => void;
      }) => {
        if (
          enabled &&
          scheduleCtx &&
          event &&
          shouldTriggerScheduleShortcut(event, scheduleCtx.sendShortcut)
        ) {
          event.preventDefault?.();
          scheduleCtx.openModal();
          return;
        }
        if (typeof origOnKeyPress === "function") {
          (origOnKeyPress as (ev: unknown) => void)(event);
        }
      },
      [enabled, scheduleCtx, origOnKeyPress],
    );

    if (typeof OrigType !== "function" && (typeof OrigType !== "object" || OrigType === null)) {
      return null;
    }

    return origJsx(OrigType, {
      ...rest,
      ...(enabled || typeof origOnKeyPress === "function" ? { onKeyPress: handleKeyPress } : {}),
    });
  }

  function ForklyNativeTrigger(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      onPress,
      onLongPress,
      disabled,
      style,
      ...rest
    } = rawProps;
    const agent = useContext(AgentCtx);
    const boundary = useContext(BoundaryCtx);
    const [busy, setBusy] = useState(false);

    const handler =
      agent && agent.hasSupportedSegment
        ? pickHandler(state, agent.serverId)
        : null;

    const handlePress = useCallback(
      (event: unknown) => {
        if (!handler || !agent) {
          if (typeof onPress === "function") (onPress as (ev: unknown) => void)(event);
          return;
        }
        if (busy) return;
        setBusy(true);
        const target: NativeForkClickTarget = {
          agentId: agent.agentId,
          serverId: agent.serverId,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          ...(boundary && !boundary.inFlight
            ? {
                boundarySeq: boundary.boundarySeq,
                boundaryMessageId: boundary.boundaryMessageId,
                boundaryTimestamp: boundary.boundaryTimestamp,
              }
            : {}),
          toast: agent.toast,
        };
        void handler.onFork(target).finally(() => setBusy(false));
      },
      [handler, agent, boundary, busy, onPress],
    );

    // Long-press acts as the mobile escape hatch to open Paseo's original fork sheet.
    const handleLongPress = useCallback(
      (event: unknown) => {
        if (handler && typeof onPress === "function") {
          (onPress as (ev: unknown) => void)(event);
          return;
        }
        if (typeof onLongPress === "function") {
          (onLongPress as (ev: unknown) => void)(event);
        }
      },
      [handler, onPress, onLongPress],
    );

    const mergedStyle = useCallback(
      (pressState: unknown) => {
        const base =
          typeof style === "function"
            ? (style as (s: unknown) => unknown)(pressState)
            : style;
        return busy ? [base, { opacity: 0.4 }] : base;
      },
      [style, busy],
    );

    return origJsx(OrigType, {
      ...rest,
      disabled: Boolean(disabled) || busy,
      style: mergedStyle,
      onPress: handlePress,
      onLongPress: handleLongPress,
    });
  }

  function ForklyUserMessageWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, ...props } = rawProps;
    const agent = useContext(AgentCtx);
    const parentUserMsg = useContext(UserMsgCtx);

    const origCaps =
      props.capabilities && typeof props.capabilities === "object"
        ? (props.capabilities as Record<string, unknown>)
        : undefined;
    const rawMessageId =
      typeof props.messageId === "string" && props.messageId ? props.messageId : undefined;
    const itemId = String(props.itemId ?? "");
    const timestamp = typeof props.timestamp === "number" ? props.timestamp : Date.now();
    const message = typeof props.message === "string" ? props.message : "";
    const images = Array.isArray(props.images) ? props.images : [];
    const attachments = Array.isArray(props.attachments) ? props.attachments : [];
    const hasContent = message.trim().length > 0 || images.length > 0 || attachments.length > 0;

    // Pre-switch messages in multi-harness chats cannot be rewound natively by the active provider.
    const isPreSwitch = Boolean(
      agent &&
        (agent.preSwitchItemIds.has(itemId) ||
          (rawMessageId !== undefined && agent.preSwitchItemIds.has(rawMessageId))),
    );
    const hasNativeRewind = shouldAttemptNativeRewind({
      provider: agent?.provider,
      isPreSwitch,
      isClosed: agent?.isClosed,
      supportsRewindConversation: Boolean(origCaps?.supportsRewindConversation),
      hasNativeMessageId: Boolean(rawMessageId),
    });

    const handler =
      agent && agent.hasSupportedSegment && props.isPending !== true && hasContent
        ? pickHandler(state, agent.serverId)
        : null;

    const shouldInject = Boolean(handler && !hasNativeRewind);
    const injectedCapabilities = useMemo(
      () => (shouldInject ? { ...(origCaps ?? {}), supportsRewindConversation: true } : origCaps),
      [shouldInject, origCaps],
    );

    const resolvedSeq =
      agent?.userSeqByItemId.get(itemId) ??
      (rawMessageId ? agent?.userSeqByItemId.get(rawMessageId) : undefined);

    const userMsgValue = useMemo<UserMessageContextValue | null>(
      () =>
        handler
          ? {
              injected: shouldInject,
              seq: resolvedSeq,
              messageId: rawMessageId,
              itemId,
              timestamp,
              message,
              images,
              attachments,
            }
          : null,
      [handler, shouldInject, resolvedSeq, rawMessageId, itemId, timestamp, message, images, attachments],
    );

    const validTimestamp =
      typeof props.timestamp === "number" && Number.isFinite(props.timestamp) && props.timestamp > 0
        ? props.timestamp
        : null;

    // Never re-wrap an inner UserMessage sub-component (e.g. te -> ee) and overwrite injected: true.
    if (parentUserMsg && parentUserMsg.itemId === itemId) {
      return origJsx(OrigType, props);
    }

    if (!handler || !userMsgValue) {
      const inner = origJsx(OrigType, props);
      return origJsx(UserTimestampCtx.Provider, { value: validTimestamp, children: inner });
    }

    const child = origJsx(
      OrigType,
      shouldInject
        ? {
            ...props,
            messageId: rawMessageId ?? itemId,
            capabilities: injectedCapabilities,
          }
        : props,
    );
    return origJsx(UserTimestampCtx.Provider, {
      value: validTimestamp,
      children: origJsx(UserMsgCtx.Provider, { value: userMsgValue, children: child }),
    });
  }

  function ForklyRewindMenuWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, onRewind: origOnRewind, ...props } = rawProps;
    const agent = useContext(AgentCtx);
    const userMsg = useContext(UserMsgCtx);
    const handler =
      userMsg && agent && agent.hasSupportedSegment
        ? pickHandler(state, agent.serverId)
        : null;

    const handleRewind = useCallback(
      async (input: { mode?: string; rewoundText?: string }) => {
        if (!handler || !agent || !userMsg || input?.mode !== "conversation") {
          if (typeof origOnRewind === "function") {
            return (origOnRewind as (arg: unknown) => Promise<unknown>)(input);
          }
          return;
        }

        const selectedConfig = getLiveSelectedConfig(agent.agentId);
        const composerAttachments = buildComposerAttachments(userMsg.images, userMsg.attachments);
        const rewoundText =
          typeof input.rewoundText === "string" ? input.rewoundText : userMsg.message;

        const runForklyRewind = () =>
          handler.onRewind({
            agentId: agent.agentId,
            serverId: agent.serverId,
            workspaceId: agent.workspaceId,
            provider: agent.provider,
            seq: userMsg.seq,
            messageId: userMsg.messageId,
            timestamp: userMsg.timestamp,
            rewoundText,
            composerAttachments,
            selectedConfig,
            toast: agent.toast,
          });

        const allowNativeFirst =
          !userMsg.injected &&
          shouldAttemptNativeRewind({
            provider: agent.provider,
            isClosed: agent.isClosed,
            supportsRewindConversation: true,
            hasNativeMessageId: Boolean(userMsg.messageId),
          });
        if (!allowNativeFirst || typeof origOnRewind !== "function") {
          await runForklyRewind();
          return;
        }

        // Active Pi / OpenCode v2 chats use native in-place rewind first, preserving attachments
        // and live settings afterward, and automatically falling back to Forkly on failure.
        try {
          await (origOnRewind as (arg: unknown) => Promise<unknown>)(input);
        } catch {
          await runForklyRewind();
          return;
        }

        await handler.onAfterNativeRewind?.({
          agentId: agent.agentId,
          serverId: agent.serverId,
          provider: agent.provider,
          seq: userMsg.seq,
          rewoundText,
          composerAttachments,
          selectedConfig,
        });
      },
      [handler, agent, userMsg, origOnRewind],
    );

    return origJsx(OrigType, {
      ...props,
      onRewind: handler ? handleRewind : origOnRewind,
    });
  }

  function ForklyContextWindowMeterWrapper(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      agentId,
      serverId,
      maxTokens,
      usedTokens,
      totalCostUsd,
      sessionMetrics,
      ...rest
    } = rawProps;
    const id = typeof agentId === "string" ? agentId : "";
    const sid = typeof serverId === "string" ? serverId : undefined;

    const cached = useSyncExternalStore(
      subscribeContextWindow,
      () => (id ? getCachedContextWindow(id) : null),
      () => null,
    );
    const revision = useSyncExternalStore(
      subscribeContextWindow,
      () => (id ? getContextWindowRevision(id) : 0),
      () => 0,
    );
    const ctxState = useSyncExternalStore(
      subscribeContextState,
      () => (id ? getCachedContextState(id) : EMPTY_CONTEXT_STATE),
      () => EMPTY_CONTEXT_STATE,
    );
    const liveAccount = useSyncExternalStore(
      subscribeLiveAccount,
      () => (id ? getCachedLiveAgentAccounts(id) : undefined),
      () => undefined,
    );
    const liveControls = useSyncExternalStore(
      subscribeLiveControls,
      () => (id ? getCachedLiveSelectedConfig(id) : undefined),
      () => undefined,
    );
    const extAccountVersion = useSyncExternalStore(
      subscribeExternalAccountSelection,
      getExternalAccountSelectionVersion,
      () => 0,
    );

    const selectedProvider = liveControls?.provider ?? null;
    const effectiveProvider =
      selectedProvider ?? liveAccount?.provider ?? (id ? liveProviderByAgent.get(id) : null) ?? null;
    const accountTriggerSig = [
      liveAccount?.agyAccountId ?? "",
      String(liveAccount?.agySelectedAt ?? 0),
      liveAccount?.webAccountId ?? "",
      String(liveAccount?.webSelectedAt ?? 0),
      liveAccount?.selectedAccountId ?? "",
    ].join("|");
    const selectedModel = liveControls?.model ?? null;

    const liveMetricsCount = Array.isArray(sessionMetrics) ? sessionMetrics.length : 0;
    const liveMetricsSig = Array.isArray(sessionMetrics)
      ? sessionMetrics
          .map((m) =>
            m && typeof m === "object"
              ? `${String((m as { label?: unknown }).label ?? "")}:${String((m as { value?: unknown }).value ?? "")}`
              : "",
          )
          .join("|")
      : "";

    useEffect(() => {
      if (!id) return;
      const handler = pickHandler(state, sid);
      if (!handler?.onLoadContextWindow) return;
      let cancelled = false;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;

      // Never pass a potentially stale client selectedAccountId for an existing agent; the daemon
      // resolves the exact active account from fresh agent.metadata + Antigravitly settings.json.
      const load = (allowRetry: boolean) => {
        void handler
          .onLoadContextWindow!(id, {
            selectedProvider,
            selectedModel,
          })
          .then((res) => {
            if (cancelled || !res) return;
            setCachedContextWindow(id, res);
            if (allowRetry && res.supported && res.usedTokens === null && res.sessionMetrics.length === 0) {
              // Retry once in case SQLite WAL / JSONL flushes right after turn end.
              retryTimer = setTimeout(() => {
                if (!cancelled) load(false);
              }, 1000);
            }
          })
          .catch(() => undefined);
      };

      load(true);
      return () => {
        cancelled = true;
        if (retryTimer) clearTimeout(retryTimer);
      };
    }, [
      id,
      sid,
      revision,
      maxTokens,
      usedTokens,
      totalCostUsd,
      liveMetricsCount,
      liveMetricsSig,
      selectedProvider,
      effectiveProvider,
      accountTriggerSig,
      selectedModel,
      extAccountVersion,
    ]);

    const normalizedLiveMetrics = useMemo(
      () =>
        Array.isArray(sessionMetrics) ? normalizeSessionMetricsToOpenCode(sessionMetrics) : [],
      [sessionMetrics],
    );

    const resolvedProps = useMemo(() => {
      if (!cached || !cached.supported) {
        return {
          maxTokens,
          usedTokens,
          totalCostUsd,
          sessionMetrics:
            normalizedLiveMetrics.length > 0 ? normalizedLiveMetrics : sessionMetrics,
        };
      }

      const anchorControlsData = cached.anchorActive || ctxState.needsSync;
      const resolvedMax = cached.maxTokens ?? (typeof maxTokens === "number" ? maxTokens : null);
      const resolvedUsed = anchorControlsData
        ? cached.usedTokens
        : cached.usedTokens ?? (typeof usedTokens === "number" ? usedTokens : null);
      const resolvedCost = anchorControlsData
        ? cached.totalCostUsd
        : cached.totalCostUsd ?? (typeof totalCostUsd === "number" ? totalCostUsd : null);
      const resolvedMetrics = anchorControlsData
        ? cached.sessionMetrics
        : cached.sessionMetrics.length > 0
          ? cached.sessionMetrics
          : normalizedLiveMetrics;

      return {
        maxTokens: resolvedMax,
        usedTokens: resolvedUsed,
        totalCostUsd: resolvedCost,
        sessionMetrics: resolvedMetrics,
      };
    }, [cached, ctxState.needsSync, maxTokens, usedTokens, totalCostUsd, sessionMetrics, normalizedLiveMetrics]);

    return origJsx(OrigType, {
      ...rest,
      agentId,
      serverId,
      maxTokens: resolvedProps.maxTokens,
      usedTokens: resolvedProps.usedTokens,
      totalCostUsd: resolvedProps.totalCostUsd,
      sessionMetrics: resolvedProps.sessionMetrics,
    });
  }

  function ForklyAgentUsageWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, serverId, agentId, refreshable, ...rest } = rawProps;
    const id = typeof agentId === "string" ? agentId : "";
    const sid = typeof serverId === "string" ? serverId : undefined;

    const cached = useSyncExternalStore(
      subscribeContextWindow,
      () => (id ? getCachedContextWindow(id) : null),
      () => null,
    );

    const liveControls = useSyncExternalStore(
      subscribeLiveControls,
      () => (id ? getCachedLiveSelectedConfig(id) : undefined),
      () => undefined,
    );

    const liveAccount = useSyncExternalStore(
      subscribeLiveAccount,
      () => (id ? getCachedLiveAgentAccounts(id) : undefined),
      () => undefined,
    );

    const draftSelection = useSyncExternalStore(
      subscribeDraftSelection,
      () => (id ? getDraftSelection(id) : null),
      () => null,
    );

    const stagedProvider = liveControls?.provider?.trim() || null;
    const actualAgentProvider =
      liveAccount?.provider?.trim() || (id ? liveProviderByAgent.get(id) : null) || null;
    const isStagedSwitch = Boolean(
      stagedProvider && actualAgentProvider && stagedProvider !== actualAgentProvider,
    );
    const provider =
      stagedProvider ??
      cached?.provider ??
      draftSelection?.provider ??
      actualAgentProvider ??
      "";

    const handleRefresh = useCallback(
      async (reportId: string, reportProvider: string) => {
        const handler = pickHandler(state, sid);
        if (!handler?.onRefreshUsageReport) return;
        const res = await handler.onRefreshUsageReport(reportId, reportProvider);
        if (res?.report && id) {
          updateCachedFallbackUsageReport(id, res.report);
          if (draftSelection) {
            updateDraftContextCacheReport(res.report);
          }
        }
      },
      [sid, id, draftSelection],
    );

    // Wait cleanly for the fresh usage report while a staged harness switch is loading
    // instead of flashing the previous harness's quota card.
    if (isStagedSwitch && (!cached || cached.provider !== stagedProvider)) {
      return null;
    }

    // Pi has no native subscription quota; only render when a Gemini Web model quota report is present.
    if (provider === "pi" && (!cached || cached.fallbackUsageReports.length === 0)) {
      return null;
    }

    if (cached && (cached.supported || cached.fallbackUsageReports.length > 0 || cached.hasNativeAgentUsage)) {
      if (cached.hasNativeAgentUsage && !isStagedSwitch) {
        return origJsx(OrigType, { ...rest, serverId, agentId, refreshable });
      }
      if (cached.fallbackUsageReports.length > 0) {
        return origJsx(ForklyFallbackUsageSection, {
          reports: cached.fallbackUsageReports,
          refreshable: Boolean(refreshable),
          onRefresh: handleRefresh,
        });
      }
      return null;
    }

    // Never fall through to Paseo's AgentUsage on a draft chat or on Antigravity / Gemini Web
    // sessions (unpatched AgentUsage can show a stale session account instead of the selected one).
    const activeModel = liveControls?.model ?? liveAccount?.model ?? draftSelection?.model ?? null;
    if (
      draftSelection ||
      provider === "antigravity" ||
      provider === "antigravitly" ||
      isGeminiWebModelForHarness(provider, activeModel)
    ) {
      return null;
    }

    return origJsx(OrigType, { ...rest, serverId, agentId, refreshable });
  }

  function ForklyPluginTileWrapper(rawProps: Record<string, unknown>) {
    const { __forklyOrigType: OrigType, ...props } = rawProps;
    const iconUri = useSyncExternalStore(subscribeIcon, getIconSnapshot, getIconSnapshot);
    return origJsx(OrigType, iconUri ? { ...props, icon: iconUri } : props);
  }

  function ForklyHostAgyUsageLabelWrapper(rawProps: Record<string, unknown>) {
    const {
      __forklyOrigType: OrigType,
      __forklyProps: storedProps,
      ...clonedProps
    } = rawProps;
    const baseProps = (storedProps ?? clonedProps) as Record<string, unknown>;
    const mergedProps =
      storedProps && Object.keys(clonedProps).length > 0
        ? { ...baseProps, ...clonedProps }
        : baseProps;
    const serverId =
      typeof mergedProps.serverId === "string" && mergedProps.serverId.trim()
        ? mergedProps.serverId.trim()
        : undefined;
    const meta = useSyncExternalStore(
      subscribeHostAgyLabel,
      () => getHostAgyUsageMetaSnapshot(serverId),
      () => getHostAgyUsageMetaSnapshot(serverId),
    );
    const patched = patchHostAgyLabelInProps(mergedProps, meta.label, meta.accountOrder);
    return Array.isArray(patched.children)
      ? origJsxs(OrigType, patched)
      : origJsx(OrigType, patched);
  }

  return {
    ForklyAgentProvider,
    ForklyBoundaryProvider,
    ForklyNativeTrigger,
    ForklyUserMessageWrapper,
    ForklyUserTrailingRowWrapper,
    ForklyAssistantTurnFooterWrapper,
    ForklyTurnTimingPressableWrapper,
    ForklyAssistantForkSlotWrapper,
    ForklyMessageInputWrapper,
    ForklySendButtonWrapper,
    ForklyPromptEditorWrapper,
    ForklyRewindMenuWrapper,
    ForklyContextWindowMeterWrapper,
    ForklyAgentUsageWrapper,
    ForklyPluginTileWrapper,
    ForklyHostAgyUsageLabelWrapper,
    hasForklyContextButton,
  };
}

/**
 * Wraps the shared react/jsx-runtime exports to:
 * - Enable Paseo's native RewindMenu across all supported providers & multi-harness chats, preserving
 *   rewound attachments and currently selected harness/model/thinking/permissions on all platforms.
 * - Override Paseo's built-in fork icon natively on iOS and Android (Desktop/Web uses client/web.ts DOM capture).
 * - Display Forkly's icon on local PluginTile instances in Settings -> Plugins.
 *
 * Returns a cleanup function on success, or null if jsx-runtime is frozen/unpatchable.
 */
export function installNativeReactOverrides(
  options: RegisteredForkHandler,
): (() => void) | null {
  const runtime = resolveMutableJsxRuntime();
  if (!runtime) return null;

  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (!state) {
    const restoreJsx = runtime.jsx;
    const restoreJsxs = runtime.jsxs;
    // Never rewind origJsx/origJsxs to prev.origJsx: doing so amputates sibling plugins
    // (Sidebarly, Syncly, Antigravitly, Attachly, Pillsly) wrapped between older Forkly and now.
    // Instead keep the full jsx-runtime chain intact and migrate older Forkly handlers here so
    // the older wrapper becomes a zero-cost passthrough.
    const prevStates: PatchedRuntimeState[] = [];
    const migratedFromPrev = new Map<PatchedRuntimeState, Set<RegisteredForkHandler>>();
    const origJsx = restoreJsx;
    const origJsxs = restoreJsxs;
    const handlers = new Set<RegisteredForkHandler>();
    for (const prevKey of PREV_PATCH_STATE_KEYS) {
      const prev = runtime[prevKey] as PatchedRuntimeState | undefined;
      if (prev && prev.handlers && typeof prev.handlers.clear === "function") {
        prevStates.push(prev);
        if (prev.handlers.size > 0) {
          const snapshot = new Set<RegisteredForkHandler>(prev.handlers);
          migratedFromPrev.set(prev, snapshot);
          for (const h of snapshot) handlers.add(h);
          prev.handlers.clear();
        }
      }
    }
    state = {
      origJsx,
      origJsxs,
      restoreJsx,
      restoreJsxs,
      handlers,
      ownHandlers: new Set(),
      prevStates,
      migratedFromPrev,
    };
    const {
      ForklyAgentProvider,
      ForklyBoundaryProvider,
      ForklyNativeTrigger,
      ForklyUserMessageWrapper,
      ForklyUserTrailingRowWrapper,
      ForklyAssistantTurnFooterWrapper,
      ForklyTurnTimingPressableWrapper,
      ForklyAssistantForkSlotWrapper,
      ForklyMessageInputWrapper,
      ForklySendButtonWrapper,
      ForklyPromptEditorWrapper,
      ForklyRewindMenuWrapper,
      ForklyContextWindowMeterWrapper,
      ForklyAgentUsageWrapper,
      ForklyPluginTileWrapper,
      ForklyHostAgyUsageLabelWrapper,
      hasForklyContextButton,
    } = createForklyRuntimeComponents(state);

    const isNativeMobile = Platform.OS !== "web";

    const wrapCall = (orig: JsxFn, passthrough: JsxFn): JsxFn =>
      function forklyJsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
        if (state!.handlers.size === 0) {
          return passthrough(type, props, key);
        }
        // Never double-wrap an element already wrapped by another loaded Forkly bundle (multi-host version mix).
        if (
          props &&
          typeof props === "object" &&
          !("__forklyOrigType" in props) &&
          !("__forklyProps" in props)
        ) {
          const resolvedKey = key !== undefined ? key : props.key;

          // 0a. Observe live AgentControls snapshot (captures live + staged provider/model/mode/thinking/options).
          if (
            typeof props.sourceId === "string" &&
            props.sourceId.startsWith("agent:") &&
            props.controls &&
            typeof props.controls === "object"
          ) {
            captureAgentControlsSnapshot(props);
          }

          // 0a-draft. Observe DraftAgentControls snapshot so brand-new chats render the Context Window circle.
          if (
            typeof props.draftId === "string" &&
            props.draftId.length > 0 &&
            typeof props.serverId === "string" &&
            "selectedProvider" in props &&
            "effectiveModelId" in props &&
            "providerDefinitions" in props
          ) {
            captureDraftControlsSnapshot(props);
          }

          // 0b. Observe ComposerQueueTrack onRestore (sets text + attachments + staged provider switch atomically).
          if (
            typeof props.onRestore === "function" &&
            typeof props.agentId === "string" &&
            typeof props.serverId === "string" &&
            typeof props.onAlreadySending === "function"
          ) {
            setBoundedMap(
              composerRestoreByAgent,
              props.agentId,
              props.onRestore as ComposerRestoreFn,
            );
          }

          // 0c. Observe Composer onChangeAttachments, clearDraft, and workspaceId.
          if (
            typeof props.agentId === "string" &&
            typeof props.onChangeAttachments === "function" &&
            Array.isArray(props.attachments) &&
            typeof props.onChangeText === "function"
          ) {
            setBoundedMap(
              composerAttachmentsSetterByAgent,
              props.agentId,
              props.onChangeAttachments as AttachmentsSetterFn,
            );
            if (typeof props.clearDraft === "function") {
              setBoundedMap(
                composerClearDraftByAgent,
                props.agentId,
                props.clearDraft as () => void,
              );
            }
            if (typeof props.workspaceId === "string" && props.workspaceId.trim()) {
              setBoundedMap(
                composerWorkspaceIdByAgent,
                props.agentId,
                props.workspaceId.trim(),
              );
            }
          }

          // 0d. Intercept MessageInput submit/queue so active Context Start windows sync before sending
          // and provide ScheduledSendCtx for long-hold Send + Cmd/Ctrl+Enter scheduling.
          if (
            typeof props.onSubmit === "function" &&
            typeof props.voiceAgentId === "string" &&
            props.voiceAgentId.length > 0 &&
            typeof props.onChangeText === "function" &&
            type !== ForklyMessageInputWrapper
          ) {
            return origJsx(
              ForklyMessageInputWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 0d-send. Intercept MessageInput's Send button (`V`) so long-hold opens Schedule Send.
          if (
            "onLongPressSend" in props &&
            "onDefaultSendAction" in props &&
            "isSendButtonDisabled" in props &&
            !("isSend" in props) &&
            typeof type === "function" &&
            !("ref" in props) &&
            type !== ForklySendButtonWrapper
          ) {
            return origJsx(
              ForklySendButtonWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 0d-editor. Intercept MessageInput's PromptEditor (`j`) so Cmd/Ctrl+Enter opens Schedule Send
          // and scheduled-send confirmation clears the native/web editor via editorRef.replaceText("").
          if (
            "editorRef" in props &&
            "documentKey" in props &&
            "reserveEnter" in props &&
            typeof props.onChangeText === "function" &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            !("ref" in props) &&
            type !== ForklyPromptEditorWrapper
          ) {
            return origJsx(
              ForklyPromptEditorWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 0e. Intercept ContextWindowMeter for OpenCode-style top stats + live Context Start adjustment.
          if (
            typeof props.agentId === "string" &&
            props.agentId.length > 0 &&
            typeof props.serverId === "string" &&
            "maxTokens" in props &&
            "usedTokens" in props &&
            "toolbarRing" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== ForklyContextWindowMeterWrapper
          ) {
            captureNativeContextWindowMeter(type, props.toolbarRing);
            return origJsx(
              ForklyContextWindowMeterWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 0f. Intercept AgentUsage inside ContextWindowDetails (show subscription/credits card for 4 harnesses, hide for Pi).
          if (
            typeof props.serverId === "string" &&
            typeof props.agentId === "string" &&
            props.agentId.length > 0 &&
            typeof props.refreshable === "boolean" &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== ForklyAgentUsageWrapper &&
            Object.keys(props).every(
              (k) => k === "serverId" || k === "agentId" || k === "refreshable" || k === "key",
            )
          ) {
            return origJsx(
              ForklyAgentUsageWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 1. Mobile fork icon Pressable rendered by MenuTrigger (Desktop/Web uses client/web.ts DOM capture).
          if (
            isNativeMobile &&
            props.testID === "assistant-fork-menu-trigger" &&
            typeof props.onPress === "function" &&
            type !== ForklyNativeTrigger
          ) {
            return origJsx(ForklyNativeTrigger, { ...props, __forklyOrigType: type }, resolvedKey);
          }

          // 1a. AssistantTurnFooter -> time-only hover label on "Worked for ..." and Pi-style Turn stats.
          if (
            "completedAt" in props &&
            "durationMs" in props &&
            "metrics" in props &&
            "onFork" in props &&
            "getContent" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== ForklyAssistantTurnFooterWrapper
          ) {
            return origJsx(
              ForklyAssistantTurnFooterWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 1b. AssistantForkMenu inside CompletedTurnFooterRow -> render Context Start button beside Fork.
          if (
            typeof props.onFork === "function" &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== ForklyAssistantForkSlotWrapper &&
            Object.keys(props).every((k) => k === "onFork" || k === "key")
          ) {
            return origJsx(
              ForklyAssistantForkSlotWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 1c. UserMessage trailing row -> render Context Start button beside Rewind (and keep visible when selected).
          // Guard against host elements ("div") and forwarded inner Views that already contain our button.
          if (
            props.testID === "user-message-trailing-row" &&
            typeof type !== "string" &&
            type !== ForklyUserTrailingRowWrapper &&
            !hasForklyContextButton(props.children)
          ) {
            return origJsx(
              ForklyUserTrailingRowWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 1d. Format AssistantTurnFooter timing timestamp as "DD/MM/YYYY HH:MM",
          // swap default (timestamp) and hover/tap ("Worked for ...") labels once (never re-wrapping
          // Unistyles.Pressable's inner Pressable), and zero-pad single-digit 24h hours on standalone labels.
          if (
            shouldInterceptTurnTimingPressable({
              hasOnHoverIn: typeof props.onHoverIn === "function",
              children: props.children,
              isTimingLabel: isTimingLabelElement,
              isAlreadySwapped: isSwappedTimingElement,
            }) &&
            type !== ForklyTurnTimingPressableWrapper
          ) {
            return origJsx(
              ForklyTurnTimingPressableWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          if (
            (props.testID === "turn-footer-timing-label" || props.testID === "user-message-timestamp") &&
            typeof props.children === "string"
          ) {
            const padded = padZeroHourInTimeString(props.children);
            if (padded !== props.children) {
              return orig(type, { ...props, children: padded }, key);
            }
          }

          if (
            Array.isArray(props.datapoints) &&
            props.datapoints.length > 0 &&
            props.datapoints.length <= 5 &&
            typeof type === "function" &&
            Object.keys(props).every((k) => k === "datapoints" || k === "testID" || k === "key")
          ) {
            let changed = false;
            const nextDatapoints = props.datapoints.map((item) => {
              if (typeof item !== "string") return item;
              const padded = padZeroHourInTimeString(item);
              if (padded !== item) changed = true;
              return padded;
            });
            if (changed) {
              return orig(type, { ...props, datapoints: nextDatapoints }, key);
            }
          }

          if (
            typeof props.children === "string" &&
            (props.children.includes("resets in ") || props.children.includes("runs out "))
          ) {
            const padded = padZeroHourInTimeString(props.children);
            if (padded !== props.children) {
              return orig(type, { ...props, children: padded }, key);
            }
          }

          // 2. RewindMenu rendered inside UserMessage (all platforms).
          if (
            typeof props.onRewind === "function" &&
            typeof props.rewoundText === "string" &&
            props.capabilities !== null &&
            typeof props.capabilities === "object" &&
            type !== ForklyRewindMenuWrapper
          ) {
            return origJsx(
              ForklyRewindMenuWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 3. UserMessage outer component rendered inside AgentStreamView (skip inner `ee` layout
          // component which receives `attachmentRoom`/`attachmentRulerRef` after capabilities injection).
          if (
            typeof props.itemId === "string" &&
            typeof props.agentId === "string" &&
            typeof props.message === "string" &&
            typeof props.timestamp === "number" &&
            typeof props.isFirstInGroup === "boolean" &&
            typeof props.isLastInGroup === "boolean" &&
            !("attachmentRoom" in props) &&
            !("attachmentRulerRef" in props) &&
            type !== ForklyUserMessageWrapper
          ) {
            return origJsx(
              ForklyUserMessageWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 4. Completed turn footer (CompletedTurnFooterRow).
          if (
            Array.isArray(props.items) &&
            typeof props.startIndex === "number" &&
            "timing" in props &&
            "supportsTimelineCursor" in props
          ) {
            const boundary = extractBoundary(props.items, props.startIndex, props.timing);
            const inner = orig(type, props);
            return origJsx(
              ForklyBoundaryProvider,
              {
                boundarySeq: boundary.boundarySeq,
                boundaryMessageId: boundary.boundaryMessageId,
                boundaryTimestamp: boundary.boundaryTimestamp,
                boundaryPreview: boundary.boundaryPreview,
                children: inner,
              },
              resolvedKey,
            );
          }

          // 5. In-flight turn footer (TurnFooter while running).
          if (
            typeof props.onForkInFlightTurn === "function" &&
            (props.isRunning === true || ("inFlightTurnStartedAt" in props && !("host" in props)))
          ) {
            const inner = orig(type, props);
            return origJsx(
              ForklyBoundaryProvider,
              { inFlight: true, children: inner },
              resolvedKey,
            );
          }

          // 6. AgentStreamView root carries agentId, serverId, context (Agent), streamItems, and toast.
          if (
            props.streamItems !== undefined &&
            typeof props.agentId === "string" &&
            props.context &&
            typeof props.context === "object"
          ) {
            const ctx = props.context as Record<string, unknown>;
            if (typeof ctx.provider === "string" && ctx.provider) {
              // Capture provider synchronously so sibling ContextWindowMeter/AgentUsage knows it on frame 0.
              setBoundedMap(liveProviderByAgent, props.agentId, ctx.provider);
              const serverId =
                typeof props.serverId === "string" && props.serverId
                  ? props.serverId
                  : typeof ctx.serverId === "string" && ctx.serverId
                    ? ctx.serverId
                    : undefined;
              const workspaceId =
                typeof ctx.workspaceId === "string" && ctx.workspaceId
                  ? ctx.workspaceId
                  : undefined;
              const toast =
                props.toast && typeof props.toast === "object"
                  ? (props.toast as HostToastLike)
                  : undefined;
              const agentStatus = typeof ctx.status === "string" ? ctx.status : undefined;
              const {
                hasSupportedSegment,
                preSwitchItemIds,
                userSeqByItemId,
                metricsRefreshKey,
                isRunning,
              } = inspectStreamMultiHarness(
                props.streamItems,
                ctx.provider,
                agentStatus,
                props.streamHead,
              );
              const inner = orig(type, props);
              return origJsx(
                ForklyAgentProvider,
                {
                  agentId: props.agentId,
                  serverId,
                  workspaceId,
                  provider: ctx.provider,
                  isClosed: agentStatus === "closed",
                  hasSupportedSegment,
                  preSwitchItemIds,
                  userSeqByItemId,
                  metricsRefreshKey,
                  isRunning,
                  toast,
                  children: inner,
                },
                resolvedKey,
              );
            }
          }

          // 7. Local PluginTile for Forkly in Settings -> Plugins (replaces placeholder "F" with icon.png).
          if (
            type !== ForklyPluginTileWrapper &&
            typeof type === "function" &&
            isForklyLocalPluginTileProps(props)
          ) {
            return origJsx(
              ForklyPluginTileWrapper,
              { ...props, __forklyOrigType: type },
              resolvedKey,
            );
          }

          // 8. Label Paseo's built-in host Antigravity usage card with email-only label in Sidebar / Settings Usage.
          if (
            type !== ForklyHostAgyUsageLabelWrapper &&
            isSafeUsageWrapperTarget(type, props) &&
            findUnlabeledHostAgyPropKind(props) !== null
          ) {
            return origJsx(
              ForklyHostAgyUsageLabelWrapper,
              { __forklyOrigType: type, __forklyProps: props },
              resolvedKey,
            );
          }
        }
        return orig(type, props, key);
      };

    const wrappedJsx = wrapCall(origJsx, restoreJsx);
    const wrappedJsxs = wrapCall(origJsxs, restoreJsxs);
    state.wrappedJsx = wrappedJsx;
    state.wrappedJsxs = wrappedJsxs;

    try {
      runtime.jsx = wrappedJsx;
      runtime.jsxs = wrappedJsxs;
      runtime[PATCH_STATE_KEY] = state;
    } catch {
      runtime.jsx = restoreJsx;
      runtime.jsxs = restoreJsxs;
      return null;
    }
  }

  state.handlers.add(options);
  state.ownHandlers?.add(options);
  const stopChatNav = installForklyChatNav();
  return () => {
    stopChatNav();
    state!.handlers.delete(options);
    state!.ownHandlers?.delete(options);
    const remainingOwn = state!.ownHandlers ? state!.ownHandlers.size : state!.handlers.size;
    if (remainingOwn === 0 && runtime[PATCH_STATE_KEY] === state) {
      // Restore migrated handlers back to still-loaded older Forkly bundles before unwrapping.
      if (state!.migratedFromPrev) {
        for (const [prev, migrated] of state!.migratedFromPrev) {
          for (const h of migrated) {
            state!.handlers.delete(h);
            prev.handlers.add(h);
          }
        }
        state!.migratedFromPrev.clear();
      }
      const targetJsx = state!.restoreJsx ?? state!.origJsx;
      const targetJsxs = state!.restoreJsxs ?? state!.origJsxs;
      if (runtime.jsx === state!.wrappedJsx) {
        runtime.jsx = targetJsx;
      }
      if (runtime.jsxs === state!.wrappedJsxs) {
        runtime.jsxs = targetJsxs;
      }
      delete runtime[PATCH_STATE_KEY];
    }
  };
}
