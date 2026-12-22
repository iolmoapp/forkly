import {
  buildUnavailableCacheSnapshot,
  countProviderSwitches,
  DEFAULT_FORKLY_SETTINGS,
  isTargetCacheCompatible,
  resolveActiveCacheAwarenessSnapshot,
  type CacheAwarenessSnapshot,
  type ForklySettingsValues,
  type InheritedWarmActivity,
} from "../shared/cacheAwareness";
import { isSupportedProvider } from "../shared/contracts";
import {
  getStoredContextRecord,
  resolveAnchorStartIndex,
  type ContextTimelineEntry,
} from "./context-window";
import {
  readNativeSegmentSplitTurns,
  type AgentLastUsageLike,
  type MetricsSegmentInput,
  type NativeTurnStats,
} from "./turn-metrics";

const MAX_TRACKED_AGENTS = 200;

export type { InheritedWarmActivity };

export interface TrackedSliceEpoch {
  timestampMs: number;
  provider: string;
  providerSwitchCount: number;
}

let activeSettings: ForklySettingsValues = { ...DEFAULT_FORKLY_SETTINGS };
const lastCacheBustSliceByAgent = new Map<string, TrackedSliceEpoch>();
const inheritedWarmActivityByAgent = new Map<string, InheritedWarmActivity>();

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED_AGENTS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function setServerCacheSettings(next: ForklySettingsValues): void {
  activeSettings = { ...next };
}

export function getServerCacheSettings(): ForklySettingsValues {
  return activeSettings;
}

/**
 * Records when a cache-busting context slice actually executes for `agentId` so a second
 * cache-busting slice within the same active TTL window (and same harness segment) triggers
 * the subtle epoch-thrashing note.
 */
export function recordCacheBustSlice(
  agentId: string,
  options: {
    provider?: string;
    providerSwitchCount?: number;
    timestampMs?: number;
  } = {},
): void {
  const timestampMs = options.timestampMs ?? Date.now();
  if (!agentId || !Number.isFinite(timestampMs) || timestampMs <= 0) return;
  setBounded(lastCacheBustSliceByAgent, agentId, {
    timestampMs: Math.round(timestampMs),
    provider: options.provider ?? "",
    providerSwitchCount: options.providerSwitchCount ?? 0,
  });
}

export function getLastCacheBustSliceTimestamp(
  agentId: string,
  match?: { provider: string; providerSwitchCount: number },
): number | null {
  const rec = lastCacheBustSliceByAgent.get(agentId);
  if (!rec) return null;
  if (match) {
    if (rec.provider && rec.provider !== match.provider) return null;
    if (rec.providerSwitchCount !== match.providerSwitchCount) return null;
  }
  return rec.timestampMs;
}

export function clearCacheBustSliceHistory(agentId: string): void {
  lastCacheBustSliceByAgent.delete(agentId);
}

export function getInheritedWarmActivity(agentId: string): InheritedWarmActivity | null {
  return inheritedWarmActivityByAgent.get(agentId) ?? null;
}

export function setInheritedWarmActivity(agentId: string, activity: InheritedWarmActivity): void {
  if (!agentId || !Number.isFinite(activity.timestampMs) || activity.timestampMs <= 0) return;
  setBounded(inheritedWarmActivityByAgent, agentId, {
    ...activity,
    timestampMs: Math.round(activity.timestampMs),
  });
}

export function clearInheritedWarmActivity(agentId: string): void {
  inheritedWarmActivityByAgent.delete(agentId);
}

export function clearAgentCacheAwarenessState(agentId: string): void {
  lastCacheBustSliceByAgent.delete(agentId);
  inheritedWarmActivityByAgent.delete(agentId);
}

/**
 * Carries forward warm prefix refresh timestamps and warm-epoch slice history onto a forked
 * or rewound branch when the branch stays within the same active harness segment and model
 * (without crossing a Context Start reset or starting an empty synthetic session).
 */
