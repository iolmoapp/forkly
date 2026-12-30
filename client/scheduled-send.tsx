import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Dimensions,
  KeyboardAvoidingView,
  Modal as RNModal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type {
  ScheduledSendAccountKind,
  ScheduledSendRecord,
  SelectedAgentConfig,
} from "../shared/contracts";
import {
  buildSchedulePresets,
  formatLocalDateInput,
  formatLocalTimeInput,
  formatRelativeScheduleCountdown,
  formatScheduledDateTimeLabel,
  parseLocalDateTimeInputs,
  serializeComposerAttachmentsForSchedule,
} from "../shared/scheduled-send";
import { useLivePluginTheme } from "./context-usage-card";

export interface ScheduleDefaultsSnapshot {
  accountId: string | null;
  accountKind: ScheduledSendAccountKind | null;
  accountLabel: string | null;
  accountEmail: string | null;
  nextQuotaResetAt: string | null;
}

export interface ForklyScheduledSendModalProps {
  visible: boolean;
  onClose: () => void;
  agentId: string | null;
  draftKey: string | null;
  workspaceId: string | null;
  cwd: string;
  text: string;
  rawAttachments: readonly unknown[];
  selectedConfig: SelectedAgentConfig;
  selectedAccountId: string | null;
  onLoadDefaults: (input: {
    agentId?: string | null;
    provider: string;
    model?: string | null;
    selectedAccountId?: string | null;
  }) => Promise<ScheduleDefaultsSnapshot>;
  onCreateSchedule: (input: {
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
  onScheduled: (item: ScheduledSendRecord) => void;
}

function formatProviderLabel(provider: string | null | undefined): string {
  switch ((provider ?? "").trim().toLowerCase()) {
    case "antigravity":
      return "Antigravity";
    case "antigravitly":
      return "Gemini";
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "opencode":
      return "OpenCode";
    case "pi":
      return "Pi";
    default:
      return provider?.trim() || "Agent";
  }
}

function summarizeText(text: string, attachmentCount: number): string {
  const cleaned = text.trim().replace(/\s+/g, " ");
  if (cleaned) {
    return cleaned.length > 160 ? `${cleaned.slice(0, 159)}…` : cleaned;
  }
  if (attachmentCount > 0) {
    return `[${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}]`;
  }
  return "(empty message)";
}

export function ForklyScheduledSendModal(props: ForklyScheduledSendModalProps) {
  const {
    visible,
    onClose,
    agentId,
    draftKey,
    workspaceId,
    cwd,
    text,
    rawAttachments,
    selectedConfig,
    selectedAccountId,
    onLoadDefaults,
    onCreateSchedule,
    onScheduled,
  } = props;

  const theme = useLivePluginTheme();
  const colors = theme.colors;

  const [openedAtMs, setOpenedAtMs] = useState(() => Date.now());
  const [dateInput, setDateInput] = useState(() => formatLocalDateInput(Date.now() + 15 * 60_000));
  const [timeInput, setTimeInput] = useState(() => formatLocalTimeInput(Date.now() + 15 * 60_000));
  const [activePresetId, setActivePresetId] = useState<string | null>("+15m");
  const [defaults, setDefaults] = useState<ScheduleDefaultsSnapshot | null>(null);
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const provider = selectedConfig.provider?.trim() || "antigravity";

  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    const initialTarget = now + 15 * 60_000;
    setOpenedAtMs(now);
    setNowMs(now);
    setDateInput(formatLocalDateInput(initialTarget));
    setTimeInput(formatLocalTimeInput(initialTarget));
    setActivePresetId("+15m");
    setErrorMsg(null);
    setSubmitting(false);

    let cancelled = false;
    setLoadingDefaults(true);
    void onLoadDefaults({
      agentId,
      provider,
      model: selectedConfig.model ?? null,
      selectedAccountId,
    })
      .then((res) => {
        if (cancelled) return;
        setDefaults(res);
      })
      .catch(() => {
        if (!cancelled) setDefaults(null);
      })
      .finally(() => {
        if (!cancelled) setLoadingDefaults(false);
      });

    return () => {
      cancelled = true;
    };
  }, [visible, agentId, provider, selectedConfig.model, selectedAccountId, onLoadDefaults]);

  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [visible]);

  const presets = useMemo(
    () => buildSchedulePresets(openedAtMs, defaults?.nextQuotaResetAt),
    [openedAtMs, defaults?.nextQuotaResetAt],
  );

  const parsedTargetMs = useMemo(
    () => parseLocalDateTimeInputs(dateInput, timeInput),
    [dateInput, timeInput],
  );

  const targetInFuture = parsedTargetMs !== null && parsedTargetMs >= nowMs + 5_000;
  const serialized = useMemo(
    () => serializeComposerAttachmentsForSchedule(rawAttachments),
    [rawAttachments],
  );
  const totalAttachments = serialized.images.length + serialized.attachments.length;
  const hasPayload = text.trim().length > 0 || totalAttachments > 0;

  if (!visible) return null;

  const isCompact = Dimensions.get("window").width < 560;

  const applyPreset = (id: string, targetMs: number) => {
    setActivePresetId(id);
    setDateInput(formatLocalDateInput(targetMs));
    setTimeInput(formatLocalTimeInput(targetMs));
    setErrorMsg(null);
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (!hasPayload) {
      setErrorMsg("Type a message or attach a file before scheduling.");
      return;
    }
    if (parsedTargetMs === null) {
      setErrorMsg("Enter a valid date (YYYY-MM-DD) and 24-hour time (HH:MM).");
      return;
    }
    if (parsedTargetMs < Date.now() + 3_000) {
      setErrorMsg("Choose a time in the future.");
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onCreateSchedule({
        agentId,
        draftKey,
        workspaceId,
        cwd: cwd || "/",
        text,
        images: serialized.images,
        attachments: serialized.attachments,
        scheduledForMs: parsedTargetMs,
        selectedConfig,
        selectedAccountId: defaults?.accountId ?? selectedAccountId,
      });
      onScheduled(res.item);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Could not schedule send.");
    } finally {
      setSubmitting(false);
    }
  };

  const frozenChips: Array<{ icon: string; label: string; pinned?: boolean }> = [
    {
      icon: "Cpu",
      label: selectedConfig.model
        ? `${formatProviderLabel(provider)} · ${selectedConfig.model}`
        : formatProviderLabel(provider),
    },
  ];
  if (selectedConfig.thinkingOptionId) {
    frozenChips.push({ icon: "Sparkles", label: `Thinking: ${selectedConfig.thinkingOptionId}` });
  }
  if (selectedConfig.modeId) {
    frozenChips.push({ icon: "Shield", label: `Access: ${selectedConfig.modeId}` });
  }
  if (defaults?.accountLabel) {
    frozenChips.push({
      icon: "Lock",
      label: `${defaults.accountLabel} (pinned)`,
      pinned: true,
    });
  }

  return (
    <RNModal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.backdropWrap}
      >
        <Pressable
          accessibilityLabel="Close schedule send dialog"
          onPress={onClose}
          style={styles.backdrop}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            testID="forkly-schedule-send-modal"
            style={[
              styles.card,
              {
                width: isCompact ? "94%" : 460,
                maxWidth: 480,
                backgroundColor: colors.surface1,
                borderColor: colors.border,
              },
            ]}
          >
            <View style={[styles.header, { borderBottomColor: colors.border }]}>
              <View style={styles.headerLeft}>
                <Icon name="Clock" size={16} color={colors.accent} />
                <Text style={[styles.title, { color: colors.foreground }]}>Schedule send</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                hitSlop={8}
                onPress={onClose}
                style={({ pressed }) => [styles.closeBtn, { opacity: pressed ? 0.6 : 1 }]}
              >
                <Icon name="X" size={16} color={colors.foregroundMuted} />
              </Pressable>
            </View>

            <ScrollView
              style={styles.bodyScroll}
              contentContainerStyle={styles.body}
              keyboardShouldPersistTaps="handled"
              showsVerticalScrollIndicator={false}
            >
              <View
                style={[
                  styles.previewBox,
                  {
                    backgroundColor: colors.surface0,
                    borderColor: colors.border,
                  },
                ]}
              >
                <Text numberOfLines={3} style={[styles.previewText, { color: colors.foreground }]}>
                  {summarizeText(text, totalAttachments)}
                </Text>
                {totalAttachments > 0 ? (
                  <Text style={[styles.previewMeta, { color: colors.foregroundMuted }]}>
                    {`${totalAttachments} attachment${totalAttachments === 1 ? "" : "s"} included`}
                  </Text>
                ) : null}
              </View>

              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
                  Frozen settings
                </Text>
                <View style={styles.chipsRow}>
                  {frozenChips.map((chip, idx) => (
                    <View
                      key={`${chip.label}-${idx}`}
                      style={[
                        styles.chip,
                        {
                          backgroundColor: colors.surface2,
                          borderColor: chip.pinned ? colors.accent : colors.border,
                        },
                      ]}
                    >
                      <Icon
                        name={chip.icon}
                        size={12}
                        color={chip.pinned ? colors.accent : colors.foregroundMuted}
                      />
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.chipText,
                          { color: chip.pinned ? colors.foreground : colors.foregroundMuted },
                        ]}
                      >
                        {chip.label}
                      </Text>
                    </View>
                  ))}
                  {loadingDefaults ? (
                    <ActivityIndicator size="small" color={colors.foregroundMuted} />
                  ) : null}
                </View>
                {defaults?.accountLabel ? (
                  <Text style={[styles.pinNote, { color: colors.foregroundMuted }]}>
                    Pinned account — starring a different account later won&apos;t change this
                    scheduled send.
                  </Text>
                ) : null}
              </View>

              <View style={styles.section}>
                <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
                  Quick time
                </Text>
                <View style={styles.presetsRow}>
                  {presets.map((preset) => {
                    const selected = activePresetId === preset.id;
                    return (
                      <Pressable
                        key={preset.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Schedule ${preset.label}`}
                        testID={`forkly-schedule-preset-${preset.id}`}
                        onPress={() => applyPreset(preset.id, preset.targetMs)}
                        style={({ pressed }) => [
                          styles.presetPill,
                          {
                            backgroundColor: selected ? colors.accent : colors.surface2,
                            borderColor: selected
                              ? colors.accent
                              : preset.highlight
                                ? colors.accent
                                : colors.border,
                            opacity: pressed ? 0.78 : 1,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.presetText,
                            {
                              color: selected ? colors.accentForeground : colors.foreground,
                            },
                          ]}
                        >
                          {preset.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.dateTimeRow}>
                <View style={styles.inputCol}>
                  <Text style={[styles.inputLabel, { color: colors.foregroundMuted }]}>
                    Date (YYYY-MM-DD)
                  </Text>
                  <TextInput
                    value={dateInput}
                    onChangeText={(val) => {
                      setDateInput(val);
                      setActivePresetId(null);
                      setErrorMsg(null);
                    }}
                    placeholder="2026-12-30"
                    placeholderTextColor={colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="forkly-schedule-date-input"
                    style={[
                      styles.textInput,
                      {
                        color: colors.foreground,
                        backgroundColor: colors.surface0,
                        borderColor: colors.border,
                      },
                    ]}
                  />
                </View>
                <View style={styles.inputCol}>
                  <Text style={[styles.inputLabel, { color: colors.foregroundMuted }]}>
                    Time (HH:MM)
                  </Text>
                  <TextInput
                    value={timeInput}
                    onChangeText={(val) => {
                      setTimeInput(val);
                      setActivePresetId(null);
                      setErrorMsg(null);
                    }}
                    placeholder="21:30"
                    placeholderTextColor={colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    testID="forkly-schedule-time-input"
                    style={[
                      styles.textInput,
                      {
                        color: colors.foreground,
                        backgroundColor: colors.surface0,
                        borderColor: colors.border,
                      },
                    ]}
                  />
                </View>
              </View>

              {parsedTargetMs !== null && targetInFuture ? (
                <Text style={[styles.countdownLine, { color: colors.statusSuccess }]}>
                  {`Sends ${formatRelativeScheduleCountdown(parsedTargetMs, nowMs)} · ${formatScheduledDateTimeLabel(parsedTargetMs)}`}
                </Text>
              ) : (
                <Text style={[styles.countdownLine, { color: colors.statusWarning }]}>
                  Pick a valid date and time in the future.
                </Text>
              )}

              {errorMsg ? (
                <Text style={[styles.errorLine, { color: colors.statusDanger }]}>{errorMsg}</Text>
              ) : null}
            </ScrollView>

            <View style={[styles.footer, { borderTopColor: colors.border }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Cancel scheduled send"
                onPress={onClose}
                style={({ pressed }) => [
                  styles.secondaryBtn,
                  {
                    borderColor: colors.border,
                    backgroundColor: colors.surface2,
                    opacity: pressed ? 0.75 : 1,
                  },
                ]}
              >
                <Text style={[styles.secondaryBtnText, { color: colors.foreground }]}>Cancel</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Confirm schedule send"
                testID="forkly-schedule-confirm-btn"
                disabled={submitting || !hasPayload || !targetInFuture}
                onPress={() => void handleSubmit()}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  {
                    backgroundColor: colors.accent,
                    opacity:
                      submitting || !hasPayload || !targetInFuture ? 0.45 : pressed ? 0.8 : 1,
                  },
                ]}
              >
                {submitting ? (
                  <ActivityIndicator size="small" color={colors.accentForeground} />
                ) : (
                  <Icon name="Clock" size={14} color={colors.accentForeground} />
                )}
                <Text style={[styles.primaryBtnText, { color: colors.accentForeground }]}>
                  {submitting ? "Scheduling..." : "Schedule send"}
                </Text>
              </Pressable>
            </View>
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </RNModal>
  );
}

export function ForklyScheduledSendsBanner(props: {
  items: readonly ScheduledSendRecord[];
  onCancel: (id: string) => Promise<void>;
  onRunNow: (id: string) => Promise<void>;
  compact?: boolean;
  showTargetTitle?: boolean;
}) {
  const { items, onCancel, onRunNow, compact, showTargetTitle } = props;
  const theme = useLivePluginTheme();
  const colors = theme.colors;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);

  const hasPending = items.some((i) => i.status === "pending" || i.status === "running");

  useEffect(() => {
    if (!hasPending) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasPending]);

  if (items.length === 0) return null;

  return (
    <View testID="forkly-scheduled-sends-banner" style={styles.bannerList}>
      {items.map((item) => {
        const isBusy = busyId === item.id || item.status === "running";
        const isFailed = item.status === "failed";
        const settingsBits: string[] = [formatProviderLabel(item.config.provider)];
        if (item.config.model) settingsBits.push(item.config.model);
        if (item.config.thinkingOptionId) settingsBits.push(item.config.thinkingOptionId);
        if (item.config.modeId) settingsBits.push(item.config.modeId);
        if (item.config.antigravitlyAccountLabel) {
          settingsBits.push(`${item.config.antigravitlyAccountLabel} (pinned)`);
        }

        const timeLabel =
          item.status === "running"
            ? "Sending now..."
            : isFailed
              ? `Failed: ${item.error ?? "unknown error"}`
              : `${formatRelativeScheduleCountdown(item.scheduledForMs, nowMs)} · ${formatLocalTimeInput(item.scheduledForMs)}`;

        return (
          <View
            key={item.id}
            style={[
              styles.bannerCard,
              {
                paddingHorizontal: compact ? 10 : 12,
                paddingVertical: compact ? 7 : 8,
                backgroundColor: colors.surface1,
                borderColor: isFailed ? colors.statusDanger : colors.border,
              },
            ]}
          >
            <View style={styles.bannerTopRow}>
              <Icon
                name={isFailed ? "AlertTriangle" : "Clock"}
                size={13}
                color={isFailed ? colors.statusDanger : colors.accent}
              />
              <Text numberOfLines={1} style={[styles.bannerPreview, { color: colors.foreground }]}>
                {showTargetTitle && item.agentTitle ? `${item.agentTitle}: ` : ""}
                {summarizeText(item.text, item.images.length + item.attachments.length)}
              </Text>
              <Text
                style={[
                  styles.bannerCountdown,
                  { color: isFailed ? colors.statusDanger : colors.accent },
                ]}
              >
                {timeLabel}
              </Text>
            </View>

            <View style={styles.bannerBottomRow}>
              <Text
                numberOfLines={1}
                style={[styles.bannerMeta, { color: colors.foregroundMuted }]}
              >
                {settingsBits.join(" · ")}
              </Text>

              <View style={styles.bannerActions}>
                {!isFailed ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Send scheduled message now"
                    disabled={isBusy}
                    onPress={() => {
                      setBusyId(item.id);
                      void onRunNow(item.id).finally(() => setBusyId(null));
                    }}
                    style={({ pressed }) => [
                      styles.bannerActionBtn,
                      {
                        borderColor: colors.border,
                        backgroundColor: colors.surface2,
                        opacity: isBusy ? 0.45 : pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <Text style={[styles.bannerActionText, { color: colors.foreground }]}>
                      Send now
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isFailed ? "Dismiss failed scheduled send" : "Cancel scheduled send"}
                  disabled={isBusy}
                  onPress={() => {
                    setBusyId(item.id);
                    void onCancel(item.id).finally(() => setBusyId(null));
                  }}
                  style={({ pressed }) => [
                    styles.bannerActionBtn,
                    {
                      borderColor: colors.border,
                      backgroundColor: colors.surface2,
                      opacity: isBusy ? 0.45 : pressed ? 0.7 : 1,
                    },
                  ]}
                >
                  <Text style={[styles.bannerActionText, { color: colors.foregroundMuted }]}>
                    {isFailed ? "Dismiss" : "Cancel"}
                  </Text>
                </Pressable>
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  backdropWrap: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0, 0, 0, 0.56)",
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  card: {
    borderRadius: 14,
    borderWidth: 1,
    maxHeight: "88%",
    overflow: "hidden",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: "600",
  },
  closeBtn: {
    padding: 4,
    borderRadius: 6,
  },
  bodyScroll: {
    flexGrow: 0,
  },
  body: {
    padding: 14,
    gap: 12,
  },
  previewBox: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 9,
    gap: 4,
  },
  previewText: {
    fontSize: 13,
    lineHeight: 18,
  },
  previewMeta: {
    fontSize: 11.5,
  },
  section: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: "100%",
  },
  chipText: {
    fontSize: 11.5,
    fontWeight: "500",
    flexShrink: 1,
  },
  pinNote: {
    fontSize: 11,
    lineHeight: 15,
  },
  presetsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  presetPill: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  presetText: {
    fontSize: 12,
    fontWeight: "500",
  },
  dateTimeRow: {
    flexDirection: "row",
    gap: 10,
  },
  inputCol: {
    flex: 1,
    gap: 4,
  },
  inputLabel: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  textInput: {
    height: 36,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    fontSize: 13,
  },
  countdownLine: {
    fontSize: 12,
    fontWeight: "500",
  },
  errorLine: {
    fontSize: 12,
    fontWeight: "500",
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderTopWidth: 1,
  },
  secondaryBtn: {
    height: 34,
    paddingHorizontal: 13,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: "500",
  },
  primaryBtn: {
    height: 34,
    paddingHorizontal: 14,
    borderRadius: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },
  primaryBtnText: {
    fontSize: 13,
    fontWeight: "600",
  },
  bannerList: {
    marginTop: 6,
    marginBottom: 4,
    gap: 6,
  },
  bannerCard: {
    borderRadius: 10,
    borderWidth: 1,
    gap: 5,
  },
  bannerTopRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  bannerPreview: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: "500",
  },
  bannerCountdown: {
    fontSize: 11.5,
    fontWeight: "600",
  },
  bannerBottomRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bannerMeta: {
    flex: 1,
    fontSize: 11,
  },
  bannerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bannerActionBtn: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: 1,
  },
  bannerActionText: {
    fontSize: 11,
    fontWeight: "500",
  },
});
