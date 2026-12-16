import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface NativeForkResult {
  importSessionId: string;
  keptTurns: number;
  totalTurns: number;
}

export interface AgentPersistenceLike {
  provider?: string | null;
  sessionId?: string | null;
  nativeHandle?: string | null;
  metadata?: Record<string, unknown> | null;
}

/** Extracts the raw provider session UUID from Paseo's persistence snapshot. */
export function extractRawSessionId(
  provider: string,
  persistence: AgentPersistenceLike | null | undefined,
): string | null {
  if (!persistence) return null;
  if (provider === "antigravity") {
    const meta = persistence.metadata as
      | { pluginProviderPersistence?: { data?: { sessionId?: unknown; conversationId?: unknown } } }
      | null
      | undefined;
    const fromMeta =
      meta?.pluginProviderPersistence?.data?.sessionId ??
      meta?.pluginProviderPersistence?.data?.conversationId;
    if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim();
    const raw = persistence.sessionId;
    if (typeof raw === "string" && raw.startsWith("plugin:")) {
      try {
        const parsed = JSON.parse(raw.slice("plugin:".length)) as {
          data?: { sessionId?: unknown; conversationId?: unknown };
        };
        const sid = parsed.data?.sessionId ?? parsed.data?.conversationId;
        if (typeof sid === "string" && sid.trim()) return sid.trim();
      } catch {
        // Fall through to raw string check.
      }
    }
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }
  const sid = persistence.sessionId ?? persistence.nativeHandle;
  return typeof sid === "string" && sid.trim() ? sid.trim() : null;
}

function resolveCutoff(totalTurns: number, cutoffTurn?: number): number {
  if (totalTurns <= 0) {
    throw new Error("Source session has no user turns to fork.");
  }
  if (cutoffTurn === undefined) return totalTurns;
  if (cutoffTurn < 1 || cutoffTurn > totalTurns) {
    throw new Error(`Turn ${cutoffTurn} is out of range (session has ${totalTurns} turn${totalTurns === 1 ? "" : "s"}).`);
  }
  return cutoffTurn;
}

function replaceFixedLengthBytes(
  source: Uint8Array,
  replacements: ReadonlyArray<readonly [Buffer, Buffer]>,
): Uint8Array | null {
  let buf: Buffer | null = null;
  for (const [needle, target] of replacements) {
    if (needle.length === 0 || needle.length !== target.length) continue;
    const current = buf ?? Buffer.from(source.buffer, source.byteOffset, source.byteLength);
    let idx = current.indexOf(needle);
    if (idx === -1) continue;
    if (!buf) buf = Buffer.from(source);
    while (idx !== -1) {
      target.copy(buf, idx);
      idx = buf.indexOf(needle, idx + target.length);
    }
  }
  return buf;
}

// ============================================================================
// Antigravity (SQLite conversation DB in ~/.gemini/antigravity-cli/conversations)
// ============================================================================

