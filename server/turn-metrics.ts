import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  isSupportedProvider,
  type ContextWindowData,
  type FallbackUsageReport,
  type TurnMetricsEntry,
  type UsageBalanceCard,
  type UsageWindowCard,
} from "../shared/contracts";
import {
  computeStagedCutUsedTokens,
  estimateBaseOverheadTokens,
  estimateTextTokens,
  estimateTimelineConversationTokens,
} from "../shared/context-window-estimate";
import {
  buildPiTurnMetrics,
  cacheHitTone,
  computeCacheHitPercent,
  formatMetricCost,
  formatTokenPair,
  mergePiTurnMetrics,
  normalizeEffortTag,
  normalizeSessionMetricsToOpenCode,
  normalizeTurnMetricsToPi,
  totalIntervalsMs,
  type MeasuredTurnData,
  type TurnMetricRow,
} from "../shared/turn-metrics";
import {
  buildContextPromptFromEntries,
  computeNeedsSync,
  getStoredContextRecord,
  resolveAnchorStartIndex,
  type ContextTimelineEntry,
} from "./context-window";
import {
  findClaudeTranscript,
  findCodexRollout,
  findPiSessionFile,
  findPreResetBackup,
  getAntigravitlySessionPath,
  type OpenCodePreResetBackup,
} from "./forkers";
import { withLocalDaemon } from "./local-daemon";

export interface NativeTurnStats {
  turnIndex: number;
  userText?: string;
  userMessageId?: string;
  startedAtMs?: number | null;
  endedAtMs?: number | null;
  hasOutput: boolean;
  data: MeasuredTurnData;
  configuredModel?: string | null;
  sessionProvider?: string | null;
  sessionApi?: string | null;
  lastStepContextTokens?: number | null;
  firstStepPromptTokens?: number | null;
  lastStepCacheHitPct?: number | null;
  modelContextWindow?: number | null;
}

export interface TimelineTurnTarget {
  turnNumber: number;
  provider: string;
  segmentIndex: number;
  boundarySeq?: number;
  boundarySeqStart?: number;
  boundaryMessageId?: string;
  boundaryTimestamp?: string;
  userText: string;
  userMessageIds: readonly string[];
  userTimestampMs: number | null;
  existingMetrics?: readonly unknown[];
}

export interface MetricsSegmentInput {
  provider: string;
  rawSessionId: string | null;
  nativeHandle: string | null;
  switchSeq?: number | null;
  localTurnCount?: number;
}

interface CacheEntry {
  signature: string;
  turns: NativeTurnStats[];
}

const MAX_CACHE_ENTRIES = 32;
const parsedSessionCache = new Map<string, CacheEntry>();

function getFileSignature(filePath: string, includeWal = false): string | null {
  try {
    const st = statSync(filePath);
    let sig = `${st.mtimeMs}:${st.size}`;
    if (includeWal) {
      const walPath = `${filePath}-wal`;
      if (existsSync(walPath)) {
        try {
          const wst = statSync(walPath);
          sig += `|${wst.mtimeMs}:${wst.size}`;
        } catch {
          // Ignore transient WAL stat failure.
        }
      }
    }
    return sig;
  } catch {
    return null;
  }
}

function getCached(cacheKey: string, signature: string | null): NativeTurnStats[] | null {
  if (!signature) return null;
  const hit = parsedSessionCache.get(cacheKey);
  if (!hit || hit.signature !== signature) return null;
  parsedSessionCache.delete(cacheKey);
  parsedSessionCache.set(cacheKey, hit);
  return hit.turns;
}

function setCached(cacheKey: string, signature: string | null, turns: NativeTurnStats[]): void {
  if (!signature) return;
  if (parsedSessionCache.has(cacheKey)) parsedSessionCache.delete(cacheKey);
  parsedSessionCache.set(cacheKey, { signature, turns });
  if (parsedSessionCache.size > MAX_CACHE_ENTRIES) {
    const oldest = parsedSessionCache.keys().next().value;
    if (oldest !== undefined) parsedSessionCache.delete(oldest);
  }
}

function parseIsoMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "")
    .replace(/<forkly-active-context>[\s\S]*?(?:<\/forkly-active-context>|$)\s*/g, "")
    .replace(/<chat-history-summary>[\s\S]*?<\/chat-history-summary>\s*/g, "")
    .replace(/<USER_REQUEST>|<\/USER_REQUEST>/g, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts only the actual user message string from an Antigravity `step_type = 14` protobuf
 * payload (`f19.f2` on modern steps, `f19.f3[].f1` on legacy steps), ignoring `f19.f12` system
 * context envelopes (which embed `<forkly-active-context>` prior turns and workspace metadata).
 */
function extractAntigravityUserPrompt(buf: Buffer): string {
  const walkWire2 = (src: Buffer, onField: (fieldNum: number, slice: Buffer) => void): boolean => {
    let pos = 0;
    while (pos < src.length) {
      let tag = 0;
      let shift = 0;
      while (pos < src.length) {
        const b = src[pos++]!;
        tag |= (b & 0x7f) << shift;
        if (!(b & 0x80)) break;
        shift += 7;
        if (shift > 35) return false;
      }
      const field = tag >>> 3;
      const wire = tag & 7;
      if (field === 0 || wire > 5) return false;
      if (wire === 0) {
        let s = 0;
        while (pos < src.length) {
          const b = src[pos++]!;
          if (!(b & 0x80)) break;
          s += 7;
          if (s > 70) return false;
        }
      } else if (wire === 1) {
        if (pos + 8 > src.length) return false;
        pos += 8;
      } else if (wire === 2) {
        let len = 0;
        let s = 0;
        while (pos < src.length) {
          const b = src[pos++]!;
          len |= (b & 0x7f) << s;
          if (!(b & 0x80)) break;
          s += 7;
          if (s > 35) return false;
        }
        if (len < 0 || pos + len > src.length) return false;
        const slice = src.subarray(pos, pos + len);
        pos += len;
        onField(field, slice);
      } else if (wire === 5) {
        if (pos + 4 > src.length) return false;
        pos += 4;
      } else {
        return false;
      }
    }
    return true;
  };

  let f19: Buffer | null = null;
  const okTop = walkWire2(buf, (field, slice) => {
    if (field === 19 && f19 === null) f19 = slice;
  });

  if (okTop && f19) {
    let directPrompt: string | null = null;
    const itemTexts: string[] = [];
    const okInner = walkWire2(f19, (field, slice) => {
      if (field === 2 && directPrompt === null && slice.length > 0) {
        directPrompt = slice.toString("utf8");
      } else if (field === 3 && slice.length > 0) {
        walkWire2(slice, (subField, subSlice) => {
          if (subField === 1 && subSlice.length > 0) {
            itemTexts.push(subSlice.toString("utf8"));
          }
        });
      }
    });
    if (okInner) {
      if (directPrompt) return directPrompt;
      if (itemTexts.length > 0) return itemTexts.join("\n");
    }
  }

  return buf
    .toString("utf8")
    .replace(/<forkly-active-context>[\s\S]*?(?:<\/forkly-active-context>|$)/g, " ")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ");
}

// ============================================================================
// Antigravity (SQLite conversations/<sessionId>.db with protobuf metadata)
// ============================================================================

interface ProtoField {
  f: number;
  w: number;
  v?: number;
  s?: string;
  sub?: ProtoField[] | null;
}

function decodeProto(buf: Buffer, depth = 0): ProtoField[] | null {
  const out: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    let tag = 0;
    let shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++]!;
      tag |= (b & 0x7f) << shift;
      if (!(b & 0x80)) break;
      shift += 7;
      if (shift > 35) return null;
    }
    const field = tag >>> 3;
    const wire = tag & 7;
    if (field === 0 || wire > 5) return null;

    if (wire === 0) {
      let val = 0n;
      let s = 0n;
      while (pos < buf.length) {
        const b = buf[pos++]!;
        val |= BigInt(b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7n;
        if (s > 70n) return null;
      }
      out.push({
        f: field,
        w: 0,
        v: val <= 9007199254740991n ? Number(val) : Number.NaN,
      });
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return null;
      pos += 8;
      out.push({ f: field, w: 1 });
    } else if (wire === 2) {
      let len = 0;
      let s = 0;
      while (pos < buf.length) {
        const b = buf[pos++]!;
        len |= (b & 0x7f) << s;
        if (!(b & 0x80)) break;
        s += 7;
        if (s > 35) return null;
      }
      if (len < 0 || pos + len > buf.length) return null;
      const slice = buf.subarray(pos, pos + len);
      pos += len;
      let printable = len > 0;
      for (let i = 0; i < slice.length; i += 1) {
        const c = slice[i]!;
        if (!(c === 9 || c === 10 || c === 13 || (c >= 32 && c <= 126))) {
          printable = false;
          break;
        }
      }
      if (printable) {
        out.push({ f: field, w: 2, s: slice.toString("utf8") });
      } else if (depth < 4 && len > 0) {
        out.push({ f: field, w: 2, sub: decodeProto(slice, depth + 1) });
      } else {
        out.push({ f: field, w: 2 });
      }
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return null;
      pos += 4;
      out.push({ f: field, w: 5 });
    } else {
      return null;
    }
  }
  return out;
}

function protoFind(fields: readonly ProtoField[] | null | undefined, num: number): ProtoField | undefined {
  if (!Array.isArray(fields)) return undefined;
  return fields.find((item) => item.f === num);
}

function protoSub(fields: readonly ProtoField[] | null | undefined, num: number): ProtoField[] | null {
  const hit = protoFind(fields, num);
  return Array.isArray(hit?.sub) ? hit.sub : null;
}

function protoVarint(fields: readonly ProtoField[] | null | undefined, num: number): number | null {
  const hit = protoFind(fields, num);
  return typeof hit?.v === "number" && Number.isFinite(hit.v) && hit.v >= 0 ? hit.v : null;
}

function protoString(fields: readonly ProtoField[] | null | undefined, num: number): string | null {
  const hit = protoFind(fields, num);
  return typeof hit?.s === "string" && hit.s.length > 0 ? hit.s : null;
}

function protoTimestampOrDurationMs(sub: readonly ProtoField[] | null | undefined): number | null {
  if (!Array.isArray(sub) || sub.length === 0) return null;
  const secs = protoVarint(sub, 1) ?? 0;
  const nanos = protoVarint(sub, 2) ?? 0;
  return secs * 1000 + nanos / 1e6;
}

function extractAntigravityModelAndEffort(
  f1: readonly ProtoField[] | null | undefined,
): { model: string | null; effort: string | null } {
  const modelId = protoString(f1, 19);
  const modelLabel = protoString(f1, 21);
  let effort: string | null = null;
  if (modelLabel) {
    const paren = /\(([^()]+)\)\s*$/.exec(modelLabel.trim());
    if (paren?.[1]) effort = normalizeEffortTag(paren[1]);
  }
  if (modelId) {
    return { model: modelId, effort };
  }
  if (modelLabel) {
    const base = modelLabel.replace(/\s*\([^()]+\)\s*$/, "").trim();
    return { model: base || modelLabel, effort };
  }
  return { model: null, effort };
}

function readAntigravityDbTurns(dbPath: string): NativeTurnStats[] {
  if (!existsSync(dbPath)) return [];
  const sig = getFileSignature(dbPath, true);
  const cached = getCached(`agy:${dbPath}`, sig);
  if (cached) return cached;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const steps = db
      .prepare(
        "SELECT idx, step_type, metadata, CASE WHEN step_type = 14 THEN step_payload ELSE NULL END AS user_payload FROM steps ORDER BY idx ASC",
      )
      .all() as Array<{
      idx: number;
      step_type: number;
      metadata: Uint8Array | null;
      user_payload: Uint8Array | null;
    }>;

    const gens = db
      .prepare("SELECT idx, data FROM gen_metadata ORDER BY idx ASC")
      .all() as Array<{ idx: number; data: Uint8Array | null }>;

    const genByReqId = new Map<string, ProtoField[]>();
    const genList: Array<ProtoField[] | null> = [];
    for (const row of gens) {
      if (!row.data) {
        genList.push(null);
        continue;
      }
      const decoded = decodeProto(Buffer.from(row.data.buffer, row.data.byteOffset, row.data.byteLength));
      const f1 = protoSub(decoded, 1);
      genList.push(f1);
      const usage = protoSub(f1, 4);
      const reqId = protoString(usage, 7);
      if (reqId && f1) {
        genByReqId.set(reqId, f1);
      }
    }

    const userIndices: number[] = [];
    for (let i = 0; i < steps.length; i += 1) {
      if (steps[i]!.step_type === 14) userIndices.push(i);
    }

    const turns: NativeTurnStats[] = [];
    let globalPlannerIdx = 0;

    for (let t = 0; t < userIndices.length; t += 1) {
      const start = userIndices[t]!;
      const end = t + 1 < userIndices.length ? userIndices[t + 1]! : steps.length;
      const userStep = steps[start]!;
      const uMeta = userStep.metadata
        ? decodeProto(Buffer.from(userStep.metadata.buffer, userStep.metadata.byteOffset, userStep.metadata.byteLength))
        : null;
      const startedAtMs = protoTimestampOrDurationMs(protoSub(uMeta, 1));
      const userText = userStep.user_payload
        ? extractAntigravityUserPrompt(
            Buffer.from(
              userStep.user_payload.buffer,
              userStep.user_payload.byteOffset,
              userStep.user_payload.byteLength,
            ),
          )
        : "";

      let stepCount = 0;
      let modelMs = 0;
      let hasModelMs = false;
      let ttftSum = 0;
      let ttftCount = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let lastEndMs = startedAtMs;
      let model: string | null = null;
      let effort: string | null = null;
      const toolIntervals: Array<[number, number]> = [];

      for (let i = start + 1; i < end; i += 1) {
        const s = steps[i]!;
        const meta = s.metadata
          ? decodeProto(Buffer.from(s.metadata.buffer, s.metadata.byteOffset, s.metadata.byteLength))
          : null;
        if (!meta) continue;

        if (s.step_type === 15) {
          const reqId = protoString(meta, 35);
          const f1 = (reqId ? genByReqId.get(reqId) : undefined) ?? genList[globalPlannerIdx] ?? null;
          globalPlannerIdx += 1;

          const sStart = protoTimestampOrDurationMs(protoSub(meta, 1));
          const sFirst = protoTimestampOrDurationMs(protoSub(meta, 6));
          const sEnd = protoTimestampOrDurationMs(protoSub(meta, 8));
          const usage = protoSub(f1, 4) ?? protoSub(meta, 9);

          const uIn = protoVarint(usage, 2);
          const uOut = protoVarint(usage, 3);
          const uCW = protoVarint(usage, 4);
          const uCR = protoVarint(usage, 5);
          if (uIn !== null || uOut !== null || uCR !== null) {
            hasUsage = true;
            const sIn = uIn ?? 0;
            const sOut = uOut ?? 0;
            const sCW = uCW ?? 0;
            const sCR = uCR ?? 0;
            inputTokens += sIn;
            outputTokens += sOut;
            cacheWriteTokens += sCW;
            cacheReadTokens += sCR;
            const stepPrompt = sIn + sCR + sCW;
            const stepContext = stepPrompt + sOut;
            if (firstStepPromptTokens === null && stepPrompt > 0) {
              firstStepPromptTokens = stepPrompt;
            }
            if (stepContext > 0) {
              lastStepContextTokens = stepContext;
            }
            const stepCachePct = computeCacheHitPercent({ input: sIn, cacheRead: sCR, cacheWrite: sCW });
            if (stepCachePct !== null) {
              lastStepCacheHitPct = stepCachePct;
            }
          }

          if (usage || sEnd !== null) {
            stepCount += 1;
          }

          const ttft =
            protoTimestampOrDurationMs(protoSub(f1, 11)) ??
            (sFirst !== null && sStart !== null && sFirst >= sStart ? sFirst - sStart : null);
          const stream =
            protoTimestampOrDurationMs(protoSub(f1, 12)) ??
            (sEnd !== null && sFirst !== null && sEnd >= sFirst ? sEnd - sFirst : null);

          if (ttft !== null && ttft >= 0) {
            ttftSum += ttft;
            ttftCount += 1;
          }
          if (ttft !== null && stream !== null) {
            modelMs += ttft + stream;
            hasModelMs = true;
          } else if (sEnd !== null && sStart !== null && sEnd >= sStart) {
            modelMs += sEnd - sStart;
            hasModelMs = true;
          }

          if (sEnd !== null && (lastEndMs === null || sEnd > lastEndMs)) {
            lastEndMs = sEnd;
          }

          const extracted = extractAntigravityModelAndEffort(f1);
          if (extracted.model) model = extracted.model;
          if (extracted.effort) effort = extracted.effort;
        } else if (protoSub(meta, 4)) {
          // Tool execution step (e.g. step_type=132): f4 carries tool call metadata, f6=start, f8=end.
          const tStart = protoTimestampOrDurationMs(protoSub(meta, 6));
          const tEnd = protoTimestampOrDurationMs(protoSub(meta, 8));
          if (tStart !== null && tEnd !== null && tEnd >= tStart) {
            toolIntervals.push([tStart, tEnd]);
            if (lastEndMs === null || tEnd > lastEndMs) lastEndMs = tEnd;
          }
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        startedAtMs !== null && lastEndMs !== null && lastEndMs >= startedAtMs
          ? lastEndMs - startedAtMs
          : hasModelMs
            ? modelMs + (toolMs ?? 0)
            : null;

      turns.push({
        turnIndex: t,
        userText,
        startedAtMs,
        endedAtMs: lastEndMs,
        hasOutput: stepCount > 0,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs: hasModelMs ? modelMs : null,
          toolMs,
          ttftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
          ttftCount: ttftCount > 0 ? ttftCount : null,
          steps: stepCount > 0 ? stepCount : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`agy:${dbPath}`, sig, turns);
    return turns;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure.
    }
  }
}

// ============================================================================
// Codex (JSONL rollouts in ~/.codex/sessions, archived_sessions, account homes)
// ============================================================================

const CODEX_TOOL_CALL_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "local_shell_call",
  "web_search_call",
]);
const CODEX_TOOL_OUTPUT_TYPES = new Set([
  "function_call_output",
  "custom_tool_call_output",
  "local_shell_call_output",
]);

