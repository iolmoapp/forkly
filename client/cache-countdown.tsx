import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Modal as RNModal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import {
  evaluateWarmCacheSnapshot,
  formatCacheCountdown,
  formatCompactCacheCountdown,
  resolveComposerCacheSnapshot,
  resolveProviderCacheProfile,
  type CacheAwarenessSnapshot,
  type ComposerTurnFinishedContext,
  type ForklySettingsValues,
} from "../shared/cacheAwareness";
import { padZeroHourInTimeString } from "../shared/turn-metrics";
import { useLivePluginTheme } from "./context-usage-card";

export function applyClientSettingsToSnapshot(
  snapshot: CacheAwarenessSnapshot | null,
  settings: ForklySettingsValues,
): CacheAwarenessSnapshot | null {
  if (!snapshot) return null;
  if (!settings.warmCacheAwarenessEnabled) {
    return { ...snapshot, enabled: false };
  }
  if (!snapshot.family) return snapshot;

  const modelForProfile =
    snapshot.activeConfiguredModel ?? snapshot.activeModel ?? snapshot.configuredModel ?? null;
  const resolved = snapshot.activeProvider
    ? resolveProviderCacheProfile(
        {
          provider: snapshot.activeProvider,
          sessionProvider: snapshot.activeSessionProvider ?? null,
          model: modelForProfile,
        },
        settings,
      )
    : null;

  const ttlMs =
    resolved?.ttlMs ??
    (snapshot.family === "anthropic"
      ? settings.anthropicTtlMinutes * 60_000
      : snapshot.family === "openai"
        ? settings.openaiTtlMinutes * 60_000
        : settings.googleTtlMinutes * 60_000);
  const writeMultiplier =
    resolved?.writeMultiplier ??
    (snapshot.family === "google"
      ? settings.googleWritePricingMode === "write_1_25x"
        ? 1.25
        : 1.0
      : snapshot.writeMultiplier);
  const readMultiplier = resolved?.readMultiplier ?? snapshot.readMultiplier;

  return {
    ...snapshot,
    enabled: true,
    ttlMs,
    writeMultiplier,
    readMultiplier,
  };
}

function formatExpiryClock(expiresAtMs: number | null): string | null {
  if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs) || expiresAtMs <= 0) {
    return null;
  }
  const date = new Date(expiresAtMs);
  try {
    const formatted = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit",
      minute: "2-digit",
    }).format(date);
    return padZeroHourInTimeString(formatted);
  } catch {
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
  }
}

function formatTtlLabel(ttlMs: number): string {
  const totalMin = Math.round(ttlMs / 60_000);
  if (totalMin >= 60 && totalMin % 60 === 0) {
    return `${totalMin / 60}h`;
  }
  return `${totalMin}m`;
}

function formatMultiplier(mult: number): string {
  return `${mult.toFixed(2)}×`;
}

/**
 * Compact live prompt-cache countdown pill rendered directly to the left of Paseo's context
 * window ring in the composer toolbar.
 *
 * Strictly returns `null` (0px, 0 timers) whenever the cache is cold, expired (`0:00`),
 * unavailable/local, disabled in settings, or invalidated by a staged harness/model change.
 */
