import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { createMobileFallbackPill, openForkedAgent } from "./client/fork-ui";
import {
  buildComposerAttachments,
  bumpContextWindowRevision,
  clearCachedCacheAwareness,
  getCachedContextState,
  getLiveSelectedConfig,
  installNativeReactOverrides,
  isAgentBusy,
  mergeComposerAttachments,
  preseedLiveSelectedConfig,
  restoreAgentComposerState,
  setAntigravitlyAccountOrder,
  setCachedCacheAwareness,
  setCachedContextState,
  setForklyIconUri,
  setHostAgyAccountLabel,
  type AfterNativeRewindInfo,
  type NativeRewindRequest,
} from "./client/native";
import { ForklyShowcaseScreen } from "./client/settings-showcase";
import { ForklyChatFooter } from "./client/warm-cache-banner";
import { installNativeForkOverride, type NativeForkClickTarget } from "./client/web";
import {
  applyContextWindowRpc,
  createScheduledSendRpc,
  finalizeRewindRpc,
  forkAtTurnRpc,
  forkFromUserMessageRpc,
  getCacheAwarenessRpc,
  getContextStateRpc,
  getContextWindowDataRpc,
  getDraftContextWindowDataRpc,
  getListingAssetsRpc,
  getScheduleDefaultsRpc,
  getTurnMetricsRpc,
  refreshUsageReportRpc,
  rewindToMessageRpc,
  setContextAnchorRpc,
  syncSettingsRpc,
  type ContextAnchor,
  type StagedProviderSwitch,
} from "./shared/contracts";