function extractCodexUsageNumbers(
  usage: Record<string, unknown>,
  includesReasoningHint?: boolean,
): { input: number; output: number; cacheRead: number; cacheWrite: number } | null {
  const rawIn = numOrNull(usage.input_tokens);
  const rawOut = numOrNull(usage.output_tokens);
  if (rawIn === null || rawOut === null) return null;
  const cacheRead = numOrNull(usage.cached_input_tokens) ?? 0;
  const cacheWrite = numOrNull(usage.cache_write_input_tokens) ?? 0;
  const reasoning = numOrNull(usage.reasoning_output_tokens) ?? 0;
  const total = numOrNull(usage.total_tokens);

  const uncachedInput = Math.max(0, rawIn - cacheRead);
  let output = rawOut;
  if (reasoning > 0) {
    if (includesReasoningHint === false) {
      output = rawOut + reasoning;
    } else if (rawOut < reasoning && (total === null || total <= rawIn + rawOut + 4)) {
      // Some Codex versions report non-reasoning text in output_tokens separately from reasoning_output_tokens.
      output = rawOut + reasoning;
    } else {
      output = Math.max(rawOut, reasoning);
    }
  }
  return { input: uncachedInput, output, cacheRead, cacheWrite };
}

async function readCodexFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`codex:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Skip partial trailing JSONL line during live streaming.
      }
    }

    const taskStartIndices: number[] = [];
    const fallbackUserIndices: number[] = [];
    for (let i = 1; i < entries.length; i += 1) {
      const e = entries[i]!;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.type === "event_msg" && p.type === "task_started") {
        taskStartIndices.push(i);
      } else if (
        e.type === "response_item" &&
        p.type === "message" &&
        p.role === "user" &&
        Array.isArray(p.content)
      ) {
        const firstText = p.content.find(
          (c): c is { text: string } =>
            typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
        )?.text;
        if (firstText && !firstText.trimStart().startsWith("<environment_context>")) {
          fallbackUserIndices.push(i);
        }
      }
    }

    const turnStarts = taskStartIndices.length > 0 ? taskStartIndices : fallbackUserIndices;
    const turns: NativeTurnStats[] = [];
    let inheritedModel: string | null = null;
    let inheritedEffort: string | null = null;
    let inheritedContextWindow: number | null = null;

    // Scan header lines before first turn for initial model/effort.
    const firstTurnIdx = turnStarts[0] ?? entries.length;
    for (let i = 0; i < firstTurnIdx; i += 1) {
      const e = entries[i]!;
      const p = (e.payload ?? {}) as Record<string, unknown>;
      if (e.type === "turn_context") {
        if (typeof p.model === "string" && p.model) inheritedModel = p.model;
        if (typeof p.effort === "string") inheritedEffort = normalizeEffortTag(p.effort);
      } else if (e.type === "event_msg" && p.type === "thread_settings_applied") {
        const ts = p.thread_settings as Record<string, unknown> | undefined;
        if (typeof ts?.model === "string" && ts.model) inheritedModel = ts.model;
        if (typeof ts?.reasoning_effort === "string") {
          inheritedEffort = normalizeEffortTag(ts.reasoning_effort);
        }
      }
    }

    for (let t = 0; t < turnStarts.length; t += 1) {
      const startIdx = turnStarts[t]!;
      const endIdx = t + 1 < turnStarts.length ? turnStarts[t + 1]! : entries.length;
      const startEntry = entries[startIdx]!;
      const startPayload = (startEntry.payload ?? {}) as Record<string, unknown>;
      const startedAtMs = parseIsoMs(startEntry.timestamp) ?? parseIsoMs(startPayload.started_at);
      const startCtxWin = numOrNull(startPayload.model_context_window);
      if (startCtxWin !== null && startCtxWin > 0) inheritedContextWindow = startCtxWin;

      let userText = "";
      let model = inheritedModel;
      let effort = inheritedEffort;
      let modelContextWindow = inheritedContextWindow;
      let endedAtMs: number | null = null;
      let lastActivityTs: number | null = null;
      let elapsedMs: number | null = null;
      let ttftMs: number | null = null;
      let hasError = false;
      let hasAgentText = false;
      let includesReasoningHint: boolean | undefined;

      const openTools = new Map<string, number>();
      const toolIntervals: Array<[number, number]> = [];
      const usageRecords: Array<{ ts: number | null; usage: Record<string, unknown> }> = [];
      const tokenCountSteps: Array<{ ts: number | null; usage: Record<string, unknown>; includesReasoning?: boolean }> = [];
      const seenTokenTotals = new Set<string>();

      let stepWindowStart = startedAtMs;
      let steppedModelMs = 0;
      let hasSteppedModelMs = false;

      for (let i = startIdx; i < endIdx; i += 1) {
        const e = entries[i]!;
        const ts = parseIsoMs(e.timestamp);
        const p = (e.payload ?? {}) as Record<string, unknown>;

        if (e.type === "turn_context") {
          if (typeof p.model === "string" && p.model) {
            model = p.model;
            inheritedModel = p.model;
          }
          if (typeof p.effort === "string") {
            effort = normalizeEffortTag(p.effort);
            inheritedEffort = effort;
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "thread_settings_applied") {
          const tsObj = p.thread_settings as Record<string, unknown> | undefined;
          if (typeof tsObj?.model === "string" && tsObj.model) {
            model = tsObj.model;
            inheritedModel = tsObj.model;
          }
          if (typeof tsObj?.reasoning_effort === "string") {
            effort = normalizeEffortTag(tsObj.reasoning_effort);
            inheritedEffort = effort;
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "user_message" && !userText) {
          if (typeof p.message === "string") userText = p.message;
          continue;
        }

        if (e.type === "event_msg" && p.type === "item_completed") {
          const item = p.item as Record<string, unknown> | undefined;
          if (item?.type === "UserMessage" && !userText && Array.isArray(item.content)) {
            userText = item.content
              .filter(
                (c): c is { text: string } =>
                  typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
              )
              .map((c) => c.text)
              .join("\n");
          } else if (item?.type === "AgentMessage") {
            hasAgentText = true;
          }
          continue;
        }

        if (e.type === "response_item") {
          if (p.type === "message" && p.role === "user" && !userText && Array.isArray(p.content)) {
            const joined = p.content
              .filter(
                (c): c is { text: string } =>
                  typeof c === "object" && c !== null && typeof (c as { text?: unknown }).text === "string",
              )
              .map((c) => c.text)
              .join("\n");
            if (joined && !joined.trimStart().startsWith("<environment_context>")) {
              userText = joined;
            }
          } else if (p.type === "message" && p.role === "assistant") {
            hasAgentText = true;
            if (ts !== null && (lastActivityTs === null || ts > lastActivityTs)) {
              lastActivityTs = ts;
            }
          } else if (typeof p.type === "string" && CODEX_TOOL_CALL_TYPES.has(p.type)) {
            const callId = typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : `idx:${i}`;
            if (ts !== null) openTools.set(callId, ts);
          } else if (typeof p.type === "string" && CODEX_TOOL_OUTPUT_TYPES.has(p.type)) {
            const callId = typeof p.call_id === "string" ? p.call_id : typeof p.id === "string" ? p.id : "";
            const tStart = callId ? openTools.get(callId) : undefined;
            if (tStart !== undefined && ts !== null && ts >= tStart) {
              toolIntervals.push([tStart, ts]);
              openTools.delete(callId);
            }
            if (ts !== null) stepWindowStart = ts;
          }
          continue;
        }

        if (e.type === "token_usage_record") {
          if (typeof p.model === "string" && p.model) model = p.model;
          const u = p.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            usageRecords.push({ ts, usage: u });
            if (ts !== null && (lastActivityTs === null || ts > lastActivityTs)) {
              lastActivityTs = ts;
            }
            if (ts !== null && stepWindowStart !== null && ts >= stepWindowStart) {
              steppedModelMs += ts - stepWindowStart;
              hasSteppedModelMs = true;
              stepWindowStart = ts;
            }
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "token_count") {
          const info = p.info as Record<string, unknown> | undefined;
          const infoCtxWin = numOrNull(info?.model_context_window);
          if (infoCtxWin !== null && infoCtxWin > 0) {
            modelContextWindow = infoCtxWin;
            inheritedContextWindow = infoCtxWin;
          }
          if (typeof info?.last_usage_includes_reasoning === "boolean") {
            includesReasoningHint = info.last_usage_includes_reasoning;
          }
          const lastU = info?.last_token_usage as Record<string, unknown> | undefined;
          const totalU = info?.total_token_usage as Record<string, unknown> | undefined;
          if (lastU && typeof lastU === "object") {
            const totalKey = totalU
              ? `${totalU.input_tokens}:${totalU.output_tokens}:${totalU.reasoning_output_tokens}:${totalU.cached_input_tokens}`
              : `idx:${i}`;
            if (!seenTokenTotals.has(totalKey)) {
              seenTokenTotals.add(totalKey);
              tokenCountSteps.push({ ts, usage: lastU, includesReasoning: includesReasoningHint });
              if (ts !== null && (lastActivityTs === null || ts > lastActivityTs)) {
                lastActivityTs = ts;
              }
            }
          }
          continue;
        }

        if (e.type === "event_msg" && p.type === "task_complete") {
          if (p.error) hasError = true;
          if (typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
            hasAgentText = true;
          }
          const dMs = numOrNull(p.duration_ms);
          if (dMs !== null) elapsedMs = dMs;
          const tMs = numOrNull(p.time_to_first_token_ms);
          if (tMs !== null) ttftMs = tMs;
          endedAtMs = ts ?? parseIsoMs(p.completed_at);
        }
      }

      const resolvedEndMs = endedAtMs ?? lastActivityTs;
      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      if (elapsedMs === null && startedAtMs !== null && resolvedEndMs !== null && resolvedEndMs >= startedAtMs) {
        elapsedMs = resolvedEndMs - startedAtMs;
      }

      const activeSteps = usageRecords.length > 0 ? usageRecords : tokenCountSteps;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;

      for (const step of activeSteps) {
        const hint =
          "includesReasoning" in step
            ? (step as { includesReasoning?: boolean }).includesReasoning
            : includesReasoningHint;
        const parsed = extractCodexUsageNumbers(step.usage, hint);
        if (!parsed) continue;
        hasUsage = true;
        inputTokens += parsed.input;
        outputTokens += parsed.output;
        cacheReadTokens += parsed.cacheRead;
        cacheWriteTokens += parsed.cacheWrite;
        const stepPrompt = parsed.input + parsed.cacheRead + parsed.cacheWrite;
        const stepContext = stepPrompt + parsed.output;
        if (firstStepPromptTokens === null && stepPrompt > 0) {
          firstStepPromptTokens = stepPrompt;
        }
        if (stepContext > 0) {
          lastStepContextTokens = stepContext;
        }
        const stepCachePct = computeCacheHitPercent({
          input: parsed.input,
          cacheRead: parsed.cacheRead,
          cacheWrite: parsed.cacheWrite,
        });
        if (stepCachePct !== null) {
          lastStepCacheHitPct = stepCachePct;
        }
      }

      let modelMs: number | null = null;
      if (hasSteppedModelMs) {
        modelMs =
          elapsedMs !== null
            ? Math.min(steppedModelMs, Math.max(0, elapsedMs - (toolMs ?? 0)))
            : steppedModelMs;
      } else if (elapsedMs !== null) {
        modelMs = Math.max(0, elapsedMs - (toolMs ?? 0));
      }

      turns.push({
        turnIndex: t,
        userText,
        startedAtMs,
        endedAtMs: resolvedEndMs,
        hasOutput: hasUsage || (hasAgentText && !hasError),
        configuredModel: model,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        modelContextWindow,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs,
          toolMs,
          ttftMs,
          ttftCount: ttftMs !== null ? 1 : null,
          steps: activeSteps.length > 0 ? activeSteps.length : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`codex:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Claude Code (JSONL transcript in ~/.claude/projects/*/<sessionId>.jsonl)
// ============================================================================

function isClaudeToolResultOnly(entry: Record<string, unknown>): boolean {
  const content = (entry.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "tool_result",
  );
}

function extractClaudeText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (b): b is { text: string } =>
        typeof b === "object" && b !== null && typeof (b as { text?: unknown }).text === "string",
    )
    .map((b) => b.text)
    .join("\n");
}

async function readClaudeFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`claude:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore partial line.
      }
    }

    const userIndices: number[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i]!;
      if (
        e.type === "user" &&
        e.isSidechain !== true &&
        e.isMeta !== true &&
        !isClaudeToolResultOnly(e)
      ) {
        userIndices.push(i);
      }
    }

    const turns: NativeTurnStats[] = [];
    for (let t = 0; t < userIndices.length; t += 1) {
      const startIdx = userIndices[t]!;
      const endIdx = t + 1 < userIndices.length ? userIndices[t + 1]! : entries.length;
      const userEntry = entries[startIdx]!;
      const startedAtMs = parseIsoMs(userEntry.timestamp);
      const userMessageId = typeof userEntry.uuid === "string" ? userEntry.uuid : undefined;
      const userText = extractClaudeText((userEntry.message as { content?: unknown } | undefined)?.content);

      interface ClaudeStepAcc {
        reqStartMs: number | null;
        endMs: number | null;
        model: string | null;
        usage: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
      }

      const stepMap = new Map<string, ClaudeStepAcc>();
      const stepOrder: string[] = [];
      let pendingReqStartMs: number | null = startedAtMs;
      let configuredModel: string | null = null;
      let effort: string | null = null;
      let turnDurationMs: number | null = null;
      let lastEventMs: number | null = startedAtMs;

      const openTools = new Map<string, number>();
      const toolIntervals: Array<[number, number]> = [];

      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const e = entries[i]!;
        if (e.isSidechain === true) continue;
        const ts = parseIsoMs(e.timestamp);
        if (ts !== null && (lastEventMs === null || ts > lastEventMs)) {
          lastEventMs = ts;
        }

        if (e.type === "api-request") {
          if (ts !== null) pendingReqStartMs = ts;
          const params = e.params as Record<string, unknown> | undefined;
          if (typeof params?.model === "string" && params.model) {
            configuredModel = params.model;
          }
          const outCfg = params?.output_config as { effort?: unknown } | undefined;
          if (typeof outCfg?.effort === "string") {
            effort = normalizeEffortTag(outCfg.effort);
          }
          continue;
        }

        if (e.type === "system" && e.subtype === "turn_duration") {
          const d = numOrNull(e.durationMs ?? e.duration_ms);
          if (d !== null) turnDurationMs = d;
          continue;
        }

        if (e.type === "user" && isClaudeToolResultOnly(e)) {
          const content = (e.message as { content?: unknown } | undefined)?.content;
          if (Array.isArray(content) && ts !== null) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const b = block as { type?: unknown; tool_use_id?: unknown };
              if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
                const tStart = openTools.get(b.tool_use_id);
                if (tStart !== undefined && ts >= tStart) {
                  toolIntervals.push([tStart, ts]);
                  openTools.delete(b.tool_use_id);
                }
              }
            }
            pendingReqStartMs = ts;
          }
          continue;
        }

        if (e.type === "assistant") {
          const msg = e.message as Record<string, unknown> | undefined;
          if (!msg) continue;
          const msgId = typeof msg.id === "string" && msg.id ? msg.id : `line:${i}`;
          let acc = stepMap.get(msgId);
          if (!acc) {
            acc = {
              reqStartMs: pendingReqStartMs,
              endMs: ts,
              model: typeof msg.model === "string" && msg.model ? msg.model : null,
              usage: null,
            };
            stepMap.set(msgId, acc);
            stepOrder.push(msgId);
          } else {
            if (ts !== null && (acc.endMs === null || ts > acc.endMs)) acc.endMs = ts;
            if (typeof msg.model === "string" && msg.model) acc.model = msg.model;
          }

          const u = msg.usage as Record<string, unknown> | undefined;
          if (u && typeof u === "object") {
            const uIn = numOrNull(u.input_tokens);
            const uOut = numOrNull(u.output_tokens);
            if (uIn !== null && uOut !== null) {
              acc.usage = {
                input: uIn,
                output: uOut,
                cacheRead: numOrNull(u.cache_read_input_tokens) ?? 0,
                cacheWrite: numOrNull(u.cache_creation_input_tokens) ?? 0,
              };
            }
          }

          const content = msg.content;
          if (Array.isArray(content) && ts !== null) {
            for (const block of content) {
              if (!block || typeof block !== "object") continue;
              const b = block as { type?: unknown; id?: unknown };
              if (b.type === "tool_use" && typeof b.id === "string") {
                openTools.set(b.id, ts);
              }
            }
          }
        }
      }

      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let modelMs = 0;
      let hasModelMs = false;
      let lastAsstModel: string | null = null;
      let endedAtMs: number | null = null;

      for (const id of stepOrder) {
        const step = stepMap.get(id)!;
        if (step.model) lastAsstModel = step.model;
        if (step.endMs !== null && (endedAtMs === null || step.endMs > endedAtMs)) {
          endedAtMs = step.endMs;
        }
        if (step.usage) {
          hasUsage = true;
          inputTokens += step.usage.input;
          outputTokens += step.usage.output;
          cacheReadTokens += step.usage.cacheRead;
          cacheWriteTokens += step.usage.cacheWrite;
          const stepPrompt = step.usage.input + step.usage.cacheRead + step.usage.cacheWrite;
          const stepContext = stepPrompt + step.usage.output;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({
            input: step.usage.input,
            cacheRead: step.usage.cacheRead,
            cacheWrite: step.usage.cacheWrite,
          });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
        if (step.reqStartMs !== null && step.endMs !== null && step.endMs >= step.reqStartMs) {
          modelMs += step.endMs - step.reqStartMs;
          hasModelMs = true;
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        turnDurationMs ??
        (startedAtMs !== null && lastEventMs !== null && lastEventMs >= startedAtMs
          ? lastEventMs - startedAtMs
          : null);

      turns.push({
        turnIndex: t,
        userText,
        userMessageId,
        startedAtMs,
        endedAtMs: endedAtMs ?? lastEventMs,
        hasOutput: stepOrder.length > 0,
        configuredModel: configuredModel ?? lastAsstModel,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model: configuredModel ?? lastAsstModel,
          effort,
          elapsedMs,
          modelMs: hasModelMs
            ? modelMs
            : elapsedMs !== null
              ? Math.max(0, elapsedMs - (toolMs ?? 0))
              : null,
          toolMs,
          steps: stepOrder.length > 0 ? stepOrder.length : null,
          inputTokens: hasUsage ? inputTokens : null,
          outputTokens: hasUsage ? outputTokens : null,
          cacheReadTokens: hasUsage ? cacheReadTokens : null,
          cacheWriteTokens: hasUsage ? cacheWriteTokens : null,
        },
      });
    }

    setCached(`claude:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// OpenCode (SQLite ~/.local/share/opencode/opencode.db, v2 and v1 schemas)
// ============================================================================

function sqliteTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return Boolean(row);
}

function parseOpenCodeV2Turns(
  msgs: ReadonlyArray<{ id: string; type: string; time_created: number; data: string }>,
  partRows: ReadonlyArray<{ message_id: string; type: string; data: string }>,
): NativeTurnStats[] {
  if (msgs.length === 0) return [];
  const partsByMsg = new Map<string, Array<{ type: string; data: Record<string, unknown> }>>();
  for (const pr of partRows) {
    try {
      const parsed = JSON.parse(pr.data) as Record<string, unknown>;
      const list = partsByMsg.get(pr.message_id) ?? [];
      list.push({ type: pr.type, data: parsed });
      partsByMsg.set(pr.message_id, list);
    } catch {
      // Ignore malformed part row.
    }
  }

  const hasIdle = msgs.some((m) => m.type === "idle");
  interface OcTurnAcc {
    userId?: string;
    userText: string;
    startedAtMs: number | null;
    steps: Array<{ id: string; data: Record<string, unknown> }>;
  }
  const grouped: OcTurnAcc[] = [];
  let cur: OcTurnAcc | null = null;
  for (const m of msgs) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (m.type === "user" && (!hasIdle || !cur)) {
      const time = data.time as { created?: unknown } | undefined;
      cur = {
        userId: m.id,
        userText: typeof data.text === "string" ? data.text : "",
        startedAtMs: numOrNull(time?.created) ?? numOrNull(m.time_created),
        steps: [],
      };
      grouped.push(cur);
    } else if (m.type === "assistant" && cur) {
      cur.steps.push({ id: m.id, data });
    } else if (m.type === "idle") {
      cur = null;
    }
  }

  const turns: NativeTurnStats[] = [];
  for (let t = 0; t < grouped.length; t += 1) {
    const g = grouped[t]!;
    let modelMs = 0;
    let hasModelMs = false;
    const toolIntervals: Array<[number, number]> = [];
    let ttftSum = 0;
    let ttftCount = 0;
    let inTok = 0;
    let outTok = 0;
    let crTok = 0;
    let cwTok = 0;
    let hasUsage = false;
    let firstStepPromptTokens: number | null = null;
    let lastStepContextTokens: number | null = null;
    let lastStepCacheHitPct: number | null = null;
    let costUsd = 0;
    let hasCost = false;
    let lastEndMs: number | null = null;
    let model: string | null = null;
    let effort: string | null = null;
    let sessionProvider: string | null = null;

    for (const st of g.steps) {
      const time = st.data.time as { created?: unknown; firstToken?: unknown; completed?: unknown } | undefined;
      const created = numOrNull(time?.created);
      const firstToken = numOrNull(time?.firstToken);
      const completed = numOrNull(time?.completed);
      if (completed !== null && (lastEndMs === null || completed > lastEndMs)) {
        lastEndMs = completed;
      }
      const stepToolIntervals: Array<[number, number]> = [];
      for (const part of partsByMsg.get(st.id) ?? []) {
        if (part.type !== "tool") continue;
        const pTime = part.data.time as { ran?: unknown; completed?: unknown } | undefined;
        const ran = numOrNull(pTime?.ran);
        const ended = numOrNull(pTime?.completed);
        if (ran !== null && ended !== null && ended >= ran) {
          stepToolIntervals.push([ran, ended]);
          toolIntervals.push([ran, ended]);
        }
      }
      const stepToolMs = totalIntervalsMs(stepToolIntervals);
      if (created !== null && completed !== null && completed >= created) {
        modelMs += Math.max(0, completed - created - stepToolMs);
        hasModelMs = true;
        if (firstToken !== null && firstToken > created && firstToken <= completed) {
          ttftSum += firstToken - created;
          ttftCount += 1;
        }
      }

      const mObj = st.data.model as { id?: unknown; variant?: unknown; providerID?: unknown; provider?: unknown } | undefined;
      if (typeof mObj?.id === "string" && mObj.id) model = mObj.id;
      if (typeof mObj?.variant === "string") effort = normalizeEffortTag(mObj.variant);
      const provStr =
        (typeof mObj?.providerID === "string" && mObj.providerID) ||
        (typeof mObj?.provider === "string" && mObj.provider) ||
        (typeof st.data.providerID === "string" && st.data.providerID) ||
        null;
      if (provStr) sessionProvider = provStr;

      const tok = st.data.tokens as {
        input?: unknown;
        output?: unknown;
        reasoning?: unknown;
        cache?: { read?: unknown; write?: unknown };
      } | undefined;
      if (tok && typeof tok === "object") {
        const uIn = numOrNull(tok.input);
        const uOut = numOrNull(tok.output);
        if (uIn !== null && uOut !== null) {
          hasUsage = true;
          const sOut = uOut + (numOrNull(tok.reasoning) ?? 0);
          const sCR = numOrNull(tok.cache?.read) ?? 0;
          const sCW = numOrNull(tok.cache?.write) ?? 0;
          inTok += uIn;
          outTok += sOut;
          crTok += sCR;
          cwTok += sCW;
          const stepPrompt = uIn + sCR + sCW;
          const stepContext = stepPrompt + sOut;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
      }
      const c = numOrNull(st.data.cost);
      if (c !== null && c > 0) {
        costUsd += c;
        hasCost = true;
      }
    }

    const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
    const elapsedMs =
      g.startedAtMs !== null && lastEndMs !== null && lastEndMs >= g.startedAtMs
        ? lastEndMs - g.startedAtMs
        : null;

    turns.push({
      turnIndex: t,
      userText: g.userText,
      userMessageId: g.userId,
      startedAtMs: g.startedAtMs,
      endedAtMs: lastEndMs,
      hasOutput: g.steps.length > 0,
      configuredModel: model,
      sessionProvider,
      lastStepContextTokens,
      firstStepPromptTokens,
      lastStepCacheHitPct,
      data: {
        model,
        effort,
        elapsedMs,
        modelMs: hasModelMs ? modelMs : null,
        toolMs,
        ttftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
        ttftCount: ttftCount > 0 ? ttftCount : null,
        steps: g.steps.length > 0 ? g.steps.length : null,
        inputTokens: hasUsage ? inTok : null,
        outputTokens: hasUsage ? outTok : null,
        cacheReadTokens: hasUsage ? crTok : null,
        cacheWriteTokens: hasUsage ? cwTok : null,
        costUsd: hasCost ? costUsd : null,
      },
    });
  }
  return turns;
}

function parseOpenCodeV1Turns(
  msgs: ReadonlyArray<{ id: string; time_created: number; data: string }>,
  partRows: ReadonlyArray<{ message_id: string; data: string }>,
): NativeTurnStats[] {
  if (msgs.length === 0) return [];
  const partsByMsg = new Map<string, Array<Record<string, unknown>>>();
  for (const pr of partRows) {
    try {
      const parsed = JSON.parse(pr.data) as Record<string, unknown>;
      const list = partsByMsg.get(pr.message_id) ?? [];
      list.push(parsed);
      partsByMsg.set(pr.message_id, list);
    } catch {
      // Ignore malformed part row.
    }
  }

  interface V1Turn {
    userId: string;
    userText: string;
    startedAtMs: number | null;
    steps: Array<{ id: string; data: Record<string, unknown> }>;
  }
  const grouped: V1Turn[] = [];
  let cur: V1Turn | null = null;
  for (const m of msgs) {
    let data: Record<string, unknown> = {};
    try {
      data = JSON.parse(m.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (data.role === "user") {
      const textParts = (partsByMsg.get(m.id) ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
      const time = data.time as { created?: unknown } | undefined;
      cur = {
        userId: m.id,
        userText: textParts,
        startedAtMs: numOrNull(time?.created) ?? numOrNull(m.time_created),
        steps: [],
      };
      grouped.push(cur);
    } else if (data.role === "assistant" && cur) {
      cur.steps.push({ id: m.id, data });
    }
  }

  const turns: NativeTurnStats[] = [];
  for (let t = 0; t < grouped.length; t += 1) {
    const g = grouped[t]!;
    let modelMs = 0;
    let hasModelMs = false;
    const toolIntervals: Array<[number, number]> = [];
    let inTok = 0;
    let outTok = 0;
    let crTok = 0;
    let cwTok = 0;
    let hasUsage = false;
    let firstStepPromptTokens: number | null = null;
    let lastStepContextTokens: number | null = null;
    let lastStepCacheHitPct: number | null = null;
    let costUsd = 0;
    let hasCost = false;
    let lastEndMs: number | null = null;
    let model: string | null = null;
    let effort: string | null = null;
    let sessionProvider: string | null = null;

    for (const st of g.steps) {
      const time = st.data.time as { created?: unknown; completed?: unknown } | undefined;
      const created = numOrNull(time?.created);
      const completed = numOrNull(time?.completed);
      if (completed !== null && (lastEndMs === null || completed > lastEndMs)) lastEndMs = completed;
      const stepToolIntervals: Array<[number, number]> = [];
      for (const part of partsByMsg.get(st.id) ?? []) {
        if (part.type !== "tool") continue;
        const stateTime = (part.state as { time?: { start?: unknown; end?: unknown } } | undefined)?.time;
        const ran = numOrNull(stateTime?.start);
        const ended = numOrNull(stateTime?.end);
        if (ran !== null && ended !== null && ended >= ran) {
          stepToolIntervals.push([ran, ended]);
          toolIntervals.push([ran, ended]);
        }
      }
      const stepToolMs = totalIntervalsMs(stepToolIntervals);
      if (created !== null && completed !== null && completed >= created) {
        modelMs += Math.max(0, completed - created - stepToolMs);
        hasModelMs = true;
      }
      if (typeof st.data.modelID === "string" && st.data.modelID) model = st.data.modelID;
      if (typeof st.data.providerID === "string" && st.data.providerID) {
        sessionProvider = st.data.providerID;
      }
      if (typeof st.data.variant === "string") effort = normalizeEffortTag(st.data.variant);
      const tok = st.data.tokens as {
        input?: unknown;
        output?: unknown;
        reasoning?: unknown;
        cache?: { read?: unknown; write?: unknown };
      } | undefined;
      if (tok) {
        const uIn = numOrNull(tok.input);
        const uOut = numOrNull(tok.output);
        if (uIn !== null && uOut !== null) {
          hasUsage = true;
          const sOut = uOut + (numOrNull(tok.reasoning) ?? 0);
          const sCR = numOrNull(tok.cache?.read) ?? 0;
          const sCW = numOrNull(tok.cache?.write) ?? 0;
          inTok += uIn;
          outTok += sOut;
          crTok += sCR;
          cwTok += sCW;
          const stepPrompt = uIn + sCR + sCW;
          const stepContext = stepPrompt + sOut;
          if (firstStepPromptTokens === null && stepPrompt > 0) {
            firstStepPromptTokens = stepPrompt;
          }
          if (stepContext > 0) {
            lastStepContextTokens = stepContext;
          }
          const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
          if (stepCachePct !== null) {
            lastStepCacheHitPct = stepCachePct;
          }
        }
      }
      const c = numOrNull(st.data.cost);
      if (c !== null && c > 0) {
        costUsd += c;
        hasCost = true;
      }
    }

    const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
    const elapsedMs =
      g.startedAtMs !== null && lastEndMs !== null && lastEndMs >= g.startedAtMs
        ? lastEndMs - g.startedAtMs
        : null;
    turns.push({
      turnIndex: t,
      userText: g.userText,
      userMessageId: g.userId,
      startedAtMs: g.startedAtMs,
      endedAtMs: lastEndMs,
      hasOutput: g.steps.length > 0,
      configuredModel: model,
      sessionProvider,
      lastStepContextTokens,
      firstStepPromptTokens,
      lastStepCacheHitPct,
      data: {
        model,
        effort,
        elapsedMs,
        modelMs: hasModelMs ? modelMs : null,
        toolMs,
        steps: g.steps.length > 0 ? g.steps.length : null,
        inputTokens: hasUsage ? inTok : null,
        outputTokens: hasUsage ? outTok : null,
        cacheReadTokens: hasUsage ? crTok : null,
        cacheWriteTokens: hasUsage ? cwTok : null,
        costUsd: hasCost ? costUsd : null,
      },
    });
  }
  return turns;
}

function readOpenCodeDbTurns(sessionId: string): NativeTurnStats[] {
  const dataHome = process.env.XDG_DATA_HOME ?? path.join(homedir(), ".local", "share");
  const dbPath = path.join(dataHome, "opencode", "opencode.db");
  if (!existsSync(dbPath)) return [];
  const sig = getFileSignature(dbPath, true);
  const cacheKey = `opencode:${dbPath}:${sessionId}`;
  const cached = getCached(cacheKey, sig);
  if (cached) return cached;

  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    let turns: NativeTurnStats[] = [];

    if (sqliteTableExists(db, "session_message")) {
      const msgs = db
        .prepare(
          "SELECT id, type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, time_created ASC",
        )
        .all(sessionId) as Array<{ id: string; type: string; time_created: number; data: string }>;

      if (msgs.length > 0) {
        const partRows = sqliteTableExists(db, "session_part")
          ? (db
              .prepare("SELECT message_id, type, data FROM session_part WHERE session_id = ? ORDER BY ordinal ASC")
              .all(sessionId) as Array<{ message_id: string; type: string; data: string }>)
          : [];
        turns = parseOpenCodeV2Turns(msgs, partRows);
      }
    }

    // Fallback to OpenCode v1 schema (`message` + `part`) when v2 returned nothing.
    if (turns.length === 0 && sqliteTableExists(db, "message")) {
      const msgs = db
        .prepare("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC")
        .all(sessionId) as Array<{ id: string; time_created: number; data: string }>;
      const partRows =
        msgs.length > 0 && sqliteTableExists(db, "part")
          ? (db
              .prepare("SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC")
              .all(sessionId) as Array<{ message_id: string; data: string }>)
          : [];
      turns = parseOpenCodeV1Turns(msgs, partRows);
    }

    setCached(cacheKey, sig, turns);
    return turns;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close failure.
    }
  }
}

async function readOpenCodeBackupTurns(backupPath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(backupPath)) return [];
  const sig = getFileSignature(backupPath);
  const cacheKey = `opencode-bak:${backupPath}`;
  const cached = getCached(cacheKey, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(backupPath, "utf8");
    const parsed = JSON.parse(raw) as OpenCodePreResetBackup;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.messages)) return [];

    let turns: NativeTurnStats[] = [];
    if (parsed.schema === "v2") {
      const msgs = parsed.messages.map((m) => ({
        id: String(m.id ?? ""),
        type: String(m.type ?? ""),
        time_created: Number(m.time_created ?? 0),
        data: String(m.data ?? "{}"),
      }));
      const parts = (parsed.parts ?? []).map((p) => ({
        message_id: String(p.message_id ?? ""),
        type: String(p.type ?? ""),
        data: String(p.data ?? "{}"),
      }));
      turns = parseOpenCodeV2Turns(msgs, parts);
    } else if (parsed.schema === "v1") {
      const msgs = parsed.messages.map((m) => ({
        id: String(m.id ?? ""),
        time_created: Number(m.time_created ?? 0),
        data: String(m.data ?? "{}"),
      }));
      const parts = (parsed.parts ?? []).map((p) => ({
        message_id: String(p.message_id ?? ""),
        data: String(p.data ?? "{}"),
      }));
      turns = parseOpenCodeV1Turns(msgs, parts);
    }

    setCached(cacheKey, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Pi (JSONL session tree in ~/.pi/agent/sessions)
// ============================================================================

async function readPiFileTurns(filePath: string): Promise<NativeTurnStats[]> {
  if (!existsSync(filePath)) return [];
  const sig = getFileSignature(filePath);
  const cached = getCached(`pi:${filePath}`, sig);
  if (cached) return cached;

  try {
    const raw = await readFile(filePath, "utf8");
    const lines = raw.slice(0, raw.lastIndexOf("\n") + 1).split("\n").filter((ln) => ln.trim());
    const entries: Array<Record<string, unknown>> = [];
    for (const line of lines) {
      try {
        entries.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // Ignore partial line.
      }
    }
    if (entries.length <= 1) return [];

    const byId = new Map<string, Record<string, unknown>>();
    for (let i = 1; i < entries.length; i += 1) {
      const id = entries[i]!.id;
      if (typeof id === "string") byId.set(id, entries[i]!);
    }

    let activeBranch: Array<Record<string, unknown>>;
    const lastEntry = entries[entries.length - 1]!;
    if (typeof lastEntry.id === "string") {
      const chain: Array<Record<string, unknown>> = [];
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
      const e = activeBranch[i]!;
      const msg = e.message as { role?: unknown } | undefined;
      if (e.type === "message" && msg?.role === "user") userIndices.push(i);
    }

    let lastEndMs: number | null = null;
    let model: string | null = null;
    let configuredModel: string | null = null;
    let effort: string | null = null;
    let sessionProvider: string | null = null;
    let sessionApi: string | null = null;

    // Scan leading model_change entries before the first user turn to capture initial Pi provider.
    let activePiProvider: string | null = null;
    for (let i = 0; i < (userIndices[0] ?? activeBranch.length); i += 1) {
      const e = activeBranch[i]!;
      if (e.type === "model_change" && typeof e.provider === "string" && e.provider.trim()) {
        activePiProvider = e.provider.trim();
      }
    }

    const turns: NativeTurnStats[] = [];
    for (let t = 0; t < userIndices.length; t += 1) {
      const startIdx = userIndices[t]!;
      const endIdx = t + 1 < userIndices.length ? userIndices[t + 1]! : activeBranch.length;
      const uEntry = activeBranch[startIdx]!;
      const uMsg = uEntry.message as { content?: unknown; timestamp?: unknown } | undefined;
      const startedAtMs = parseIsoMs(uMsg?.timestamp) ?? parseIsoMs(uEntry.timestamp);
      const userText = extractClaudeText(uMsg?.content);
      const userMessageId = typeof uEntry.id === "string" ? uEntry.id : undefined;

      let stepCount = 0;
      let modelMs = 0;
      let hasModelMs = true;
      const toolIntervals: Array<[number, number]> = [];
      let inTok = 0;
      let outTok = 0;
      let crTok = 0;
      let cwTok = 0;
      let hasUsage = false;
      let firstStepPromptTokens: number | null = null;
      let lastStepContextTokens: number | null = null;
      let lastStepCacheHitPct: number | null = null;
      let costUsd = 0;
      let hasCost = false;
      lastEndMs = null;
      model = null;
      configuredModel = null;
      effort = null;
      sessionProvider = activePiProvider;
      sessionApi = null;

      for (let i = startIdx + 1; i < endIdx; i += 1) {
        const e = activeBranch[i]!;
        if (e.type === "model_change" && typeof e.provider === "string" && e.provider.trim()) {
          activePiProvider = e.provider.trim();
          sessionProvider = activePiProvider;
          continue;
        }
        if (e.type !== "message") continue;
        const msg = e.message as Record<string, unknown> | undefined;
        if (!msg) continue;

        if (msg.role === "assistant") {
          stepCount += 1;
          if (typeof msg.provider === "string" && msg.provider.trim()) {
            activePiProvider = msg.provider.trim();
            sessionProvider = activePiProvider;
          }
          if (typeof msg.api === "string" && msg.api.trim()) {
            sessionApi = msg.api.trim();
          }
          const mName =
            (typeof msg.responseModel === "string" && msg.responseModel) ||
            (typeof msg.model === "string" && msg.model) ||
            null;
          if (mName) model = mName;
          if (typeof msg.model === "string" && msg.model) configuredModel = msg.model;
          if (typeof msg.thinkingLevel === "string") effort = normalizeEffortTag(msg.thinkingLevel);

          const ts = numOrNull(msg.timestamp) ?? parseIsoMs(e.timestamp);
          const dur = numOrNull(msg.durationMs);
          if (dur !== null) {
            modelMs += dur;
          } else {
            hasModelMs = false;
          }
          if (ts !== null) {
            const end = dur !== null ? ts + dur : ts;
            if (lastEndMs === null || end > lastEndMs) lastEndMs = end;
          }

          const u = msg.usage as {
            input?: unknown;
            output?: unknown;
            cacheRead?: unknown;
            cacheWrite?: unknown;
            cost?: { total?: unknown };
          } | undefined;
          if (u && typeof u === "object") {
            const uIn = numOrNull(u.input);
            const uOut = numOrNull(u.output);
            if (uIn !== null && uOut !== null) {
              hasUsage = true;
              const sCR = numOrNull(u.cacheRead) ?? 0;
              const sCW = numOrNull(u.cacheWrite) ?? 0;
              inTok += uIn;
              outTok += uOut;
              crTok += sCR;
              cwTok += sCW;
              const stepPrompt = uIn + sCR + sCW;
              const stepContext = stepPrompt + uOut;
              if (firstStepPromptTokens === null && stepPrompt > 0) {
                firstStepPromptTokens = stepPrompt;
              }
              if (stepContext > 0) {
                lastStepContextTokens = stepContext;
              }
              const stepCachePct = computeCacheHitPercent({ input: uIn, cacheRead: sCR, cacheWrite: sCW });
              if (stepCachePct !== null) {
                lastStepCacheHitPct = stepCachePct;
              }
            }
            const c = numOrNull(u.cost?.total);
            if (c !== null && c > 0) {
              costUsd += c;
              hasCost = true;
            }
          }
        } else if (msg.role === "toolResult") {
          const ts = numOrNull(msg.timestamp);
          const dur = numOrNull(msg.durationMs);
          if (ts !== null && dur !== null && dur <= ts) {
            toolIntervals.push([ts - dur, ts]);
            if (lastEndMs === null || ts > lastEndMs) lastEndMs = ts;
          }
        }
      }

      const toolMs = toolIntervals.length > 0 ? totalIntervalsMs(toolIntervals) : null;
      const elapsedMs =
        startedAtMs !== null && lastEndMs !== null && lastEndMs >= startedAtMs
          ? lastEndMs - startedAtMs
          : null;

      turns.push({
        turnIndex: t,
        userText,
        userMessageId,
        startedAtMs,
        endedAtMs: lastEndMs,
        hasOutput: stepCount > 0,
        configuredModel: configuredModel ?? model,
        sessionProvider,
        sessionApi,
        lastStepContextTokens,
        firstStepPromptTokens,
        lastStepCacheHitPct,
        data: {
          model,
          effort,
          elapsedMs,
          modelMs: stepCount > 0 && hasModelMs ? modelMs : null,
          toolMs,
          steps: stepCount > 0 ? stepCount : null,
          inputTokens: hasUsage ? inTok : null,
          outputTokens: hasUsage ? outTok : null,
          cacheReadTokens: hasUsage ? crTok : null,
          cacheWriteTokens: hasUsage ? cwTok : null,
          costUsd: hasCost ? costUsd : null,
        },
      });
    }

    setCached(`pi:${filePath}`, sig, turns);
    return turns;
  } catch {
    return [];
  }
}

// ============================================================================
// Segment Reader & Multi-Harness Timeline Alignment
// ============================================================================

export interface SplitNativeSegmentTurns {
  merged: NativeTurnStats[];
  live: NativeTurnStats[];
  backup: NativeTurnStats[];
}

export async function readNativeSegmentSplitTurns(params: {
  agentId: string;
  provider: string;
  rawSessionId: string;
  nativeHandle: string | null;
  cwd: string;
}): Promise<SplitNativeSegmentTurns> {
  const { agentId, provider, rawSessionId, nativeHandle, cwd } = params;
  const backupFile = findPreResetBackup(agentId, provider, rawSessionId);

  const mergeWithBackup = (live: NativeTurnStats[], backup: NativeTurnStats[]): NativeTurnStats[] => {
    if (backup.length === 0) return live;
    if (live.length === 0) return backup;
    // Context Start resets the live file while saving earlier turns in backup; combine cleanly.
    const liveStart = live[0]?.startedAtMs ?? null;
    const preReset =
      liveStart !== null
        ? backup.filter((b) => b.startedAtMs === null || b.startedAtMs === undefined || b.startedAtMs < liveStart - 1000)
        : backup;
    return [...preReset, ...live].map((item, idx) => ({ ...item, turnIndex: idx }));
  };

  const readAntigravitlySessionTurns = (filePath: string): NativeTurnStats[] => {
    if (!existsSync(filePath)) return [];
    const sig = getFileSignature(filePath);
    const cacheKey = `antigravitly:${filePath}`;
    const cached = getCached(cacheKey, sig);
    if (cached) return cached;

    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as {
        modelId?: string;
        effort?: string;
        messages?: Array<{
          id?: string;
          role?: string;
          text?: string;
          timestamp?: string;
          stats?: {
            inputTokens?: number;
            outputTokens?: number;
            elapsedMs?: number;
            steps?: number;
            modelDisplay?: string;
          };
        }>;
      };
      const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
      const turns: NativeTurnStats[] = [];
      let runningContextChars = 0;

      let idx = 0;
      while (idx < messages.length) {
        const msg = messages[idx];
        if (msg?.role !== "user") {
          idx += 1;
          continue;
        }

        const userText = typeof msg.text === "string" ? msg.text : "";
        const startedAtMs = typeof msg.timestamp === "string" ? Date.parse(msg.timestamp) : Number.NaN;
        runningContextChars += userText.length;

        let endedAtMs = Number.NaN;
        let hasOutput = false;
        let inputTokens = 0;
        let outputTokens = 0;
        let elapsedMs: number | null = null;
        let steps = 1;
        let modelLabel = parsed.modelId ?? "gemini-auto";
        let turnOutChars = 0;

        idx += 1;
        while (idx < messages.length && messages[idx]?.role !== "user") {
          const reply = messages[idx]!;
          const replyText = typeof reply.text === "string" ? reply.text : "";
          if (reply.role === "assistant") {
            hasOutput = true;
            runningContextChars += replyText.length;
          }
          turnOutChars += replyText.length;
          if (typeof reply.timestamp === "string") {
            const ts = Date.parse(reply.timestamp);
            if (Number.isFinite(ts)) endedAtMs = ts;
          }
          if (reply.stats) {
            if (typeof reply.stats.inputTokens === "number" && reply.stats.inputTokens > 0) {
              inputTokens = reply.stats.inputTokens;
            }
            if (typeof reply.stats.outputTokens === "number" && reply.stats.outputTokens > 0) {
              outputTokens = reply.stats.outputTokens;
            }
            if (typeof reply.stats.elapsedMs === "number" && reply.stats.elapsedMs > 0) {
              elapsedMs = reply.stats.elapsedMs;
            }
            if (typeof reply.stats.steps === "number" && reply.stats.steps > 0) {
              steps = reply.stats.steps;
            }
            if (typeof reply.stats.modelDisplay === "string" && reply.stats.modelDisplay.trim()) {
              modelLabel = reply.stats.modelDisplay.trim();
            }
          }
          idx += 1;
        }

        if (elapsedMs === null && Number.isFinite(startedAtMs) && Number.isFinite(endedAtMs) && endedAtMs >= startedAtMs) {
          elapsedMs = endedAtMs - startedAtMs;
        }
        const hasRealInputTokens = inputTokens > 0;
        const approxContextTokens = Math.max(1, Math.ceil(runningContextChars / 4));
        if (inputTokens <= 0) inputTokens = approxContextTokens;
        if (outputTokens <= 0 && turnOutChars > 0) outputTokens = Math.max(1, Math.ceil(turnOutChars / 4));

        turns.push({
          turnIndex: turns.length,
          userText,
          ...(typeof msg.id === "string" && msg.id ? { userMessageId: msg.id } : {}),
          startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : null,
          endedAtMs: Number.isFinite(endedAtMs) ? endedAtMs : null,
          hasOutput,
          configuredModel: parsed.modelId ?? null,
          sessionProvider: "antigravitly",
          lastStepContextTokens: hasRealInputTokens ? inputTokens + outputTokens : approxContextTokens,
          firstStepPromptTokens: hasRealInputTokens ? inputTokens : null,
          modelContextWindow: 1_000_000,
          data: {
            model: modelLabel,
            effort: parsed.effort ?? null,
            elapsedMs,
            steps,
            inputTokens,
            outputTokens,
          },
        });
      }

      setCached(cacheKey, sig, turns);
      return turns;
    } catch {
      return [];
    }
  };

  if (provider === "antigravitly") {
    const filePath = getAntigravitlySessionPath(rawSessionId);
    const live = readAntigravitlySessionTurns(filePath);
    const backup = backupFile ? readAntigravitlySessionTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "antigravity") {
    const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
    const candidates = [
      path.join(homedir(), ".gemini", "antigravity-cli", "conversations", `${rawSessionId}.db`),
      path.join(
        paseoHome,
        "plugin-data",
        "skillsly",
        "sessions",
        agentId,
        "gemini",
        "antigravity-cli",
        "conversations",
        `${rawSessionId}.db`,
      ),
      path.join(
        paseoHome,
        "plugin-data",
        "antigravitly",
        "agy-sessions",
        agentId,
        "gemini",
        "antigravity-cli",
        "conversations",
        `${rawSessionId}.db`,
      ),
    ];
    const dbPath = candidates.find((p) => existsSync(p)) ?? candidates[0]!;
    const live = readAntigravityDbTurns(dbPath);
    const backup = backupFile ? readAntigravityDbTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "codex") {
    let live: NativeTurnStats[] = [];
    try {
      const { filePath } = await findCodexRollout(rawSessionId);
      live = await readCodexFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readCodexFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "claude") {
    let live: NativeTurnStats[] = [];
    try {
      const filePath = await findClaudeTranscript(rawSessionId, cwd);
      live = await readClaudeFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readClaudeFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "opencode") {
    const live = readOpenCodeDbTurns(rawSessionId);
    const backup = backupFile ? await readOpenCodeBackupTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  if (provider === "pi") {
    let live: NativeTurnStats[] = [];
    try {
      const filePath = await findPiSessionFile(rawSessionId, nativeHandle);
      live = await readPiFileTurns(filePath);
    } catch {
      live = [];
    }
    const backup = backupFile ? await readPiFileTurns(backupFile) : [];
    return { merged: mergeWithBackup(live, backup), live, backup };
  }

  return { merged: [], live: [], backup: [] };
}

async function readNativeSegmentTurns(params: {
  agentId: string;
  provider: string;
  rawSessionId: string;
  nativeHandle: string | null;
  cwd: string;
}): Promise<NativeTurnStats[]> {
  const split = await readNativeSegmentSplitTurns(params);
  return split.merged;
}

function pairSegmentTurns(
  timelineTurns: readonly TimelineTurnTarget[],
  nativeTurns: readonly NativeTurnStats[],
): Map<number, NativeTurnStats> {
  const matched = new Map<number, NativeTurnStats>();
  if (timelineTurns.length === 0 || nativeTurns.length === 0) return matched;

  // Prefer turns with actual output when errored/empty native turns inflate the raw count.
  const outputNative = nativeTurns.filter((t) => t.hasOutput);
  const candidates =
    nativeTurns.length === timelineTurns.length
      ? nativeTurns
      : outputNative.length === timelineTurns.length
        ? outputNative
        : nativeTurns;

  // Detect importAgent batch timestamps (multiple turns stamped within the same second).
  const secBuckets = new Map<number, number>();
  for (const tl of timelineTurns) {
    if (tl.userTimestampMs !== null) {
      const sec = Math.floor(tl.userTimestampMs / 1000);
      secBuckets.set(sec, (secBuckets.get(sec) ?? 0) + 1);
    }
  }
  const hasRealUserTs = (tl: TimelineTurnTarget): boolean => {
    if (tl.userTimestampMs === null) return false;
    return (secBuckets.get(Math.floor(tl.userTimestampMs / 1000)) ?? 0) === 1;
  };
  const boundaryMsOf = (tl: TimelineTurnTarget): number | null => {
    if (!tl.boundaryTimestamp) return null;
    const ms = Date.parse(tl.boundaryTimestamp);
    return Number.isFinite(ms) ? ms : null;
  };

  if (candidates.length === timelineTurns.length) {
    // Verify positional 1-to-1 alignment doesn't contradict real timestamps (e.g. after resets).
    let positionalValid = true;
    for (let i = 0; i < timelineTurns.length; i += 1) {
      const tl = timelineTurns[i]!;
      const cand = candidates[i]!;
      if (hasRealUserTs(tl) && cand.startedAtMs != null) {
        if (Math.abs(tl.userTimestampMs! - cand.startedAtMs) > 120_000) {
          positionalValid = false;
          break;
        }
      }
    }
    if (positionalValid) {
      for (let i = 0; i < timelineTurns.length; i += 1) {
        matched.set(timelineTurns[i]!.turnNumber, candidates[i]!);
      }
      return matched;
    }
  }

  const usedNative = new Set<number>();
  const normTlText = timelineTurns.map((tl) => normalizeMatchText(tl.userText));
  const normCandText = candidates.map((cand) => normalizeMatchText(cand.userText));
  const tlBoundaryMs = timelineTurns.map(boundaryMsOf);

  // Pass 1: exact message ID match (globally ranked by timestamp delta when repeated IDs occur).
  const idPairs: Array<{ tlIdx: number; natIdx: number; tsDelta: number }> = [];
  for (let tlIdx = 0; tlIdx < timelineTurns.length; tlIdx += 1) {
    const tl = timelineTurns[tlIdx]!;
    if (tl.userMessageIds.length === 0) continue;
    for (let natIdx = 0; natIdx < candidates.length; natIdx += 1) {
      const cand = candidates[natIdx]!;
      if (!cand.userMessageId || !tl.userMessageIds.includes(cand.userMessageId)) continue;
      const tsDelta =
        hasRealUserTs(tl) && cand.startedAtMs != null
          ? Math.abs(tl.userTimestampMs! - cand.startedAtMs)
          : Math.abs(natIdx - tlIdx) * 60_000;
      idPairs.push({ tlIdx, natIdx, tsDelta });
    }
  }
  idPairs.sort((a, b) => a.tsDelta - b.tsDelta);
  for (const pair of idPairs) {
    const tl = timelineTurns[pair.tlIdx]!;
    if (matched.has(tl.turnNumber) || usedNative.has(pair.natIdx)) continue;
    usedNative.add(pair.natIdx);
    matched.set(tl.turnNumber, candidates[pair.natIdx]!);
  }

  // Pass 2: exact normalized text match (works for short prompts like "keep going", "yes", etc.).
  const exactPairs: Array<{
    tlIdx: number;
    natIdx: number;
    hasRealDelta: number;
    tsDelta: number;
    posDelta: number;
  }> = [];
  for (let tlIdx = 0; tlIdx < timelineTurns.length; tlIdx += 1) {
    const tl = timelineTurns[tlIdx]!;
    if (matched.has(tl.turnNumber)) continue;
    const targetNorm = normTlText[tlIdx]!;
    if (!targetNorm) continue;
    const realTs = hasRealUserTs(tl);
    for (let natIdx = 0; natIdx < candidates.length; natIdx += 1) {
      if (usedNative.has(natIdx)) continue;
      const cand = candidates[natIdx]!;
      if (normCandText[natIdx] !== targetNorm) continue;
      let tsDelta = Number.POSITIVE_INFINITY;
      let hasRealDelta = 1;
      if (realTs && cand.startedAtMs != null) {
        tsDelta = Math.abs(tl.userTimestampMs! - cand.startedAtMs);
        if (tsDelta > 300_000) continue;
        hasRealDelta = 0;
      }
      exactPairs.push({
        tlIdx,
        natIdx,
        hasRealDelta,
        tsDelta,
        posDelta: Math.abs(natIdx - tlIdx),
      });
    }
  }
  exactPairs.sort(
    (a, b) => a.hasRealDelta - b.hasRealDelta || a.tsDelta - b.tsDelta || a.posDelta - b.posDelta,
  );
  for (const pair of exactPairs) {
    const tl = timelineTurns[pair.tlIdx]!;
    if (matched.has(tl.turnNumber) || usedNative.has(pair.natIdx)) continue;
    usedNative.add(pair.natIdx);
    matched.set(tl.turnNumber, candidates[pair.natIdx]!);
  }

  // Pass 3: substring/prefix text match (>= 16 chars) with timestamp compatibility guard so
  // quoted prompts or system context can never steal a turn from a different timestamp.
  const subPairs: Array<{
    tlIdx: number;
    natIdx: number;
    hasRealDelta: number;
    tsDelta: number;
    negOverlap: number;
    posDelta: number;
  }> = [];
  for (let tlIdx = 0; tlIdx < timelineTurns.length; tlIdx += 1) {
    const tl = timelineTurns[tlIdx]!;
    if (matched.has(tl.turnNumber)) continue;
    const targetNorm = normTlText[tlIdx]!;
    if (!targetNorm) continue;
    const realTs = hasRealUserTs(tl);
    for (let natIdx = 0; natIdx < candidates.length; natIdx += 1) {
      if (usedNative.has(natIdx)) continue;
      const cand = candidates[natIdx]!;
      const candNorm = normCandText[natIdx]!;
      if (!candNorm) continue;
      const textHit =
        (targetNorm.length >= 16 && candNorm.includes(targetNorm)) ||
        (candNorm.length >= 16 && targetNorm.includes(candNorm));
      if (!textHit) continue;
      let tsDelta = Number.POSITIVE_INFINITY;
      let hasRealDelta = 1;
      if (realTs && cand.startedAtMs != null) {
        tsDelta = Math.abs(tl.userTimestampMs! - cand.startedAtMs);
        if (tsDelta > 120_000) continue;
        hasRealDelta = 0;
      }
      subPairs.push({
        tlIdx,
        natIdx,
        hasRealDelta,
        tsDelta,
        negOverlap: -Math.min(targetNorm.length, candNorm.length),
        posDelta: Math.abs(natIdx - tlIdx),
      });
    }
  }
  subPairs.sort(
    (a, b) =>
      a.hasRealDelta - b.hasRealDelta ||
      a.tsDelta - b.tsDelta ||
      a.negOverlap - b.negOverlap ||
      a.posDelta - b.posDelta,
  );
  for (const pair of subPairs) {
    const tl = timelineTurns[pair.tlIdx]!;
    if (matched.has(tl.turnNumber) || usedNative.has(pair.natIdx)) continue;
    usedNative.add(pair.natIdx);
    matched.set(tl.turnNumber, candidates[pair.natIdx]!);
  }

  // Pass 4: globally ranked timestamp proximity (<= 30s) for real non-batch timestamps.
  const tsPairs: Array<{ tlIdx: number; natIdx: number; delta: number }> = [];
  for (let tlIdx = 0; tlIdx < timelineTurns.length; tlIdx += 1) {
    const tl = timelineTurns[tlIdx]!;
    if (matched.has(tl.turnNumber)) continue;
    const realTs = hasRealUserTs(tl);
    const bMs = tlBoundaryMs[tlIdx]!;
    if (!realTs && bMs === null) continue;
    for (let natIdx = 0; natIdx < candidates.length; natIdx += 1) {
      if (usedNative.has(natIdx)) continue;
      const cand = candidates[natIdx]!;
      const startDelta =
        realTs && cand.startedAtMs != null
          ? Math.abs(tl.userTimestampMs! - cand.startedAtMs)
          : Number.POSITIVE_INFINITY;
      const endDelta =
        bMs !== null && cand.endedAtMs != null && realTs
          ? Math.abs(bMs - cand.endedAtMs)
          : Number.POSITIVE_INFINITY;
      const delta = Math.min(startDelta, endDelta);
      if (delta <= 30_000) {
        tsPairs.push({ tlIdx, natIdx, delta });
      }
    }
  }
  tsPairs.sort((a, b) => a.delta - b.delta);
  for (const pair of tsPairs) {
    const tl = timelineTurns[pair.tlIdx]!;
    if (matched.has(tl.turnNumber) || usedNative.has(pair.natIdx)) continue;
    usedNative.add(pair.natIdx);
    matched.set(tl.turnNumber, candidates[pair.natIdx]!);
  }

  // Pass 5: safe tail alignment for remaining unmatched turns, never crossing mismatched timestamps.
  const unmatchedTl: number[] = [];
  for (let tlIdx = 0; tlIdx < timelineTurns.length; tlIdx += 1) {
    if (!matched.has(timelineTurns[tlIdx]!.turnNumber)) unmatchedTl.push(tlIdx);
  }
  const unmatchedNative: number[] = [];
  for (let natIdx = 0; natIdx < candidates.length; natIdx += 1) {
    if (!usedNative.has(natIdx) && candidates[natIdx]!.hasOutput) unmatchedNative.push(natIdx);
  }
  if (unmatchedTl.length > 0 && unmatchedNative.length > 0) {
    const count = Math.min(unmatchedTl.length, unmatchedNative.length);
    for (let k = 0; k < count; k += 1) {
      const tlIdx = unmatchedTl[unmatchedTl.length - 1 - k]!;
      const natIdx = unmatchedNative[unmatchedNative.length - 1 - k]!;
      const tl = timelineTurns[tlIdx]!;
      const cand = candidates[natIdx]!;
      if (hasRealUserTs(tl) && cand.startedAtMs != null) {
        if (Math.abs(tl.userTimestampMs! - cand.startedAtMs) > 120_000) continue;
      }
      const bMs = tlBoundaryMs[tlIdx]!;
      if (bMs !== null && cand.endedAtMs != null && hasRealUserTs(tl)) {
        if (Math.abs(bMs - cand.endedAtMs) > 120_000) continue;
      }
      usedNative.add(natIdx);
      matched.set(tl.turnNumber, cand);
    }
  }

  return matched;
}

// ============================================================================
// Persistent Turn Metrics Archive (survives multiple Context Start resets & forks)
// ============================================================================

interface ArchivedTurnMetricRecord {
  turnNumber: number;
  provider: string;
  boundarySeq?: number;
  boundarySeqStart?: number;
  boundaryTimestamp?: string;
  userTimestampMs?: number | null;
  elapsedMs?: number | null;
  completedAtMs?: number | null;
  metrics: TurnMetricRow[];
}

interface ArchivedAgentTurnMetricsFile {
  version: 1;
  turns: ArchivedTurnMetricRecord[];
}

const MAX_ARCHIVE_CACHE = 48;
const archiveCache = new Map<string, ArchivedTurnMetricRecord[]>();

function getTurnMetricsArchivePath(agentId: string): string {
  const paseoHome = process.env.PASEO_HOME ?? path.join(homedir(), ".paseo");
  const safeAgent = agentId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(paseoHome, "plugin-data", "forkly", "turn-metrics", `${safeAgent}.json`);
}

function loadArchivedTurnMetrics(agentId: string): ArchivedTurnMetricRecord[] {
  const cached = archiveCache.get(agentId);
  if (cached) return cached;
  const filePath = getTurnMetricsArchivePath(agentId);
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ArchivedAgentTurnMetricsFile;
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.turns)) return [];
    const cleaned = parsed.turns.filter(
      (r): r is ArchivedTurnMetricRecord =>
        Boolean(r && typeof r === "object" && Array.isArray(r.metrics) && r.metrics.length > 1),
    );
    archiveCache.set(agentId, cleaned);
    if (archiveCache.size > MAX_ARCHIVE_CACHE) {
      const oldest = archiveCache.keys().next().value;
      if (oldest !== undefined) archiveCache.delete(oldest);
    }
    return cleaned;
  } catch {
    return [];
  }
}

function saveArchivedTurnMetrics(agentId: string, records: ArchivedTurnMetricRecord[]): void {
  const rich = records.filter((r) => r.metrics.length > 1);
  if (rich.length === 0) return;
  archiveCache.set(agentId, rich);
  if (archiveCache.size > MAX_ARCHIVE_CACHE) {
    const oldest = archiveCache.keys().next().value;
    if (oldest !== undefined) archiveCache.delete(oldest);
  }
  const filePath = getTurnMetricsArchivePath(agentId);
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload: ArchivedAgentTurnMetricsFile = { version: 1, turns: rich };
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {
    // Non-fatal if plugin-data directory is read-only.
  }
}

export function deleteAgentTurnMetricsArchive(agentId: string): void {
  archiveCache.delete(agentId);
  const filePath = getTurnMetricsArchivePath(agentId);
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors.
  }
}

function findArchivedRecordForTurn(
  archived: readonly ArchivedTurnMetricRecord[],
  tl: TimelineTurnTarget,
): ArchivedTurnMetricRecord | null {
  if (archived.length === 0) return null;
  if (tl.boundarySeq !== undefined || tl.boundarySeqStart !== undefined) {
    const seq = tl.boundarySeq ?? tl.boundarySeqStart!;
    const bySeq = archived.find(
      (rec) =>
        rec.boundarySeq === seq ||
        rec.boundarySeqStart === seq ||
        (rec.boundarySeqStart !== undefined &&
          rec.boundarySeq !== undefined &&
          seq >= rec.boundarySeqStart &&
          seq <= rec.boundarySeq),
    );
    if (bySeq) return bySeq;
  }
  if (tl.boundaryTimestamp) {
    const targetMs = Date.parse(tl.boundaryTimestamp);
    if (Number.isFinite(targetMs)) {
      let best: ArchivedTurnMetricRecord | null = null;
      let bestDelta = 5000;
      for (const rec of archived) {
        if (!rec.boundaryTimestamp) continue;
        const recMs = Date.parse(rec.boundaryTimestamp);
        if (!Number.isFinite(recMs)) continue;
        const delta = Math.abs(recMs - targetMs);
        if (delta <= bestDelta) {
          bestDelta = delta;
          best = rec;
        }
      }
      if (best) return best;
    }
  }
  return null;
}

/**
 * Copies archived rich turn metrics from `sourceAgentId` onto `targetAgentId` for kept turns
 * `1..keptTurns`, aligning each turn to its newly assigned boundary seqs in `targetAgentId`.
 */
export function inheritTurnMetricsArchiveOnFork(params: {
  sourceAgentId: string;
  targetAgentId: string;
  keptTurns: number;
  targetTurnBoundaries: ReadonlyArray<{
    turnNumber: number;
    boundarySeq?: number;
    boundarySeqStart?: number;
    boundaryTimestamp?: string;
    userTimestampMs?: number | null;
  }>;
}): void {
  const { sourceAgentId, targetAgentId, keptTurns, targetTurnBoundaries } = params;
  if (keptTurns <= 0) return;
  const sourceRecords = loadArchivedTurnMetrics(sourceAgentId);
  if (sourceRecords.length === 0) return;

  const byTurnNum = new Map<number, ArchivedTurnMetricRecord>();
  for (const rec of sourceRecords) {
    if (rec.turnNumber >= 1 && rec.turnNumber <= keptTurns && rec.metrics.length > 1) {
      byTurnNum.set(rec.turnNumber, rec);
    }
  }
  if (byTurnNum.size === 0) return;

  const remapped: ArchivedTurnMetricRecord[] = [];
  for (const target of targetTurnBoundaries) {
    if (target.turnNumber < 1 || target.turnNumber > keptTurns) continue;
    const src = byTurnNum.get(target.turnNumber);
    if (!src) continue;
    remapped.push({
      turnNumber: target.turnNumber,
      provider: src.provider,
      ...(target.boundarySeq !== undefined ? { boundarySeq: target.boundarySeq } : {}),
      ...(target.boundarySeqStart !== undefined ? { boundarySeqStart: target.boundarySeqStart } : {}),
      ...(target.boundaryTimestamp ? { boundaryTimestamp: target.boundaryTimestamp } : src.boundaryTimestamp ? { boundaryTimestamp: src.boundaryTimestamp } : {}),
      ...(target.userTimestampMs !== undefined ? { userTimestampMs: target.userTimestampMs } : {}),
      ...(typeof src.elapsedMs === "number" ? { elapsedMs: src.elapsedMs } : {}),
      ...(typeof src.completedAtMs === "number" ? { completedAtMs: src.completedAtMs } : {}),
      metrics: src.metrics,
    });
  }

  if (remapped.length > 0) {
    saveArchivedTurnMetrics(targetAgentId, remapped);
  }
}

export async function collectAgentTurnMetrics(params: {
  agentId: string;
  cwd: string;
  segments: readonly MetricsSegmentInput[];
  timelineTurns: readonly TimelineTurnTarget[];
}): Promise<TurnMetricsEntry[]> {
  const { agentId, cwd, segments, timelineTurns } = params;
  if (timelineTurns.length === 0) return [];

  const turnsBySegment = new Map<number, TimelineTurnTarget[]>();
  for (const tl of timelineTurns) {
    const list = turnsBySegment.get(tl.segmentIndex) ?? [];
    list.push(tl);
    turnsBySegment.set(tl.segmentIndex, list);
  }

  const nativeByTurn = new Map<number, NativeTurnStats>();
  await Promise.all(
    Array.from(turnsBySegment.entries()).map(async ([segIdx, segTurns]) => {
      const seg = segments[segIdx];
      if (!seg || !isSupportedProvider(seg.provider) || !seg.rawSessionId) return;
      const nativeTurns = await readNativeSegmentTurns({
        agentId,
        provider: seg.provider,
        rawSessionId: seg.rawSessionId,
        nativeHandle: seg.nativeHandle,
        cwd,
      });
      const paired = pairSegmentTurns(segTurns, nativeTurns);
      for (const [turnNumber, stats] of paired) {
        nativeByTurn.set(turnNumber, stats);
      }
    }),
  );

  const archived = loadArchivedTurnMetrics(agentId);
  const nextArchiveByKey = new Map<string, ArchivedTurnMetricRecord>();
  for (const rec of archived) {
    const key =
      rec.boundarySeq !== undefined
        ? `seq:${rec.boundarySeq}`
        : rec.boundaryTimestamp
          ? `ts:${rec.boundaryTimestamp}`
          : `t:${rec.turnNumber}`;
    nextArchiveByKey.set(key, rec);
  }
  let archiveDirty = false;

  const results: TurnMetricsEntry[] = [];
  for (const tl of timelineTurns) {
    if (!isSupportedProvider(tl.provider)) continue;
    const native = nativeByTurn.get(tl.turnNumber);
    const serverMetrics: TurnMetricRow[] = native ? buildPiTurnMetrics(native.data) : [];
    const archivedHit =
      serverMetrics.length <= 1 ? findArchivedRecordForTurn(archived, tl) : null;
    const effectiveServer =
      serverMetrics.length > 1
        ? serverMetrics
        : archivedHit
          ? archivedHit.metrics
          : serverMetrics;
    const merged =
      effectiveServer.length > 0
        ? mergePiTurnMetrics(tl.existingMetrics, effectiveServer)
        : normalizeTurnMetricsToPi(tl.existingMetrics);
    if (merged.length === 0) continue;

    const resolvedElapsedMs =
      typeof native?.data.elapsedMs === "number" &&
      Number.isFinite(native.data.elapsedMs) &&
      native.data.elapsedMs >= 0
        ? Math.round(native.data.elapsedMs)
        : typeof archivedHit?.elapsedMs === "number" &&
            Number.isFinite(archivedHit.elapsedMs) &&
            archivedHit.elapsedMs >= 0
          ? Math.round(archivedHit.elapsedMs)
          : undefined;
    const resolvedCompletedAtMs =
      typeof native?.endedAtMs === "number" &&
      Number.isFinite(native.endedAtMs) &&
      native.endedAtMs > 0
        ? Math.round(native.endedAtMs)
        : typeof archivedHit?.completedAtMs === "number" &&
            Number.isFinite(archivedHit.completedAtMs) &&
            archivedHit.completedAtMs > 0
          ? Math.round(archivedHit.completedAtMs)
          : undefined;

    if (merged.length > 1) {
      const recKey =
        tl.boundarySeq !== undefined
          ? `seq:${tl.boundarySeq}`
          : tl.boundaryTimestamp
            ? `ts:${tl.boundaryTimestamp}`
            : `t:${tl.turnNumber}`;
      const nextRec: ArchivedTurnMetricRecord = {
        turnNumber: tl.turnNumber,
        provider: tl.provider,
        ...(tl.boundarySeq !== undefined ? { boundarySeq: tl.boundarySeq } : {}),
        ...(tl.boundarySeqStart !== undefined ? { boundarySeqStart: tl.boundarySeqStart } : {}),
        ...(tl.boundaryTimestamp ? { boundaryTimestamp: tl.boundaryTimestamp } : {}),
        ...(tl.userTimestampMs !== null ? { userTimestampMs: tl.userTimestampMs } : {}),
        ...(resolvedElapsedMs !== undefined ? { elapsedMs: resolvedElapsedMs } : {}),
        ...(resolvedCompletedAtMs !== undefined ? { completedAtMs: resolvedCompletedAtMs } : {}),
        metrics: merged,
      };
      const prevRec = nextArchiveByKey.get(recKey);
      if (
        !prevRec ||
        prevRec.turnNumber !== nextRec.turnNumber ||
        prevRec.elapsedMs !== nextRec.elapsedMs ||
        prevRec.completedAtMs !== nextRec.completedAtMs ||
        prevRec.metrics.length !== nextRec.metrics.length ||
        JSON.stringify(prevRec.metrics) !== JSON.stringify(nextRec.metrics)
      ) {
        nextArchiveByKey.set(recKey, nextRec);
        archiveDirty = true;
      }
    }

    results.push({
      turnNumber: tl.turnNumber,
      provider: tl.provider,
      ...(tl.boundarySeq !== undefined ? { boundarySeq: tl.boundarySeq } : {}),
      ...(tl.boundarySeqStart !== undefined ? { boundarySeqStart: tl.boundarySeqStart } : {}),
      ...(tl.boundaryMessageId ? { boundaryMessageId: tl.boundaryMessageId } : {}),
      ...(tl.boundaryTimestamp ? { boundaryTimestamp: tl.boundaryTimestamp } : {}),
      ...(resolvedElapsedMs !== undefined ? { elapsedMs: resolvedElapsedMs } : {}),
      ...(resolvedCompletedAtMs !== undefined ? { completedAtMs: resolvedCompletedAtMs } : {}),
      metrics: merged,
    });
  }

  if (archiveDirty) {
    saveArchivedTurnMetrics(agentId, Array.from(nextArchiveByKey.values()));
  }

  return results;
}

// ============================================================================
// Unified Context Window Display & Subscription/Credits Usage Engine
// ============================================================================

export const SUBSCRIPTION_USAGE_PROVIDERS = new Set([
  "antigravity",
  "antigravitly",
  "codex",
  "claude",
  "opencode",
]);

interface ModelLimitCache {
  signature: string;
  exact: Map<string, number>;
  lower: Map<string, number>;
  bare: Map<string, number>;
}

let piModelsCache: ModelLimitCache | null = null;
let opencodeModelsCache: ModelLimitCache | null = null;
let codexConfigLimitCache: { signature: string; limit: number | null } | null = null;

function loadCodexConfigContextWindow(): number | null {
  const codexHome = process.env.CODEX_HOME ?? path.join(homedir(), ".codex");
  const filePath = path.join(codexHome, "config.toml");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (codexConfigLimitCache?.signature === sig) return codexConfigLimitCache.limit;
  try {
    const raw = readFileSync(filePath, "utf8");
    const match = /^\s*model_context_window\s*=\s*(\d+)/m.exec(raw);
    const parsed = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
    const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    codexConfigLimitCache = { signature: sig, limit };
    return limit;
  } catch {
    return null;
  }
}

function loadPiModelLimits(): ModelLimitCache | null {
  const piDir = process.env.PI_CODING_AGENT_DIR ?? path.join(homedir(), ".pi", "agent");
  const filePath = path.join(piDir, "models.json");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (piModelsCache?.signature === sig) return piModelsCache;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      providers?: Record<string, { models?: Array<{ id?: unknown; contextWindow?: unknown }> }>;
    };
    const exact = new Map<string, number>();
    const lower = new Map<string, number>();
    const bare = new Map<string, number>();
    for (const [provKey, prov] of Object.entries(parsed.providers ?? {})) {
      for (const m of prov?.models ?? []) {
        const id = typeof m.id === "string" ? m.id.trim() : "";
        const cw = numOrNull(m.contextWindow);
        if (!id || cw === null || cw <= 0) continue;
        const full = `${provKey}/${id}`;
        exact.set(full, cw);
        lower.set(full.toLowerCase(), cw);
        if (!bare.has(id.toLowerCase())) bare.set(id.toLowerCase(), cw);
      }
    }
    piModelsCache = { signature: sig, exact, lower, bare };
    return piModelsCache;
  } catch {
    return null;
  }
}