export async function forkAntigravitySession(
  sourceSessionId: string,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  const baseDir = path.join(homedir(), ".gemini", "antigravity-cli");
  const convDir = path.join(baseDir, "conversations");
  const srcDb = path.join(convDir, `${sourceSessionId}.db`);
  if (!existsSync(srcDb)) {
    throw new Error(`Antigravity conversation DB not found: ${srcDb}`);
  }

  const newSessionId = randomUUID();
  const newTrajId = randomUUID();
  const dstDb = path.join(convDir, `${newSessionId}.db`);
  const createdFiles = [dstDb, `${dstDb}-wal`, `${dstDb}-shm`];

  try {
    await copyFile(srcDb, dstDb);
    for (const ext of ["-wal", "-shm"]) {
      if (existsSync(`${srcDb}${ext}`)) {
        await copyFile(`${srcDb}${ext}`, `${dstDb}${ext}`);
      }
    }

    const db = new DatabaseSync(dstDb);
    let keptTurns = 0;
    let totalTurns = 0;
      let cascadeId = sourceSessionId;
      const discoveredUploadDirs = new Set<string>([
        path.join(baseDir, "brain", sourceSessionId, ".user_uploaded"),
      ]);
      try {
        const metaRow = db
          .prepare("SELECT trajectory_id, cascade_id FROM trajectory_meta LIMIT 1")
          .get() as { trajectory_id: string; cascade_id: string } | undefined;
        if (!metaRow) {
          throw new Error("Antigravity DB is missing trajectory_meta.");
        }
        cascadeId = metaRow.cascade_id;

        const userRows = db
          .prepare("SELECT idx FROM steps WHERE step_type = 14 ORDER BY idx ASC")
          .all() as Array<{ idx: number }>;
        totalTurns = userRows.length;
        keptTurns = resolveCutoff(totalTurns, cutoffTurn);

        if (keptTurns < totalTurns) {
          const cutIdx = userRows[keptTurns]!.idx;
          db.prepare("DELETE FROM steps WHERE idx >= ?").run(cutIdx);
          const plannerRow = db
            .prepare("SELECT count(*) AS cnt FROM steps WHERE step_type = 15")
            .get() as { cnt: number };
          db.prepare("DELETE FROM gen_metadata WHERE idx >= ?").run(plannerRow.cnt);
          db.prepare("DELETE FROM executor_metadata WHERE idx >= ?").run(keptTurns);
          db.prepare("DELETE FROM parent_references WHERE idx >= ?").run(cutIdx);
          db.prepare("DELETE FROM battle_mode_infos WHERE idx >= ?").run(cutIdx);
        }

        // Discover any .user_uploaded directories referenced by kept user steps (including shadow AGY homes).
        const idPattern = [metaRow.cascade_id, sourceSessionId]
          .filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx)
          .map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join("|");
        if (idPattern) {
          const uploadDirRe = new RegExp(
            `(?:[A-Za-z]:)?[\\\\/][^\\x00-\\x1f"'<>]*[\\\\/]brain[\\\\/](?:${idPattern})[\\\\/]\\.user_uploaded`,
            "g",
          );
          const keptUserBlobs = db
            .prepare("SELECT step_payload AS data FROM steps WHERE step_type = 14 AND step_payload IS NOT NULL")
            .all() as Array<{ data: Uint8Array }>;
          for (const row of keptUserBlobs) {
            const latin1 = Buffer.from(
              row.data.buffer,
              row.data.byteOffset,
              row.data.byteLength,
            ).toString("latin1");
            const matches = latin1.match(uploadDirRe);
            if (matches) {
              for (const m of matches) discoveredUploadDirs.add(m);
            }
          }
        }

        db.prepare("UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?").run(
          newTrajId,
          newSessionId,
        );

        // Same 36-byte ASCII UUID length keeps protobuf wire framing valid.
        const replacements: Array<[Buffer, Buffer]> = [
          [Buffer.from(metaRow.cascade_id, "utf8"), Buffer.from(newSessionId, "utf8")],
          [Buffer.from(metaRow.trajectory_id, "utf8"), Buffer.from(newTrajId, "utf8")],
        ];

        const rewriteBlobColumn = (table: string, pkCol: string, blobCol: string) => {
          const rows = db
            .prepare(`SELECT ${pkCol} AS pk, ${blobCol} AS data FROM ${table} WHERE ${blobCol} IS NOT NULL`)
            .all() as Array<{ pk: string | number; data: Uint8Array }>;
          const update = db.prepare(`UPDATE ${table} SET ${blobCol} = ? WHERE ${pkCol} = ?`);
          for (const row of rows) {
            const next = replaceFixedLengthBytes(row.data, replacements);
            if (next) update.run(next, row.pk);
          }
        };

        rewriteBlobColumn("trajectory_metadata_blob", "id", "data");
        rewriteBlobColumn("steps", "idx", "step_payload");
        rewriteBlobColumn("steps", "idx", "metadata");

        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        db.close();
      }

      // Preserve uploaded images referenced by steps in both default and shadow Antigravity brain dirs.
      for (const srcUploads of discoveredUploadDirs) {
        if (!existsSync(srcUploads)) continue;
        const dstUploads = srcUploads
          .replaceAll(cascadeId, newSessionId)
          .replaceAll(sourceSessionId, newSessionId);
        if (dstUploads === srcUploads) continue;
        await mkdir(path.dirname(dstUploads), { recursive: true });
        await cp(srcUploads, dstUploads, { recursive: true }).catch(() => undefined);
      }

    const importSessionId = `plugin:${JSON.stringify({
      version: 1,
      data: { sessionId: newSessionId },
    })}`;
    return { importSessionId, keptTurns, totalTurns };
  } catch (error) {
    for (const filePath of createdFiles) {
      await rm(filePath, { force: true }).catch(() => undefined);
    }
    throw error;
  }
}

// ============================================================================
// Pi (JSONL session tree in ~/.pi/agent/sessions)
// ============================================================================

async function findPiSessionFile(
  sessionId: string,
  nativeHandle?: string | null,
): Promise<string> {
  if (nativeHandle && existsSync(nativeHandle)) return nativeHandle;
  const piBase = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
  const sessionsRoot = path.join(piBase, "sessions");
  if (!existsSync(sessionsRoot)) {
    throw new Error(`Pi sessions directory not found: ${sessionsRoot}`);
  }
  const suffix = `_${sessionId}.jsonl`;
  const dirs = await readdir(sessionsRoot, { withFileTypes: true });
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const sub = path.join(sessionsRoot, dir.name);
    const files = await readdir(sub);
    const match = files.find((name) => name.endsWith(suffix) || name === `${sessionId}.jsonl`);
    if (match) return path.join(sub, match);
  }
  throw new Error(`Pi session file not found for session ${sessionId}`);
}

