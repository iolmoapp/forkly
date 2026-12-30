import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginChatFooterItemProps,
  useAgent,
  useComposers,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  AGY_ACCOUNT_META_KEY,
  AGY_ACCOUNT_SELECTED_AT_META_KEY,
  LAST_TURN_ACCOUNT_META_KEY,
  LAST_TURN_AGY_ACCOUNT_META_KEY,
  LAST_TURN_WEB_ACCOUNT_META_KEY,
  readEpochMs,
  resolveAgentAccountIds,
  RUNNING_AGY_ACCOUNT_META_KEY,
  RUNNING_WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_META_KEY,
  WEB_ACCOUNT_SELECTED_AT_META_KEY,
} from "../shared/antigravitly-account";
import {
  DEFAULT_FORKLY_SETTINGS,
  evaluateWarmCacheSnapshot,
  forklySettings,
  type CacheAwarenessSnapshot,
  type ForklySettingsValues,
} from "../shared/cacheAwareness";
import {
  cancelScheduledSendRpc,
  getCacheAwarenessRpc,
  listScheduledSendsRpc,
  runScheduledSendNowRpc,
  type ScheduledSendRecord,
} from "../shared/contracts";
import { applyClientSettingsToSnapshot } from "./cache-countdown";
import { setLivePluginTheme } from "./context-usage-card";
import {
  bumpScheduledSendsRevision,
  getCachedCacheAwareness,
  getCachedContextState,
  getCachedLiveAgentAccounts,
  getCachedLiveSelectedConfig,
  getContextWindowRevision,
  getScheduledSendsRevision,
  isAgentBusy,
  setCachedCacheAwareness,
  setLiveAgentAccounts,
  setLiveForklySettings,
  syncLiveSelectedConfigFromComposer,
  subscribeAgentRunning,
  subscribeCacheAwareness,
  subscribeContextState,
  subscribeContextWindow,
  subscribeLiveAccount,
  subscribeLiveControls,
  subscribeScheduledSends,
  syncAgentRunSource,
} from "./native";
import { ForklyScheduledSendsBanner } from "./scheduled-send";

function useLiveForklySettings(): ForklySettingsValues {
  const settings = useSettings(forklySettings);
  const values = settings.status === "ready" ? settings.values : DEFAULT_FORKLY_SETTINGS;
  useEffect(() => {
    if (settings.status === "ready") {
      setLiveForklySettings(settings.values);
    }
  }, [settings]);
  return values;
}

/**
 * Chat footer host item that keeps Forkly's live theme & settings synced AND renders a compact,
 * non-blocking warm-cache ROI badge ONLY when a Context Start slice (or full-context restore after
 * a prior reset) is staged while the active target's prompt cache is warm (`remainingMs > 0`).
 * Renders `null` when cold, uncached, or invalidated by a staged harness/model change.
 */