function loadOpenCodeModelLimits(): ModelLimitCache | null {
  const cfgHome = process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config");
  const filePath = path.join(cfgHome, "opencode", "opencode.json");
  const sig = getFileSignature(filePath);
  if (!sig) return null;
  if (opencodeModelsCache?.signature === sig) return opencodeModelsCache;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
      provider?: Record<string, { models?: Record<string, { limit?: { context?: unknown } }> }>;
    };
    const exact = new Map<string, number>();
    const lower = new Map<string, number>();
    const bare = new Map<string, number>();
    for (const [provKey, prov] of Object.entries(parsed.provider ?? {})) {
      for (const [id, m] of Object.entries(prov?.models ?? {})) {
        const cw = numOrNull(m?.limit?.context);
        if (!id || cw === null || cw <= 0) continue;
        const full = `${provKey}/${id}`;
        exact.set(full, cw);
        lower.set(full.toLowerCase(), cw);
        if (!bare.has(id.toLowerCase())) bare.set(id.toLowerCase(), cw);
      }
    }
    opencodeModelsCache = { signature: sig, exact, lower, bare };
    return opencodeModelsCache;
  } catch {
    return null;
  }
}

function lookupModelLimit(cache: ModelLimitCache | null, model: string): number | null {
  if (!cache || !model) return null;
  const trimmed = model.trim();
  const exact = cache.exact.get(trimmed);
  if (exact) return exact;
  const low = cache.lower.get(trimmed.toLowerCase());
  if (low) return low;
  const bareName = trimmed.includes("/") ? trimmed.slice(trimmed.lastIndexOf("/") + 1) : trimmed;
  return cache.bare.get(bareName.toLowerCase()) ?? null;
}

