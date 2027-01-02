import { type PluginSurfaceProps, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  Markdown,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ActivityIndicator, Image, Pressable, Text, View } from "react-native";
import {
  DEFAULT_FORKLY_SETTINGS,
  forklySettings,
  type ForklySettingsValues,
} from "../shared/cacheAwareness";
import {
  cancelScheduledSendRpc,
  getListingAssetsRpc,
  getScheduleDefaultsRpc,
  listScheduledSendsRpc,
  runScheduledSendNowRpc,
  updateScheduledSendRpc,
} from "../shared/contracts";
import { setLivePluginTheme } from "./context-usage-card";
import {
  bumpScheduledSendsRevision,
  getScheduledSendsRevision,
  setForklyIconUri,
  setLiveForklySettings,
  subscribeScheduledSends,
} from "./native";
import { ForklyScheduledSendsBanner } from "./scheduled-send";

const ANTHROPIC_TTL_OPTIONS = [
  { label: "5 minutes (default)", value: "5" },
  { label: "1 hour (extended TTL)", value: "60" },
] as const;

const OPENAI_TTL_OPTIONS = [
  { label: "5 minutes", value: "5" },
  { label: "30 minutes (default)", value: "30" },
  { label: "12 hours (extended retention)", value: "720" },
  { label: "24 hours (extended retention)", value: "1440" },
] as const;

const GOOGLE_TTL_OPTIONS = [
  { label: "5 minutes (default implicit)", value: "5" },
  { label: "1 hour (explicit cache)", value: "60" },
] as const;

const GOOGLE_WRITE_PRICING_OPTIONS = [
  { label: "1.00x (implicit caching)", value: "implicit_1x" },
  { label: "1.25x (Gemini 4 write pricing)", value: "write_1_25x" },
] as const;

const PROVIDER_BADGES = [
  { label: "Antigravity", detail: "Fork + Rewind + Context Start + Context & Quota + Turn stats" },
  { label: "Codex", detail: "Fork + Rewind + Context Start + Context & Quota + Turn stats" },
  { label: "Claude Code", detail: "Fork + Rewind + Context Start + Context & Quota + Turn stats" },
  { label: "OpenCode", detail: "Fork + Rewind + Context Start + Context & Quota + Turn stats" },
  { label: "Pi", detail: "Fork + Rewind + Context Start + Context Window + Turn stats" },
] as const;

