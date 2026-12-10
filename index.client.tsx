import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import { createMobileFallbackPill, openForkedAgent } from "./client/fork-ui";
import { installNativeReactForkOverride } from "./client/native";
import { installNativeForkOverride, type NativeForkClickTarget } from "./client/web";
import { forkAtTurnRpc, isSupportedProvider } from "./shared/contracts";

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
  let ownServerId: string | null = null;

  void client.paseo.hosts
    .list()
    .then((directory) => {
      ownServerId = directory.self.serverId;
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

  if (Platform.OS === "web") {
    cleanups.push(
      installNativeForkOverride({
        getOwnServerId: () => ownServerId,
        onFork: handleFork,
      }),
    );
  } else {
    const stopNative = installNativeReactForkOverride({
      getOwnServerId: () => ownServerId,
      onFork: handleFork,
    });
    if (stopNative) {
      cleanups.push(stopNative);
    } else {
      // Only show the composer pill fallback if react/jsx-runtime cannot be wrapped on this host.
      cleanups.push(
        client.addComposerPillItem({
          id: "forkly-pill",
          title: "Forkly",
          Component: createMobileFallbackPill(client),
        }),
      );
    }
  }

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
    for (const remove of cleanups) {
      remove();
    }
  };
}