export async function forkPiSession(
  sourceSessionId: string,
  nativeHandle: string | null | undefined,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  const sourceFile = await findPiSessionFile(sourceSessionId, nativeHandle);
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  if (lines.length === 0) {
    throw new Error(`Pi session file is empty: ${sourceFile}`);
  }

  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const header = entries[0]!;
  // Pi stores sessions as a parentId tree; walk the active branch from the last entry back to root
  // so dead/rewound branches do not throw off turn numbering or become the resumed leaf.
  const byId = new Map<string, Record<string, unknown>>();
  for (let i = 1; i < entries.length; i += 1) {
    const id = entries[i]!.id;
    if (typeof id === "string") byId.set(id, entries[i]!);
  }

  let activeBranch: Record<string, unknown>[];
  const lastEntry = entries[entries.length - 1]!;
  if (entries.length > 1 && typeof lastEntry.id === "string") {
    const chain: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    let cur: Record<string, unknown> | undefined = lastEntry;
    while (cur) {
      const id = typeof cur.id === "string" ? cur.id : null;
      if (id && seen.has(id)) break;
      if (id) seen.add(id);
      chain.push(cur);
      const pid: string | null = typeof cur.parentId === "string" ? cur.parentId : null;
      cur = pid ? byId.get(pid) : undefined;
    }
    chain.reverse();
    activeBranch = chain;
  } else {
    activeBranch = entries.slice(1);
  }

  const userIndices: number[] = [];
  for (let i = 0; i < activeBranch.length; i += 1) {
    const entry = activeBranch[i]!;
    const msg = entry.message as { role?: unknown } | undefined;
    if (entry.type === "message" && msg?.role === "user") {
      userIndices.push(i);
    }
  }

  const totalTurns = userIndices.length;
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
  const endIdx = keptTurns < totalTurns ? userIndices[keptTurns]! : activeBranch.length;
  const keptBranch = activeBranch.slice(0, endIdx);

  // Drop dangling assistant toolCall messages that lack matching toolResult entries.
  while (keptBranch.length > 0) {
    const last = keptBranch[keptBranch.length - 1]!;
    const msg = last.message as { role?: unknown; content?: unknown } | undefined;
    if (last.type === "message" && msg?.role === "assistant" && Array.isArray(msg.content)) {
      const hasToolCall = msg.content.some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "toolCall",
      );
      if (hasToolCall) {
        keptBranch.pop();
        continue;
      }
    }
    break;
  }

  const newSessionId = randomUUID();
  const nowIso = new Date().toISOString();
  const kept = [{ ...header, id: newSessionId, timestamp: nowIso }, ...keptBranch];

  const slug = nowIso.replace(/[:.]/g, "-");
  const targetFile = path.join(path.dirname(sourceFile), `${slug}_${newSessionId}.jsonl`);
  await writeFile(targetFile, `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`, {
    flag: "wx",
    mode: 0o600,
  });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// Codex (JSONL rollouts in ~/.codex/sessions or account-switcher homes)
// ============================================================================

async function walkFindFile(
  rootDir: string,
  predicate: (filename: string) => boolean,
  maxDepth: number,
): Promise<string | null> {
  if (maxDepth < 0 || !existsSync(rootDir)) return null;
  let items;
  try {
    items = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const item of items) {
    const full = path.join(rootDir, item.name);
    if (item.isFile() && predicate(item.name)) return full;
    if (item.isDirectory()) {
      const found = await walkFindFile(full, predicate, maxDepth - 1);
      if (found) return found;
    }
  }
  return null;
}

async function findCodexRollout(sessionId: string): Promise<{ filePath: string; codexHome: string }> {
  const homes: string[] = [];
  if (process.env.CODEX_HOME) homes.push(process.env.CODEX_HOME);
  homes.push(path.join(homedir(), ".codex"));
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const accountHomesDir = path.join(paseoHome, "paseo-accounts", "homes");
  if (existsSync(accountHomesDir)) {
    try {
      const entries = await readdir(accountHomesDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isDirectory()) homes.push(path.join(accountHomesDir, e.name));
      }
    } catch {
      // Ignore unreadable account homes.
    }
  }

  const suffix = `-${sessionId}.jsonl`;
  const matchRollout = (name: string) => name.startsWith("rollout-") && name.endsWith(suffix);

  for (const home of homes) {
    for (const subdir of ["sessions", "archived_sessions"]) {
      const found = await walkFindFile(path.join(home, subdir), matchRollout, 5);
      if (found) return { filePath: found, codexHome: home };
    }
  }
  throw new Error(`Codex rollout file not found for session ${sessionId}`);
}