export function resolveModelContextWindow(params: {
  provider: string;
  model: string | null | undefined;
  nativeLimit?: number | null;
  liveMaxTokens?: number | null;
}): number | null {
  const { provider, model, nativeLimit, liveMaxTokens } = params;
  if (typeof liveMaxTokens === "number" && Number.isFinite(liveMaxTokens) && liveMaxTokens > 0) {
    return Math.round(liveMaxTokens);
  }
  if (typeof nativeLimit === "number" && Number.isFinite(nativeLimit) && nativeLimit > 0) {
    return Math.round(nativeLimit);
  }

  const m = (model ?? "").trim();
  if (provider === "pi") {
    const found = lookupModelLimit(loadPiModelLimits(), m) ?? lookupModelLimit(loadOpenCodeModelLimits(), m);
    if (found) return found;
  } else if (provider === "opencode") {
    const found = lookupModelLimit(loadOpenCodeModelLimits(), m) ?? lookupModelLimit(loadPiModelLimits(), m);
    if (found) return found;
  } else if (provider === "codex") {
    const configured = loadCodexConfigContextWindow();
    if (configured) return configured;
  }

  const lower = m.toLowerCase();
  if (provider === "antigravitly") {
    return 1_000_000;
  }
  if (provider === "antigravity") {
    if (lower.includes("claude") || lower.includes("gpt") || lower.includes("o3") || lower.includes("o4")) {
      return lower.includes("1m") ? 1_000_000 : 200_000;
    }
    return 1_048_576;
  }
  if (provider === "claude" || lower.includes("claude")) {
    return lower.includes("1m") ? 1_000_000 : 200_000;
  }
  if (lower.includes("gemini")) {
    return 1_048_576;
  }
  if (lower.includes("gpt-5.4")) {
    return 1_050_000;
  }
  if (provider === "codex" || lower.includes("gpt-5") || lower.includes("codex")) {
    return 400_000;
  }
  if (lower.includes("o3") || lower.includes("o4") || lower.includes("gpt-4.1")) {
    return lower.includes("gpt-4.1") ? 1_047_576 : 200_000;
  }
  if (lower.includes("deepseek") || lower.includes("qwen") || lower.includes("glm") || lower.includes("llama")) {
    return 128_000;
  }
  return null;
}