export function ForklyChatFooter({ agentId, theme, layout }: PluginChatFooterItemProps) {
  useEffect(() => {
    setLivePluginTheme(theme);
  }, [theme]);

  const settings = useLiveForklySettings();
  const fetchCacheAwareness = useRpc(getCacheAwarenessRpc);
  const fetchScheduledSends = useRpc(listScheduledSendsRpc);
  const cancelScheduledSend = useRpc(cancelScheduledSendRpc);
  const runScheduledSendNow = useRpc(runScheduledSendNowRpc);
  const scheduledRev = useSyncExternalStore(
    subscribeScheduledSends,
    getScheduledSendsRevision,
    getScheduledSendsRevision,
  );
  const [scheduledItems, setScheduledItems] = useState<ScheduledSendRecord[]>([]);

  useEffect(() => {
    if (!agentId) {
      setScheduledItems([]);
      return;
    }
    let cancelled = false;
    const load = () => {
      void fetchScheduledSends({ agentId })
        .then((res) => {
          if (!cancelled) setScheduledItems(res.items);
        })
        .catch(() => undefined);
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [agentId, scheduledRev, fetchScheduledSends]);

  const hasActiveScheduled = scheduledItems.some(
    (item) => item.status === "pending" || item.status === "running",
  );

  useEffect(() => {
    if (!agentId || !hasActiveScheduled) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchScheduledSends({ agentId })
        .then((res) => {
          if (!cancelled) setScheduledItems(res.items);
        })
        .catch(() => undefined);
    }, 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [agentId, hasActiveScheduled, fetchScheduledSends]);

  const handleCancelScheduled = async (id: string) => {
    await cancelScheduledSend({ id }).catch(() => undefined);
    bumpScheduledSendsRevision();
  };

  const handleRunScheduledNow = async (id: string) => {
    await runScheduledSendNow({ id }).catch(() => undefined);
    bumpScheduledSendsRevision();
  };

  // Sync staged composer provider/model/mode/thinking/options via the official SDK so staged
  // harness switches immediately drive Context Window usage and warm-cache checks.
  const liveComposers = useComposers({ agentId });
  const liveComposer = liveComposers[0] ?? null;
  const composerProvider = liveComposer?.agent.provider?.trim() || null;
  const composerModel = liveComposer?.agent.model ?? undefined;
  const composerMode = liveComposer?.agent.mode ?? undefined;
  const composerThinking = liveComposer?.agent.thinking ?? undefined;
  const composerOptions = liveComposer?.agent.options;
  const composerMetaAgyId =
    typeof liveComposer?.agent.metadata?.[AGY_ACCOUNT_META_KEY] === "string"
      ? (liveComposer.agent.metadata[AGY_ACCOUNT_META_KEY] as string).trim()
      : "";
  const composerMetaAgySelectedAt = readEpochMs(
    liveComposer?.agent.metadata?.[AGY_ACCOUNT_SELECTED_AT_META_KEY],
  );
  const composerMetaWebId =
    typeof liveComposer?.agent.metadata?.[WEB_ACCOUNT_META_KEY] === "string"
      ? (liveComposer.agent.metadata[WEB_ACCOUNT_META_KEY] as string).trim()
      : "";
  const composerMetaWebSelectedAt = readEpochMs(
    liveComposer?.agent.metadata?.[WEB_ACCOUNT_SELECTED_AT_META_KEY],
  );
  const composerOptionAccountId =
    typeof liveComposer?.agent.options?.accountId === "string"
      ? (liveComposer.agent.options.accountId as string).trim()
      : "";

  useEffect(() => {
    if (!agentId || !composerProvider) return;
    syncLiveSelectedConfigFromComposer(agentId, {
      provider: composerProvider,
      ...(composerModel !== undefined ? { model: composerModel } : {}),
      ...(composerMode !== undefined ? { modeId: composerMode } : {}),
      ...(composerThinking !== undefined ? { thinkingOptionId: composerThinking } : {}),
      ...(composerOptions ? { options: { ...composerOptions } } : {}),
    });
  }, [agentId, composerProvider, composerModel, composerMode, composerThinking, composerOptions]);

  // Bridge live Antigravity / Gemini account selection, timestamps, running, and latest-used metadata
  // to Forkly's composer countdown and Context Window popover.
  const liveAccountSig = useAgent(agentId, (agent) => {
    const meta = agent.metadata ?? {};
    const read = (key: string) =>
      typeof meta[key] === "string" ? (meta[key] as string).trim() : "";
    const agyId = read(AGY_ACCOUNT_META_KEY);
    const agySelAt = String(readEpochMs(meta[AGY_ACCOUNT_SELECTED_AT_META_KEY]));
    const webId = read(WEB_ACCOUNT_META_KEY);
    const webSelAt = String(readEpochMs(meta[WEB_ACCOUNT_SELECTED_AT_META_KEY]));
    const runAgyId = read(RUNNING_AGY_ACCOUNT_META_KEY);
    const runWebId = read(RUNNING_WEB_ACCOUNT_META_KEY);
    const lastAgyId = read(LAST_TURN_AGY_ACCOUNT_META_KEY);
    const lastWebId = read(LAST_TURN_WEB_ACCOUNT_META_KEY);
    const lastTurn = read(LAST_TURN_ACCOUNT_META_KEY);
    const prov = typeof agent.provider === "string" ? agent.provider.trim() : "";
    const model = typeof agent.model === "string" ? agent.model.trim() : "";
    const running = agent.status === "running" ? "1" : "0";
    return [
      agyId,
      agySelAt,
      webId,
      webSelAt,
      runAgyId,
      runWebId,
      lastAgyId,
      lastWebId,
      lastTurn,
      prov,
      model,
      running,
    ].join("|");
  });

  useEffect(() => {
    if (!agentId || liveAccountSig === null) return;
    const [
      agyId = "",
      agySelAtRaw = "0",
      webId = "",
      webSelAtRaw = "0",
      runAgyId = "",
      runWebId = "",
      lastAgyId = "",
      lastWebId = "",
      lastTurn = "",
      prov = "",
      model = "",
      running = "0",
    ] = liveAccountSig.split("|");
    const agySelectedAt = Math.max(composerMetaAgySelectedAt, readEpochMs(agySelAtRaw));
    const webSelectedAt = Math.max(composerMetaWebSelectedAt, readEpochMs(webSelAtRaw));
    const effectiveProv = composerProvider || prov;
    const resolved = resolveAgentAccountIds({
      agentProvider: prov,
      effectiveProvider: effectiveProv,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: composerMetaAgyId || agyId,
        [AGY_ACCOUNT_SELECTED_AT_META_KEY]: agySelectedAt,
        [WEB_ACCOUNT_META_KEY]: composerMetaWebId || webId,
        [WEB_ACCOUNT_SELECTED_AT_META_KEY]: webSelectedAt,
        [RUNNING_AGY_ACCOUNT_META_KEY]: runAgyId,
        [RUNNING_WEB_ACCOUNT_META_KEY]: runWebId,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: lastAgyId,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: lastWebId,
        [LAST_TURN_ACCOUNT_META_KEY]: lastTurn,
      },
      optionAccountId: composerOptionAccountId || null,
    });
    setLiveAgentAccounts(
      agentId,
      resolved.quotaAccountId,
      resolved.lastTurnAccountId,
      prov || null,
      model || null,
      resolved.agyAccountId,
      resolved.webAccountId,
      agySelectedAt,
      webSelectedAt,
    );
    syncAgentRunSource(agentId, "footer", running === "1");
  }, [
    agentId,
    liveAccountSig,
    composerProvider,
    composerMetaAgyId,
    composerMetaAgySelectedAt,
    composerMetaWebId,
    composerMetaWebSelectedAt,
    composerOptionAccountId,
  ]);

  useEffect(
    () => () => {
      if (agentId) syncAgentRunSource(agentId, "footer", false, { isCleanup: true });
    },
    [agentId],
  );

  const liveAccount = useSyncExternalStore(
    subscribeLiveAccount,
    () => (agentId ? getCachedLiveAgentAccounts(agentId) : undefined),
    () => undefined,
  );

  const ctxState = useSyncExternalStore(
    subscribeContextState,
    () => (agentId ? getCachedContextState(agentId) : { anchor: null, appliedAnchorKey: null, needsSync: false }),
    () => ({ anchor: null, appliedAnchorKey: null, needsSync: false }),
  );
  const revision = useSyncExternalStore(
    subscribeContextWindow,
    () => (agentId ? getContextWindowRevision(agentId) : 0),
    () => 0,
  );
  const sharedSnapshot = useSyncExternalStore(
    subscribeCacheAwareness,
    () => (agentId ? getCachedCacheAwareness(agentId) : null),
    () => null,
  );
  const liveControls = useSyncExternalStore(
    subscribeLiveControls,
    () => (agentId ? getCachedLiveSelectedConfig(agentId) : undefined),
    () => undefined,
  );
  const busy = useSyncExternalStore(
    subscribeAgentRunning,
    () => (agentId ? isAgentBusy(agentId) : false),
    () => false,
  );

  const hasPendingSlice = Boolean(ctxState.needsSync && (ctxState.anchor || ctxState.appliedAnchorKey));
  const activeSlotId = ctxState.anchor?.anchorKey ?? (ctxState.appliedAnchorKey ? "__restore_full__" : null);
  const shouldInspect = Boolean(agentId && !busy && settings.warmCacheAwarenessEnabled && hasPendingSlice);

  const [nowMs, setNowMs] = useState(() => Date.now());
  const sawWarmKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!shouldInspect) {
      sawWarmKeyRef.current = null;
      return;
    }

    let cancelled = false;
    void fetchCacheAwareness({ agentId })
      .then((res) => {
        if (cancelled) return;
        setCachedCacheAwareness(agentId, res);
        setNowMs(Date.now());
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [shouldInspect, agentId, activeSlotId, revision, fetchCacheAwareness]);

  const effectiveSnapshot = useMemo(() => {
    const base = applyClientSettingsToSnapshot(sharedSnapshot, settings);
    if (!base) return null;
    if (liveAccount?.lastTurnAccountId && base.activeAccountId !== liveAccount.lastTurnAccountId) {
      return { ...base, activeAccountId: liveAccount.lastTurnAccountId };
    }
    return base;
  }, [sharedSnapshot, settings, liveAccount?.lastTurnAccountId]);

  const advisory = useMemo(
    () =>
      shouldInspect
        ? evaluateWarmCacheSnapshot(effectiveSnapshot, {
            nowMs,
            selectedProvider: liveControls?.provider,
            selectedModel: liveControls?.model,
            selectedAccountId: liveAccount?.selectedAccountId,
          })
        : null,
    [
      shouldInspect,
      effectiveSnapshot,
      nowMs,
      liveControls?.provider,
      liveControls?.model,
      liveAccount?.selectedAccountId,
    ],
  );

  const isWarm = Boolean(advisory?.active);

  useEffect(() => {
    if (isWarm && activeSlotId) {
      sawWarmKeyRef.current = `${agentId}:${activeSlotId}`;
    }
  }, [isWarm, agentId, activeSlotId]);

  // Run a 1-second local countdown timer ONLY while cache is warm; auto-stop the moment it hits 0:00.
  useEffect(() => {
    if (!isWarm) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [isWarm]);

  const scheduledBannerNode =
    scheduledItems.length > 0 ? (
      <ForklyScheduledSendsBanner
        items={scheduledItems}
        onCancel={handleCancelScheduled}
        onRunNow={handleRunScheduledNow}
        compact={layout.compact}
      />
    ) : null;

  if (!shouldInspect || !advisory) return scheduledBannerNode;

  const currentSlotKey = activeSlotId ? `${agentId}:${activeSlotId}` : null;
  const expiredDueToTimer =
    !advisory.active &&
    advisory.cacheState === "cold" &&
    effectiveSnapshot?.lastActivityTimestampMs !== null &&
    effectiveSnapshot?.lastActivityTimestampMs !== undefined &&
    nowMs - effectiveSnapshot.lastActivityTimestampMs >= effectiveSnapshot.ttlMs;
  const justExpiredWhileOpen =
    expiredDueToTimer &&
    currentSlotKey !== null &&
    sawWarmKeyRef.current === currentSlotKey;

  // Strictly render nothing for warm-cache when cold/unavailable/switched-harness from the start.
  if (!advisory.active && !justExpiredWhileOpen) {
    return scheduledBannerNode;
  }

  const colors = theme.colors;
  const fontSizeSm = (theme as { fontSize?: { sm?: number } }).fontSize?.sm ?? 12;

  if (justExpiredWhileOpen) {
    return (
      <>
        {scheduledBannerNode}
        <View
          testID="forkly-warm-cache-banner"
          style={[
            styles.banner,
            {
              paddingHorizontal: layout.compact ? 10 : 12,
              paddingVertical: layout.compact ? 6 : 7,
              backgroundColor: colors.surface1,
              borderColor: colors.border,
            },
          ]}
        >
          <View style={styles.row}>
            <Icon name="Check" size={13} color={colors.foregroundMuted} />
            <Text
              style={[
                styles.headline,
                { fontSize: fontSizeSm, color: colors.foregroundMuted },
              ]}
            >
              Cache expired — 0 penalty
            </Text>
          </View>
        </View>
      </>
    );
  }

  const accentColor =
    advisory.tone === "good"
      ? colors.statusSuccess
      : advisory.tone === "warning"
        ? colors.statusWarning
        : colors.accent;

  const iconName =
    advisory.tier === "preserved" || advisory.tier === "high_roi"
      ? "Sparkles"
      : advisory.tier === "low_roi"
        ? "Flame"
        : "Clock";

  return (
    <>
      {scheduledBannerNode}
      <View
        testID="forkly-warm-cache-banner"
        style={[
          styles.banner,
          {
            paddingHorizontal: layout.compact ? 10 : 12,
            paddingVertical: layout.compact ? 7 : 8,
            backgroundColor: colors.surface1,
            borderColor: advisory.tone === "warning" ? colors.statusWarning : colors.border,
          },
        ]}
      >
        <View style={styles.row}>
          <Icon name={iconName} size={14} color={accentColor} />
          <Text
            style={[
              styles.headline,
              {
                fontSize: fontSizeSm,
                color: advisory.tone === "warning" ? colors.statusWarning : colors.foreground,
              },
            ]}
          >
            {advisory.headline}
          </Text>
        </View>
        {advisory.epochThrashingWarning ? (
          <Text
            testID="forkly-epoch-thrashing-note"
            style={[
              styles.subnote,
              { fontSize: Math.max(11, fontSizeSm - 1), color: colors.foregroundMuted },
            ]}
          >
            {advisory.epochThrashingWarning}
          </Text>
        ) : null}
      </View>
    </>
  );
}

/**
 * Passive tag rendered inside an already-open fork preview popover (such as TurnPickerPopover)
 * ONLY while the source conversation's prompt cache is warm (`remainingMs > 0`).
 * Disappears cleanly at `0:00` or when a harness/model switch is staged, and renders nothing when cold/uncached.
 */
export function ForklyWarmCacheTailTag(props: {
  agentId: string;
  theme: PluginTheme;
}) {
  const { agentId, theme } = props;
  const settings = useLiveForklySettings();
  const fetchCacheAwareness = useRpc(getCacheAwarenessRpc);
  const fetchScheduledSends = useRpc(listScheduledSendsRpc);
  const cancelScheduledSend = useRpc(cancelScheduledSendRpc);
  const runScheduledSendNow = useRpc(runScheduledSendNowRpc);
  const scheduledRev = useSyncExternalStore(
    subscribeScheduledSends,
    getScheduledSendsRevision,
    getScheduledSendsRevision,
  );
  const [scheduledItems, setScheduledItems] = useState<ScheduledSendRecord[]>([]);

  useEffect(() => {
    if (!agentId) {
      setScheduledItems([]);
      return;
    }
    let cancelled = false;
    const load = () => {
      void fetchScheduledSends({ agentId })
        .then((res) => {
          if (!cancelled) setScheduledItems(res.items);
        })
        .catch(() => undefined);
    };
    load();
    return () => {
      cancelled = true;
    };
  }, [agentId, scheduledRev, fetchScheduledSends]);

  const hasActiveScheduled = scheduledItems.some(
    (item) => item.status === "pending" || item.status === "running",
  );

  useEffect(() => {
    if (!agentId || !hasActiveScheduled) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void fetchScheduledSends({ agentId })
        .then((res) => {
          if (!cancelled) setScheduledItems(res.items);
        })
        .catch(() => undefined);
    }, 5_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [agentId, hasActiveScheduled, fetchScheduledSends]);

  const handleCancelScheduled = async (id: string) => {
    await cancelScheduledSend({ id }).catch(() => undefined);
    bumpScheduledSendsRevision();
  };

  const handleRunScheduledNow = async (id: string) => {
    await runScheduledSendNow({ id }).catch(() => undefined);
    bumpScheduledSendsRevision();
  };

  // Bridge live Antigravity / Gemini account selection, running, and latest-used metadata
  // so switching accounts invalidates (or restores) the warm-cache timer immediately.
  const liveAccountSig = useAgent(agentId, (agent) => {
    const meta = agent.metadata ?? {};
    const read = (key: string) =>
      typeof meta[key] === "string" ? (meta[key] as string).trim() : "";
    const agyId = read(AGY_ACCOUNT_META_KEY);
    const agySelAt = String(readEpochMs(meta[AGY_ACCOUNT_SELECTED_AT_META_KEY]));
    const webId = read(WEB_ACCOUNT_META_KEY);
    const webSelAt = String(readEpochMs(meta[WEB_ACCOUNT_SELECTED_AT_META_KEY]));
    const runAgyId = read(RUNNING_AGY_ACCOUNT_META_KEY);
    const runWebId = read(RUNNING_WEB_ACCOUNT_META_KEY);
    const lastAgyId = read(LAST_TURN_AGY_ACCOUNT_META_KEY);
    const lastWebId = read(LAST_TURN_WEB_ACCOUNT_META_KEY);
    const lastTurn = read(LAST_TURN_ACCOUNT_META_KEY);
    const prov = typeof agent.provider === "string" ? agent.provider.trim() : "";
    const model = typeof agent.model === "string" ? agent.model.trim() : "";
    return [agyId, agySelAt, webId, webSelAt, runAgyId, runWebId, lastAgyId, lastWebId, lastTurn, prov, model].join("|");
  });

  useEffect(() => {
    if (!agentId || liveAccountSig === null) return;
    const [
      agyId = "",
      agySelAtRaw = "0",
      webId = "",
      webSelAtRaw = "0",
      runAgyId = "",
      runWebId = "",
      lastAgyId = "",
      lastWebId = "",
      lastTurn = "",
      prov = "",
      model = "",
    ] = liveAccountSig.split("|");
    const agySelectedAt = readEpochMs(agySelAtRaw);
    const webSelectedAt = readEpochMs(webSelAtRaw);
    const resolved = resolveAgentAccountIds({
      agentProvider: prov,
      effectiveProvider: prov,
      metadata: {
        [AGY_ACCOUNT_META_KEY]: agyId,
        [AGY_ACCOUNT_SELECTED_AT_META_KEY]: agySelectedAt,
        [WEB_ACCOUNT_META_KEY]: webId,
        [WEB_ACCOUNT_SELECTED_AT_META_KEY]: webSelectedAt,
        [RUNNING_AGY_ACCOUNT_META_KEY]: runAgyId,
        [RUNNING_WEB_ACCOUNT_META_KEY]: runWebId,
        [LAST_TURN_AGY_ACCOUNT_META_KEY]: lastAgyId,
        [LAST_TURN_WEB_ACCOUNT_META_KEY]: lastWebId,
        [LAST_TURN_ACCOUNT_META_KEY]: lastTurn,
      },
    });
    setLiveAgentAccounts(
      agentId,
      resolved.quotaAccountId,
      resolved.lastTurnAccountId,
      prov || null,
      model || null,
      resolved.agyAccountId,
      resolved.webAccountId,
      agySelectedAt,
      webSelectedAt,
    );
  }, [agentId, liveAccountSig]);

  const liveAccount = useSyncExternalStore(
    subscribeLiveAccount,
    () => (agentId ? getCachedLiveAgentAccounts(agentId) : undefined),
    () => undefined,
  );
  const liveControls = useSyncExternalStore(
    subscribeLiveControls,
    () => (agentId ? getCachedLiveSelectedConfig(agentId) : undefined),
    () => undefined,
  );
  const busy = useSyncExternalStore(
    subscribeAgentRunning,
    () => (agentId ? isAgentBusy(agentId) : false),
    () => false,
  );
  const [snapshot, setSnapshot] = useState<CacheAwarenessSnapshot | null>(() =>
    agentId && !busy ? getCachedCacheAwareness(agentId) : null,
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!agentId || busy || !settings.warmCacheAwarenessEnabled) {
      setSnapshot(null);
      return;
    }
    let cancelled = false;
    void fetchCacheAwareness({ agentId })
      .then((res) => {
        if (cancelled) return;
        setSnapshot(res);
        if (!res.turnInProgress) setCachedCacheAwareness(agentId, res);
        setNowMs(Date.now());
      })
      .catch(() => {
        if (!cancelled) setSnapshot(null);
      });
    return () => {
      cancelled = true;
    };
  }, [agentId, busy, settings.warmCacheAwarenessEnabled, fetchCacheAwareness]);

  const effectiveSnapshot = useMemo(() => {
    const base = applyClientSettingsToSnapshot(snapshot, settings);
    if (!base) return null;
    if (liveAccount?.lastTurnAccountId && base.activeAccountId !== liveAccount.lastTurnAccountId) {
      return { ...base, activeAccountId: liveAccount.lastTurnAccountId };
    }
    return base;
  }, [snapshot, settings, liveAccount?.lastTurnAccountId]);

  const advisory = useMemo(
    () =>
      evaluateWarmCacheSnapshot(effectiveSnapshot, {
        nowMs,
        operationOverride: "tail_fork",
        selectedProvider: liveControls?.provider,
        selectedModel: liveControls?.model,
        selectedAccountId: liveAccount?.selectedAccountId,
      }),
    [
      effectiveSnapshot,
      nowMs,
      liveControls?.provider,
      liveControls?.model,
      liveAccount?.selectedAccountId,
    ],
  );

  useEffect(() => {
    if (!advisory.active) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [advisory.active]);

  if (!advisory.active || !advisory.headline) return null;

  return (
    <View
      testID="forkly-tail-cache-tag"
      style={[
        styles.tailTag,
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      <Icon name="Flame" size={12} color={theme.colors.statusSuccess} />
      <Text
        numberOfLines={1}
        style={[
          styles.tailTagText,
          {
            fontSize: (theme as { fontSize?: { sm?: number } }).fontSize?.sm ?? 11.5,
            color: theme.colors.foregroundMuted,
          },
        ]}
      >
        {advisory.headline}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    marginTop: 6,
    marginBottom: 4,
    borderRadius: 10,
    borderWidth: 1,
    gap: 4,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  headline: {
    flex: 1,
    fontWeight: "500",
    lineHeight: 17,
  },
  subnote: {
    paddingLeft: 21,
    lineHeight: 15,
  },
  tailTag: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: 1,
  },
  tailTagText: {
    flex: 1,
    fontWeight: "500",
  },
});
