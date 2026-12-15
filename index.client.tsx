import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { createMobileFallbackPill, openForkedAgent } from "./client/fork-ui";
import {
  installNativeReactOverrides,
  setForklyIconUri,
  type NativeRewindRequest,
} from "./client/native";
import { ForklyShowcaseScreen } from "./client/settings-showcase";
import { installNativeForkOverride, type NativeForkClickTarget } from "./client/web";
import {
  finalizeRewindRpc,
  forkAtTurnRpc,
  getListingAssetsRpc,
  isSupportedProvider,
  rewindToMessageRpc,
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

function restoreComposerPrompt(
  client: PluginClientContext,
  agentId: string,
  text: string,
  pendingTimers: Set<ReturnType<typeof setTimeout>>,
) {
  let attempts = 0;
  const maxAttempts = 20;

  const tryRestore = () => {
    const composer = client.composers({ agentId })[0];
    if (composer) {
      if (text) {
        composer.setPrompt(text);
      }
      void composer
        .focus(text ? { selection: { start: text.length, end: text.length } } : undefined)
        .catch(() => undefined);
      return;
    }
    attempts += 1;
    if (attempts >= maxAttempts) return;
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      tryRestore();
    }, 90);
    pendingTimers.add(timer);
  };

  const initial = setTimeout(() => {
    pendingTimers.delete(initial);
    tryRestore();
  }, 80);
  pendingTimers.add(initial);
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  let ownServerId: string | null = null;

  void client.paseo.hosts
    .list()
    .then((directory) => {
      ownServerId = directory.self.serverId;
    })
    .catch(() => undefined);

  // Preload Forkly's icon so Settings -> Plugins replaces the placeholder "F" tile immediately.
  void client
    .rpc(getListingAssetsRpc, {})
    .then((assets) => {
      if (assets.iconUri) setForklyIconUri(assets.iconUri);
    })
    .catch(() => undefined);

  const handleFork = async (target: NativeForkClickTarget) => {
    try {
      const res = await client.rpc(forkAtTurnRpc, {
        agentId: target.agentId,
        ...(target.boundarySeq !== undefined ? { boundarySeq: target.boundarySeq } : {}),
        ...(target.boundaryMessageId ? { boundaryMessageId: target.boundaryMessageId } : {}),
        ...(target.boundaryTimestamp ? { boundaryTimestamp: target.boundaryTimestamp } : {}),
      });
      openForkedAgent(client, res.workspaceId ?? target.workspaceId, res.agentId);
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
    }
  };

  const handleRewind = async (req: NativeRewindRequest) => {
    try {
      const targetWorkspaceId = req.workspaceId ?? null;
      let oldTabId: string | null = null;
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
            oldTabId = oldTab.id;
            oldPaneId = oldTab.paneId;
          }
        } catch {
          // Layout may not be loaded on this workspace.
        }
      }

      const res = await client.rpc(rewindToMessageRpc, {
        agentId: req.agentId,
        ...(req.messageId ? { messageId: req.messageId } : {}),
        timestamp: req.timestamp,
        rewoundText: req.rewoundText,
      });

      const resolvedWorkspaceId = res.workspaceId ?? targetWorkspaceId;
      if (resolvedWorkspaceId) {
        try {
          const layout = client.workspaceLayout(resolvedWorkspaceId);
          layout.open(
            { panelId: "paseo/agent", params: { agentId: res.agentId } },
            oldPaneId ? { placement: { type: "pane", paneId: oldPaneId } } : undefined,
          );
          if (oldTabId) {
            layout.close(oldTabId);
          }
        } catch {
          // New agent still appears in workspace list.
        }
      }

      restoreComposerPrompt(client, res.agentId, res.rewoundText, pendingTimers);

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

  // Run react/jsx-runtime overrides on all platforms (Rewind + local PluginTile everywhere, Fork icon on mobile).
  const stopReactOverrides = installNativeReactOverrides({
    getOwnServerId: () => ownServerId,
    onFork: handleFork,
    onRewind: handleRewind,
  });
  if (stopReactOverrides) {
    cleanups.push(stopReactOverrides);
  }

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
        if (!isSupportedProvider(agent.provider)) {
          throw new Error(`Forkly does not support provider "${agent.provider}".`);
        }
        const { cutoffTurn, prompt } = parseSlashArgs(args);
        const res = await rpc(forkAtTurnRpc, {
          agentId: agent.id,
          ...(cutoffTurn !== undefined ? { cutoffTurn } : {}),
          ...(prompt ? { prompt } : {}),
        });
        workspaceLayout.open({
          panelId: "paseo/agent",
          params: { agentId: res.agentId },
        });
        setTimeout(() => {
          const target = composers({ agentId: res.agentId })[0];
          if (target) void target.focus().catch(() => undefined);
        }, 150);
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
        if (!isSupportedProvider(agent.provider)) {
          throw new Error(`Forkly does not support provider "${agent.provider}".`);
        }
        const res = await rpc(forkAtTurnRpc, { agentId: agent.id });
        workspaceLayout.open({
          panelId: "paseo/agent",
          params: { agentId: res.agentId },
        });
        setTimeout(() => {
          const target = composers({ agentId: res.agentId })[0];
          if (target) void target.focus().catch(() => undefined);
        }, 150);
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