interface RawUsageReportEntryLike {
  id: string;
  sourceId: string;
  sourceLabel: string;
  icon?: string | null;
  account?: { label?: string | null } | null;
  fetchedAt?: string | null;
  successfulAt?: string | null;
  report: {
    status: string;
    planLabel?: string | null;
    windows?: Array<{
      id: string;
      label: string;
      usedPct?: number | null;
      remainingPct?: number | null;
      resetsAt?: string | null;
      durationSeconds?: number | null;
      runsOutAt?: string | null;
      tone?: string | null;
    }>;
    balances?: Array<{
      id: string;
      label: string;
      used?: number | null;
      remaining?: number | null;
      limit?: number | null;
      unit: string;
      tone?: string | null;
    }>;
    details?: Array<{
      id: string;
      label: string;
      value: string;
    }>;
    problem?: {
      kind: string;
      status?: number;
      detail?: string;
    };
    error?: string;
  };
}

function formatUsageBalanceAmount(amount: number, unit: string): string {
  if (unit === "usd") {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: amount !== 0 && Math.abs(amount) < 1 ? 4 : 2,
    }).format(amount);
  }
  if (unit === "tokens") {
    return `${new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(amount)} tok`;
  }
  const formatted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(amount);
  return unit === "credits" ? `${formatted} credits` : unit === "requests" ? `${formatted} req` : formatted;
}