function parseSlashArgs(raw: string): { cutoffTurn?: number; prompt?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const match = /^#?(\d+)(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (match) {
    const turn = Number.parseInt(match[1]!, 10);
    const prompt = match[2]?.trim();
    return {
      ...(Number.isFinite(turn) && turn > 0 ? { cutoffTurn: turn } : {}),
      ...(prompt ? { prompt } : {}),
    };
  }
  return { prompt: trimmed };
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const inFlightForkKeys = new Set<string>();
  let ownServerId: string | null = null;
  let pendingHostAgyLabel: string | null = null;
  let pendingHostAgyOrder: readonly string[] | null = null;

  void client.paseo.hosts
    .list()
    .then((directory) => {
      ownServerId = directory.self.serverId;
      if (pendingHostAgyLabel) setHostAgyAccountLabel(pendingHostAgyLabel, ownServerId);
      if (pendingHostAgyOrder?.length) setAntigravitlyAccountOrder(pendingHostAgyOrder, ownServerId);
    })
    .catch(() => undefined);

  // Preload Forkly's icon, host Antigravity email, and Antigravitly account order on boot.
  void client
    .rpc(getListingAssetsRpc, {})
    .then((assets) => {
      if (assets.iconUri) setForklyIconUri(assets.iconUri);
      if (assets.hostAgyAccountLabel) {
        pendingHostAgyLabel = assets.hostAgyAccountLabel;
        setHostAgyAccountLabel(assets.hostAgyAccountLabel, ownServerId);
      }
      if (assets.antigravitlyAccountOrder?.length) {
        pendingHostAgyOrder = assets.antigravitlyAccountOrder;
        setAntigravitlyAccountOrder(assets.antigravitlyAccountOrder, ownServerId);
      }
    })
    .catch(() => undefined);

  // Immediately hydrate inherited Context Start & warm-cache state on newly forked/rewound tabs so
  // the selected pin, trimmed Context Window meter, and live cache countdown render on frame 0.
  const hydrateAgentContextState = (agentId: string) => {
    void client
      .rpc(getContextStateRpc, { agentId })
      .then((cs) => {
        setCachedContextState(agentId, cs);
        bumpContextWindowRevision(agentId);
      })
      .catch(() => undefined);
    void client
      .rpc(getCacheAwarenessRpc, { agentId })
      .then((snap) => {
        if (!isAgentBusy(agentId) && !snap.turnInProgress) {
          setCachedCacheAwareness(agentId, snap);
        }
      })
      .catch(() => undefined);
  };

  const handleFork = async (target: NativeForkClickTarget) => {
    const forkKey = `${target.agentId}:${target.boundarySeq ?? target.boundaryMessageId ?? "latest"}`;
    if (inFlightForkKeys.has(forkKey)) return;
    inFlightForkKeys.add(forkKey);
    try {
      const selectedConfig = getLiveSelectedConfig(target.agentId);
      const res = await client.rpc(forkAtTurnRpc, {
        agentId: target.agentId,
        ...(target.boundarySeq !== undefined ? { boundarySeq: target.boundarySeq } : {}),
        ...(target.boundaryMessageId ? { boundaryMessageId: target.boundaryMessageId } : {}),
        ...(target.boundaryTimestamp ? { boundaryTimestamp: target.boundaryTimestamp } : {}),
        ...(selectedConfig ? { selectedConfig } : {}),
      });
      if (res.stagedProviderSwitch) {
        preseedLiveSelectedConfig(res.agentId, {
          provider: res.stagedProviderSwitch.provider,
          model: res.stagedProviderSwitch.model,
          modeId: res.stagedProviderSwitch.modeId,
          thinkingOptionId: res.stagedProviderSwitch.thinkingOptionId,
          options: res.stagedProviderSwitch.providerOptions,
        });
      }
      hydrateAgentContextState(res.agentId);
      openForkedAgent(client, res.workspaceId ?? target.workspaceId, res.agentId);
      if (res.stagedProviderSwitch) {
        restoreAgentComposerState(
          client,
          res.agentId,
          { providerSwitch: res.stagedProviderSwitch },
          pendingTimers,
        );
      }
      target.toast?.show?.(
        res.keptTurns < res.totalTurns
          ? `Forked chat up to message #${res.keptTurns} of ${res.totalTurns}`
          : `Forked chat (#${res.totalTurns})`,
        { variant: "success" },
      );
    } catch (error) {
      target.toast?.error?.(
        error instanceof Error ? error.message : "Failed to fork chat",
      );
    } finally {
      inFlightForkKeys.delete(forkKey);
    }
  };

  const handleForkUserMessage = async (req: NativeRewindRequest) => {
    const forkKey = `user:${req.agentId}:${req.seq ?? req.messageId ?? req.timestamp}`;
    if (inFlightForkKeys.has(forkKey)) return;
    inFlightForkKeys.add(forkKey);
    try {
      const selectedConfig = req.selectedConfig ?? getLiveSelectedConfig(req.agentId);
      const res = await client.rpc(forkFromUserMessageRpc, {
        agentId: req.agentId,
        ...(req.seq !== undefined ? { seq: req.seq } : {}),
        ...(req.messageId ? { messageId: req.messageId } : {}),
        timestamp: req.timestamp,
        rewoundText: req.rewoundText,
        ...(selectedConfig ? { selectedConfig } : {}),
      });
      if (res.stagedProviderSwitch) {
        preseedLiveSelectedConfig(res.agentId, {
          provider: res.stagedProviderSwitch.provider,
          model: res.stagedProviderSwitch.model,
          modeId: res.stagedProviderSwitch.modeId,
          thinkingOptionId: res.stagedProviderSwitch.thinkingOptionId,
          options: res.stagedProviderSwitch.providerOptions,
        });
      }
      hydrateAgentContextState(res.agentId);

      const resolvedWorkspaceId = res.workspaceId ?? req.workspaceId ?? null;
      if (resolvedWorkspaceId) {
        try {
          client.workspaceLayout(resolvedWorkspaceId).open({
            panelId: "paseo/agent",
            params: { agentId: res.agentId },
          });
        } catch {
          // New agent still appears in workspace list.
        }
      }

      const serverAttachments = buildComposerAttachments(
        res.rewoundImages,
        res.rewoundAttachments,
      );
      const restoredAttachments = mergeComposerAttachments(
        req.composerAttachments,
        serverAttachments,
      );

      restoreAgentComposerState(
        client,
        res.agentId,
        {
          text: res.rewoundText,
          attachments: restoredAttachments,
          providerSwitch: res.stagedProviderSwitch ?? null,
        },
        pendingTimers,
      );

      req.toast?.show?.(
        res.keptTurns === 0
          ? "Forked from start of chat — edit and send"
          : `Forked before message #${res.rewoundTurn} — ready to edit`,
        { variant: "success" },
      );
    } catch (error) {
      req.toast?.error?.(
        error instanceof Error ? error.message : "Failed to fork chat",
      );
    } finally {
      inFlightForkKeys.delete(forkKey);
    }
  };

  const handleRewind = async (req: NativeRewindRequest) => {
    try {
      const targetWorkspaceId = req.workspaceId ?? null;
      const selectedConfig = req.selectedConfig ?? getLiveSelectedConfig(req.agentId);
      let oldPaneId: string | null = null;

      if (targetWorkspaceId) {
        try {
          const layout = client.workspaceLayout(targetWorkspaceId);
          const oldTab = layout
            .get()
            .tabs.find(
              (tab) => tab.panelId === "paseo/agent" && tab.params?.agentId === req.agentId,
            );
          if (oldTab) {
            oldPaneId = oldTab.paneId;
          }
        } catch {
          // Layout may not be loaded on this workspace.
        }
      }

      const res = await client.rpc(rewindToMessageRpc, {
        agentId: req.agentId,
        ...(req.seq !== undefined ? { seq: req.seq } : {}),
        ...(req.messageId ? { messageId: req.messageId } : {}),
        timestamp: req.timestamp,
        rewoundText: req.rewoundText,
        ...(selectedConfig ? { selectedConfig } : {}),
      });
      if (res.stagedProviderSwitch) {
        preseedLiveSelectedConfig(res.agentId, {
          provider: res.stagedProviderSwitch.provider,
          model: res.stagedProviderSwitch.model,
          modeId: res.stagedProviderSwitch.modeId,
          thinkingOptionId: res.stagedProviderSwitch.thinkingOptionId,
          options: res.stagedProviderSwitch.providerOptions,
        });
      }
      hydrateAgentContextState(res.agentId);

      const resolvedWorkspaceId = res.workspaceId ?? targetWorkspaceId;
      if (resolvedWorkspaceId) {
        try {
          const layout = client.workspaceLayout(resolvedWorkspaceId);
          layout.open(
            { panelId: "paseo/agent", params: { agentId: res.agentId } },
            oldPaneId ? { placement: { type: "pane", paneId: oldPaneId } } : undefined,
          );
          // Do NOT call layout.close(oldTabId): Paseo's closeWorkspaceTab triggers an async archiveAgent
          // mutation that races finalizeRewind's deleteAgent and resurrects the deleted chat on error.
          // Deleting the agent via finalizeRewind emits agent_update(remove) which prunes the old tab cleanly.
        } catch {
          // New agent still appears in workspace list.
        }
      }

      // Prefer client-captured attachments and fall back to canonical server timeline attachments.
      const serverAttachments = buildComposerAttachments(
        res.rewoundImages,
        res.rewoundAttachments,
      );
      const restoredAttachments = mergeComposerAttachments(
        req.composerAttachments,
        serverAttachments,
      );

      restoreAgentComposerState(
        client,
        res.agentId,
        {
          text: res.rewoundText,
          attachments: restoredAttachments,
          providerSwitch: res.stagedProviderSwitch ?? null,
        },
        pendingTimers,
      );

      // Delete the replaced pre-rewind chat cleanly instead of leaving an archived duplicate behind.
      await client
        .rpc(finalizeRewindRpc, { sourceAgentId: req.agentId })
        .catch(() => undefined);

      req.toast?.show?.(
        res.keptTurns === 0
          ? "Rewound to start of chat — edit and resend"
          : `Rewound before message #${res.rewoundTurn} — ready to edit`,
        { variant: "success" },
      );
    } catch (error) {
      req.toast?.error?.(
        error instanceof Error ? error.message : "Failed to rewind chat",
      );
      throw error;
    }
  };

  const handleAfterNativeRewind = async (info: AfterNativeRewindInfo) => {
    const selected = info.selectedConfig;
    const isStagedSwitch = Boolean(selected?.provider && selected.provider !== info.provider);

    // Re-apply pre-rewind model, thinking level, and permissions so native rewind (e.g. Pi navigateTree)
    // does not revert the chat back to settings from an earlier turn.
    if (selected && !isStagedSwitch) {
      await client
        .rpc(syncSettingsRpc, {
          agentId: info.agentId,
          expectedProvider: info.provider,
          ...(selected.model !== undefined ? { model: selected.model } : {}),
          ...(selected.modeId !== undefined ? { modeId: selected.modeId } : {}),
          ...(selected.thinkingOptionId !== undefined
            ? { thinkingOptionId: selected.thinkingOptionId }
            : {}),
          ...(selected.options !== undefined ? { options: selected.options } : {}),
        })
        .catch(() => undefined);
    }

    // Preserve Context Start pin if it precedes the native rewind point; clear it if it was rewound away.
    // Always refresh Context Window & warm-cache countdown after native in-place rewind (Pi / OpenCode v2).
    const curCtx = getCachedContextState(info.agentId);
    if (
      curCtx.anchor &&
      info.seq !== undefined &&
      curCtx.anchor.seq !== undefined &&
      curCtx.anchor.seq >= info.seq
    ) {
      void client
        .rpc(setContextAnchorRpc, { agentId: info.agentId, anchor: null })
        .then((next) => {
          setCachedContextState(info.agentId, next);
          bumpContextWindowRevision(info.agentId);
        })
        .catch(() => undefined);
      void client
        .rpc(getCacheAwarenessRpc, { agentId: info.agentId })
        .then((snap) => setCachedCacheAwareness(info.agentId, snap))
        .catch(() => undefined);
    } else {
      hydrateAgentContextState(info.agentId);
    }

    const stagedProviderSwitch: StagedProviderSwitch | null =
      isStagedSwitch && selected?.provider
        ? {
            provider: selected.provider,
            model: selected.model ?? null,
            modeId: selected.modeId ?? null,
            thinkingOptionId: selected.thinkingOptionId ?? null,
            providerOptions: selected.options ? { ...selected.options } : {},
          }
        : null;

    if (stagedProviderSwitch) {
      preseedLiveSelectedConfig(info.agentId, {
        provider: stagedProviderSwitch.provider,
        model: stagedProviderSwitch.model,
        modeId: stagedProviderSwitch.modeId,
        thinkingOptionId: stagedProviderSwitch.thinkingOptionId,
        options: stagedProviderSwitch.providerOptions,
      });
    }

    if (info.composerAttachments.length > 0 || stagedProviderSwitch) {
      // Run slightly after Paseo's native completeRewind(text) so attachments & staged switch stick cleanly.
      restoreAgentComposerState(
        client,
        info.agentId,
        {
          text: info.rewoundText,
          attachments: info.composerAttachments,
          providerSwitch: stagedProviderSwitch,
          initialDelayMs: 120,
        },
        pendingTimers,
      );
    }
  };

  const handleLoadContextState = async (agentId: string) => {
    return client.rpc(getContextStateRpc, { agentId });
  };

  const handleLoadTurnMetrics = async (agentId: string) => {
    return client.rpc(getTurnMetricsRpc, { agentId });
  };

  const handleLoadContextWindow = async (
    agentId: string,
    options?: {
      selectedProvider?: string | null;
      selectedAccountId?: string | null;
      selectedModel?: string | null;
    },
  ) => {
    return client.rpc(getContextWindowDataRpc, {
      agentId,
      ...(options?.selectedProvider !== undefined
        ? { selectedProvider: options.selectedProvider }
        : {}),
      ...(options?.selectedAccountId !== undefined
        ? { selectedAccountId: options.selectedAccountId }
        : {}),
      ...(options?.selectedModel !== undefined
        ? { selectedModel: options.selectedModel }
        : {}),
    });
  };

  const handleLoadCacheAwareness = async (agentId: string) => {
    return client.rpc(getCacheAwarenessRpc, { agentId });
  };

  const handleLoadDraftContextWindow = async (input: {
    provider: string;
    model?: string | null;
    contextWindowMaxTokens?: number | null;
    selectedAccountId?: string | null;
  }) => {
    return client.rpc(getDraftContextWindowDataRpc, input);
  };

  const handleRefreshUsageReport = async (reportId: string, provider: string) => {
    return client.rpc(refreshUsageReportRpc, { reportId, provider });
  };

  const handleGetScheduleDefaults = async (input: {
    agentId?: string | null;
    provider: string;
    model?: string | null;
    selectedAccountId?: string | null;
  }) => {
    return client.rpc(getScheduleDefaultsRpc, input);
  };

  const handleCreateScheduledSend = async (input: {
    agentId?: string | null;
    draftKey?: string | null;
    workspaceId?: string | null;
    cwd: string;
    text: string;
    images?: Array<{ data: string; mimeType: string }>;
    attachments?: Array<Record<string, unknown>>;
    scheduledForMs: number;
    selectedConfig?: {
      provider?: string;
      model?: string | null;
      modeId?: string | null;
      thinkingOptionId?: string | null;
      options?: Record<string, unknown> | null;
    };
    selectedAccountId?: string | null;
  }) => {
    return client.rpc(createScheduledSendRpc, input);
  };

  const handleSetContextAnchor = async (
    agentId: string,
    anchor: ContextAnchor | null,
    toast?: { show?: (msg: string, opts?: { variant?: string }) => void; error?: (msg: string) => void },
  ) => {
    try {
      const res = await client.rpc(setContextAnchorRpc, { agentId, anchor });
      toast?.show?.(
        res.anchor
          ? "Context will start from this point for new messages"
          : "Full conversation context restored",
        { variant: "info" },
      );
      return res;
    } catch (error) {
      toast?.error?.(error instanceof Error ? error.message : "Failed to update context window");
      throw error;
    }
  };

  const handleApplyContextWindow = async (
    agentId: string,
    activeProvider: string | undefined,
    toast?: { show?: (msg: string, opts?: { variant?: string }) => void; error?: (msg: string) => void },
  ) => {
    const selected = getLiveSelectedConfig(agentId);
    const stagedProviderSwitch: StagedProviderSwitch | null =
      selected?.provider && activeProvider && selected.provider !== activeProvider
        ? {
            provider: selected.provider,
            model: selected.model ?? null,
            modeId: selected.modeId ?? null,
            thinkingOptionId: selected.thinkingOptionId ?? null,
            providerOptions: selected.options ? { ...selected.options } : {},
          }
        : null;

    const res = await client.rpc(applyContextWindowRpc, {
      agentId,
      ...(stagedProviderSwitch ? { stagedProviderSwitch } : {}),
    });

    const cur = getCachedContextState(agentId);
    setCachedContextState(agentId, {
      anchor: cur.anchor,
      appliedAnchorKey: res.appliedAnchorKey,
      needsSync: (cur.anchor?.anchorKey ?? null) !== res.appliedAnchorKey,
    });
    if (res.resetPerformed) {
      // Immediately clear pre-reset warm countdown so the composer reflects the fresh cold session.
      clearCachedCacheAwareness(agentId);
    }
    bumpContextWindowRevision(agentId);

    if (res.resetPerformed) {
      toast?.show?.(
        cur.anchor
          ? "Active context trimmed to selected starting point"
          : "Full conversation context restored",
        { variant: "info" },
      );
    }
  };

  // Run react/jsx-runtime overrides on all platforms (Rewind + Context Start + Context Window + Turn stats everywhere).
  const stopReactOverrides = installNativeReactOverrides({
    getOwnServerId: () => ownServerId,
    onFork: handleFork,
    onForkUserMessage: handleForkUserMessage,
    onRewind: handleRewind,
    onAfterNativeRewind: handleAfterNativeRewind,
    onLoadContextState: handleLoadContextState,
    onSetContextAnchor: handleSetContextAnchor,
    onApplyContextWindow: handleApplyContextWindow,
    onLoadTurnMetrics: handleLoadTurnMetrics,
    onLoadContextWindow: handleLoadContextWindow,
    onLoadCacheAwareness: handleLoadCacheAwareness,
    onLoadDraftContextWindow: handleLoadDraftContextWindow,
    onRefreshUsageReport: handleRefreshUsageReport,
    onGetScheduleDefaults: handleGetScheduleDefaults,
    onCreateScheduledSend: handleCreateScheduledSend,
  });
  if (stopReactOverrides) {
    cleanups.push(stopReactOverrides);
  }

  // Syncs Paseo's live theme tokens AND renders warm-cache ROI guidance only when a Context Start slice is staged while warm.
  cleanups.push(
    client.addChatFooterItem({
      id: "forkly-theme-bridge",
      Component: ForklyChatFooter,
    }),
  );

  if (Platform.OS === "web") {
    // Desktop and web also install the DOM capture fork override for already-mounted chats & Alt+click escape hatch.
    cleanups.push(
      installNativeForkOverride({
        getOwnServerId: () => ownServerId,
        onFork: handleFork,
      }),
    );
  } else if (!stopReactOverrides) {
    // Only show the composer pill fallback on mobile if react/jsx-runtime cannot be patched.
    cleanups.push(
      client.addComposerPillItem({
        id: "forkly-pill",
        title: "Forkly",
        Component: createMobileFallbackPill(client),
      }),
    );
  }

  cleanups.push(
    client.addSettingsScreen({
      id: "overview",
      title: "Overview",
      icon: "GitFork",
      Component: ForklyShowcaseScreen,
    }),
  );

  cleanups.push(
    client.addSlashCommand({
      name: "forkly",
      description: "Clone this chat's native history up to a message into a new tab",
      argumentHint: "[message-number] [optional follow-up prompt]",
      context: "agent",
      async onSubmit({ args, agent, workspaceLayout, rpc, composers }) {
        const { cutoffTurn, prompt } = parseSlashArgs(args);
        const selectedConfig = getLiveSelectedConfig(agent.id);
        const res = await rpc(forkAtTurnRpc, {
          agentId: agent.id,
          ...(cutoffTurn !== undefined ? { cutoffTurn } : {}),
          ...(prompt ? { prompt } : {}),
          ...(selectedConfig ? { selectedConfig } : {}),
        });
        if (res.stagedProviderSwitch) {
          preseedLiveSelectedConfig(res.agentId, {
            provider: res.stagedProviderSwitch.provider,
            model: res.stagedProviderSwitch.model,
            modeId: res.stagedProviderSwitch.modeId,
            thinkingOptionId: res.stagedProviderSwitch.thinkingOptionId,
            options: res.stagedProviderSwitch.providerOptions,
          });
        }
        hydrateAgentContextState(res.agentId);
        workspaceLayout.open({
          panelId: "paseo/agent",
          params: { agentId: res.agentId },
        });
        if (res.stagedProviderSwitch) {
          restoreAgentComposerState(
            client,
            res.agentId,
            { providerSwitch: res.stagedProviderSwitch },
            pendingTimers,
          );
        } else {
          setTimeout(() => {
            const target = composers({ agentId: res.agentId })[0];
            if (target) void target.focus().catch(() => undefined);
          }, 150);
        }
      },
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "forkly-latest",
      title: "Forkly: native chat copy",
      icon: "GitFork",
      keywords: ["fork", "forkly", "branch", "clone", "copy"],
      context: "agent",
      async onSelect({ agent, workspaceLayout, rpc, composers }) {
        const selectedConfig = getLiveSelectedConfig(agent.id);
        const res = await rpc(forkAtTurnRpc, {
          agentId: agent.id,
          ...(selectedConfig ? { selectedConfig } : {}),
        });
        if (res.stagedProviderSwitch) {
          preseedLiveSelectedConfig(res.agentId, {
            provider: res.stagedProviderSwitch.provider,
            model: res.stagedProviderSwitch.model,
            modeId: res.stagedProviderSwitch.modeId,
            thinkingOptionId: res.stagedProviderSwitch.thinkingOptionId,
            options: res.stagedProviderSwitch.providerOptions,
          });
        }
        hydrateAgentContextState(res.agentId);
        workspaceLayout.open({
          panelId: "paseo/agent",
          params: { agentId: res.agentId },
        });
        if (res.stagedProviderSwitch) {
          restoreAgentComposerState(
            client,
            res.agentId,
            { providerSwitch: res.stagedProviderSwitch },
            pendingTimers,
          );
        } else {
          setTimeout(() => {
            const target = composers({ agentId: res.agentId })[0];
            if (target) void target.focus().catch(() => undefined);
          }, 150);
        }
      },
    }),
  );

  return () => {
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    for (const remove of cleanups) {
      remove();
    }
  };
}
