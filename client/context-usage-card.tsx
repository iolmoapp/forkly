import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  ActivityIndicator,
  Modal as RNModal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useColorScheme,
} from "react-native";
import type {
  ContextWindowData,
  FallbackUsageReport,
  UsageBalanceCard,
  UsageWindowCard,
} from "../shared/contracts";
import { padZeroHourInTimeString } from "../shared/turn-metrics";

const DARK_FALLBACK_THEME: PluginTheme = {
  colors: {
    surface0: "#18181b",
    surface1: "#1f1f22",
    surface2: "#27272a",
    border: "rgba(255, 255, 255, 0.12)",
    foreground: "#f4f4f5",
    foregroundMuted: "#9ca3af",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#4ade80",
    statusWarning: "#f59e0b",
    statusDanger: "#f87171",
  },
};

const LIGHT_FALLBACK_THEME: PluginTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    border: "rgba(0, 0, 0, 0.12)",
    foreground: "#18181b",
    foregroundMuted: "#71717a",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
};

const RING_EMPTY_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

let livePluginTheme: PluginTheme | null = null;
const themeListeners = new Set<() => void>();

export function setLivePluginTheme(theme: PluginTheme | null | undefined): void {
  if (!theme?.colors) return;
  const prev = livePluginTheme?.colors;
  const next = theme.colors;
  if (
    prev &&
    prev.surface0 === next.surface0 &&
    prev.surface1 === next.surface1 &&
    prev.surface2 === next.surface2 &&
    prev.border === next.border &&
    prev.foreground === next.foreground &&
    prev.foregroundMuted === next.foregroundMuted &&
    prev.statusSuccess === next.statusSuccess &&
    prev.statusWarning === next.statusWarning &&
    prev.statusDanger === next.statusDanger
  ) {
    return;
  }
  livePluginTheme = theme;
  for (const listener of themeListeners) listener();
}

function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
}

function getThemeSnapshot(): PluginTheme | null {
  return livePluginTheme;
}

export function useLivePluginTheme(): PluginTheme {
  const synced = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const scheme = useColorScheme();
  if (synced) return synced;
  return scheme === "light" ? LIGHT_FALLBACK_THEME : DARK_FALLBACK_THEME;
}