export async function forkCodexSession(
  sourceSessionId: string,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  const { filePath: sourceFile, codexHome } = await findCodexRollout(sourceSessionId);
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  if (lines.length === 0) {
    throw new Error(`Codex rollout file is empty: ${sourceFile}`);
  }

  const parsed = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const taskStartIndices: number[] = [];
  const fallbackUserIndices: number[] = [];
  for (let i = 1; i < parsed.length; i += 1) {
    const entry = parsed[i]!;
    const payload = (entry.payload ?? {}) as Record<string, unknown>;
    if (entry.type === "event_msg" && payload.type === "task_started") {
      taskStartIndices.push(i);
    } else if (
      entry.type === "response_item" &&
      payload.type === "message" &&
      payload.role === "user" &&
      Array.isArray(payload.content)
    ) {
      const firstText = payload.content.find(
        (c): c is { text: string } =>
          typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
      )?.text;
      if (firstText && !firstText.trimStart().startsWith("<environment_context>")) {
        fallbackUserIndices.push(i);
      }
    }
  }

  const turnStarts = taskStartIndices.length > 0 ? taskStartIndices : fallbackUserIndices;
  const totalTurns = turnStarts.length;
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
  const endLine = keptTurns < totalTurns ? turnStarts[keptTurns]! : lines.length;

  const newSessionId = randomUUID();
  const keptLines = lines.slice(0, endLine).map((ln) => ln.replaceAll(sourceSessionId, newSessionId));
  const now = new Date();
  const yyyy = String(now.getUTCFullYear());
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(now.getUTCDate()).padStart(2, "0");
  const nowSlug = now.toISOString().slice(0, 19).replace(/:/g, "-");
  // Always write active forks under sessions/YYYY/MM/DD so Codex can resume even when forked from an archived session.
  const targetDir = path.join(codexHome, "sessions", yyyy, mm, dd);
  await mkdir(targetDir, { recursive: true });
  const targetFile = path.join(targetDir, `rollout-${nowSlug}-${newSessionId}.jsonl`);
  await writeFile(targetFile, `${keptLines.join("\n")}\n`, { flag: "wx", mode: 0o600 });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// Claude Code (JSONL transcript in ~/.claude/projects)
// ============================================================================

async function findClaudeTranscript(sessionId: string, cwd: string): Promise<string> {
  const projectsDir = path.join(homedir(), ".claude", "projects");
  const encoded = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
  const expected = path.join(projectsDir, encoded, `${sessionId}.jsonl`);
  if (existsSync(expected)) return expected;
  if (existsSync(projectsDir)) {
    const dirs = await readdir(projectsDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const candidate = path.join(projectsDir, dir.name, `${sessionId}.jsonl`);
      if (existsSync(candidate)) return candidate;
    }
  }
  throw new Error(`Claude Code transcript not found for session ${sessionId}`);
}

function isClaudeToolResultOnly(entry: Record<string, unknown>): boolean {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result",
  );
}

