import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  isSupportedProvider,
  type forkAtTurnRpc,
  type listTurnsRpc,
  type TurnSummary,
} from "../shared/contracts";
import {
  extractRawSessionId,
  forkAntigravitySession,
  forkClaudeSession,
  forkCodexSession,
  forkPiSession,
  type NativeForkResult,
} from "./forkers";
import { withLocalDaemon } from "./local-daemon";

interface TimelineEntryLike {
  seqStart?: number;
  seqEnd?: number;
  turnId?: string | null;
  timestamp?: string | null;
  item: {
    type: string;
    text?: string;
    messageId?: string;
  };
}

/** Fetches up to 10,000 canonical timeline entries, oldest first. */
async function fetchCanonicalTimeline(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
): Promise<TimelineEntryLike[]> {
  const handle = paseo.agents.ref(agentId);
  const pages: TimelineEntryLike[][] = [];
  let page = await handle.timeline.refetch({
    projection: "canonical",
    direction: "tail",
    limit: 500,
  });
  pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  for (let i = 0; page.hasOlder && page.startCursor && i < 20; i += 1) {
    page = await handle.timeline.refetch({
      projection: "canonical",
      direction: "before",
      cursor: page.startCursor,
      limit: 500,
    });
    pages.unshift(page.entries as unknown as TimelineEntryLike[]);
  }
  return pages.flat();
}

function summarizePrompt(raw: string | undefined): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return "(empty message)";
  return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned;
}

function extractTurns(entries: readonly TimelineEntryLike[]): TurnSummary[] {
  const turns: TurnSummary[] = [];
  for (const entry of entries) {
    if (entry.item.type !== "user_message") continue;
    turns.push({
      turnNumber: turns.length + 1,
      preview: summarizePrompt(entry.item.text),
      ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      ...(entry.turnId ? { turnId: entry.turnId } : {}),
    });
  }
  return turns;
}

/** Maps a clicked assistant-turn boundary (seq / messageId / timestamp) to its 1-based user turn number. */
async function resolveBoundaryCutoffTurn(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
  boundary: {
    boundarySeq?: number;
    boundaryMessageId?: string;
    boundaryTimestamp?: string;
  },
): Promise<number | undefined> {
  if (
    boundary.boundarySeq === undefined &&
    !boundary.boundaryMessageId &&
    !boundary.boundaryTimestamp
  ) {
    return undefined;
  }

  const entries = await fetchCanonicalTimeline(paseo, agentId);
  if (entries.length === 0) return undefined;

  if (boundary.boundarySeq !== undefined) {
    let userTurnCount = 0;
    let lastBefore = 0;
    for (const entry of entries) {
      if (typeof entry.seqStart === "number" && entry.seqStart > boundary.boundarySeq) {
        return lastBefore > 0 ? lastBefore : undefined;
      }
      if (entry.item.type === "user_message") {
        userTurnCount += 1;
      }
      lastBefore = userTurnCount;
      if (
        typeof entry.seqStart === "number" &&
        typeof entry.seqEnd === "number" &&
        boundary.boundarySeq >= entry.seqStart &&
        boundary.boundarySeq <= entry.seqEnd
      ) {
        return userTurnCount > 0 ? userTurnCount : undefined;
      }
    }
    if (userTurnCount > 0) return userTurnCount;
  }

  if (boundary.boundaryMessageId) {
    let userTurnCount = 0;
    for (const entry of entries) {
      if (entry.item.type === "user_message") userTurnCount += 1;
      if (entry.item.messageId === boundary.boundaryMessageId) {
        return userTurnCount > 0 ? userTurnCount : undefined;
      }
    }
  }

  if (boundary.boundaryTimestamp) {
    const targetMs = Date.parse(boundary.boundaryTimestamp);
    if (Number.isFinite(targetMs)) {
      let userTurnCount = 0;
      let matchedTurn: number | undefined;
      for (const entry of entries) {
        if (entry.item.type === "user_message") userTurnCount += 1;
        const entryMs = entry.timestamp ? Date.parse(entry.timestamp) : Number.NaN;
        if (Number.isFinite(entryMs) && entryMs <= targetMs + 1000) {
          matchedTurn = userTurnCount;
        }
      }
      if (matchedTurn && matchedTurn > 0) return matchedTurn;
    }
  }

  return undefined;
}