export function ForklyComposerCacheCountdown(props: {
  snapshot: CacheAwarenessSnapshot | null;
  settings: ForklySettingsValues;
  selectedProvider?: string | null;
  selectedModel?: string | null;
  selectedAccountId?: string | null;
  activeAccountIdOverride?: string | null;
  fallbackProvider?: string | null;
  fallbackModel?: string | null;
  lastFinished?: ComposerTurnFinishedContext | null;
  /** True while a turn runs: pill stays visible, reset to full TTL and paused until the turn ends. */
  frozen?: boolean;
}) {
  const {
    frozen = false,
    snapshot: liveSnapshot,
    settings,
    selectedProvider,
    selectedModel,
    selectedAccountId,
    activeAccountIdOverride,
    fallbackProvider,
    fallbackModel,
    lastFinished = null,
  } = props;
  const theme = useLivePluginTheme();
  const { width } = useWindowDimensions();
  const isCompact = Platform.OS !== "web" || width < 640;

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [open, setOpen] = useState(false);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const openNow = useCallback(() => {
    cancelClose();
    setOpen(true);
  }, [cancelClose]);

  const scheduleClose = useCallback(() => {
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, 120);
  }, [cancelClose]);

  useEffect(() => () => cancelClose(), [cancelClose]);

  // Sync local clock when fresh activity arrives or when unfreezing so countdown ticks cleanly.
  useEffect(() => {
    setNowMs(Date.now());
  }, [liveSnapshot?.lastActivityTimestampMs, liveSnapshot?.ttlMs, lastFinished?.finishedAtMs, frozen]);

  const effectiveSnapshot = useMemo(
    () =>
      resolveComposerCacheSnapshot({
        snapshot: liveSnapshot,
        settings,
        frozen,
        nowMs,
        lastFinished,
        fallbackProvider,
        fallbackModel,
        selectedProvider,
        selectedModel,
        selectedAccountId,
        activeAccountIdOverride,
      }),
    [
      liveSnapshot,
      settings,
      frozen,
      nowMs,
      lastFinished,
      fallbackProvider,
      fallbackModel,
      selectedProvider,
      selectedModel,
      selectedAccountId,
      activeAccountIdOverride,
    ],
  );

  const advisory = useMemo(
    () =>
      evaluateWarmCacheSnapshot(effectiveSnapshot, {
        nowMs,
        operationOverride: "tail_fork",
        selectedProvider: frozen ? undefined : selectedProvider,
        selectedModel: frozen ? undefined : selectedModel,
        selectedAccountId: frozen ? undefined : selectedAccountId,
      }),
    [effectiveSnapshot, nowMs, frozen, selectedProvider, selectedModel, selectedAccountId],
  );

  // Run a 1-second local tick ONLY while cache is warm; stop immediately at 0:00.
  useEffect(() => {
    if (!advisory.active) {
      setOpen(false);
      return;
    }
    if (frozen) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [advisory.active, frozen]);

  if (!advisory.active || !effectiveSnapshot) {
    return null;
  }

  const colors = theme.colors;
  const isExpiringSoon = advisory.remainingMs <= 60_000;
  const compactLabel = formatCompactCacheCountdown(advisory.remainingMs);
  const verboseRemaining = formatCacheCountdown(advisory.remainingMs);
  const providerLabel =
    effectiveSnapshot.providerLabel ??
    (advisory.family === "anthropic"
      ? "Anthropic"
      : advisory.family === "openai"
        ? "OpenAI"
        : "Google");
  const expiresClock = formatExpiryClock(advisory.expiresAtMs);
  const ttlLabel = formatTtlLabel(effectiveSnapshot.ttlMs);
  const a11yLabel = frozen
    ? `${providerLabel} prompt cache active: ${verboseRemaining} (resets when turn finishes)`
    : `${providerLabel} prompt cache warm: ${verboseRemaining} remaining`;
  const pillHeight = isCompact ? 26 : 22;

  const iconColor = !frozen && isExpiringSoon ? colors.statusWarning : colors.statusSuccess;
  const textColor = !frozen && isExpiringSoon ? colors.statusWarning : colors.foregroundMuted;
  const borderColor = !frozen && isExpiringSoon ? colors.statusWarning : colors.border;

  const detailsBody = (
    <View style={styles.popoverBody}>
      <View style={styles.popoverHeader}>
        <Icon name="Flame" size={14} color={iconColor} />
        <Text style={[styles.popoverTitle, { color: colors.foreground }]} numberOfLines={1}>
          {frozen ? "Prompt cache active" : "Prompt cache warm"}
        </Text>
        <View style={[styles.providerBadge, { backgroundColor: colors.surface2 }]}>
          <Text style={[styles.providerBadgeText, { color: colors.foregroundMuted }]}>
            {providerLabel}
          </Text>
        </View>
      </View>

      <View style={styles.popoverRows}>
        <View style={styles.popoverRow}>
          <Text style={[styles.rowLabel, { color: colors.foregroundMuted }]}>Remaining</Text>
          <Text
            style={[
              styles.rowValue,
              styles.tabular,
              { color: !frozen && isExpiringSoon ? colors.statusWarning : colors.statusSuccess },
            ]}
          >
            {frozen ? `${verboseRemaining} (paused)` : verboseRemaining}
          </Text>
        </View>
        {!frozen && expiresClock ? (
          <View style={styles.popoverRow}>
            <Text style={[styles.rowLabel, { color: colors.foregroundMuted }]}>Expires at</Text>
            <Text style={[styles.rowValue, styles.tabular, { color: colors.foreground }]}>
              {expiresClock}
            </Text>
          </View>
        ) : null}
        <View style={styles.popoverRow}>
          <Text style={[styles.rowLabel, { color: colors.foregroundMuted }]}>TTL window</Text>
          <Text style={[styles.rowValue, { color: colors.foreground }]}>{ttlLabel}</Text>
        </View>
        <View style={styles.popoverRow}>
          <Text style={[styles.rowLabel, { color: colors.foregroundMuted }]}>Cache pricing</Text>
          <Text style={[styles.rowValue, { color: colors.foreground }]}>
            {`${formatMultiplier(effectiveSnapshot.readMultiplier)} read · ${formatMultiplier(effectiveSnapshot.writeMultiplier)} write`}
          </Text>
        </View>
      </View>
    </View>
  );

  const pillContent = (
    <>
      <Icon name="Flame" size={isCompact ? 12 : 11} color={iconColor} />
      <Text
        numberOfLines={1}
        style={[
          styles.pillText,
          styles.tabular,
          {
            fontSize: isCompact ? 12 : 11,
            color: textColor,
          },
        ]}
      >
        {compactLabel}
      </Text>
    </>
  );

  if (Platform.OS !== "web" || isCompact) {
    return (
      <View style={styles.slot}>
        <Pressable
          onPress={() => setOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={a11yLabel}
          testID="forkly-composer-cache-countdown"
          hitSlop={6}
          style={({ pressed }) => [
            styles.pill,
            {
              height: pillHeight,
              paddingHorizontal: 8,
              backgroundColor: colors.surface2,
              borderColor,
              opacity: pressed ? 0.72 : 1,
            },
          ]}
        >
          {pillContent}
        </Pressable>
        {/* Use RN Modal: Paseo's plugin UI Modal throws outside contributed plugin slots. */}
        {open ? (
          <RNModal
            transparent
            visible
            animationType="fade"
            statusBarTranslucent
            onRequestClose={() => setOpen(false)}
          >
            <Pressable
              style={styles.modalBackdrop}
              onPress={() => setOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Close prompt cache details"
            >
              <Pressable
                onPress={(event) => event.stopPropagation()}
                style={[
                  styles.modalCard,
                  {
                    backgroundColor: colors.surface1,
                    borderColor: colors.border,
                  },
                ]}
              >
                {detailsBody}
              </Pressable>
            </Pressable>
          </RNModal>
        ) : null}
      </View>
    );
  }

  return (
    <View style={styles.slot}>
      <Pressable
        onHoverIn={openNow}
        onHoverOut={scheduleClose}
        onPress={() => setOpen((prev) => !prev)}
        accessibilityRole="button"
        accessibilityLabel={a11yLabel}
        testID="forkly-composer-cache-countdown"
        style={[
          styles.pill,
          {
            height: pillHeight,
            paddingHorizontal: 7,
            backgroundColor: colors.surface2,
            borderColor,
          },
        ]}
      >
        {pillContent}
      </Pressable>
      {open ? (
        <View
          onPointerEnter={openNow}
          onPointerLeave={scheduleClose}
          testID="forkly-composer-cache-popover"
          style={[
            styles.popover,
            {
              bottom: pillHeight + 8,
              backgroundColor: colors.surface1,
              borderColor: colors.border,
            },
          ]}
        >
          {detailsBody}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  slot: {
    position: "relative",
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  pillText: {
    fontWeight: "500",
    lineHeight: 14,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
  popover: {
    position: "absolute",
    right: 0,
    width: 248,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    zIndex: 1000,
    shadowColor: "#000000",
    shadowOpacity: 0.28,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
    elevation: 8,
  },
  popoverBody: {
    gap: 10,
  },
  popoverHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  popoverTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  providerBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  providerBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  popoverRows: {
    gap: 6,
  },
  popoverRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  rowLabel: {
    fontSize: 12,
  },
  rowValue: {
    fontSize: 12,
    fontWeight: "500",
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.48)",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    width: "100%",
    maxWidth: 320,
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },
});