export function inheritCacheAwarenessOnFork(params: {
  sourceAgentId: string;
  targetAgentId: string;
  inheritSliceEpoch: boolean;
  warmActivity?: InheritedWarmActivity | null;
}): void {
  const { sourceAgentId, targetAgentId, inheritSliceEpoch, warmActivity } = params;
  if (!targetAgentId) return;

  if (inheritSliceEpoch) {
    const prevSlice = lastCacheBustSliceByAgent.get(sourceAgentId);
    if (prevSlice !== undefined) {
      setBounded(lastCacheBustSliceByAgent, targetAgentId, prevSlice);
    }
  }

  if (warmActivity && Number.isFinite(warmActivity.timestampMs) && warmActivity.timestampMs > 0) {
    setInheritedWarmActivity(targetAgentId, warmActivity);
  }
}

function findLatestNativeTurn(turns: readonly NativeTurnStats[]): NativeTurnStats | null {
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const turn = turns[i]!;
    if (turn.hasOutput || (typeof turn.endedAtMs === "number" && turn.endedAtMs > 0)) {
      return turn;
    }
  }
  return turns.length > 0 ? turns[turns.length - 1]! : null;
}

/**
 * Inspects local native provider session metadata and Paseo timeline entries (zero network calls)
 * to produce a `CacheAwarenessSnapshot` for warm-cache break-even calculation and countdown UI.
 */
export async function collectAgentCacheAwarenessSnapshot(params: {
  agentId: string;
  provider: string;
  explicitAgentModel?: string | null;
  runtimeModel?: string | null;
  activeAccountId?: string | null;
  configuredAccountId?: string | null;
  isRunning?: boolean;
  forkSetupCompletedAtMs?: number | null;
  cwd: string;
  lastUsage: AgentLastUsageLike | null | undefined;
  segments: readonly MetricsSegmentInput[];
  entries: readonly ContextTimelineEntry[];
}): Promise<CacheAwarenessSnapshot> {
  const {
    agentId,
    provider,
    explicitAgentModel = null,
    runtimeModel = null,
    activeAccountId = null,
    configuredAccountId = null,
    isRunning = false,
    forkSetupCompletedAtMs = null,
    cwd,
    lastUsage,
    segments,
    entries,
  } = params;
  const settings = getServerCacheSettings();

  if (!settings.warmCacheAwarenessEnabled) {
    return buildUnavailableCacheSnapshot(false, provider || null);
  }

  const activeSegment = segments[Math.max(0, segments.length - 1)];
  const activeProvider = activeSegment?.provider || provider;
  const split =
    activeSegment && isSupportedProvider(activeSegment.provider) && activeSegment.rawSessionId
      ? await readNativeSegmentSplitTurns({
          agentId,
          provider: activeSegment.provider,
          rawSessionId: activeSegment.rawSessionId,
          nativeHandle: activeSegment.nativeHandle,
          cwd,
        })
      : { merged: [], live: [], backup: [] };

  const ctxRecord = getStoredContextRecord(agentId) ?? null;
  const inheritedWarm = getInheritedWarmActivity(agentId);
  const providerSwitchCount = countProviderSwitches(entries);

  let anchorStartIndex: number | null = null;
  if (ctxRecord?.selectedAnchor && entries.length > 0) {
    try {
      anchorStartIndex = resolveAnchorStartIndex(entries, ctxRecord.selectedAnchor);
    } catch {
      anchorStartIndex = 0;
    }
  }

  const { snapshot, supersededInheritedWarm } = resolveActiveCacheAwarenessSnapshot({
    provider: activeProvider,
    explicitAgentModel,
    runtimeModel,
    activeAccountId,
    configuredAccountId,
    isRunning,
    forkSetupCompletedAtMs,
    lastUsage,
    liveTurns: split.live,
    mergedTurns: split.merged,
    entries,
    ctxRecord,
    anchorStartIndex,
    inheritedWarm,
    lastCacheBustSliceTimestampMs: getLastCacheBustSliceTimestamp(agentId, {
      provider: activeProvider,
      providerSwitchCount,
    }),
    settings,
  });

  if (supersededInheritedWarm) {
    clearInheritedWarmActivity(agentId);
  }

  return snapshot;
}