function sanitizeTone(raw: unknown): "default" | "ok" | "warning" | "danger" | undefined {
  return raw === "default" || raw === "ok" || raw === "warning" || raw === "danger" ? raw : undefined;
}

function isOpenCodeGoNullSubscriptionError(sourceId: string, errorText: string | undefined): boolean {
  if (sourceId.toLowerCase() !== "opencode-go" || !errorText) return false;
  return /expected object,\s*received null/i.test(errorText);
}

function cleanUsageErrorMessage(raw: string | undefined): string {
  if (!raw) return "Unable to fetch usage";
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed[0] && typeof (parsed[0] as { message?: unknown }).message === "string") {
        return String((parsed[0] as { message: string }).message);
      }
      if (parsed && typeof parsed === "object" && typeof (parsed as { message?: unknown }).message === "string") {
        return String((parsed as { message: string }).message);
      }
    } catch {
      // Keep raw string below.
    }
  }
  return trimmed.length > 160 ? `${trimmed.slice(0, 159)}…` : trimmed;
}

function normalizeUsageReportEntry(
  raw: RawUsageReportEntryLike,
  provider: string,
  accountLabelOverride?: string | null,
): FallbackUsageReport {
  const rep = raw.report;
  const base = {
    id: raw.id,
    sourceId: raw.sourceId,
    sourceLabel: raw.sourceLabel,
    provider,
    icon: raw.icon ?? null,
    planLabel: rep.planLabel ?? null,
    accountLabel: raw.account?.label?.trim() || accountLabelOverride?.trim() || null,
    successfulAt: raw.successfulAt ?? raw.fetchedAt ?? null,
    refreshable: true,
  };

  if (rep.status === "available") {
    const windows: UsageWindowCard[] = (rep.windows ?? []).map((w) => ({
      id: w.id,
      label: w.label,
      usedPct: typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : null,
      remainingPct:
        typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? w.remainingPct : null,
      resetsAt: typeof w.resetsAt === "string" ? w.resetsAt : null,
      durationSeconds:
        typeof w.durationSeconds === "number" && Number.isFinite(w.durationSeconds)
          ? w.durationSeconds
          : null,
      runsOutAt: typeof w.runsOutAt === "string" ? w.runsOutAt : null,
      ...(sanitizeTone(w.tone) ? { tone: sanitizeTone(w.tone) } : {}),
    }));

    const balances: UsageBalanceCard[] = (rep.balances ?? []).map((b) => {
      const limit = typeof b.limit === "number" && Number.isFinite(b.limit) && b.limit > 0 ? b.limit : null;
      const used =
        typeof b.used === "number" && Number.isFinite(b.used)
          ? b.used
          : limit !== null && typeof b.remaining === "number" && Number.isFinite(b.remaining)
            ? Math.max(0, limit - b.remaining)
            : null;
      const remaining =
        typeof b.remaining === "number" && Number.isFinite(b.remaining)
          ? b.remaining
          : limit !== null && used !== null
            ? Math.max(0, limit - used)
            : null;
      const usedPct = limit !== null && used !== null ? Math.max(0, Math.min(100, (used / limit) * 100)) : null;
      const remainingPct = usedPct !== null ? Math.max(0, Math.min(100, 100 - usedPct)) : null;
      const formatted =
        limit !== null && used !== null
          ? `${formatUsageBalanceAmount(used, b.unit)} / ${formatUsageBalanceAmount(limit, b.unit)}`
          : remaining !== null
            ? `${formatUsageBalanceAmount(remaining, b.unit)} left`
            : used !== null
              ? `${formatUsageBalanceAmount(used, b.unit)} used`
              : "—";
      return {
        id: b.id,
        label: b.label,
        formatted,
        usedPct,
        remainingPct,
        ...(sanitizeTone(b.tone) ? { tone: sanitizeTone(b.tone) } : {}),
      };
    });

    const details = (rep.details ?? []).map((d) => ({
      id: d.id,
      label: d.label,
      value: d.value,
    }));

    return {
      ...base,
      status: "available",
      message: null,
      windows,
      balances,
      details,
    };
  }

  if (rep.status === "unavailable") {
    let message = "Usage unavailable";
    if (rep.problem?.kind === "expired") {
      message = "Session expired — sign in again to view usage";
    } else if (rep.problem?.kind === "rejected") {
      message = `Usage request rejected (HTTP ${rep.problem.status ?? "error"})`;
    } else if (rep.problem?.kind === "no_quota" && rep.problem.detail) {
      message = rep.problem.detail;
    }
    return {
      ...base,
      status: "unavailable",
      message,
      windows: [],
      balances: [],
      details: [],
    };
  }

  if (isOpenCodeGoNullSubscriptionError(raw.sourceId, rep.error)) {
    return {
      ...base,
      status: "unavailable",
      message: "No active OpenCode Go subscription",
      windows: [],
      balances: [],
      details: [],
    };
  }

  return {
    ...base,
    status: "error",
    message: cleanUsageErrorMessage(rep.error),
    windows: [],
    balances: [],
    details: [],
  };
}

function usageSourceMatchesProvider(sourceId: string, provider: string): boolean {
  const src = sourceId.toLowerCase();
  const prov = provider.toLowerCase();
  if (prov === "opencode") return src === "opencode-go" || src === "opencode";
  if (prov === "antigravitly") return src === "antigravitly-gemini-web";
  return src === prov;
}

import {
  isGeminiWebModelForHarness,
  selectExactAccountHostReports,
} from "../shared/antigravitly-account";