export function ForklyShowcaseScreen({ theme, layout }: PluginSurfaceProps) {
  const fetchAssets = useRpc(getListingAssetsRpc);
  const fetchScheduleDefaults = useRpc(getScheduleDefaultsRpc);
  const fetchScheduledSends = useRpc(listScheduledSendsRpc);
  const cancelScheduledSend = useRpc(cancelScheduledSendRpc);
  const runScheduledSendNow = useRpc(runScheduledSendNowRpc);
  const updateScheduledSend = useRpc(updateScheduledSendRpc);
  const queryClient = useQueryClient();
  const settings = useSettings(forklySettings);
  const [selectedIdx, setSelectedIdx] = useState(0);
  const scheduledRev = useSyncExternalStore(
    subscribeScheduledSends,
    getScheduledSendsRevision,
    getScheduledSendsRevision,
  );

  useEffect(() => {
    setLivePluginTheme(theme);
  }, [theme]);

  const currentSettings: ForklySettingsValues =
    settings.status === "ready" ? settings.values : DEFAULT_FORKLY_SETTINGS;

  useEffect(() => {
    if (settings.status === "ready") {
      setLiveForklySettings(settings.values);
    }
  }, [settings]);

  const updateSettings = useCallback(
    (patch: Partial<ForklySettingsValues>) => {
      if (settings.status !== "ready") return;
      const next = { ...settings.values, ...patch };
      setLiveForklySettings(next);
      void settings.save(next, settings.revision);
    },
    [settings],
  );

  const scheduledQuery = useQuery({
    queryKey: ["forkly", "scheduled-sends", scheduledRev],
    queryFn: () => fetchScheduledSends({}),
    staleTime: 5_000,
    refetchInterval: 10_000,
  });

  const handleCancelScheduled = useCallback(
    async (id: string) => {
      await cancelScheduledSend({ id }).catch(() => undefined);
      bumpScheduledSendsRevision();
      void queryClient.invalidateQueries({ queryKey: ["forkly", "scheduled-sends"] });
    },
    [cancelScheduledSend, queryClient],
  );

  const handleRunScheduledNow = useCallback(
    async (id: string) => {
      await runScheduledSendNow({ id }).catch(() => undefined);
      bumpScheduledSendsRevision();
      void queryClient.invalidateQueries({ queryKey: ["forkly", "scheduled-sends"] });
    },
    [runScheduledSendNow, queryClient],
  );

  const handleUpdateScheduled = useCallback(
    async (input: {
      id: string;
      text?: string;
      scheduledForMs?: number;
      selectedAccountId?: string;
    }) => {
      const res = await updateScheduledSend(input);
      bumpScheduledSendsRevision();
      void queryClient.invalidateQueries({ queryKey: ["forkly", "scheduled-sends"] });
      return res;
    },
    [updateScheduledSend, queryClient],
  );

  const query = useQuery({
    queryKey: ["forkly", "listing-assets"],
    queryFn: () => fetchAssets({}),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (query.data?.iconUri) {
      setForklyIconUri(query.data.iconUri);
    }
  }, [query.data?.iconUri]);

  const colors = theme.colors;
  const styles = useMemo(
    () => ({
      container: {
        gap: 16,
      },
      mediaCard: {
        borderRadius: 14,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        overflow: "hidden" as const,
      },
      imageWrap: {
        width: "100%" as const,
        aspectRatio: 16 / 9,
        backgroundColor: colors.surface0,
      },
      image: {
        width: "100%" as const,
        height: "100%" as const,
      },
      mediaFooter: {
        padding: layout.compact ? 12 : 14,
        gap: 10,
        borderTopWidth: 1,
        borderTopColor: colors.border,
      },
      tabsRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        gap: 8,
        flexWrap: "wrap" as const,
      },
      pills: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        flexWrap: "wrap" as const,
      },
      pill: {
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      pillActive: {
        borderColor: colors.accent,
        backgroundColor: colors.accent,
      },
      pillText: {
        fontSize: 12,
        fontWeight: "600" as const,
        color: colors.foregroundMuted,
      },
      pillTextActive: {
        color: colors.accentForeground,
      },
      navBtns: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      navBtn: {
        width: 28,
        height: 28,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
      caption: {
        fontSize: 12.5,
        lineHeight: 18,
        color: colors.foregroundMuted,
      },
      badgesGrid: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      providerChip: {
        flexGrow: 1,
        minWidth: layout.compact ? 140 : 160,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface1,
        gap: 2,
      },
      providerName: {
        fontSize: 13,
        fontWeight: "600" as const,
        color: colors.foreground,
      },
      providerDetail: {
        fontSize: 11.5,
        color: colors.foregroundMuted,
      },
      overviewPad: {
        padding: layout.compact ? 14 : 18,
      },
      loadingBox: {
        paddingVertical: 28,
        alignItems: "center" as const,
        justifyContent: "center" as const,
      },
    }),
    [colors, layout.compact],
  );

  const data = query.data;
  const media = data?.media ?? [];
  const safeIndex = media.length > 0 ? selectedIdx % media.length : 0;
  const activeSlide = media[safeIndex];

  const stepSlide = (delta: number) => {
    if (media.length === 0) return;
    setSelectedIdx((prev) => (prev + delta + media.length) % media.length);
  };

  return (
    <View style={styles.container}>
      <SettingsSection title="Scheduled send">
        <SettingsCard>
          <SettingsSwitch
            label="Hold Send or Cmd/Ctrl+Enter to schedule"
            hint="Long-hold the Send button (desktop & mobile) or press Cmd/Ctrl+Enter to schedule sending with the exact frozen harness, model, thinking level, access mode, and pinned Antigravitly account. Starring another account later will not change scheduled sends."
            value={currentSettings.scheduledSendEnabled}
            disabled={settings.status !== "ready" || settings.saving}
            onValueChange={(value) => updateSettings({ scheduledSendEnabled: value })}
          />
        </SettingsCard>
        <ForklyScheduledSendsBanner
          items={scheduledQuery.data?.items ?? []}
          onCancel={handleCancelScheduled}
          onRunNow={handleRunScheduledNow}
          onUpdate={handleUpdateScheduled}
          onLoadDefaults={fetchScheduleDefaults}
          compact={layout.compact}
          showTargetTitle
        />
      </SettingsSection>

      <SettingsSection title="Warm-cache optimization">
        <SettingsCard>
          <SettingsSwitch
            label="Enable warm-cache awareness"
            hint="Shows live break-even ROI and countdown hints for Context Start cuts only while a provider prompt cache is still warm. Zero warnings when cold or local."
            value={currentSettings.warmCacheAwarenessEnabled}
            disabled={settings.status !== "ready" || settings.saving}
            onValueChange={(value) => updateSettings({ warmCacheAwarenessEnabled: value })}
          />
          {currentSettings.warmCacheAwarenessEnabled ? (
            <>
              <SettingsSelect
                label="Anthropic cache TTL"
                hint="Applies to Claude Code and Pi/OpenCode sessions using Anthropic models."
                value={String(currentSettings.anthropicTtlMinutes)}
                options={ANTHROPIC_TTL_OPTIONS}
                disabled={settings.status !== "ready" || settings.saving}
                onValueChange={(val) => {
                  const minutes = Number.parseInt(val, 10);
                  if (Number.isFinite(minutes) && minutes > 0) {
                    updateSettings({ anthropicTtlMinutes: minutes });
                  }
                }}
              />
              <SettingsSelect
                label="OpenAI cache TTL"
                hint="Applies to Codex and Pi/OpenCode sessions using OpenAI models."
                value={String(currentSettings.openaiTtlMinutes)}
                options={OPENAI_TTL_OPTIONS}
                disabled={settings.status !== "ready" || settings.saving}
                onValueChange={(val) => {
                  const minutes = Number.parseInt(val, 10);
                  if (Number.isFinite(minutes) && minutes > 0) {
                    updateSettings({ openaiTtlMinutes: minutes });
                  }
                }}
              />
              <SettingsSelect
                label="Google cache TTL"
                hint="Applies to Antigravity and Pi/OpenCode sessions using Gemini models."
                value={String(currentSettings.googleTtlMinutes)}
                options={GOOGLE_TTL_OPTIONS}
                disabled={settings.status !== "ready" || settings.saving}
                onValueChange={(val) => {
                  const minutes = Number.parseInt(val, 10);
                  if (Number.isFinite(minutes) && minutes > 0) {
                    updateSettings({ googleTtlMinutes: minutes });
                  }
                }}
              />
              <SettingsSelect
                label="Google cache write multiplier"
                hint="1.00x for implicit caching, or 1.25x for explicit / post-Jan-2027 Gemini 4 write pricing."
                value={currentSettings.googleWritePricingMode}
                options={GOOGLE_WRITE_PRICING_OPTIONS}
                disabled={settings.status !== "ready" || settings.saving}
                onValueChange={(val) => {
                  if (val === "implicit_1x" || val === "write_1_25x") {
                    updateSettings({ googleWritePricingMode: val });
                  }
                }}
              />
            </>
          ) : null}
        </SettingsCard>
      </SettingsSection>

      {activeSlide ? (
        <SettingsSection title="Preview">
          <View style={styles.mediaCard}>
            <View style={styles.imageWrap}>
              <Image
                source={{ uri: activeSlide.uri }}
                resizeMode="contain"
                style={styles.image}
                accessibilityLabel={activeSlide.title}
              />
            </View>
            <View style={styles.mediaFooter}>
              <View style={styles.tabsRow}>
                <View style={styles.pills}>
                  {media.map((slide, idx) => {
                    const active = idx === safeIndex;
                    return (
                      <Pressable
                        key={slide.id}
                        accessibilityRole="button"
                        accessibilityLabel={`Show ${slide.title}`}
                        onPress={() => setSelectedIdx(idx)}
                        style={({ pressed }) => [
                          styles.pill,
                          active ? styles.pillActive : null,
                          { opacity: pressed ? 0.8 : 1 },
                        ]}
                      >
                        <Text
                          style={[
                            styles.pillText,
                            active ? styles.pillTextActive : null,
                          ]}
                        >
                          {slide.title}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
                {media.length > 1 ? (
                  <View style={styles.navBtns}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Previous preview image"
                      onPress={() => stepSlide(-1)}
                      style={({ pressed }) => [styles.navBtn, { opacity: pressed ? 0.7 : 1 }]}
                    >
                      <Icon name="ChevronLeft" size={14} color={colors.foreground} />
                    </Pressable>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="Next preview image"
                      onPress={() => stepSlide(1)}
                      style={({ pressed }) => [styles.navBtn, { opacity: pressed ? 0.7 : 1 }]}
                    >
                      <Icon name="ChevronRight" size={14} color={colors.foreground} />
                    </Pressable>
                  </View>
                ) : null}
              </View>
              <Text style={styles.caption}>{activeSlide.caption}</Text>
            </View>
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection title="Supported providers">
        <View style={styles.badgesGrid}>
          {PROVIDER_BADGES.map((item) => (
            <View key={item.label} style={styles.providerChip}>
              <Text style={styles.providerName}>{item.label}</Text>
              <Text style={styles.providerDetail}>{item.detail}</Text>
            </View>
          ))}
        </View>
      </SettingsSection>

      {data?.overview ? (
        <SettingsSection title="Overview">
          <SettingsCard>
            <View style={styles.overviewPad}>
              <Markdown>{data.overview}</Markdown>
            </View>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </View>
  );
}