/**
 * Computes the warm-prefix inheritance record when forking or rewinding a chat onto a kept
 * turn within the active segment. Returns `null` whenever inheritance would be invalid
 * (crossing a harness switch, crossing a Context Start reset, or switching models).
 */
export async function computeInheritedWarmActivityForFork(params: {
  sourceAgentId: string;
  provider: string;
  rawSessionId: string | null;
  nativeHandle: string | null;
  cwd: string;
  targetLocalTurn: number;
  sourceAppliedAtSeq: number;
  targetAppliedAtSeq: number;
  providerSwitchCount: number;
  isActiveSegment: boolean;
  isPreReset: boolean;
}): Promise<InheritedWarmActivity | null> {
  const {
    sourceAgentId,
    provider,
    rawSessionId,
    nativeHandle,
    cwd,
    targetLocalTurn,
    sourceAppliedAtSeq,
    targetAppliedAtSeq,
    providerSwitchCount,
    isActiveSegment,
    isPreReset,
  } = params;

  if (
    !isActiveSegment ||
    isPreReset ||
    targetLocalTurn <= 0 ||
    !rawSessionId ||
    !isSupportedProvider(provider)
  ) {
    return null;
  }

  const split = await readNativeSegmentSplitTurns({
    agentId: sourceAgentId,
    provider,
    rawSessionId,
    nativeHandle,
    cwd,
  });

  const liveTurns = split.live;
  if (liveTurns.length === 0) return null;

  const targetTurn = liveTurns[Math.min(targetLocalTurn - 1, liveTurns.length - 1)] ?? null;
  const latestTurn = findLatestNativeTurn(liveTurns);
  const existingInherited = getInheritedWarmActivity(sourceAgentId);

  // Determine the latest valid warm activity timestamp from the source's active segment.
  let warmTsMs: number | null =
    typeof latestTurn?.endedAtMs === "number" &&
    Number.isFinite(latestTurn.endedAtMs) &&
    latestTurn.endedAtMs > 0
      ? Math.round(latestTurn.endedAtMs)
      : null;
  let warmModel = latestTurn?.data.model ?? null;
  let warmConfiguredModel = latestTurn?.configuredModel ?? null;
  let warmSessionProvider = latestTurn?.sessionProvider ?? null;

  if (
    existingInherited &&
    existingInherited.provider === provider &&
    existingInherited.appliedAtSeq === sourceAppliedAtSeq &&
    existingInherited.providerSwitchCount === providerSwitchCount &&
    (warmTsMs === null || existingInherited.timestampMs > warmTsMs)
  ) {
    warmTsMs = existingInherited.timestampMs;
    warmModel = existingInherited.model ?? warmModel;
    warmConfiguredModel = existingInherited.configuredModel ?? warmConfiguredModel;
    warmSessionProvider = existingInherited.sessionProvider ?? warmSessionProvider;
  }

  if (warmTsMs === null) return null;

  // Verify the kept turn K used the same backend & compatible model as the turn that warmed the prefix.
  if (targetTurn) {
    const compatible =
      isTargetCacheCompatible({
        activeProvider: provider,
        activeModel: targetTurn.data.model,
        activeConfiguredModel: targetTurn.configuredModel,
        activeSessionProvider: targetTurn.sessionProvider,
        selectedProvider: provider,
        selectedModel: warmConfiguredModel ?? warmModel,
      }) &&
      ((targetTurn.sessionProvider ?? null) === null ||
        warmSessionProvider === null ||
        targetTurn.sessionProvider === warmSessionProvider);
    if (!compatible) return null;
  }

  return {
    timestampMs: warmTsMs,
    provider,
    sessionProvider: targetTurn?.sessionProvider ?? warmSessionProvider,
    model: targetTurn?.data.model ?? warmModel,
    configuredModel: targetTurn?.configuredModel ?? warmConfiguredModel,
    appliedAtSeq: targetAppliedAtSeq,
    providerSwitchCount,
  };
}