function hashAccountKeySha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalizeGoogleEmailForMatch(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.indexOf("@");
  if (at <= 0) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") {
    const plus = local.indexOf("+");
    if (plus >= 0) local = local.slice(0, plus);
    local = local.replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

function resolveHostAgyBinarySync(): string | null {
  const home = homedir();
  const candidates =
    process.platform === "win32"
      ? [
          path.join(process.env.USERPROFILE || home, ".local", "bin", "agy.exe"),
          path.join(process.env.USERPROFILE || home, ".local", "bin", "agy.cmd"),
        ]
      : [
          path.join(home, ".local", "bin", "agy"),
          ...(process.platform === "darwin" ? ["/opt/homebrew/bin/agy"] : []),
          "/usr/local/bin/agy",
          path.join(home, "bin", "agy"),
          "/usr/bin/agy",
        ];
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate);
      if (st.isFile() && (process.platform === "win32" || (st.mode & 0o111) !== 0)) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const HOST_AGY_LABEL_CACHE_TTL_MS = 5 * 60_000;
let hostAgyLabelCache: { value: string | null; expiresAt: number } | null = null;
let hostAgyLabelInFlight: Promise<string | null> | null = null;

/**
 * Resolves the main host Antigravity (`agy`) account email to label Paseo's built-in
 * `antigravity` usage card cleanly (strictly read-only, 5-minute TTL cache).
 */
export async function resolveHostAntigravityAccountLabel(options?: {
  force?: boolean;
  emailOverride?: string | null;
  paseoHomeOverride?: string;
}): Promise<string | null> {
  const force = options?.force === true;
  if (!force && options?.emailOverride === undefined && !options?.paseoHomeOverride) {
    if (hostAgyLabelCache && hostAgyLabelCache.expiresAt > Date.now()) {
      return hostAgyLabelCache.value;
    }
    if (hostAgyLabelInFlight) return hostAgyLabelInFlight;
  }

  const job = (async (): Promise<string | null> => {
    let signedInEmail = options?.emailOverride?.trim().toLowerCase() ?? "";
    if (!signedInEmail) {
      const bin = resolveHostAgyBinarySync();
      if (!bin) return null;
      try {
        const cleanEnv: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
        delete cleanEnv.PASEO_AGY_GEMINI_DIR;
        const { stdout, stderr } = await execFileAsync(bin, ["--no-server", "login", "--status"], {
          timeout: 6_000,
          env: cleanEnv,
        });
        const match = /Signed in as\s+([^\s(]+)/i.exec(`${stdout}\n${stderr}`);
        if (match?.[1]?.includes("@")) {
          signedInEmail = match[1].trim().toLowerCase();
        }
      } catch {
        return null;
      }
    }
    if (!signedInEmail || !signedInEmail.includes("@")) return null;
    return signedInEmail;
  })();

  if (options?.emailOverride !== undefined || options?.paseoHomeOverride) {
    return job;
  }

  hostAgyLabelInFlight = job
    .then((val) => {
      hostAgyLabelCache = { value: val, expiresAt: Date.now() + HOST_AGY_LABEL_CACHE_TTL_MS };
      return val;
    })
    .finally(() => {
      if (hostAgyLabelInFlight === job) hostAgyLabelInFlight = null;
    });
  return hostAgyLabelInFlight;
}

/**
 * Reads Antigravitly's saved accounts in the exact same order shown in Antigravitly Settings
 * (`label.localeCompare`) and returns their lowercase email addresses.
 */
export async function resolveAntigravitlyAccountOrder(options?: {
  paseoHomeOverride?: string;
}): Promise<string[]> {
  const paseoHome =
    options?.paseoHomeOverride || process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const accountsDir = path.join(paseoHome, "plugin-data", "antigravitly", "accounts");
  const loaded: Array<{ label: string; email: string }> = [];
  try {
    const entries = await readdir(accountsDir);
    for (const dirName of entries) {
      const accPath = path.join(accountsDir, dirName, "account.json");
      try {
        const raw = await readFile(accPath, "utf8");
        const parsed = JSON.parse(raw) as { email?: unknown; label?: unknown };
        if (typeof parsed.email !== "string" || !parsed.email.includes("@")) continue;
        const email = parsed.email.trim().toLowerCase();
        const label =
          typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : email;
        loaded.push({ label, email });
      } catch {
        // Skip unreadable entry.
      }
    }
  } catch {
    return [];
  }
  loaded.sort((a, b) => a.label.localeCompare(b.label) || a.email.localeCompare(b.email));
  return loaded.map((item) => item.email);
}

export interface AntigravitlyAccountInfo {
  id: string;
  label: string;
  email: string;
  connected: boolean;
}

export async function readAntigravitlyAccountInfo(
  accountId: string,
  options?: { paseoHomeOverride?: string },
): Promise<AntigravitlyAccountInfo | null> {
  const cleanId = accountId.trim();
  if (!cleanId) return null;
  const paseoHome =
    options?.paseoHomeOverride || process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const accPath = path.join(paseoHome, "plugin-data", "antigravitly", "accounts", cleanId, "account.json");
  try {
    const raw = await readFile(accPath, "utf8");
    const parsed = JSON.parse(raw) as {
      id?: unknown;
      label?: unknown;
      email?: unknown;
      health?: unknown;
      sessionDir?: unknown;
    };
    const email = typeof parsed.email === "string" ? parsed.email.trim().toLowerCase() : "";
    if (!email) return null;
    const label =
      typeof parsed.label === "string" && parsed.label.trim() ? parsed.label.trim() : email;
    return {
      id: typeof parsed.id === "string" && parsed.id.trim() ? parsed.id.trim() : cleanId,
      label,
      email,
      connected: Boolean(parsed.sessionDir) && parsed.health === "connected",
    };
  } catch {
    return null;
  }
}

export async function listAntigravitlySavedAccounts(options?: {
  paseoHomeOverride?: string;
}): Promise<AntigravitlyAccountInfo[]> {
  const paseoHome =
    options?.paseoHomeOverride || process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const accountsDir = path.join(paseoHome, "plugin-data", "antigravitly", "accounts");
  const loaded: AntigravitlyAccountInfo[] = [];
  try {
    const entries = await readdir(accountsDir);
    for (const dirName of entries) {
      const info = await readAntigravitlyAccountInfo(dirName, options);
      if (info) loaded.push(info);
    }
  } catch {
    return [];
  }
  loaded.sort((a, b) => a.label.localeCompare(b.label) || a.email.localeCompare(b.email));
  return loaded;
}

export interface AntigravitlyPluginAccountDefaults {
  defaultAccountId: string | null;
  defaultAccountUpdatedAt: number;
  activeAgyAccountId: string | null;
  activeAgyAccountUpdatedAt: number;
}

export async function readAntigravitlyPluginAccountDefaults(options?: {
  paseoHomeOverride?: string;
}): Promise<AntigravitlyPluginAccountDefaults> {
  const paseoHome =
    options?.paseoHomeOverride || process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const settingsPath = path.join(paseoHome, "plugin-data", "antigravitly", "settings.json");
  try {
    const raw = await readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as {
      defaultAccountId?: unknown;
      defaultAccountUpdatedAt?: unknown;
      activeAgyAccountId?: unknown;
      activeAgyAccountUpdatedAt?: unknown;
    };
    const toEpoch = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
    return {
      defaultAccountId:
        typeof parsed.defaultAccountId === "string" && parsed.defaultAccountId.trim()
          ? parsed.defaultAccountId.trim()
          : null,
      defaultAccountUpdatedAt: toEpoch(parsed.defaultAccountUpdatedAt),
      activeAgyAccountId:
        typeof parsed.activeAgyAccountId === "string" && parsed.activeAgyAccountId.trim()
          ? parsed.activeAgyAccountId.trim()
          : null,
      activeAgyAccountUpdatedAt: toEpoch(parsed.activeAgyAccountUpdatedAt),
    };
  } catch {
    return {
      defaultAccountId: null,
      defaultAccountUpdatedAt: 0,
      activeAgyAccountId: null,
      activeAgyAccountUpdatedAt: 0,
    };
  }
}

export interface SingleProviderSelectionResult {
  reports: RawUsageReportEntryLike[];
  targetAccountId: string | null;
  targetAccountEmail: string | null;
  expectedReportId: string | null;
}

export async function selectSingleProviderHostReports(
  hostReports: readonly RawUsageReportEntryLike[],
  provider: string,
  selectedAccountId?: string | null,
  model?: string | null,
  options?: {
    defaultsOverride?: AntigravitlyPluginAccountDefaults;
    targetAccountOverride?: AntigravitlyAccountInfo | null;
    hostAgyEmailOverride?: string | null;
  },
): Promise<SingleProviderSelectionResult> {
  const prov = provider.toLowerCase();
  if (prov === "antigravity") {
    const defaults =
      options?.defaultsOverride ?? (await readAntigravitlyPluginAccountDefaults());
    const targetId = selectedAccountId?.trim() || defaults.activeAgyAccountId;
    const isolatedReportId = targetId
      ? `antigravitly-agy-accounts:${hashAccountKeySha256(`antigravitly:agy:${targetId}`)}`
      : null;

    // Fast path: exact isolated report already present in hostReports.
    if (targetId && isolatedReportId) {
      const isolated = hostReports.find((r) => r.id === isolatedReportId);
      if (isolated) {
        return {
          reports: [isolated],
          targetAccountId: targetId,
          targetAccountEmail: isolated.account?.label?.trim() || null,
          expectedReportId: isolatedReportId,
        };
      }
    }

    const targetInfo =
      targetId !== null
        ? options?.targetAccountOverride !== undefined
          ? options.targetAccountOverride
          : await readAntigravitlyAccountInfo(targetId)
        : null;
    const targetEmail = targetInfo?.email ?? null;
    const hostEmail =
      options?.hostAgyEmailOverride !== undefined
        ? options.hostAgyEmailOverride
        : await resolveHostAntigravityAccountLabel().catch(() => null);

    const matched = selectExactAccountHostReports({
      hostReports,
      provider: "antigravity",
      targetAccountId: targetId,
      expectedReportId: isolatedReportId,
      targetAccountEmail: targetEmail,
      hostAgyEmail: hostEmail,
    });
    return {
      reports: matched,
      targetAccountId: targetId,
      targetAccountEmail: targetEmail ?? hostEmail ?? matched[0]?.account?.label?.trim() ?? null,
      expectedReportId: matched[0]?.id ?? isolatedReportId,
    };
  }

  if (isGeminiWebModelForHarness(prov, model)) {
    const defaults =
      options?.defaultsOverride ?? (await readAntigravitlyPluginAccountDefaults());
    const targetId = selectedAccountId?.trim() || defaults.defaultAccountId;
    const exactId = targetId
      ? `antigravitly-gemini-web:${hashAccountKeySha256(`antigravitly:gemini-web:${targetId}`)}`
      : null;
    const matched = selectExactAccountHostReports({
      hostReports,
      provider: prov,
      model,
      targetAccountId: targetId,
      expectedReportId: exactId,
      targetAccountEmail: null,
      hostAgyEmail: null,
    });
    if (matched.length > 0) {
      return {
        reports: matched,
        targetAccountId: targetId,
        targetAccountEmail: matched[0]?.account?.label?.trim() ?? null,
        expectedReportId: matched[0]?.id ?? exactId,
      };
    }
    const targetInfo =
      targetId !== null
        ? options?.targetAccountOverride !== undefined
          ? options.targetAccountOverride
          : await readAntigravitlyAccountInfo(targetId)
        : null;
    return {
      reports: [],
      targetAccountId: targetId,
      targetAccountEmail: targetInfo?.email ?? null,
      expectedReportId: exactId,
    };
  }

  return {
    reports: hostReports.filter((r) => usageSourceMatchesProvider(r.sourceId, provider)),
    targetAccountId: null,
    targetAccountEmail: null,
    expectedReportId: null,
  };
}

function createUnavailableProviderUsagePlaceholder(
  provider: string,
  accountMeta?: { accountLabel?: string | null; reportId?: string | null },
): FallbackUsageReport {
  const accountLabel = accountMeta?.accountLabel?.trim() || null;
  const customId = accountMeta?.reportId?.trim() || null;
  switch (provider) {
    case "claude":
      return {
        id: customId ?? "forkly-fallback:claude",
        sourceId: "claude",
        sourceLabel: "Claude",
        provider: "claude",
        icon: null,
        planLabel: null,
        accountLabel,
        status: "unavailable",
        message: "Sign in to Claude to view subscription limits",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    case "codex":
      return {
        id: customId ?? "forkly-fallback:codex",
        sourceId: "codex",
        sourceLabel: "Codex",
        provider: "codex",
        icon: null,
        planLabel: null,
        accountLabel,
        status: "unavailable",
        message: "Sign in to Codex to view usage limits",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    case "opencode":
      return {
        id: customId ?? "forkly-fallback:opencode",
        sourceId: "opencode-go",
        sourceLabel: "OpenCode Go",
        provider: "opencode",
        icon: null,
        planLabel: null,
        accountLabel,
        status: "unavailable",
        message: "No active OpenCode Go subscription",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    case "antigravitly":
      return {
        id: customId ?? "forkly-fallback:antigravitly",
        sourceId: "antigravitly-gemini-web",
        sourceLabel: "Gemini",
        provider: "antigravitly",
        icon: null,
        planLabel: null,
        accountLabel,
        status: "unavailable",
        message: accountLabel
          ? `Refresh quota or reconnect ${accountLabel} in Antigravitly`
          : "Refresh Gemini login in Antigravitly to view quota limits",
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
    default:
      return {
        id: customId ?? `forkly-fallback:${provider}`,
        sourceId: provider === "antigravity" && customId?.startsWith("antigravitly-agy-accounts:")
          ? "antigravitly-agy-accounts"
          : provider,
        sourceLabel: provider === "antigravity" ? "Antigravity" : provider,
        provider,
        icon: null,
        planLabel: null,
        accountLabel,
        status: "unavailable",
        message:
          provider === "antigravity" && accountLabel
            ? `Quota unavailable for ${accountLabel} — click refresh`
            : `Sign in to ${provider === "antigravity" ? "Antigravity" : provider} to view quota limits`,
        windows: [],
        balances: [],
        details: [],
        successfulAt: null,
        refreshable: true,
      };
  }
}

const HOST_USAGE_CACHE_TTL_MS = 15_000;
let hostUsageCache: { fetchedAt: number; reports: RawUsageReportEntryLike[] } | null = null;

export async function fetchHostFallbackUsageState(
  provider: string,
  selectedAccountId?: string | null,
  model?: string | null,
): Promise<{ hasNativeAgentUsage: boolean; fallbackUsageReports: FallbackUsageReport[] }> {
  const isGeminiWeb = isGeminiWebModelForHarness(provider, model);
  if (!isGeminiWeb && !SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) {
    return { hasNativeAgentUsage: false, fallbackUsageReports: [] };
  }
  const effectiveUsageProvider = isGeminiWeb ? "antigravitly" : provider;

  return withLocalDaemon(async (daemon) => {
    const now = Date.now();
    let usedCache = false;
    let hostReports: RawUsageReportEntryLike[];
    if (hostUsageCache && now - hostUsageCache.fetchedAt < HOST_USAGE_CACHE_TTL_MS) {
      hostReports = hostUsageCache.reports;
      usedCache = true;
    } else {
      try {
        const res = await daemon.listUsageReports({ forceRefresh: false });
        hostReports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
        hostUsageCache = { fetchedAt: now, reports: hostReports };
      } catch {
        hostReports = [];
      }
    }

    let selection = await selectSingleProviderHostReports(
      hostReports,
      provider,
      selectedAccountId,
      model,
    );

    // On a cache miss for a specific account (e.g. just connected/reloaded), bypass the 15s cache once.
    if (selection.reports.length === 0 && usedCache) {
      try {
        const freshRes = await daemon.listUsageReports({ forceRefresh: false });
        hostReports = (freshRes?.reports ?? []) as unknown as RawUsageReportEntryLike[];
        hostUsageCache = { fetchedAt: Date.now(), reports: hostReports };
        selection = await selectSingleProviderHostReports(
          hostReports,
          provider,
          selectedAccountId,
          model,
        );
      } catch {
        // Keep unavailable placeholder below.
      }
    }

    if (selection.reports.length > 0) {
      const needsHostAgyLabel = selection.reports.some(
        (r) => r.sourceId.toLowerCase() === "antigravity" && !r.account?.label?.trim(),
      );
      const hostAgyLabel = needsHostAgyLabel
        ? await resolveHostAntigravityAccountLabel().catch(() => null)
        : null;
      return {
        hasNativeAgentUsage: false,
        fallbackUsageReports: selection.reports.map((r) =>
          normalizeUsageReportEntry(
            r,
            effectiveUsageProvider,
            r.sourceId.toLowerCase() === "antigravity" ? hostAgyLabel : null,
          ),
        ),
      };
    }

    return {
      hasNativeAgentUsage: false,
      fallbackUsageReports: [
        createUnavailableProviderUsagePlaceholder(effectiveUsageProvider, {
          accountLabel: selection.targetAccountEmail,
          reportId: selection.expectedReportId,
        }),
      ],
    };
  }).catch(() => ({
    hasNativeAgentUsage: false,
    fallbackUsageReports: [createUnavailableProviderUsagePlaceholder(effectiveUsageProvider)],
  }));
}

async function fetchProviderUsageState(
  agentId: string,
  provider: string,
  selectedAccountId?: string | null,
  model?: string | null,
  options?: { forceHostFallback?: boolean },
): Promise<{ hasNativeAgentUsage: boolean; fallbackUsageReports: FallbackUsageReport[] }> {
  const isGeminiWeb = isGeminiWebModelForHarness(provider, model);
  if (!isGeminiWeb && !SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) {
    return { hasNativeAgentUsage: false, fallbackUsageReports: [] };
  }

  // Always resolve the single selected account report directly for Antigravity, Gemini,
  // Pi/OpenCode/Codex sessions on Gemini Web models, or whenever a staged provider switch is
  // active in the composer (so the popover immediately displays the newly selected provider).
  if (options?.forceHostFallback || provider === "antigravity" || isGeminiWeb) {
    return fetchHostFallbackUsageState(provider, selectedAccountId, model);
  }

  return withLocalDaemon(async (daemon) => {
    let agentReports: RawUsageReportEntryLike[] = [];
    try {
      const res = await daemon.listUsageReports({ agentId, forceRefresh: false });
      agentReports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
    } catch {
      agentReports = [];
    }

    if (agentReports.length > 0) {
      const hasRawOpenCodeNullError = agentReports.some(
        (r) => r.report.status === "error" && isOpenCodeGoNullSubscriptionError(r.sourceId, r.report.error),
      );
      if (!hasRawOpenCodeNullError) {
        return { hasNativeAgentUsage: true, fallbackUsageReports: [] };
      }
      return {
        hasNativeAgentUsage: false,
        fallbackUsageReports: agentReports.map((r) => normalizeUsageReportEntry(r, provider)),
      };
    }

    return fetchHostFallbackUsageState(provider, selectedAccountId, model);
  }).catch(() => ({
    hasNativeAgentUsage: false,
    fallbackUsageReports: [createUnavailableProviderUsagePlaceholder(provider)],
  }));
}

export async function collectDraftContextWindowData(params: {
  provider: string;
  model?: string | null;
  contextWindowMaxTokens?: number | null;
  selectedAccountId?: string | null;
}): Promise<ContextWindowData> {
  const provider = params.provider.trim();
  const model = params.model ?? null;
  const supported = isSupportedProvider(provider);
  const maxTokens = resolveModelContextWindow({
    provider,
    model,
    liveMaxTokens: params.contextWindowMaxTokens ?? null,
  });
  const usageState =
    supported || SUBSCRIPTION_USAGE_PROVIDERS.has(provider) || isGeminiWebModelForHarness(provider, model)
      ? await fetchHostFallbackUsageState(provider, params.selectedAccountId ?? null, model)
      : { hasNativeAgentUsage: false, fallbackUsageReports: [] };

  const sessionMetrics: TurnMetricRow[] = supported
    ? [
        { label: "Tokens", value: formatTokenPair(0, 0) },
        { label: "Cache (last reply)", value: "0%" },
      ]
    : [];

  return {
    supported,
    provider,
    maxTokens,
    usedTokens: maxTokens !== null ? 0 : null,
    totalCostUsd: null,
    sessionMetrics,
    anchorActive: false,
    ...usageState,
  };
}

export async function refreshFallbackUsageReport(params: {
  reportId: string;
  provider: string;
}): Promise<FallbackUsageReport | null> {
  const { reportId, provider } = params;
  const isGeminiReport = reportId.startsWith("antigravitly-gemini-web:");
  if (!isGeminiReport && !SUBSCRIPTION_USAGE_PROVIDERS.has(provider)) return null;
  hostUsageCache = null;

  return withLocalDaemon(async (daemon) => {
    const isPlaceholder = reportId.startsWith("forkly-fallback:");
    const res = await daemon.listUsageReports(
      isPlaceholder ? { forceRefresh: true } : { reportIds: [reportId], forceRefresh: true },
    );
    const reports = (res?.reports ?? []) as unknown as RawUsageReportEntryLike[];
    const effectiveProvider = isGeminiReport ? "antigravitly" : provider;
    const hostAgyLabel =
      effectiveProvider === "antigravity" || reportId.startsWith("antigravity:")
        ? await resolveHostAntigravityAccountLabel({ force: true }).catch(() => null)
        : null;
    if (!isPlaceholder) {
      const exact = reports.find((r) => r.id === reportId);
      if (exact) {
        return normalizeUsageReportEntry(
          exact,
          effectiveProvider,
          exact.sourceId.toLowerCase() === "antigravity" ? hostAgyLabel : null,
        );
      }
    }
    const matched = reports.find((r) => usageSourceMatchesProvider(r.sourceId, effectiveProvider));
    if (matched) {
      return normalizeUsageReportEntry(
        matched,
        effectiveProvider,
        matched.sourceId.toLowerCase() === "antigravity" ? hostAgyLabel : null,
      );
    }
    return createUnavailableProviderUsagePlaceholder(effectiveProvider);
  });
}

export interface AgentLastUsageLike {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  totalCostUsd?: number | null;
  contextWindowMaxTokens?: number | null;
  contextWindowUsedTokens?: number | null;
}

function sumTurnsUsage(turns: readonly NativeTurnStats[]): {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  hasTokens: boolean;
  lastStepContextTokens: number | null;
  lastStepCacheHitPct: number | null;
  nativeContextWindow: number | null;
  lastModel: string | null;
} {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let hasTokens = false;
  let lastStepContextTokens: number | null = null;
  let lastStepCacheHitPct: number | null = null;
  let nativeContextWindow: number | null = null;
  let lastModel: string | null = null;

  for (const t of turns) {
    if (t.modelContextWindow && t.modelContextWindow > 0) nativeContextWindow = t.modelContextWindow;
    if (t.data.model) lastModel = t.data.model;
    if (typeof t.data.inputTokens === "number" && typeof t.data.outputTokens === "number") {
      hasTokens = true;
      inputTokens += t.data.inputTokens;
      outputTokens += t.data.outputTokens;
    }
    if (typeof t.data.costUsd === "number" && t.data.costUsd > 0) {
      costUsd += t.data.costUsd;
    }
    if (typeof t.lastStepContextTokens === "number" && t.lastStepContextTokens > 0) {
      lastStepContextTokens = t.lastStepContextTokens;
    }
    if (typeof t.lastStepCacheHitPct === "number") {
      lastStepCacheHitPct = t.lastStepCacheHitPct;
    }
  }

  return {
    inputTokens,
    outputTokens,
    costUsd,
    hasTokens,
    lastStepContextTokens,
    lastStepCacheHitPct,
    nativeContextWindow,
    lastModel,
  };
}

function buildOpenCodeSessionMetrics(params: {
  inputTokens: number | null;
  outputTokens: number | null;
  cachePct: number | null;
  costUsd: number | null;
}): TurnMetricRow[] {
  const rows: TurnMetricRow[] = [];
  if (
    typeof params.inputTokens === "number" &&
    typeof params.outputTokens === "number" &&
    (params.inputTokens > 0 || params.outputTokens > 0)
  ) {
    rows.push({
      label: "Tokens",
      value: formatTokenPair(params.inputTokens, params.outputTokens),
    });
  }
  if (typeof params.cachePct === "number" && Number.isFinite(params.cachePct)) {
    const pct = Math.max(0, Math.min(100, Math.round(params.cachePct)));
    const tone = cacheHitTone(pct);
    rows.push({
      label: "Cache (last reply)",
      value: `${pct}%`,
      ...(tone ? { tone } : {}),
    });
  }
  const formattedCost = formatMetricCost(params.costUsd);
  if (formattedCost) {
    rows.push({ label: "Cost", value: formattedCost });
  }
  return rows;
}

export {
  computeStagedCutUsedTokens,
  estimateBaseOverheadTokens,
  estimateTextTokens,
  estimateTimelineConversationTokens,
};

export async function collectAgentContextWindowData(params: {
  agentId: string;
  provider: string;
  selectedProvider?: string | null;
  model: string | null | undefined;
  title: string | null | undefined;
  cwd: string;
  selectedAccountId?: string | null;
  lastUsage: AgentLastUsageLike | null | undefined;
  liveSessionMetrics: readonly unknown[] | null | undefined;
  segments: readonly MetricsSegmentInput[];
  entries: readonly ContextTimelineEntry[];
  timelineTurns: readonly TimelineTurnTarget[];
}): Promise<ContextWindowData> {
  const {
    agentId,
    provider,
    selectedProvider = null,
    model,
    title,
    cwd,
    selectedAccountId = null,
    lastUsage,
    liveSessionMetrics,
    segments,
    entries,
    timelineTurns,
  } = params;

  const trimmedSelectedProvider = selectedProvider?.trim() || "";
  const effectiveUsageProvider = trimmedSelectedProvider || provider;
  const isStagedSwitch = Boolean(trimmedSelectedProvider && trimmedSelectedProvider !== provider);
  const supported = isSupportedProvider(provider);
  const usageSupported =
    isSupportedProvider(effectiveUsageProvider) ||
    SUBSCRIPTION_USAGE_PROVIDERS.has(effectiveUsageProvider) ||
    isGeminiWebModelForHarness(effectiveUsageProvider, model);
  const usagePromise = usageSupported
    ? fetchProviderUsageState(agentId, effectiveUsageProvider, selectedAccountId, model, {
        forceHostFallback: isStagedSwitch,
      })
    : Promise.resolve({ hasNativeAgentUsage: false, fallbackUsageReports: [] });

  if (!supported) {
    const usageState = await usagePromise;
    return {
      supported: false,
      provider: effectiveUsageProvider,
      maxTokens: numOrNull(lastUsage?.contextWindowMaxTokens),
      usedTokens: numOrNull(lastUsage?.contextWindowUsedTokens),
      totalCostUsd: numOrNull(lastUsage?.totalCostUsd),
      sessionMetrics: normalizeSessionMetricsToOpenCode(liveSessionMetrics ?? undefined),
      anchorActive: false,
      ...usageState,
    };
  }

  const activeSegmentIndex = Math.max(0, segments.length - 1);
  const activeSegment = segments[activeSegmentIndex];
  const splitPromise =
    activeSegment && isSupportedProvider(activeSegment.provider) && activeSegment.rawSessionId
      ? readNativeSegmentSplitTurns({
          agentId,
          provider: activeSegment.provider,
          rawSessionId: activeSegment.rawSessionId,
          nativeHandle: activeSegment.nativeHandle,
          cwd,
        })
      : Promise.resolve<SplitNativeSegmentTurns>({ merged: [], live: [], backup: [] });

  const [usageState, split] = await Promise.all([usagePromise, splitPromise]);

  const mergedSummary = sumTurnsUsage(split.merged);
  const liveSummary = sumTurnsUsage(split.live);
  const resolvedModel = model || mergedSummary.lastModel;

  const liveMax = numOrNull(lastUsage?.contextWindowMaxTokens);
  const maxTokens = resolveModelContextWindow({
    provider,
    model: resolvedModel,
    nativeLimit: mergedSummary.nativeContextWindow,
    liveMaxTokens: liveMax && liveMax > 0 ? liveMax : null,
  });

  const liveUsedRaw = numOrNull(lastUsage?.contextWindowUsedTokens);
  const liveInRaw = numOrNull(lastUsage?.inputTokens);
  const liveCachedRaw = numOrNull(lastUsage?.cachedInputTokens);
  const liveOutRaw = numOrNull(lastUsage?.outputTokens);
  const liveFallbackUsed =
    liveInRaw !== null || liveOutRaw !== null
      ? (liveInRaw ?? 0) + (liveCachedRaw ?? 0) + (liveOutRaw ?? 0)
      : null;

  const fullUsedTokens =
    liveUsedRaw !== null && liveUsedRaw > 0
      ? Math.round(liveUsedRaw)
      : mergedSummary.lastStepContextTokens !== null && mergedSummary.lastStepContextTokens > 0
        ? Math.round(mergedSummary.lastStepContextTokens)
        : liveFallbackUsed !== null && liveFallbackUsed > 0
          ? Math.round(liveFallbackUsed)
          : null;

  const liveCostRaw = numOrNull(lastUsage?.totalCostUsd);
  const baseTotalCost =
    liveCostRaw !== null && liveCostRaw > 0
      ? liveCostRaw
      : mergedSummary.costUsd > 0
        ? mergedSummary.costUsd
        : null;

  const buildBaselineSessionMetrics = (): TurnMetricRow[] => {
    const normalizedLive = normalizeSessionMetricsToOpenCode(liveSessionMetrics ?? undefined);
    const hasLiveTokens = normalizedLive.some((r) => r.label === "Tokens");
    const hasLiveCache = normalizedLive.some((r) => r.label === "Cache (last reply)");
    const hasLiveCost = normalizedLive.some((r) => r.label === "Cost");

    const rows = [...normalizedLive];
    if (!hasLiveTokens) {
      if (mergedSummary.hasTokens && (mergedSummary.inputTokens > 0 || mergedSummary.outputTokens > 0)) {
        rows.push({
          label: "Tokens",
          value: formatTokenPair(mergedSummary.inputTokens, mergedSummary.outputTokens),
        });
      } else if (
        (liveInRaw !== null && liveInRaw > 0) ||
        (liveOutRaw !== null && liveOutRaw > 0)
      ) {
        rows.push({
          label: "Tokens",
          value: formatTokenPair(liveInRaw ?? 0, liveOutRaw ?? 0),
        });
      }
    }
    if (!hasLiveCache) {
      const liveCachePct =
        liveInRaw !== null && liveCachedRaw !== null
          ? computeCacheHitPercent({ input: liveInRaw, cacheRead: liveCachedRaw, cacheWrite: 0 })
          : null;
      const pct = mergedSummary.lastStepCacheHitPct ?? liveCachePct;
      if (pct !== null) {
        const tone = cacheHitTone(pct);
        rows.push({
          label: "Cache (last reply)",
          value: `${pct}%`,
          ...(tone ? { tone } : {}),
        });
      }
    }
    if (!hasLiveCost && baseTotalCost !== null && baseTotalCost > 0) {
      const formatted = formatMetricCost(baseTotalCost);
      if (formatted) rows.push({ label: "Cost", value: formatted });
    }
    return normalizeSessionMetricsToOpenCode(rows);
  };

  const ctxRecord = getStoredContextRecord(agentId);
  const selectedAnchor = ctxRecord?.selectedAnchor ?? null;
  const appliedAnchorKey = ctxRecord?.appliedAnchorKey ?? null;
  const needsSync = computeNeedsSync(ctxRecord);
  const anchorActive = selectedAnchor !== null;
  const originalFirstTurn = split.backup[0] ?? split.merged[0];
  const previousAppliedPromptChars =
    split.backup.length === 0 && appliedAnchorKey && ctxRecord?.baseContextPrompt
      ? ctxRecord.baseContextPrompt.length
      : 0;
  const baseOverheadTokens = estimateBaseOverheadTokens({
    originalFirstTurn,
    entries,
    fullUsedTokens,
    maxTokens,
    previousAppliedPromptChars,
  });

  const isBrandNewFreshAgent = timelineTurns.length === 0 && fullUsedTokens === null && maxTokens !== null;

  let usedTokens: number | null = isBrandNewFreshAgent ? 0 : fullUsedTokens;
  let totalCostUsd: number | null = baseTotalCost;
  let sessionMetrics: TurnMetricRow[] = buildBaselineSessionMetrics();
  if (isBrandNewFreshAgent && sessionMetrics.length === 0) {
    sessionMetrics = [
      { label: "Tokens", value: formatTokenPair(0, 0) },
      { label: "Cache (last reply)", value: "0%" },
    ];
  }

  if (selectedAnchor && needsSync) {
    // User selected or moved Context Start (not yet applied to the live provider session).
    let startIndex = 0;
    try {
      startIndex = resolveAnchorStartIndex(entries, selectedAnchor);
    } catch {
      startIndex = 0;
    }
    const firstUserIndex = entries.findIndex((e) => !e.rejected && e.item.type === "user_message");
    const isUntouchedFirstMessagePin =
      !appliedAnchorKey && firstUserIndex >= 0 && startIndex <= firstUserIndex;

    if (!isUntouchedFirstMessagePin && entries.length > 0) {
      const { prompt } = buildContextPromptFromEntries({
        entries,
        anchor: selectedAnchor,
        agent: { title, cwd },
      });
      const slicedPromptTokens = Math.max(1, estimateTextTokens(prompt));
      const adjustedUsed = computeStagedCutUsedTokens({
        baseOverheadTokens,
        slicedPromptTokens,
        fullUsedTokens,
        appliedAnchorKey,
        entries,
        startIndex,
        firstUserIndex,
      });

      // Compute token totals for turns at/after the selected anchor.
      const anchorEntry = entries[startIndex];
      const anchorSeq = anchorEntry?.seqStart ?? anchorEntry?.seqEnd ?? selectedAnchor.seq;
      const activeSegTargets = timelineTurns.filter((t) => t.segmentIndex === activeSegmentIndex);
      const pairedNative = pairSegmentTurns(activeSegTargets, split.merged);

      let keptIn = 0;
      let keptOut = 0;
      let keptCost = 0;
      let keptTurnCount = 0;
      for (const tl of activeSegTargets) {
        const tlSeq = tl.boundarySeqStart ?? tl.boundarySeq;
        const afterAnchor =
          typeof anchorSeq === "number" && typeof tlSeq === "number"
            ? tlSeq >= anchorSeq
            : false;
        if (!afterAnchor) continue;
        // If pinned on an assistant reply, only count turns strictly after that assistant reply.
        if (
          selectedAnchor.kind === "assistant" &&
          typeof anchorSeq === "number" &&
          typeof tl.boundarySeq === "number" &&
          tl.boundarySeq <= anchorSeq
        ) {
          continue;
        }
        const nat = pairedNative.get(tl.turnNumber);
        if (!nat) continue;
        if (typeof nat.data.inputTokens === "number" && typeof nat.data.outputTokens === "number") {
          keptIn += nat.data.inputTokens;
          keptOut += nat.data.outputTokens;
          keptTurnCount += 1;
        }
        if (typeof nat.data.costUsd === "number" && nat.data.costUsd > 0) {
          keptCost += nat.data.costUsd;
        }
      }

      usedTokens = Math.max(1, Math.round(adjustedUsed));
      totalCostUsd = keptCost > 0 ? keptCost : null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: keptTurnCount > 0 && (keptIn > 0 || keptOut > 0) ? keptIn : slicedPromptTokens,
        outputTokens: keptTurnCount > 0 && (keptIn > 0 || keptOut > 0) ? keptOut : 0,
        cachePct: 0,
        costUsd: totalCostUsd,
      });
    }
  } else if (selectedAnchor && !needsSync && ctxRecord?.baseContextPrompt) {
    // Context Start was applied via session reset + `<forkly-active-context>`.
    if (split.live.length > 0 && (liveSummary.hasTokens || liveSummary.lastStepContextTokens !== null)) {
      usedTokens =
        liveUsedRaw !== null && liveUsedRaw > 0
          ? Math.round(liveUsedRaw)
          : liveSummary.lastStepContextTokens !== null
            ? Math.round(liveSummary.lastStepContextTokens)
            : fullUsedTokens;
      totalCostUsd = liveSummary.costUsd > 0 ? liveSummary.costUsd : null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: liveSummary.hasTokens ? liveSummary.inputTokens : null,
        outputTokens: liveSummary.hasTokens ? liveSummary.outputTokens : null,
        cachePct: liveSummary.lastStepCacheHitPct,
        costUsd: totalCostUsd,
      });
    } else {
      const basePromptTokens = Math.max(1, estimateTextTokens(ctxRecord.baseContextPrompt));
      usedTokens = baseOverheadTokens + basePromptTokens;
      totalCostUsd = null;
      sessionMetrics = buildOpenCodeSessionMetrics({
        inputTokens: basePromptTokens,
        outputTokens: 0,
        cachePct: 0,
        costUsd: null,
      });
    }
  } else if (!selectedAnchor && needsSync && appliedAnchorKey) {
    // User cleared an applied Context Start pin to restore full context on next send.
    const { prompt } = buildContextPromptFromEntries({
      entries,
      anchor: null,
      agent: { title, cwd },
    });
    const fullPromptTokens = Math.max(1, estimateTextTokens(prompt));
    usedTokens = baseOverheadTokens + fullPromptTokens;
    totalCostUsd = mergedSummary.costUsd > 0 ? mergedSummary.costUsd : null;
    sessionMetrics = buildOpenCodeSessionMetrics({
      inputTokens: mergedSummary.hasTokens ? mergedSummary.inputTokens : fullPromptTokens,
      outputTokens: mergedSummary.hasTokens ? mergedSummary.outputTokens : 0,
      cachePct: 0,
      costUsd: totalCostUsd,
    });
  }

  return {
    supported: true,
    provider: effectiveUsageProvider,
    maxTokens,
    usedTokens,
    totalCostUsd,
    sessionMetrics,
    anchorActive,
    ...usageState,
  };
}
