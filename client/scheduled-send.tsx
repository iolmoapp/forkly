import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Dimensions,
  KeyboardAvoidingView,
  Modal as RNModal,
  PanResponder,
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
  ScheduledSendAccountOption,
  ScheduledSendRecord,
  SelectedAgentConfig,
} from "../shared/contracts";
import {
  SCHEDULE_SLIDER_MAX_MINUTES,
  SCHEDULE_SLIDER_MIN_MINUTES,
  SCHEDULE_SLIDER_TICKS,
  buildSchedulePresets,
  computeTargetMsForDelayMinutes,
  formatLocalDateInput,
  formatLocalTimeInput,
  formatRelativeScheduleCountdown,
  formatScheduleDelayMinutes,
  formatScheduledDateTimeLabel,
  parseLocalDateTimeInputs,
  scheduleMinutesToRatio,
  scheduleRatioToMinutes,
  serializeComposerAttachmentsForSchedule,
  targetMsToDelayMinutes,
} from "../shared/scheduled-send";
import { useLivePluginTheme } from "./context-usage-card";

export interface ScheduleDefaultsSnapshot {
  accountId: string | null;
  accountKind: ScheduledSendAccountKind | null;
  accountLabel: string | null;
  accountEmail: string | null;
  nextQuotaResetAt: string | null;
  availableAccounts?: ScheduledSendAccountOption[];
}

export interface ForklyScheduledSendModalBaseProps {
  visible: boolean;
  onClose: () => void;
  onLoadDefaults?: (input: {
    agentId?: string | null;
    provider: string;
    model?: string | null;
    selectedAccountId?: string | null;
  }) => Promise<ScheduleDefaultsSnapshot>;
  onScheduled: (item: ScheduledSendRecord) => void;
}

export interface ForklyScheduledSendCreateModalProps extends ForklyScheduledSendModalBaseProps {
  editingItem?: null | undefined;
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
  onUpdateSchedule?: undefined;
}

export interface ForklyScheduledSendEditModalProps extends ForklyScheduledSendModalBaseProps {
  editingItem: ScheduledSendRecord;
  onUpdateSchedule: (input: {
    id: string;
    text?: string;
    scheduledForMs?: number;
    selectedAccountId?: string;
  }) => Promise<{ item: ScheduledSendRecord }>;
  onCreateSchedule?: undefined;
}

export type ForklyScheduledSendModalProps =
  | ForklyScheduledSendCreateModalProps
  | ForklyScheduledSendEditModalProps;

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

const SLIDER_THUMB_SIZE = 18;