export async function forkClaudeSession(
  sourceSessionId: string,
  cwd: string,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  const sourceFile = await findClaudeTranscript(sourceSessionId, cwd);
  const raw = await readFile(sourceFile, "utf8");
  const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
  const entries = lines.map((line, i) => {
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch (error) {
      throw new Error(`Invalid JSON on line ${i + 1} of ${sourceFile}`, { cause: error });
    }
  });

  const userIndices: number[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (
      entry.type === "user" &&
      entry.isSidechain !== true &&
      entry.isMeta !== true &&
      !isClaudeToolResultOnly(entry)
    ) {
      userIndices.push(i);
    }
  }

  const totalTurns = userIndices.length;
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
  const endLine = keptTurns < totalTurns ? userIndices[keptTurns]! : entries.length;
  const newSessionId = randomUUID();
  const kept = entries.slice(0, endLine).map((entry) =>
    entry.sessionId === sourceSessionId ? { ...entry, sessionId: newSessionId } : entry,
  );

  // Append synthetic failed tool_result for any unfinished tool_use calls on the last assistant message.
  const assistantEntries = kept.filter((e) => e.type === "assistant" && e.isSidechain !== true);
  const lastAssistantMsgId = (assistantEntries.at(-1)?.message as { id?: unknown } | undefined)?.id;
  if (lastAssistantMsgId !== undefined) {
    const answered = new Set<unknown>();
    for (const e of kept) {
      if (e.type !== "user") continue;
      const content = (e.message as { content?: unknown } | undefined)?.content;
      if (!Array.isArray(content)) continue;
      for (const b of content) {
        if (typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result") {
          answered.add((b as { tool_use_id?: unknown }).tool_use_id);
        }
      }
    }
    const pendingToolIds: string[] = [];
    for (const e of assistantEntries) {
      const msg = e.message as { id?: unknown; content?: unknown } | undefined;
      if (msg?.id !== lastAssistantMsgId || !Array.isArray(msg.content)) continue;
      for (const b of msg.content) {
        if (
          typeof b === "object" &&
          b !== null &&
          (b as { type?: unknown }).type === "tool_use" &&
          typeof (b as { id?: unknown }).id === "string" &&
          !answered.has((b as { id?: unknown }).id)
        ) {
          pendingToolIds.push((b as { id: string }).id);
        }
      }
    }
    if (pendingToolIds.length > 0) {
      const leaf = [...kept]
        .reverse()
        .find((e) => typeof e.uuid === "string" && e.isSidechain !== true);
      const lastMsg = [...kept].reverse().find((e) => e.type === "user" || e.type === "assistant");
      if (leaf && lastMsg) {
        kept.push({
          parentUuid: leaf.uuid,
          isSidechain: false,
          userType: lastMsg.userType,
          cwd: lastMsg.cwd,
          sessionId: newSessionId,
          version: lastMsg.version,
          gitBranch: lastMsg.gitBranch,
          type: "user",
          uuid: randomUUID(),
          timestamp: new Date().toISOString(),
          message: {
            role: "user",
            content: pendingToolIds.map((id) => ({
              type: "tool_result",
              tool_use_id: id,
              content: "Cancelled at fork point.",
              is_error: true,
            })),
          },
        });
      }
    }
  }

  const targetFile = path.join(path.dirname(sourceFile), `${newSessionId}.jsonl`);
  await writeFile(targetFile, `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`, {
    flag: "wx",
    mode: 0o600,
  });

  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

// ============================================================================
// OpenCode (v2 local HTTP service API + SQLite fallback for v2/v1 opencode.db)
// ============================================================================

const OPENCODE_ID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastOpenCodeIdTs = 0;
let openCodeIdCounter = 0;

function createOpenCodeId(prefix: "ses" | "msg" | "prt", descending: boolean): string {
  const now = Date.now();
  if (now !== lastOpenCodeIdTs) {
    lastOpenCodeIdTs = now;
    openCodeIdCounter = 0;
  }
  openCodeIdCounter += 1;
  const current = BigInt(now) * 0x1000n + BigInt(openCodeIdCounter);
  const value = descending ? ~current : current;
  let timeHex = "";
  for (let i = 0; i < 6; i += 1) {
    timeHex += Number((value >> BigInt(40 - 8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  }
  const rand = randomBytes(14);
  let suffix = "";
  for (const byte of rand) {
    suffix += OPENCODE_ID_CHARS[byte % 62];
  }
  return `${prefix}_${timeHex}${suffix}`;
}

interface OpenCodeServerInfo {
  url: string;
  password?: string;
}

function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

async function discoverOpenCodeServer(): Promise<OpenCodeServerInfo | null> {
  // 1. Explicit environment override (matches Paseo's OpenCode v2 resolution order).
  if (process.env.PASEO_OPENCODE_SERVER_URL) {
    return {
      url: process.env.PASEO_OPENCODE_SERVER_URL.replace(/\/+$/, ""),
      ...(process.env.PASEO_OPENCODE_SERVER_PASSWORD
        ? { password: process.env.PASEO_OPENCODE_SERVER_PASSWORD }
        : {}),
    };
  }

  // 2. Paseo provider config env overrides in $PASEO_HOME/config.json.
  let configuredStateHome: string | undefined;
  try {
    const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
    const cfg = JSON.parse(await readFile(path.join(paseoHome, "config.json"), "utf8")) as {
      providers?: { opencode?: { env?: Record<string, string> } };
    };
    const env = cfg.providers?.opencode?.env;
    if (env?.PASEO_OPENCODE_SERVER_URL) {
      return {
        url: env.PASEO_OPENCODE_SERVER_URL.replace(/\/+$/, ""),
        ...(env.PASEO_OPENCODE_SERVER_PASSWORD
          ? { password: env.PASEO_OPENCODE_SERVER_PASSWORD }
          : {}),
      };
    }
    if (env?.XDG_STATE_HOME) configuredStateHome = env.XDG_STATE_HOME;
  } catch {
    // Ignore unreadable Paseo config.
  }

  // 3. Discovered local OpenCode background service ($XDG_STATE_HOME/opencode/service.json).
  const stateHome =
    configuredStateHome ?? process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state");
  const serviceFile = path.join(stateHome, "opencode", "service.json");
  if (!existsSync(serviceFile)) return null;
  try {
    const info = JSON.parse(await readFile(serviceFile, "utf8")) as {
      url?: unknown;
      password?: unknown;
      auth?: { password?: unknown };
    };
    if (typeof info.url !== "string" || !isLoopbackUrl(info.url)) return null;
    const password =
      typeof info.password === "string"
        ? info.password
        : typeof info.auth?.password === "string"
          ? info.auth.password
          : undefined;
    return {
      url: info.url.replace(/\/+$/, ""),
      ...(password ? { password } : {}),
    };
  } catch {
    return null;
  }
}

function openCodeAuthHeaders(server: OpenCodeServerInfo, jsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {};
  if (server.password) {
    headers.Authorization = `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`;
  }
  if (jsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function forkOpenCodeViaHttp(
  server: OpenCodeServerInfo,
  sourceSessionId: string,
  cutoffTurn?: number,
): Promise<NativeForkResult | null> {
  const headers = openCodeAuthHeaders(server);
  const encSid = encodeURIComponent(sourceSessionId);

  // Confirm session exists on this OpenCode v2 server; fall back to SQLite if unreachable.
  let probe: Response;
  try {
    probe = await fetchWithTimeout(`${server.url}/api/session/${encSid}`, { headers }, 4000);
  } catch {
    return null;
  }
  if (!probe.ok) return null;

  // Paginate ascending messages (OpenCode rejects combining cursor with order).
  const allMessages: Array<{ id: string; type: string }> = [];
  let cursor: string | undefined;
  for (let pageIdx = 0; pageIdx < 100; pageIdx += 1) {
    const qs = cursor
      ? `cursor=${encodeURIComponent(cursor)}&limit=100`
      : "order=asc&limit=100";
    const resp = await fetchWithTimeout(
      `${server.url}/api/session/${encSid}/message?${qs}`,
      { headers },
      8000,
    );
    if (!resp.ok) {
      throw new Error(`OpenCode message list failed (${resp.status}).`);
    }
    const payload = (await resp.json()) as {
      data?: Array<{ id?: unknown; type?: unknown }>;
      cursor?: { next?: string | null };
    };
    for (const item of payload.data ?? []) {
      if (typeof item.id === "string" && typeof item.type === "string") {
        allMessages.push({ id: item.id, type: item.type });
      }
    }
    cursor = payload.cursor?.next ?? undefined;
    if (!cursor) break;
  }

  const userMessages = allMessages.filter((m) => m.type === "user");
  const totalTurns = userMessages.length;
  const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
  const before = keptTurns < totalTurns ? userMessages[keptTurns]!.id : undefined;

  const forkResp = await fetchWithTimeout(
    `${server.url}/api/session/${encSid}/fork`,
    {
      method: "POST",
      headers: openCodeAuthHeaders(server, true),
      body: JSON.stringify(before ? { before } : {}),
    },
    15_000,
  );
  if (!forkResp.ok) {
    const detail = await forkResp.text().catch(() => "");
    throw new Error(`OpenCode session fork failed (${forkResp.status})${detail ? `: ${detail}` : ""}`);
  }
  const forked = (await forkResp.json()) as { data?: { id?: unknown }; id?: unknown };
  const newSessionId =
    typeof forked.data?.id === "string"
      ? forked.data.id
      : typeof forked.id === "string"
        ? forked.id
        : null;
  if (!newSessionId) {
    throw new Error("OpenCode session fork response did not include a session ID.");
  }
  return { importSessionId: newSessionId, keptTurns, totalTurns };
}

export async function renameOpenCodeSessionBestEffort(
  sessionId: string,
  title: string,
): Promise<void> {
  const server = await discoverOpenCodeServer();
  if (!server) return;
  try {
    await fetchWithTimeout(
      `${server.url}/api/session/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        headers: openCodeAuthHeaders(server, true),
        body: JSON.stringify({ title }),
      },
      4000,
    );
  } catch {
    // Best-effort title sync for OpenCode's own session list.
  }
}

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name?: string } | undefined;
  return Boolean(row?.name);
}

function insertRowFromObject(
  db: DatabaseSync,
  table: string,
  row: Record<string, unknown>,
): void {
  const cols = Object.keys(row);
  const colList = cols.map((c) => `"${c}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const values = cols.map((c) => row[c] as string | number | Uint8Array | null);
  db.prepare(`INSERT INTO "${table}" (${colList}) VALUES (${placeholders})`).run(...values);
}

function forkOpenCodeViaSqlite(
  sourceSessionId: string,
  cutoffTurn?: number,
): NativeForkResult {
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share");
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  if (!existsSync(dbPath)) {
    throw new Error(`OpenCode database not found: ${dbPath}`);
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();

      // OpenCode v2 schema (`session_v2`, `session_message`, `session_part`).
      if (sqliteTableExists(db, "session_v2")) {
        const srcSession = db
          .prepare("SELECT * FROM session_v2 WHERE id = ?")
          .get(sourceSessionId) as Record<string, unknown> | undefined;
        if (srcSession) {
          const allMsgs = db
            .prepare("SELECT * FROM session_message WHERE session_id = ? ORDER BY seq ASC")
            .all(sourceSessionId) as Array<Record<string, unknown>>;
          const userMsgs = allMsgs.filter((m) => m.type === "user");
          const totalTurns = userMsgs.length;
          const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
          const cutSeq =
            keptTurns < totalTurns ? Number(userMsgs[keptTurns]!.seq) : Number.POSITIVE_INFINITY;
          const keptMsgs = allMsgs.filter((m) => Number(m.seq) < cutSeq);

          const newSessionId = createOpenCodeId("ses", true);
          const forkBoundary =
            keptTurns < totalTurns
              ? JSON.stringify({ type: "before", messageID: String(userMsgs[keptTurns]!.id) })
              : keptMsgs.length > 0
                ? JSON.stringify({ type: "through", messageID: String(keptMsgs.at(-1)!.id) })
                : null;

          const nextSession: Record<string, unknown> = { ...srcSession };
          nextSession.id = newSessionId;
          nextSession.parent_id = null;
          if ("fork_session_id" in nextSession) nextSession.fork_session_id = sourceSessionId;
          if ("fork_boundary" in nextSession) nextSession.fork_boundary = forkBoundary;
          if ("share_url" in nextSession) nextSession.share_url = null;
          if ("revert" in nextSession) nextSession.revert = null;
          if ("time_created" in nextSession) nextSession.time_created = now;
          if ("time_updated" in nextSession) nextSession.time_updated = now;
          if ("time_compacting" in nextSession) nextSession.time_compacting = null;
          if ("time_archived" in nextSession) nextSession.time_archived = null;
          if ("time_suspended" in nextSession) nextSession.time_suspended = null;
          if ("time_busy" in nextSession) nextSession.time_busy = null;
          if ("time_idle" in nextSession) nextSession.time_idle = now;
          insertRowFromObject(db, "session_v2", nextSession);

          const msgIdMap = new Map<string, string>();
          let maxSeq = 0;
          for (const msg of keptMsgs) {
            const oldId = String(msg.id);
            const seq = Number(msg.seq);
            if (seq > maxSeq) maxSeq = seq;
            const newMsgId = `${createOpenCodeId("msg", false)}_${seq}`;
            msgIdMap.set(oldId, newMsgId);
            insertRowFromObject(db, "session_message", {
              ...msg,
              id: newMsgId,
              session_id: newSessionId,
            });
          }

          if (sqliteTableExists(db, "session_part")) {
            const parts = db
              .prepare("SELECT * FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
              .all(sourceSessionId) as Array<Record<string, unknown>>;
            for (const part of parts) {
              const mappedMsgId = msgIdMap.get(String(part.message_id));
              if (!mappedMsgId) continue;
              insertRowFromObject(db, "session_part", {
                ...part,
                message_id: mappedMsgId,
                session_id: newSessionId,
              });
            }
          }

          if (sqliteTableExists(db, "blob_ref")) {
            const refs = db
              .prepare("SELECT * FROM blob_ref WHERE session_id = ?")
              .all(sourceSessionId) as Array<Record<string, unknown>>;
            for (const ref of refs) {
              const mappedMsgId = msgIdMap.get(String(ref.message_id));
              if (!mappedMsgId) continue;
              insertRowFromObject(db, "blob_ref", {
                ...ref,
                session_id: newSessionId,
                message_id: mappedMsgId,
              });
            }
          }

          if (sqliteTableExists(db, "instruction_entry")) {
            const entries = db
              .prepare("SELECT * FROM instruction_entry WHERE session_id = ?")
              .all(sourceSessionId) as Array<Record<string, unknown>>;
            for (const entry of entries) {
              insertRowFromObject(db, "instruction_entry", {
                ...entry,
                session_id: newSessionId,
              });
            }
          }

          const nextSeq = maxSeq + 1;
          if (sqliteTableExists(db, "instruction_state")) {
            const st = db
              .prepare("SELECT * FROM instruction_state WHERE session_id = ?")
              .get(sourceSessionId) as Record<string, unknown> | undefined;
            if (st) {
              insertRowFromObject(db, "instruction_state", {
                ...st,
                session_id: newSessionId,
                epoch_start: nextSeq,
                through_seq: nextSeq,
              });
            }
          }

          if (sqliteTableExists(db, "event_sequence")) {
            insertRowFromObject(db, "event_sequence", {
              aggregate_id: newSessionId,
              seq: nextSeq,
              owner_id: null,
            });
          }

          db.exec("COMMIT");
          return { importSessionId: newSessionId, keptTurns, totalTurns };
        }
      }

      // Legacy OpenCode v1 schema (`session`, `message`, `part`).
      if (sqliteTableExists(db, "session")) {
        const srcSession = db
          .prepare("SELECT * FROM session WHERE id = ?")
          .get(sourceSessionId) as Record<string, unknown> | undefined;
        if (srcSession) {
          const allMsgs = db
            .prepare("SELECT * FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC")
            .all(sourceSessionId) as Array<Record<string, unknown>>;

          const userIndices: number[] = [];
          for (let i = 0; i < allMsgs.length; i += 1) {
            try {
              const parsed = JSON.parse(String(allMsgs[i]!.data)) as { role?: unknown };
              if (parsed.role === "user") userIndices.push(i);
            } catch {
              // Ignore malformed data rows.
            }
          }

          const totalTurns = userIndices.length;
          const keptTurns = resolveCutoff(totalTurns, cutoffTurn);
          const endIdx = keptTurns < totalTurns ? userIndices[keptTurns]! : allMsgs.length;
          const keptMsgs = allMsgs.slice(0, endIdx);

          const newSessionId = createOpenCodeId("ses", true);
          const nextSession: Record<string, unknown> = { ...srcSession };
          nextSession.id = newSessionId;
          nextSession.parent_id = null;
          if ("share_url" in nextSession) nextSession.share_url = null;
          if ("revert" in nextSession) nextSession.revert = null;
          if ("time_created" in nextSession) nextSession.time_created = now;
          if ("time_updated" in nextSession) nextSession.time_updated = now;
          if ("time_compacting" in nextSession) nextSession.time_compacting = null;
          if ("time_archived" in nextSession) nextSession.time_archived = null;
          insertRowFromObject(db, "session", nextSession);

          const msgIdMap = new Map<string, string>();
          for (const msg of keptMsgs) {
            msgIdMap.set(String(msg.id), createOpenCodeId("msg", false));
          }

          for (const msg of keptMsgs) {
            const oldId = String(msg.id);
            const newId = msgIdMap.get(oldId)!;
            let dataStr = String(msg.data);
            try {
              const parsed = JSON.parse(dataStr) as Record<string, unknown>;
              if (typeof parsed.parentID === "string" && msgIdMap.has(parsed.parentID)) {
                parsed.parentID = msgIdMap.get(parsed.parentID);
                dataStr = JSON.stringify(parsed);
              }
            } catch {
              // Keep raw data if non-JSON.
            }
            insertRowFromObject(db, "message", {
              ...msg,
              id: newId,
              session_id: newSessionId,
              data: dataStr,
            });
          }

          if (sqliteTableExists(db, "part")) {
            const parts = db
              .prepare("SELECT * FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC")
              .all(sourceSessionId) as Array<Record<string, unknown>>;
            for (const part of parts) {
              const mappedMsgId = msgIdMap.get(String(part.message_id));
              if (!mappedMsgId) continue;
              insertRowFromObject(db, "part", {
                ...part,
                id: createOpenCodeId("prt", false),
                message_id: mappedMsgId,
                session_id: newSessionId,
              });
            }
          }

          db.exec("COMMIT");
          return { importSessionId: newSessionId, keptTurns, totalTurns };
        }
      }

      throw new Error(`OpenCode session not found in ${dbPath}: ${sourceSessionId}`);
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

export async function forkOpenCodeSession(
  sourceSessionId: string,
  cutoffTurn?: number,
): Promise<NativeForkResult> {
  const server = await discoverOpenCodeServer();
  if (server) {
    const viaHttp = await forkOpenCodeViaHttp(server, sourceSessionId, cutoffTurn);
    if (viaHttp) return viaHttp;
  }
  return forkOpenCodeViaSqlite(sourceSessionId, cutoffTurn);
}

// ============================================================================
// Paseo Timeline Attachment Restoration ($PASEO_HOME/paseo.db)
// ============================================================================

export interface UserTurnAttachments {
  text: string;
  images: readonly Record<string, unknown>[];
  attachments: readonly Record<string, unknown>[];
}

interface ParsedTargetUserRow {
  seqStart: number;
  parsed: Record<string, unknown>;
  item: Record<string, unknown>;
  normText: string;
}

function normalizeTurnText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function pairUserTurns(
  sourceTurns: readonly UserTurnAttachments[],
  targetRows: readonly ParsedTargetUserRow[],
): Array<{ source: UserTurnAttachments; target: ParsedTargetUserRow }> {
  if (sourceTurns.length === targetRows.length) {
    return targetRows.map((target, idx) => ({ source: sourceTurns[idx]!, target }));
  }

  // Monotonic text-based fallback if a provider skipped or inserted a turn on import.
  const sourceNorms = sourceTurns.map((s) => normalizeTurnText(s.text));
  const pairs: Array<{ source: UserTurnAttachments; target: ParsedTargetUserRow }> = [];
  let cursor = 0;

  for (const target of targetRows) {
    if (cursor >= sourceTurns.length) break;
    const tgtNorm = target.normText;
    let matchIdx = -1;

    if (tgtNorm.length > 0) {
      for (let i = cursor; i < sourceTurns.length; i += 1) {
        if (sourceNorms[i] === tgtNorm) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx === -1) {
        for (let i = cursor; i < sourceTurns.length; i += 1) {
          const srcNorm = sourceNorms[i]!;
          if (
            (srcNorm.length >= 12 && tgtNorm.includes(srcNorm)) ||
            (tgtNorm.length >= 12 && srcNorm.includes(tgtNorm))
          ) {
            matchIdx = i;
            break;
          }
        }
      }
    } else {
      for (let i = cursor; i < sourceTurns.length; i += 1) {
        if (sourceNorms[i] === "") {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx !== -1) {
      pairs.push({ source: sourceTurns[matchIdx]!, target });
      cursor = matchIdx + 1;
    }
  }

  return pairs;
}

/**
 * Restores Paseo-persisted `item.images` (and `item.attachments` if present) onto imported
 * `user_message` rows in `$PASEO_HOME/paseo.db` because provider session importers omit Paseo
 * upload metadata. Leaves `text`, `messageId`, and `providerPromptText` untouched so provider
 * history reconciliation never diverges.
 */
export function restoreTimelineUserAttachments(
  targetAgentId: string,
  sourceTurns: readonly UserTurnAttachments[],
): number {
  const hasAny = sourceTurns.some((t) => t.images.length > 0 || t.attachments.length > 0);
  if (!hasAny) return 0;

  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const dbPath = path.join(paseoHome, "paseo.db");
  if (!existsSync(dbPath)) return 0;

  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const scope = db
        .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL")
        .get(targetAgentId) as { id?: number } | undefined;
      if (!scope || typeof scope.id !== "number") {
        db.exec("ROLLBACK");
        return 0;
      }

      const rawRows = db
        .prepare(
          "SELECT seq_start, row FROM timeline_rows WHERE scope_id = ? AND item_type = 'user_message' AND retired_by IS NULL ORDER BY seq_start ASC",
        )
        .all(scope.id) as Array<{ seq_start: number; row: string }>;

      const targetRows: ParsedTargetUserRow[] = [];
      for (const raw of rawRows) {
        try {
          const parsed = JSON.parse(raw.row) as Record<string, unknown>;
          const item = parsed.item as Record<string, unknown> | undefined;
          if (!item || typeof item !== "object" || item.type !== "user_message") continue;
          targetRows.push({
            seqStart: raw.seq_start,
            parsed,
            item,
            normText: normalizeTurnText(typeof item.text === "string" ? item.text : ""),
          });
        } catch {
          // Skip malformed timeline row JSON.
        }
      }

      if (targetRows.length === 0) {
        db.exec("ROLLBACK");
        return 0;
      }

      const updateStmt = db.prepare(
        "UPDATE timeline_rows SET row = ? WHERE scope_id = ? AND seq_start = ?",
      );
      let patched = 0;

      for (const { source, target } of pairUserTurns(sourceTurns, targetRows)) {
        let changed = false;
        if (
          source.images.length > 0 &&
          (!Array.isArray(target.item.images) || target.item.images.length === 0)
        ) {
          target.item.images = [...source.images];
          changed = true;
        }
        if (
          source.attachments.length > 0 &&
          (!Array.isArray(target.item.attachments) || target.item.attachments.length === 0)
        ) {
          target.item.attachments = [...source.attachments];
          changed = true;
        }
        if (changed) {
          updateStmt.run(JSON.stringify(target.parsed), scope.id, target.seqStart);
          patched += 1;
        }
      }

      db.exec("COMMIT");
      return patched;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure.
      }
      throw error;
    }
  } finally {
    db.close();
  }
}