function isLightHex(color: string): boolean {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return false;
  const n = Number.parseInt(m[1]!, 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 160;
}

function formatContextTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 1_000_000)}m`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return Math.round(tokens).toString();
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, value));
}

function resolveUsedPct(w: Pick<UsageWindowCard, "usedPct" | "remainingPct">): number | null {
  if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) return clampPct(w.usedPct);
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return clampPct(100 - w.remainingPct);
  }
  return null;
}

function resolveRemainingPct(w: Pick<UsageWindowCard, "usedPct" | "remainingPct">): number | null {
  if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
    return clampPct(w.remainingPct);
  }
  if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) {
    return clampPct(100 - w.usedPct);
  }
  return null;
}

function formatClock24OrLocale(date: Date): string {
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

function localCalendarDaysBetween(from: Date, to: Date): number {
  const a = new Date(from.getFullYear(), from.getMonth(), from.getDate()).getTime();
  const b = new Date(to.getFullYear(), to.getMonth(), to.getDate()).getTime();
  return Math.round((b - a) / 86_400_000);
}

function formatTargetTime(iso: string | null | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const target = new Date(iso);
  const diff = target.getTime() - nowMs;
  if (!Number.isFinite(diff) || diff <= 0) return null;
  const clock = formatClock24OrLocale(target);
  const days = localCalendarDaysBetween(new Date(nowMs), target);
  if (days === 0) return clock;
  if (days <= 6) {
    const weekday = target.toLocaleDateString(undefined, { weekday: "short" });
    return `${weekday} ${clock}`;
  }
  const datePart = target.toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  return `${datePart}, ${clock}`;
}

function formatResetsIn(iso: string | null | undefined, nowMs: number): string | null {
  if (!iso) return null;
  const diff = Date.parse(iso) - nowMs;
  if (!Number.isFinite(diff)) return null;
  if (diff <= 0) return "resetting now";
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  const minutes = Math.floor((diff % 3_600_000) / 60_000);
  if (days === 1 && hours === 0) return "resets in 24h";
  if (days > 0) return hours > 0 ? `resets in ${days}d ${hours}h` : `resets in ${days}d`;
  if (hours > 0) return minutes > 0 ? `resets in ${hours}h ${minutes}m` : `resets in ${hours}h`;
  return `resets in ${Math.max(1, minutes)}m`;
}

function computeWindowPace(
  w: UsageWindowCard,
  forecastAt: string | null | undefined,
  nowMs: number,
): { label: string | null; tone: "default" | "warning" | "danger" } | null {
  const resetsMs = Date.parse(w.resetsAt ?? "");
  if (!Number.isFinite(resetsMs) || resetsMs <= nowMs) return null;

  const usedPct = resolveUsedPct(w);
  if (usedPct !== null && usedPct >= 100) {
    return { label: "limit reached", tone: "danger" };
  }

  if (w.runsOutAt) {
    const runsOutMs = Date.parse(w.runsOutAt);
    if (Number.isFinite(runsOutMs) && runsOutMs < resetsMs) {
      if (runsOutMs <= nowMs) return { label: "may have run out", tone: "danger" };
      const t = formatTargetTime(w.runsOutAt, nowMs);
      return t ? { label: `runs out ${t}`, tone: "danger" } : null;
    }
  }

  if (!forecastAt || !w.durationSeconds || w.durationSeconds <= 0 || usedPct === null || usedPct <= 0) {
    return null;
  }
  const durationMs = w.durationSeconds * 1000;
  const forecastMs = Date.parse(forecastAt);
  if (!Number.isFinite(forecastMs) || forecastMs >= resetsMs) return null;
  const elapsed = forecastMs - (resetsMs - durationMs);
  const minElapsed = Math.max(60_000, Math.min(0.01 * durationMs, 3_600_000));
  if (elapsed < minElapsed) return null;

  const projectedPct = (usedPct / elapsed) * durationMs;
  if (projectedPct > 100) {
    const runsOutIso = new Date(forecastMs + ((100 - usedPct) / usedPct) * elapsed).toISOString();
    const t = formatTargetTime(runsOutIso, nowMs);
    return t ? { label: `runs out ${t}`, tone: "danger" } : { label: null, tone: "danger" };
  }
  if (projectedPct >= 90) {
    return { label: null, tone: "warning" };
  }
  return { label: null, tone: "default" };
}

function resolveMeterColor(
  tone: "default" | "ok" | "warning" | "danger" | undefined,
  usedPct: number | null,
  colors: PluginTheme["colors"],
): string {
  const effective =
    tone && tone !== "default"
      ? tone
      : usedPct === null
        ? "ok"
        : usedPct > 90
          ? "danger"
          : usedPct >= 70
            ? "warning"
            : "ok";
  if (effective === "danger") return colors.statusDanger;
  if (effective === "warning") return colors.statusWarning;
  return colors.statusSuccess;
}

function UsageBarMeter(props: { percent: number; fillColor: string; trackColor: string }) {
  const pct = clampPct(props.percent);
  return (
    <View style={[styles.meterTrack, { backgroundColor: props.trackColor }]}>
      <View
        style={[
          styles.meterFill,
          {
            width: `${pct}%` as `${number}%`,
            backgroundColor: props.fillColor,
          },
        ]}
      />
    </View>
  );
}

function WindowRow(props: {
  window: UsageWindowCard;
  forecastAt: string | null | undefined;
  nowMs: number;
  colors: PluginTheme["colors"];
}) {
  const { window: w, forecastAt, nowMs, colors } = props;
  const remaining = resolveRemainingPct(w);
  const used = resolveUsedPct(w);
  const pace = computeWindowPace(w, forecastAt, nowMs);
  const tone = pace?.tone ?? w.tone;
  const fillColor = resolveMeterColor(tone, used, colors);
  const rightText = remaining !== null ? `${Math.round(remaining)}% left` : "—";
  const resetsIn = formatResetsIn(w.resetsAt, nowMs);
  const resetClock = formatTargetTime(w.resetsAt, nowMs);
  const metaLine = [resetsIn, resetClock, pace?.label ?? null].filter(Boolean).join(" · ");

  return (
    <View style={styles.windowBlock}>
      <View style={styles.labelRow}>
        <Text style={[styles.windowLabel, { color: colors.foreground }]} numberOfLines={1}>
          {w.label}
        </Text>
        <Text style={[styles.windowValue, { color: colors.foreground }]} numberOfLines={1}>
          {rightText}
        </Text>
      </View>
      <UsageBarMeter percent={remaining ?? 0} fillColor={fillColor} trackColor={colors.surface2} />
      {metaLine ? (
        <Text style={[styles.metaText, { color: colors.foregroundMuted }]} numberOfLines={1}>
          {metaLine}
        </Text>
      ) : null}
    </View>
  );
}

function BalanceRow(props: { balance: UsageBalanceCard; colors: PluginTheme["colors"] }) {
  const { balance: b, colors } = props;
  const remaining = resolveRemainingPct(b);
  const used = resolveUsedPct(b);
  const fillColor = resolveMeterColor(b.tone, used, colors);
  return (
    <View style={styles.windowBlock}>
      <View style={styles.labelRow}>
        <Text style={[styles.windowLabel, { color: colors.foreground }]} numberOfLines={1}>
          {b.label}
        </Text>
        <Text style={[styles.windowValue, { color: colors.foreground }]} numberOfLines={1}>
          {b.formatted}
        </Text>
      </View>
      {remaining !== null ? (
        <UsageBarMeter percent={remaining} fillColor={fillColor} trackColor={colors.surface2} />
      ) : null}
    </View>
  );
}

function FallbackUsageCard(props: {
  report: FallbackUsageReport;
  refreshable: boolean;
  onRefresh?: (reportId: string, provider: string) => Promise<void>;
  colors: PluginTheme["colors"];
  nowMs: number;
}) {
  const { report, refreshable, onRefresh, colors, nowMs } = props;
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = () => {
    if (refreshing || !onRefresh) return;
    setRefreshing(true);
    void onRefresh(report.id, report.provider).finally(() => setRefreshing(false));
  };

  const canRefresh = Boolean(refreshable && report.refreshable !== false && onRefresh);

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        {report.icon ? (
          <Icon icon={{ svg: report.icon }} size={16} color={colors.foregroundMuted} />
        ) : (
          <ProviderIcon provider={report.provider} size={16} color={colors.foregroundMuted} />
        )}
        <Text style={[styles.sourceName, { color: colors.foreground }]} numberOfLines={1}>
          {report.sourceLabel}
        </Text>
        {report.planLabel ? (
          <View style={[styles.planBadge, { backgroundColor: colors.surface2 }]}>
            <Text style={[styles.planBadgeText, { color: colors.foregroundMuted }]} numberOfLines={1}>
              {report.planLabel}
            </Text>
          </View>
        ) : null}
        <View style={styles.headerSpacer} />
        {canRefresh ? (
          <Pressable
            onPress={handleRefresh}
            disabled={refreshing}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={`Refresh ${report.sourceLabel}`}
            testID="forkly-usage-refresh"
            style={({ pressed }) => [styles.refreshBtn, pressed ? styles.refreshBtnPressed : null]}
          >
            {refreshing ? (
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            ) : (
              <Icon name="RefreshCw" size={14} color={colors.foregroundMuted} />
            )}
          </Pressable>
        ) : null}
      </View>

      {report.windows.length > 0 || report.balances.length > 0 ? (
        <View style={styles.barsGroup}>
          {report.windows.map((w) => (
            <WindowRow
              key={w.id}
              window={w}
              forecastAt={report.successfulAt}
              nowMs={nowMs}
              colors={colors}
            />
          ))}
          {report.balances.map((b) => (
            <BalanceRow key={b.id} balance={b} colors={colors} />
          ))}
        </View>
      ) : null}

      {report.details.length > 0 ? (
        <View style={styles.detailsGroup}>
          {report.details.map((d) => (
            <View key={d.id} style={styles.detailRow}>
              <Text style={[styles.detailLabel, { color: colors.foregroundMuted }]} numberOfLines={1}>
                {d.label}
              </Text>
              <Text style={[styles.detailValue, { color: colors.foreground }]} numberOfLines={1}>
                {d.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {report.message ? (
        <Text
          style={[
            styles.messageText,
            { color: report.status === "error" ? colors.statusDanger : colors.foregroundMuted },
          ]}
        >
          {report.message}
        </Text>
      ) : null}

      {report.accountLabel && (report.windows.length > 0 || report.balances.length > 0) ? (
        <Text style={[styles.footerText, { color: colors.foregroundMuted }]} numberOfLines={1}>
          {report.accountLabel}
        </Text>
      ) : null}
    </View>
  );
}

export function ForklyFallbackUsageSection(props: {
  reports: readonly FallbackUsageReport[];
  refreshable?: boolean;
  onRefresh?: (reportId: string, provider: string) => Promise<void>;
}) {
  const theme = useLivePluginTheme();
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  if (props.reports.length === 0) return null;

  return (
    <>
      <View style={[styles.divider, { backgroundColor: theme.colors.border }]} />
      {props.reports.map((report) => (
        <FallbackUsageCard
          key={report.id}
          report={report}
          refreshable={props.refreshable !== false}
          onRefresh={props.onRefresh}
          colors={theme.colors}
          nowMs={nowMs}
        />
      ))}
    </>
  );
}

export function ForklyColdDraftContextMeter(props: {
  data: ContextWindowData | null;
  isCompact?: boolean;
  onRefresh?: (reportId: string, provider: string) => Promise<void>;
}) {
  const { data, isCompact = false, onRefresh } = props;
  const theme = useLivePluginTheme();
  const colors = theme.colors;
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

  const maxTokens = data?.maxTokens ?? null;
  const usedTokens = data?.usedTokens ?? (maxTokens !== null ? 0 : null);
  const pct =
    maxTokens !== null && maxTokens > 0 && usedTokens !== null
      ? Math.round((usedTokens / maxTokens) * 100)
      : null;
  const metrics = data?.sessionMetrics ?? [];
  const reports = data?.fallbackUsageReports ?? [];

  const lightMode = isLightHex(colors.surface0);
  const ringTrackColor = lightMode ? "#e4e4e7" : "#3f3f46";
  const slotSize = isCompact ? 36 : 28;
  const ringSize = isCompact ? 18 : 16;
  const a11yLabel =
    pct !== null ? `Context window: ${pct}% used` : "Context window: No context data";

  const detailsBody = (
    <View style={styles.draftDetailsBody}>
      <View style={styles.draftSummary}>
        {Platform.OS === "web" ? (
          <Text style={[styles.draftTitle, { color: colors.foreground }]}>Context window</Text>
        ) : null}
        {pct !== null && maxTokens !== null && usedTokens !== null ? (
          <>
            <Text style={[styles.draftPct, { color: colors.foreground }]}>{`${pct}% used`}</Text>
            <Text style={[styles.draftTokens, { color: colors.foregroundMuted }]}>
              {`${formatContextTokenCount(usedTokens)} / ${formatContextTokenCount(maxTokens)} tokens`}
            </Text>
          </>
        ) : (
          <Text style={[styles.draftTokens, { color: colors.foregroundMuted }]}>
            No context data
          </Text>
        )}
      </View>

      {metrics.length > 0 ? (
        <View style={styles.draftMetricsList}>
          {metrics.map((row) => {
            const valColor =
              row.tone === "ok"
                ? colors.statusSuccess
                : row.tone === "warning"
                  ? colors.statusWarning
                  : row.tone === "danger"
                    ? colors.statusDanger
                    : colors.foreground;
            return (
              <View key={row.label} style={styles.draftMetricRow}>
                <Text style={[styles.draftMetricLabel, { color: colors.foregroundMuted }]}>
                  {row.label}
                </Text>
                <Text style={[styles.draftMetricValue, { color: valColor }]}>{row.value}</Text>
              </View>
            );
          })}
        </View>
      ) : null}

      {reports.length > 0 ? (
        <ForklyFallbackUsageSection
          reports={reports}
          refreshable={true}
          onRefresh={onRefresh}
        />
      ) : null}
    </View>
  );

  if (Platform.OS !== "web" || isCompact) {
    return (
      <View style={[styles.draftSlot, { width: slotSize, height: slotSize }]}>
        <Pressable
          onPress={() => setOpen(true)}
          accessibilityRole="button"
          accessibilityLabel={a11yLabel}
          testID="context-window-meter"
          style={({ pressed }) => [
            styles.draftTrigger,
            { width: slotSize, height: slotSize },
            pressed ? { backgroundColor: colors.surface2 } : null,
          ]}
        >
          <Icon icon={{ svg: RING_EMPTY_SVG }} size={ringSize} color={ringTrackColor} />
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
              accessibilityLabel="Close context window details"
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
                <ScrollView bounces={false} showsVerticalScrollIndicator={false}>
                  {detailsBody}
                </ScrollView>
              </Pressable>
            </Pressable>
          </RNModal>
        ) : null}
      </View>
    );
  }

  return (
    <View style={[styles.draftSlot, { width: slotSize, height: slotSize }]}>
      <Pressable
        onHoverIn={openNow}
        onHoverOut={scheduleClose}
        onPress={() => setOpen((prev) => !prev)}
        accessibilityRole="button"
        accessibilityLabel={a11yLabel}
        testID="context-window-meter"
        style={[styles.draftTrigger, { width: slotSize, height: slotSize }]}
      >
        <Icon icon={{ svg: RING_EMPTY_SVG }} size={ringSize} color={ringTrackColor} />
      </Pressable>
      {open ? (
        <View
          onPointerEnter={openNow}
          onPointerLeave={scheduleClose}
          testID="context-window-details"
          style={[
            styles.draftPopover,
            {
              bottom: slotSize + 8,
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
  draftSlot: {
    position: "relative",
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  draftTrigger: {
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  draftPopover: {
    position: "absolute",
    right: 0,
    width: 300,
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
  draftDetailsBody: {
    gap: 12,
  },
  draftSummary: {
    gap: 6,
    minWidth: 200,
  },
  draftTitle: {
    fontSize: 14,
  },
  draftPct: {
    fontSize: 14,
    lineHeight: 20,
  },
  draftTokens: {
    fontSize: 12,
    lineHeight: 17,
  },
  draftMetricsList: {
    gap: 6,
  },
  draftMetricRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 8,
  },
  draftMetricLabel: {
    fontSize: 12,
  },
  draftMetricValue: {
    fontSize: 12,
  },
  divider: {
    height: 1,
    width: "100%",
  },
  card: {
    gap: 12,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  sourceName: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "500",
  },
  planBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
  },
  planBadgeText: {
    fontSize: 11,
    fontWeight: "500",
  },
  headerSpacer: {
    flex: 1,
  },
  refreshBtn: {
    width: 22,
    height: 22,
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
  },
  refreshBtnPressed: {
    opacity: 0.6,
  },
  barsGroup: {
    gap: 10,
  },
  windowBlock: {
    gap: 5,
  },
  labelRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  windowLabel: {
    flex: 1,
    fontSize: 13,
    fontWeight: "500",
  },
  windowValue: {
    flexShrink: 0,
    fontSize: 13,
  },
  meterTrack: {
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
    width: "100%",
  },
  meterFill: {
    height: "100%",
    borderRadius: 999,
  },
  metaText: {
    fontSize: 12,
  },
  detailsGroup: {
    gap: 4,
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    gap: 8,
  },
  detailLabel: {
    flexShrink: 1,
    fontSize: 12,
  },
  detailValue: {
    fontSize: 12,
  },
  messageText: {
    fontSize: 12,
    lineHeight: 17,
  },
  footerText: {
    fontSize: 12,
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
    maxWidth: 340,
    maxHeight: "80%",
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },
});
