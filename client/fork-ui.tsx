import {
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useRpc,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  forkAtTurnRpc,
  isSupportedProvider,
  listTurnsRpc,
} from "../shared/contracts";
import { getLiveSelectedConfig, restoreAgentComposerState } from "./native";
import { ForklyWarmCacheTailTag } from "./warm-cache-banner";

export function openForkedAgent(
  client: PluginClientContext,
  workspaceId: string | null | undefined,
  newAgentId: string,
) {
  if (workspaceId) {
    try {
      client.workspaceLayout(workspaceId).open({
        panelId: "paseo/agent",
        params: { agentId: newAgentId },
      });
    } catch {
      // Fallback: tab will still be selectable in the workspace list.
    }
  }
  setTimeout(() => {
    const composer = client.composers({ agentId: newAgentId })[0];
    if (composer) {
      void composer.focus().catch(() => undefined);
    }
  }, 150);
}

function createTurnPickerPopover(client: PluginClientContext) {
  return function TurnPickerPopover({
    workspaceId,
    agentId,
    theme,
    layout,
    close,
  }: PluginComposerPillPopoverProps) {
    const fetchTurns = useRpc(listTurnsRpc);
    const runFork = useRpc(forkAtTurnRpc);
    const toast = useToast();
    const [pendingTurn, setPendingTurn] = useState<number | "latest" | null>(null);

    const turnsQuery = useQuery({
      queryKey: ["forkly", "turns", agentId],
      queryFn: () => fetchTurns({ agentId }),
      staleTime: 0,
    });

    const forkMutation = useMutation({
      mutationFn: async (cutoffTurn?: number) => {
        setPendingTurn(cutoffTurn ?? "latest");
        const selectedConfig = getLiveSelectedConfig(agentId);
        return runFork({
          agentId,
          ...(cutoffTurn !== undefined ? { cutoffTurn } : {}),
          ...(selectedConfig ? { selectedConfig } : {}),
        });
      },
      onSuccess: (res) => {
        setPendingTurn(null);
        close();
        openForkedAgent(client, res.workspaceId ?? workspaceId, res.agentId);
        if (res.stagedProviderSwitch) {
          restoreAgentComposerState(
            client,
            res.agentId,
            { providerSwitch: res.stagedProviderSwitch },
            new Set(),
          );
        }
        toast.show(
          res.keptTurns < res.totalTurns
            ? `Forked chat up to message #${res.keptTurns} of ${res.totalTurns}`
            : `Forked chat (${res.totalTurns} message${res.totalTurns === 1 ? "" : "s"})`,
          { variant: "success" },
        );
      },
      onError: (err) => {
        setPendingTurn(null);
        toast.error(err instanceof Error ? err.message : "Failed to fork chat");
      },
    });

    const colors = theme.colors;
    const styles = useMemo(
      () => ({
        root: {
          flex: 1,
          minHeight: 0,
          padding: layout.compact ? 12 : 14,
          backgroundColor: colors.surface0,
          gap: 10,
        },
        title: {
          color: colors.foreground,
          fontSize: 14,
          fontWeight: "600" as const,
        },
        subtitle: {
          color: colors.foregroundMuted,
          fontSize: 12,
        },
        primaryBtn: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          justifyContent: "center" as const,
          gap: 6,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: colors.accent,
        },
        primaryBtnText: {
          color: colors.accentForeground,
          fontSize: 13,
          fontWeight: "600" as const,
        },
        scroll: {
          flex: 1,
        },
        list: {
          gap: 6,
          paddingBottom: 4,
        },
        row: {
          flexDirection: "row" as const,
          alignItems: "center" as const,
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        },
        badge: {
          minWidth: 28,
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 6,
          backgroundColor: colors.surface2,
          alignItems: "center" as const,
        },
        badgeText: {
          color: colors.foregroundMuted,
          fontSize: 11,
          fontWeight: "600" as const,
        },
        preview: {
          flex: 1,
          color: colors.foreground,
          fontSize: 12,
        },
        rowAction: {
          color: colors.accent,
          fontSize: 12,
          fontWeight: "600" as const,
        },
        empty: {
          color: colors.foregroundMuted,
          fontSize: 12,
          paddingVertical: 12,
        },
      }),
      [colors, layout.compact],
    );

    const data = turnsQuery.data;
    const turns = data?.turns ?? [];
    const reversedTurns = useMemo(() => [...turns].reverse(), [turns]);
    const isBusy = forkMutation.isPending;

    return (
      <View style={styles.root}>
        <View>
          <Text style={styles.title}>Forkly</Text>
          <Text style={styles.subtitle}>
            Copy native chat history up to any message
          </Text>
        </View>

        <ForklyWarmCacheTailTag agentId={agentId} theme={theme} />

        {turnsQuery.isLoading ? (
          <View style={{ paddingVertical: 18, alignItems: "center" }}>
            <ActivityIndicator color={colors.accent} />
          </View>
        ) : turnsQuery.isError ? (
          <Text style={styles.empty}>
            {turnsQuery.error instanceof Error
              ? turnsQuery.error.message
              : "Could not inspect chat messages."}
          </Text>
        ) : !data?.supported ? (
          <Text style={styles.empty}>{data?.reason ?? "Unsupported provider."}</Text>
        ) : turns.length === 0 ? (
          <Text style={styles.empty}>Send a message first before forking.</Text>
        ) : (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Fork full conversation"
              disabled={isBusy}
              onPress={() => forkMutation.mutate(undefined)}
              style={({ pressed }) => [
                styles.primaryBtn,
                { opacity: isBusy ? 0.65 : pressed ? 0.85 : 1 },
              ]}
            >
              {pendingTurn === "latest" ? (
                <ActivityIndicator size="small" color={colors.accentForeground} />
              ) : (
                <Icon name="GitFork" size={14} color={colors.accentForeground} />
              )}
              <Text style={styles.primaryBtnText}>
                Fork latest (#{turns.length})
              </Text>
            </Pressable>

            <ScrollView style={styles.scroll}>
              <View style={styles.list}>
                {reversedTurns.map((turn) => {
                  const rowBusy = pendingTurn === turn.turnNumber;
                  return (
                    <Pressable
                      key={turn.turnNumber}
                      accessibilityRole="button"
                      accessibilityLabel={`Fork up to message ${turn.turnNumber}`}
                      disabled={isBusy}
                      onPress={() => forkMutation.mutate(turn.turnNumber)}
                      style={({ pressed }) => [
                        styles.row,
                        {
                          opacity: isBusy && !rowBusy ? 0.5 : pressed ? 0.85 : 1,
                        },
                      ]}
                    >
                      <View style={styles.badge}>
                        <Text style={styles.badgeText}>#{turn.turnNumber}</Text>
                      </View>
                      <Text numberOfLines={2} style={styles.preview}>
                        {turn.preview}
                      </Text>
                      {rowBusy ? (
                        <ActivityIndicator size="small" color={colors.accent} />
                      ) : (
                        <Text style={styles.rowAction}>Fork</Text>
                      )}
                    </Pressable>
                  );
                })}
              </View>
            </ScrollView>
          </>
        )}
      </View>
    );
  };
}

/** Mobile-only fallback pill (desktop/web overrides Paseo's built-in fork icon directly). */
export function createMobileFallbackPill(client: PluginClientContext) {
  const Popover = createTurnPickerPopover(client);
  return function ForklyPill({ agentId, openPopover }: PluginComposerPillItemProps) {
    const provider = useAgent(agentId, (agent) => agent.provider);
    if (!isSupportedProvider(provider)) return null;
    return (
      <ComposerPill
        icon="GitFork"
        label="Forkly"
        onPress={() => openPopover(Popover)}
      />
    );
  };
}