/** Inline minute-precision delay slider (+1m..+24h, 1-min step everywhere + -1m/+1m & ticks). */
function ScheduleDelaySlider(props: {
  delayMinutes: number;
  onChangeDelay: (minutes: number) => void;
  colors: {
    accent: string;
    border: string;
    foreground: string;
    foregroundMuted: string;
    surface0: string;
    surface1: string;
    surface2: string;
  };
}) {
  const { delayMinutes, onChangeDelay, colors } = props;
  const trackRef = useRef<View | null>(null);
  const trackWidthRef = useRef(260);
  const trackLeftRef = useRef<number | null>(null);
  const startRatioRef = useRef(0);
  const lastEmittedRef = useRef(delayMinutes);
  const onChangeRef = useRef(onChangeDelay);
  onChangeRef.current = onChangeDelay;

  const ratio = scheduleMinutesToRatio(delayMinutes);
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => true,
        onMoveShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponderCapture: () => true,
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: (evt) => {
          const railW = Math.max(1, trackWidthRef.current - SLIDER_THUMB_SIZE);
          const nativeEv = evt.nativeEvent as { locationX?: number; pageX?: number };
          const locX =
            typeof nativeEv.locationX === "number" && Number.isFinite(nativeEv.locationX)
              ? nativeEv.locationX
              : typeof nativeEv.pageX === "number" && trackLeftRef.current !== null
                ? nativeEv.pageX - trackLeftRef.current
                : 0;
          const startRatio = clamp01((locX - SLIDER_THUMB_SIZE / 2) / railW);
          startRatioRef.current = startRatio;
          const mins = scheduleRatioToMinutes(startRatio);
          lastEmittedRef.current = mins;
          onChangeRef.current(mins);
        },
        onPanResponderMove: (_evt, gs) => {
          const railW = Math.max(1, trackWidthRef.current - SLIDER_THUMB_SIZE);
          const nextRatio = clamp01(startRatioRef.current + gs.dx / railW);
          const mins = scheduleRatioToMinutes(nextRatio);
          if (mins !== lastEmittedRef.current) {
            lastEmittedRef.current = mins;
            onChangeRef.current(mins);
          }
        },
        onPanResponderRelease: (_evt, gs) => {
          const railW = Math.max(1, trackWidthRef.current - SLIDER_THUMB_SIZE);
          const finalRatio = clamp01(startRatioRef.current + gs.dx / railW);
          const mins = scheduleRatioToMinutes(finalRatio);
          if (mins !== lastEmittedRef.current) {
            lastEmittedRef.current = mins;
            onChangeRef.current(mins);
          }
        },
      }),
    [],
  );

  const nudge = (delta: number) => {
    const next = Math.max(
      SCHEDULE_SLIDER_MIN_MINUTES,
      Math.min(SCHEDULE_SLIDER_MAX_MINUTES, Math.round(delayMinutes) + delta),
    );
    lastEmittedRef.current = next;
    onChangeDelay(next);
  };

  return (
    <View
      testID="forkly-schedule-delay-slider"
      style={[
        styles.sliderCard,
        {
          backgroundColor: colors.surface0,
          borderColor: colors.border,
        },
      ]}
    >
      <View style={styles.sliderHeaderRow}>
        <Text style={[styles.sliderHeaderLabel, { color: colors.foregroundMuted }]}>
          Delay (minute precision)
        </Text>
        <Text style={[styles.sliderHeaderValue, { color: colors.accent }]}>
          {formatScheduleDelayMinutes(delayMinutes)}
        </Text>
      </View>

      <View style={styles.sliderControlRow}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Decrease delay by 1 minute"
          testID="forkly-schedule-delay-minus"
          onPress={() => nudge(-1)}
          style={({ pressed }) => [
            styles.sliderNudgeBtn,
            {
              backgroundColor: colors.surface2,
              borderColor: colors.border,
              opacity: pressed ? 0.72 : 1,
            },
          ]}
        >
          <Text style={[styles.sliderNudgeText, { color: colors.foreground }]}>−</Text>
        </Pressable>

        <View
          ref={trackRef}
          testID="forkly-schedule-delay-track"
          onLayout={(e) => {
            const w = e.nativeEvent.layout.width;
            if (w > 0) trackWidthRef.current = w;
            trackRef.current?.measureInWindow?.((x, _y, width) => {
              if (Number.isFinite(x)) trackLeftRef.current = x;
              if (Number.isFinite(width) && width > 0) trackWidthRef.current = width;
            });
          }}
          {...panResponder.panHandlers}
          style={styles.sliderTrackHitbox}
        >
          <View
            pointerEvents="none"
            style={[styles.sliderRail, { backgroundColor: colors.surface2 }]}
          >
            <View
              pointerEvents="none"
              style={[
                styles.sliderFill,
                {
                  width: `${ratio * 100}%`,
                  backgroundColor: colors.accent,
                },
              ]}
            />
            <View
              pointerEvents="none"
              style={[
                styles.sliderThumb,
                {
                  left: `${ratio * 100}%`,
                  backgroundColor: colors.accent,
                  borderColor: colors.surface1,
                },
              ]}
            />
          </View>
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Increase delay by 1 minute"
          testID="forkly-schedule-delay-plus"
          onPress={() => nudge(1)}
          style={({ pressed }) => [
            styles.sliderNudgeBtn,
            {
              backgroundColor: colors.surface2,
              borderColor: colors.border,
              opacity: pressed ? 0.72 : 1,
            },
          ]}
        >
          <Text style={[styles.sliderNudgeText, { color: colors.foreground }]}>+</Text>
        </Pressable>
      </View>

      <View style={styles.sliderTicksRow}>
        {SCHEDULE_SLIDER_TICKS.map((tick, idx) => {
          const active = Math.round(delayMinutes) === tick.minutes;
          return (
            <Pressable
              key={tick.minutes}
              accessibilityRole="button"
              accessibilityLabel={`Set delay to ${tick.label}`}
              testID={`forkly-schedule-tick-${tick.minutes}`}
              onPress={() => {
                lastEmittedRef.current = tick.minutes;
                onChangeDelay(tick.minutes);
              }}
              style={({ pressed }) => [
                {
                  flex: idx === 0 || idx === SCHEDULE_SLIDER_TICKS.length - 1 ? 0.5 : 1,
                  alignItems:
                    idx === 0
                      ? "flex-start"
                      : idx === SCHEDULE_SLIDER_TICKS.length - 1
                        ? "flex-end"
                        : "center",
                  opacity: pressed ? 0.7 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.sliderTickText,
                  {
                    color: active ? colors.accent : colors.foregroundMuted,
                    fontWeight: active ? "700" : "500",
                  },
                ]}
              >
                {tick.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function ForklyScheduledSendModal(props: ForklyScheduledSendModalProps) {
  const { visible, onClose, onLoadDefaults, onScheduled } = props;
  const editingItem = props.editingItem ?? null;
  const isEditMode = editingItem !== null;
  const createProps = props.editingItem ? null : props;

  const agentId = editingItem ? editingItem.agentId : createProps!.agentId;
  const createSelectedConfig = createProps?.selectedConfig ?? null;
  const selectedConfig: SelectedAgentConfig = useMemo(
    () =>
      editingItem
        ? {
            provider: editingItem.config.provider,
            model: editingItem.config.model,
            modeId: editingItem.config.modeId,
            thinkingOptionId: editingItem.config.thinkingOptionId,
            options: editingItem.config.providerOptions,
          }
        : createSelectedConfig!,
    [editingItem, createSelectedConfig],
  );
  const selectedAccountId = editingItem
    ? editingItem.config.antigravitlyAccountId
    : createProps!.selectedAccountId;
  const sourceText = editingItem ? editingItem.text : createProps!.text;
  const rawAttachments = editingItem ? [] : createProps!.rawAttachments;

  const theme = useLivePluginTheme();
  const colors = theme.colors;

  const [openedAtMs, setOpenedAtMs] = useState(() => Date.now());
  const [draftText, setDraftText] = useState(() => sourceText);
  const [dateInput, setDateInput] = useState(() =>
    formatLocalDateInput(computeTargetMsForDelayMinutes(Date.now(), 15)),
  );
  const [timeInput, setTimeInput] = useState(() =>
    formatLocalTimeInput(computeTargetMsForDelayMinutes(Date.now(), 15)),
  );
  const [sliderMinutes, setSliderMinutes] = useState<number>(15);
  const [timeEdited, setTimeEdited] = useState(() => !isEditMode);
  const [activePresetId, setActivePresetId] = useState<string | null>(null);
  const [chosenAccountId, setChosenAccountId] = useState<string | null>(() => selectedAccountId);
  const [chosenAccountLabel, setChosenAccountLabel] = useState<string | null>(() =>
    editingItem ? editingItem.config.antigravitlyAccountLabel : null,
  );
  const [accountEdited, setAccountEdited] = useState(false);
  const [availableAccounts, setAvailableAccounts] = useState<ScheduledSendAccountOption[]>([]);
  const [defaults, setDefaults] = useState<ScheduleDefaultsSnapshot | null>(null);
  const [loadingDefaults, setLoadingDefaults] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const provider = selectedConfig.provider?.trim() || "antigravity";
  const editingItemId = editingItem?.id ?? null;
  const onLoadDefaultsRef = useRef(onLoadDefaults);
  onLoadDefaultsRef.current = onLoadDefaults;
  const sourceTextRef = useRef(sourceText);
  sourceTextRef.current = sourceText;
  const editingItemRef = useRef(editingItem);
  editingItemRef.current = editingItem;
  const initialSelectedAccountIdRef = useRef(selectedAccountId);
  initialSelectedAccountIdRef.current = selectedAccountId;

  // Effect 1: Initialize form fields only when the modal opens or switches target record.
  useEffect(() => {
    if (!visible) return;
    const now = Date.now();
    const currentEditing = editingItemRef.current;
    const keepExistingTime =
      currentEditing !== null &&
      currentEditing.scheduledForMs > now + 5_000 &&
      currentEditing.status === "pending";
    const initialTarget = keepExistingTime
      ? currentEditing.scheduledForMs
      : computeTargetMsForDelayMinutes(now, 15);
    setOpenedAtMs(now);
    setNowMs(now);
    setDraftText(sourceTextRef.current);
    setDateInput(formatLocalDateInput(initialTarget));
    setTimeInput(formatLocalTimeInput(initialTarget));
    setSliderMinutes(keepExistingTime ? targetMsToDelayMinutes(initialTarget, now) : 15);
    setTimeEdited(!keepExistingTime);
    setActivePresetId(null);
    setChosenAccountId(initialSelectedAccountIdRef.current);
    setChosenAccountLabel(currentEditing ? currentEditing.config.antigravitlyAccountLabel : null);
    setAccountEdited(false);
    setAvailableAccounts([]);
    setDefaults(null);
    setErrorMsg(null);
    setSubmitting(false);
  }, [visible, isEditMode, editingItemId]);

  const queryAccountId = accountEdited ? chosenAccountId : selectedAccountId;

  // Effect 2: Load available accounts & account-specific quota reset without resetting user edits.
  useEffect(() => {
    if (!visible) return;
    const loadDefaults = onLoadDefaultsRef.current;
    if (!loadDefaults) {
      setDefaults(null);
      setLoadingDefaults(false);
      return;
    }

    let cancelled = false;
    setLoadingDefaults(true);
    void loadDefaults({
      agentId,
      provider,
      model: selectedConfig.model ?? null,
      selectedAccountId: queryAccountId,
    })
      .then((res) => {
        if (cancelled) return;
        setDefaults(res);
        if (Array.isArray(res.availableAccounts)) {
          setAvailableAccounts(res.availableAccounts);
        }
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
  }, [visible, isEditMode, editingItemId, agentId, provider, selectedConfig.model, queryAccountId]);

  useEffect(() => {
    if (!visible) return;
    const timer = setInterval(() => setNowMs(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, [visible]);

  const presets = useMemo(
    () => buildSchedulePresets(openedAtMs, defaults?.nextQuotaResetAt),
    [openedAtMs, defaults?.nextQuotaResetAt],
  );
  const quotaResetPreset = useMemo(
    () => presets.find((p) => p.id === "quota-reset") ?? null,
    [presets],
  );

  const parsedTargetMs = useMemo(
    () => parseLocalDateTimeInputs(dateInput, timeInput),
    [dateInput, timeInput],
  );

  // Preserve exact seconds of an untouched pending schedule so saving a text-only edit never drops sub-minute precision.
  const effectiveTargetMs =
    isEditMode && !timeEdited ? editingItem.scheduledForMs : parsedTargetMs;

  const targetInFuture =
    effectiveTargetMs !== null &&
    (isEditMode && !timeEdited && editingItem.status === "pending"
      ? effectiveTargetMs > nowMs
      : effectiveTargetMs >= nowMs + 5_000);

  const serialized = useMemo(
    () => serializeComposerAttachmentsForSchedule(rawAttachments),
    [rawAttachments],
  );
  const totalAttachments = isEditMode
    ? editingItem.images.length + editingItem.attachments.length
    : serialized.images.length + serialized.attachments.length;
  const effectiveText = isEditMode ? draftText : sourceText;
  const hasPayload = effectiveText.trim().length > 0 || totalAttachments > 0;

  const effectiveAccountId = accountEdited
    ? chosenAccountId
    : (chosenAccountId ?? (!isEditMode ? (defaults?.accountId ?? null) : null));
  const effectiveAccountLabel = accountEdited
    ? chosenAccountLabel
    : isEditMode
      ? editingItem.config.antigravitlyAccountLabel
      : (chosenAccountLabel ?? defaults?.accountLabel ?? null);

  const accountOptions = useMemo<ScheduledSendAccountOption[]>(() => {
    if (availableAccounts.length === 0) return [];
    if (effectiveAccountId && !availableAccounts.some((acc) => acc.id === effectiveAccountId)) {
      return [
        {
          id: effectiveAccountId,
          label: effectiveAccountLabel || effectiveAccountId.slice(0, 8),
          connected: true,
        },
        ...availableAccounts,
      ];
    }
    return availableAccounts;
  }, [availableAccounts, effectiveAccountId, effectiveAccountLabel]);

  const showAccountPicker = accountOptions.length > 1;

  if (!visible) return null;

  const isCompact = Dimensions.get("window").width < 560;

  const applyPreset = (id: string, targetMs: number) => {
    setActivePresetId(id);
    setDateInput(formatLocalDateInput(targetMs));
    setTimeInput(formatLocalTimeInput(targetMs));
    setSliderMinutes(targetMsToDelayMinutes(targetMs, Date.now()));
    setTimeEdited(true);
    setErrorMsg(null);
  };

  const applySliderDelay = (minutes: number) => {
    const now = Date.now();
    const targetMs = computeTargetMsForDelayMinutes(now, minutes);
    setSliderMinutes(minutes);
    setActivePresetId(null);
    setDateInput(formatLocalDateInput(targetMs));
    setTimeInput(formatLocalTimeInput(targetMs));
    setTimeEdited(true);
    setErrorMsg(null);
  };

  const handleSelectAccount = (account: ScheduledSendAccountOption) => {
    setChosenAccountId(account.id);
    setChosenAccountLabel(account.label);
    setAccountEdited(true);
    if (activePresetId === "quota-reset") {
      setActivePresetId(null);
    }
    setErrorMsg(null);
  };

  const handleSubmit = async () => {
    if (submitting) return;
    if (!hasPayload) {
      setErrorMsg(
        isEditMode
          ? "Type a message or keep an attachment before saving."
          : "Type a message or attach a file before scheduling.",
      );
      return;
    }

    const mustValidateTime = !isEditMode || timeEdited || editingItem.status === "failed";
    if (mustValidateTime) {
      if (parsedTargetMs === null) {
        setErrorMsg("Enter a valid date (YYYY-MM-DD) and 24-hour time (HH:MM).");
        return;
      }
      if (parsedTargetMs < Date.now() + 3_000) {
        setErrorMsg("Choose a time in the future.");
        return;
      }
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      if (props.editingItem) {
        const nextAccountId =
          accountEdited &&
          effectiveAccountId &&
          effectiveAccountId !== props.editingItem.config.antigravitlyAccountId
            ? effectiveAccountId
            : undefined;
        const res = await props.onUpdateSchedule({
          id: props.editingItem.id,
          text: draftText,
          ...(mustValidateTime && parsedTargetMs !== null
            ? { scheduledForMs: parsedTargetMs }
            : {}),
          ...(nextAccountId ? { selectedAccountId: nextAccountId } : {}),
        });
        onScheduled(res.item);
        onClose();
      } else {
        const res = await props.onCreateSchedule({
          agentId: props.agentId,
          draftKey: props.draftKey,
          workspaceId: props.workspaceId,
          cwd: props.cwd || "/",
          text: props.text,
          images: serialized.images,
          attachments: serialized.attachments,
          scheduledForMs: parsedTargetMs!,
          selectedConfig: props.selectedConfig,
          selectedAccountId: effectiveAccountId ?? props.selectedAccountId,
        });
        onScheduled(res.item);
        onClose();
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : isEditMode
            ? "Could not update scheduled send."
            : "Could not schedule send.",
      );
    } finally {
      setSubmitting(false);
    }
  };

  const pinnedAccountLabel = effectiveAccountLabel;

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
  if (pinnedAccountLabel && !showAccountPicker) {
    frozenChips.push({
      icon: "Lock",
      label: `${pinnedAccountLabel} (pinned)`,
      pinned: true,
    });
  }

  const isFailedEdit = isEditMode && editingItem.status === "failed";
  const primaryLabel = submitting
    ? isEditMode
      ? "Saving..."
      : "Scheduling..."
    : isEditMode
      ? isFailedEdit
        ? "Reschedule"
        : "Save changes"
      : "Schedule send";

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
          accessibilityLabel={
            isEditMode ? "Close edit scheduled send dialog" : "Close schedule send dialog"
          }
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
                <Icon name={isEditMode ? "Pencil" : "Clock"} size={16} color={colors.accent} />
                <Text style={[styles.title, { color: colors.foreground }]}>
                  {isEditMode ? "Edit scheduled send" : "Schedule send"}
                </Text>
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
              {isFailedEdit && editingItem.error ? (
                <View
                  style={[
                    styles.failedBox,
                    {
                      backgroundColor: colors.surface0,
                      borderColor: colors.statusDanger,
                    },
                  ]}
                >
                  <Icon name="AlertTriangle" size={13} color={colors.statusDanger} />
                  <Text style={[styles.failedBoxText, { color: colors.statusDanger }]}>
                    {`Previous attempt failed: ${editingItem.error}`}
                  </Text>
                </View>
              ) : null}

              {isEditMode ? (
                <View style={styles.section}>
                  <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
                    Message
                  </Text>
                  <TextInput
                    value={draftText}
                    onChangeText={(val) => {
                      setDraftText(val);
                      setErrorMsg(null);
                    }}
                    multiline
                    textAlignVertical="top"
                    placeholder="Type scheduled message..."
                    placeholderTextColor={colors.foregroundMuted}
                    testID="forkly-schedule-text-input"
                    style={[
                      styles.messageInput,
                      {
                        color: colors.foreground,
                        backgroundColor: colors.surface0,
                        borderColor: colors.border,
                      },
                    ]}
                  />
                  {totalAttachments > 0 ? (
                    <Text style={[styles.previewMeta, { color: colors.foregroundMuted }]}>
                      {`${totalAttachments} attachment${totalAttachments === 1 ? "" : "s"} included`}
                    </Text>
                  ) : null}
                </View>
              ) : (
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
                    {summarizeText(effectiveText, totalAttachments)}
                  </Text>
                  {totalAttachments > 0 ? (
                    <Text style={[styles.previewMeta, { color: colors.foregroundMuted }]}>
                      {`${totalAttachments} attachment${totalAttachments === 1 ? "" : "s"} included`}
                    </Text>
                  ) : null}
                </View>
              )}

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
                {pinnedAccountLabel && !showAccountPicker ? (
                  <Text style={[styles.pinNote, { color: colors.foregroundMuted }]}>
                    Pinned account — starring a different account later won&apos;t change this
                    scheduled send.
                  </Text>
                ) : null}
              </View>

              {showAccountPicker ? (
                <View style={styles.section}>
                  <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
                    Pinned account
                  </Text>
                  <View style={styles.presetsRow}>
                    {accountOptions.map((acc) => {
                      const selected =
                        effectiveAccountId !== null
                          ? acc.id === effectiveAccountId
                          : Boolean(
                              pinnedAccountLabel &&
                                acc.label.toLowerCase() === pinnedAccountLabel.toLowerCase(),
                            );
                      return (
                        <Pressable
                          key={acc.id}
                          accessibilityRole="button"
                          accessibilityLabel={`Pin account ${acc.label}`}
                          accessibilityState={{ selected }}
                          testID={`forkly-schedule-account-${acc.id}`}
                          onPress={() => handleSelectAccount(acc)}
                          style={({ pressed }) => [
                            styles.accountPill,
                            {
                              backgroundColor: selected ? colors.accent : colors.surface2,
                              borderColor: selected ? colors.accent : colors.border,
                              opacity: pressed ? 0.78 : acc.connected === false && !selected ? 0.65 : 1,
                            },
                          ]}
                        >
                          <Icon
                            name={selected ? "Lock" : "User"}
                            size={12}
                            color={selected ? colors.accentForeground : colors.foregroundMuted}
                          />
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.presetText,
                              {
                                color: selected ? colors.accentForeground : colors.foreground,
                              },
                            ]}
                          >
                            {acc.connected === false ? `${acc.label} · expired` : acc.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                  <Text style={[styles.pinNote, { color: colors.foregroundMuted }]}>
                    Pinned to this scheduled send — starring a different account later won&apos;t
                    override it, but you can change it manually here.
                  </Text>
                </View>
              ) : null}

              <View style={styles.section}>
                <View style={styles.scheduleHeaderRow}>
                  <Text style={[styles.sectionLabel, { color: colors.foregroundMuted }]}>
                    Schedule time
                  </Text>
                  {quotaResetPreset ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`Schedule ${quotaResetPreset.label}`}
                      testID="forkly-schedule-preset-quota-reset"
                      onPress={() => applyPreset(quotaResetPreset.id, quotaResetPreset.targetMs)}
                      style={({ pressed }) => [
                        styles.presetPill,
                        {
                          backgroundColor:
                            activePresetId === quotaResetPreset.id
                              ? colors.accent
                              : colors.surface2,
                          borderColor: colors.accent,
                          opacity: pressed ? 0.78 : 1,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          styles.presetText,
                          {
                            color:
                              activePresetId === quotaResetPreset.id
                                ? colors.accentForeground
                                : colors.foreground,
                          },
                        ]}
                      >
                        {quotaResetPreset.label}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                <ScheduleDelaySlider
                  delayMinutes={sliderMinutes}
                  onChangeDelay={applySliderDelay}
                  colors={colors}
                />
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
                      setTimeEdited(true);
                      setErrorMsg(null);
                      const nextMs = parseLocalDateTimeInputs(val, timeInput);
                      if (nextMs !== null && nextMs > Date.now()) {
                        setSliderMinutes(targetMsToDelayMinutes(nextMs, Date.now()));
                      }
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
                      setTimeEdited(true);
                      setErrorMsg(null);
                      const nextMs = parseLocalDateTimeInputs(dateInput, val);
                      if (nextMs !== null && nextMs > Date.now()) {
                        setSliderMinutes(targetMsToDelayMinutes(nextMs, Date.now()));
                      }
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

              {effectiveTargetMs !== null && targetInFuture ? (
                <Text style={[styles.countdownLine, { color: colors.statusSuccess }]}>
                  {`Sends ${formatRelativeScheduleCountdown(effectiveTargetMs, nowMs)} · ${formatScheduledDateTimeLabel(effectiveTargetMs)}`}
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
                accessibilityLabel={isEditMode ? "Cancel editing" : "Cancel scheduled send"}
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
                accessibilityLabel={
                  isEditMode ? "Save scheduled send changes" : "Confirm schedule send"
                }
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
                  <Icon
                    name={isEditMode ? "Check" : "Clock"}
                    size={14}
                    color={colors.accentForeground}
                  />
                )}
                <Text style={[styles.primaryBtnText, { color: colors.accentForeground }]}>
                  {primaryLabel}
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
  onUpdate?: (input: {
    id: string;
    text?: string;
    scheduledForMs?: number;
    selectedAccountId?: string;
  }) => Promise<{ item: ScheduledSendRecord }>;
  onLoadDefaults?: (input: {
    agentId?: string | null;
    provider: string;
    model?: string | null;
    selectedAccountId?: string | null;
  }) => Promise<ScheduleDefaultsSnapshot>;
  compact?: boolean;
  showTargetTitle?: boolean;
}) {
  const { items, onCancel, onRunNow, onUpdate, onLoadDefaults, compact, showTargetTitle } = props;
  const theme = useLivePluginTheme();
  const colors = theme.colors;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<ScheduledSendRecord | null>(null);

  const hasPending = items.some((i) => i.status === "pending" || i.status === "running");

  useEffect(() => {
    if (!hasPending) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasPending]);

  if (items.length === 0 && !editingItem) return null;

  return (
    <>
      {items.length > 0 ? (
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
                  <Text
                    numberOfLines={1}
                    style={[styles.bannerPreview, { color: colors.foreground }]}
                  >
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

                <View
                  style={[
                    styles.bannerBottomRow,
                    compact ? styles.bannerBottomRowCompact : null,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.bannerMeta,
                      compact ? styles.bannerMetaCompact : null,
                      { color: colors.foregroundMuted },
                    ]}
                  >
                    {settingsBits.join(" · ")}
                  </Text>

                  <View
                    style={[
                      styles.bannerActions,
                      compact ? styles.bannerActionsCompact : null,
                    ]}
                  >
                    {onUpdate ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="Edit scheduled message"
                        testID="forkly-scheduled-edit-btn"
                        disabled={isBusy}
                        onPress={() => setEditingItem(item)}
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
                          Edit
                        </Text>
                      </Pressable>
                    ) : null}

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
                      accessibilityLabel={
                        isFailed ? "Dismiss failed scheduled send" : "Cancel scheduled send"
                      }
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
      ) : null}

      {editingItem && onUpdate ? (
        <ForklyScheduledSendModal
          visible
          editingItem={editingItem}
          onClose={() => setEditingItem(null)}
          onLoadDefaults={onLoadDefaults}
          onUpdateSchedule={onUpdate}
          onScheduled={() => setEditingItem(null)}
        />
      ) : null}
    </>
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
  failedBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
    borderRadius: 9,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  failedBoxText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 16,
  },
  messageInput: {
    minHeight: 88,
    maxHeight: 180,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 13,
    lineHeight: 18,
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
  accountPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    maxWidth: "100%",
  },
  presetText: {
    fontSize: 12,
    fontWeight: "500",
  },
  scheduleHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    flexWrap: "wrap",
    gap: 6,
  },
  sliderCard: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingTop: 9,
    paddingBottom: 8,
    gap: 7,
  },
  sliderHeaderRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  sliderHeaderLabel: {
    fontSize: 11.5,
    fontWeight: "500",
  },
  sliderHeaderValue: {
    fontSize: 13,
    fontWeight: "700",
  },
  sliderControlRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  sliderNudgeBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  sliderNudgeText: {
    fontSize: 15,
    fontWeight: "700",
  },
  sliderTrackHitbox: {
    flex: 1,
    height: 28,
    paddingHorizontal: SLIDER_THUMB_SIZE / 2,
    justifyContent: "center",
  },
  sliderRail: {
    height: 6,
    borderRadius: 99,
    justifyContent: "center",
  },
  sliderFill: {
    height: 6,
    borderRadius: 99,
  },
  sliderThumb: {
    position: "absolute",
    marginLeft: -(SLIDER_THUMB_SIZE / 2),
    width: SLIDER_THUMB_SIZE,
    height: SLIDER_THUMB_SIZE,
    borderRadius: 999,
    borderWidth: 2,
  },
  sliderTicksRow: {
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: 34,
  },
  sliderTickText: {
    fontSize: 10.5,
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
  bannerBottomRowCompact: {
    flexDirection: "column",
    alignItems: "stretch",
    gap: 6,
  },
  bannerMeta: {
    flex: 1,
    fontSize: 11,
  },
  bannerMetaCompact: {
    flex: 0,
  },
  bannerActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  bannerActionsCompact: {
    justifyContent: "flex-end",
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