export async function listTurns(
  { agentId }: RpcInput<typeof listTurnsRpc>,
  { paseo }: PluginHandlerContext,
) {
  const refreshed = await paseo.agents.ref(agentId).refresh();
  if (!refreshed) {
    throw new Error(`Agent ${agentId} was not found.`);
  }
  const agent = refreshed.agent;
  if (!isSupportedProvider(agent.provider)) {
    return {
      supported: false,
      provider: agent.provider,
      reason: `Forkly supports Antigravity, Pi, Codex, and Claude Code (this chat uses ${agent.provider}).`,
      turns: [],
    };
  }
  const rawSid = extractRawSessionId(agent.provider, agent.persistence);
  if (!rawSid) {
    return {
      supported: false,
      provider: agent.provider,
      reason: "Send at least one message first so the provider creates a saved session.",
      turns: [],
    };
  }
  const entries = await fetchCanonicalTimeline(paseo, agentId);
  return {
    supported: true,
    provider: agent.provider,
    turns: extractTurns(entries),
  };
}

export async function forkAtTurn(
  {
    agentId,
    cutoffTurn,
    boundarySeq,
    boundaryMessageId,
    boundaryTimestamp,
    prompt,
    title,
  }: RpcInput<typeof forkAtTurnRpc>,
  { paseo }: PluginHandlerContext,
) {
  const refreshed = await paseo.agents.ref(agentId).refresh();
  if (!refreshed) {
    throw new Error(`Agent ${agentId} was not found.`);
  }
  const parent = refreshed.agent;
  if (!isSupportedProvider(parent.provider)) {
    throw new Error(
      `Forkly does not support provider "${parent.provider}". Supported: antigravity, pi, codex, claude.`,
    );
  }
  const rawSid = extractRawSessionId(parent.provider, parent.persistence);
  if (!rawSid) {
    throw new Error("This chat has no persisted provider session yet. Send a message first.");
  }

  const resolvedCutoff =
    cutoffTurn ??
    (await resolveBoundaryCutoffTurn(paseo, agentId, {
      boundarySeq,
      boundaryMessageId,
      boundaryTimestamp,
    }));

  let forkResult: NativeForkResult;
  switch (parent.provider) {
    case "antigravity":
      forkResult = await forkAntigravitySession(rawSid, resolvedCutoff);
      break;
    case "pi":
      forkResult = await forkPiSession(rawSid, parent.persistence?.nativeHandle, resolvedCutoff);
      break;
    case "codex":
      forkResult = await forkCodexSession(rawSid, resolvedCutoff);
      break;
    case "claude":
      forkResult = await forkClaudeSession(rawSid, parent.cwd, resolvedCutoff);
      break;
    default:
      throw new Error(`Unsupported provider: ${parent.provider}`);
  }

  const baseName = (parent.title?.trim() || "Chat")
    .replace(/\s*\(fork(?:\s+#\d+)?\)$/i, "")
    .replace(/\s+#\d+$/, "");
  const forkTitle = title?.trim() || `${baseName} #${forkResult.keptTurns}`;

  const importedId = await withLocalDaemon(async (daemon) => {
    const baseImport = {
      provider: parent.provider,
      sessionId: forkResult.importSessionId,
      cwd: parent.cwd,
      labels: { "forkly.source-agent-id": parent.id },
    };
    let imported;
    if (parent.workspaceId) {
      try {
        imported = await daemon.importAgent({ ...baseImport, workspaceId: parent.workspaceId });
      } catch (err) {
        if (err instanceof Error && /Workspace not found/i.test(err.message)) {
          imported = await daemon.importAgent(baseImport);
        } else {
          throw err;
        }
      }
    } else {
      imported = await daemon.importAgent(baseImport);
    }

    // Mirror source chat settings so the forked chat continues with identical model/mode/thinking.
    if (parent.model) {
      await daemon.setAgentModel(imported.id, parent.model).catch(() => undefined);
    }
    if (parent.currentModeId) {
      await daemon.setAgentMode(imported.id, parent.currentModeId).catch(() => undefined);
    }
    await daemon
      .setAgentThinkingOption(imported.id, parent.thinkingOptionId ?? null)
      .catch(() => undefined);
    if (parent.options) {
      await daemon
        .setAgentOptions(imported.id, parent.options as Record<string, unknown>)
        .catch(() => undefined);
    }
    await daemon.updateAgent(imported.id, { name: forkTitle }).catch(() => undefined);
    return imported.id;
  });

  const trimmedPrompt = prompt?.trim();
  if (trimmedPrompt) {
    await paseo.agents.ref(importedId).send(trimmedPrompt);
  }

  return {
    agentId: importedId,
    workspaceId: parent.workspaceId ?? null,
    keptTurns: forkResult.keptTurns,
    totalTurns: forkResult.totalTurns,
    title: forkTitle,
  };
}
