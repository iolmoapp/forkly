export type TurnMetricTone = "default" | "ok" | "warning" | "danger";

export interface TurnMetricRow {
  label: string;
  value: string;
  tone?: TurnMetricTone;
}

export interface MeasuredTurnData {
  model?: string | null;
  effort?: string | null;
  elapsedMs?: number | null;
  modelMs?: number | null;
  toolMs?: number | null;
  ttftMs?: number | null;
  /** Number of steps contributing to ttftMs (1 -> "TTFT", >1 -> "Average TTFT"). */
  ttftCount?: number | null;
  steps?: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  costUsd?: number | null;
}

const MAX_PLAUSIBLE_TOKENS_PER_SECOND = 5000;
const MIN_SPEED_DURATION_MS = 100;
const CACHE_HIT_OK_PERCENT = 50;
const IGNORED_EFFORTS = new Set(["", "off", "none", "default"]);

export function formatMetricDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms > 0 && ms < 50) return "<0.1s";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function formatMetricTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  const count = Math.round(tokens);
  if (count < 1000) return String(count);
  const tenthsOfThousands = Math.round(count / 100);
  if (tenthsOfThousands < 10000) {
    return `${(tenthsOfThousands / 10).toFixed(1)}K`;
  }
  return `${(Math.round(count / 100000) / 10).toFixed(1)}M`;
}

export function formatTokenPair(input: number, output: number): string {
  return `${formatMetricTokens(input)} ↑ · ${formatMetricTokens(output)} ↓`;
}

export function formatMetricRate(tokensPerSecond: number): string | null {
  if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0 || tokensPerSecond > MAX_PLAUSIBLE_TOKENS_PER_SECOND) {
    return null;
  }
  const rounded = Math.round(tokensPerSecond);
  return rounded > 0 ? `~${rounded} tok/s` : null;
}

export function formatMetricCost(usd: number | null | undefined): string | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return null;
  if (usd < 0.0005) return "<$0.001";
  return usd < 0.9995 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`;
}

export function computeCacheHitPercent(tokens: {
  input: number;
  cacheRead: number;
  cacheWrite: number;
}): number | null {
  const { input, cacheRead, cacheWrite } = tokens;
  if (
    !Number.isFinite(input) ||
    !Number.isFinite(cacheRead) ||
    !Number.isFinite(cacheWrite) ||
    input < 0 ||
    cacheRead < 0 ||
    cacheWrite < 0
  ) {
    return null;
  }
  const prompt = input + cacheRead + cacheWrite;
  return prompt > 0 ? Math.round((cacheRead / prompt) * 100) : null;
}

export function cacheHitTone(percent: number): TurnMetricTone | undefined {
  return percent >= CACHE_HIT_OK_PERCENT ? "ok" : undefined;
}

export function mergeTimeIntervals(intervals: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const ordered = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end >= start)
    .sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ordered) {
    const current = merged[merged.length - 1];
    if (current && start <= current[1]) {
      current[1] = Math.max(current[1], end);
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

export function totalIntervalsMs(intervals: ReadonlyArray<readonly [number, number]>): number {
  return mergeTimeIntervals(intervals).reduce((sum, [start, end]) => sum + (end - start), 0);
}

export function normalizeEffortTag(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (IGNORED_EFFORTS.has(normalized)) return null;
  return normalized;
}

/**
 * Formats model names to match Pi's concise convention: `<model-id> (<effort>)`
 * without provider/vendor slash prefixes or redundant `(default)`/`(off)` tags.
 */
export function formatPiModelLabel(
  rawModel: string | null | undefined,
  rawEffort?: string | null,
): string | null {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed) return null;

  let base = trimmed;
  let embeddedEffort: string | null = null;
  const parenMatch = /^(.*?)\s*\(([^()]+)\)\s*$/.exec(base);
  if (parenMatch?.[1] && parenMatch[2]) {
    const candidate = parenMatch[2].trim();
    // Preserve non-effort annotations like "(ctx: 128k)" while normalizing effort levels.
    if (!candidate.includes(":") && candidate.length <= 24) {
      base = parenMatch[1].trim();
      embeddedEffort = candidate;
    }
  }

  // Strip provider prefix like "opencode/deepseek-v4.1-flash-free" when the base is a path-style ID.
  if (!/\s/.test(base) && base.includes("/")) {
    const lastSeg = base
      .split("/")
      .filter((part) => part.length > 0)
      .pop();
    if (lastSeg) base = lastSeg;
  }

  const effort = normalizeEffortTag(rawEffort) ?? normalizeEffortTag(embeddedEffort);
  if (effort) {
    const suffix = `-${effort}`;
    if (base.toLowerCase().endsWith(suffix) && base.length > suffix.length + 2) {
      base = base.slice(0, -suffix.length);
    }
    return `${base} (${effort})`;
  }
  return base;
}

export function buildPiTurnMetrics(data: MeasuredTurnData): TurnMetricRow[] {
  const rows: TurnMetricRow[] = [];
  const model = formatPiModelLabel(data.model, data.effort);
  if (model) {
    rows.push({ label: "Model", value: model });
  }

  const hasTokens =
    typeof data.inputTokens === "number" &&
    typeof data.outputTokens === "number" &&
    Number.isFinite(data.inputTokens) &&
    Number.isFinite(data.outputTokens) &&
    data.inputTokens >= 0 &&
    data.outputTokens >= 0;

  if (
    hasTokens &&
    data.outputTokens! > 0 &&
    typeof data.modelMs === "number" &&
    Number.isFinite(data.modelMs) &&
    data.modelMs >= MIN_SPEED_DURATION_MS
  ) {
    const speed = formatMetricRate(data.outputTokens! / (data.modelMs / 1000));
    if (speed) rows.push({ label: "Speed", value: speed });
  }

  const elapsed = formatMetricDuration(data.elapsedMs);
  if (elapsed) rows.push({ label: "Elapsed", value: elapsed });

  const modelTime = formatMetricDuration(data.modelMs);
  if (modelTime) rows.push({ label: "Model time", value: modelTime });

  if (typeof data.toolMs === "number" && Number.isFinite(data.toolMs) && data.toolMs > 0) {
    const toolTime = formatMetricDuration(data.toolMs);
    if (toolTime) rows.push({ label: "Tool time", value: toolTime });
  }

  const steps =
    typeof data.steps === "number" && Number.isFinite(data.steps) && data.steps > 0
      ? Math.round(data.steps)
      : null;

  const ttft = formatMetricDuration(data.ttftMs);
  if (ttft) {
    const ttftCount =
      typeof data.ttftCount === "number" && Number.isFinite(data.ttftCount) && data.ttftCount > 0
        ? Math.round(data.ttftCount)
        : steps ?? 1;
    rows.push({
      label: ttftCount > 1 ? "Average TTFT" : "TTFT",
      value: ttft,
    });
  }

  if (steps !== null && steps > 1) {
    rows.push({ label: "Steps", value: String(steps) });
  }

  if (hasTokens && data.inputTokens! + data.outputTokens! > 0) {
    rows.push({
      label: "Tokens",
      value: formatTokenPair(data.inputTokens!, data.outputTokens!),
    });
    const cachePct = computeCacheHitPercent({
      input: data.inputTokens!,
      cacheRead: Math.max(0, data.cacheReadTokens ?? 0),
      cacheWrite: Math.max(0, data.cacheWriteTokens ?? 0),
    });
    if (cachePct !== null) {
      const tone = cacheHitTone(cachePct);
      rows.push({
        label: "Cache",
        value: `${cachePct}%`,
        ...(tone ? { tone } : {}),
      });
    }
  }

  const cost = formatMetricCost(data.costUsd);
  if (cost) {
    rows.push({ label: "Cost", value: cost });
  }

  return rows;
}

function parseDurationLabelMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (s === "<0.1s") return 40;
  const hm = /^(\d+)h(?:\s+(\d+)m)?$/.exec(s);
  if (hm) return (Number(hm[1]) * 3600 + Number(hm[2] ?? 0) * 60) * 1000;
  const ms = /^(\d+)m(?:\s+(\d+(?:\.\d+)?)s)?$/.exec(s);
  if (ms) return (Number(ms[1]) * 60 + Number(ms[2] ?? 0)) * 1000;
  const sec = /^(\d+(?:\.\d+)?)s$/.exec(s);
  if (sec) return Number(sec[1]) * 1000;
  return null;
}

function parseFormattedTokenCount(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([KM])?$/i.exec(raw.trim());
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return null;
  const unit = m[2]?.toUpperCase();
  if (unit === "M") return num * 1_000_000;
  if (unit === "K") return num * 1_000;
  return num;
}

function parseOutputTokensFromPair(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /·\s*([0-9.]+[KM]?)\s*↓/i.exec(raw);
  return m?.[1] ? parseFormattedTokenCount(m[1]) : null;
}

function parseCachePercent(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^(\d+)\s*%$/.exec(raw.trim());
  return m ? Number(m[1]) : null;
}

const PI_ROW_ORDER = [
  "model",
  "speed",
  "elapsed",
  "model time",
  "tool time",
  "ttft",
  "average ttft",
  "steps",
  "tokens",
  "cache",
  "cost",
] as const;

function rowSortKey(label: string): number {
  const idx = (PI_ROW_ORDER as readonly string[]).indexOf(label.toLowerCase());
  return idx === -1 ? PI_ROW_ORDER.length : idx;
}

function sanitizeMetricList(raw: readonly unknown[] | undefined): TurnMetricRow[] {
  if (!Array.isArray(raw)) return [];
  const out: TurnMetricRow[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { label?: unknown; value?: unknown; tone?: unknown };
    if (typeof rec.label !== "string" || !rec.label || typeof rec.value !== "string") continue;
    const tone =
      rec.tone === "default" || rec.tone === "ok" || rec.tone === "warning" || rec.tone === "danger"
        ? rec.tone
        : undefined;
    out.push({ label: rec.label, value: rec.value, ...(tone ? { tone } : {}) });
  }
  return out;
}

/**
 * Normalizes any Paseo provider's turn metrics array into Pi's exact labels, formatting, and ordering:
 * - Cleans Model label (strips provider slash prefix and redundant `(default)`/`(off)`)
 * - Maps OpenCode's `Whole turn` / `Response` rows to Pi's single `Speed` row
 * - Synthesizes `Speed` from `Tokens` + `Model time` when missing (e.g. Claude)
 * - Ensures `Cache >= 50%` carries `tone: "ok"`
 */
export function normalizeTurnMetricsToPi(rawMetrics: readonly unknown[] | undefined): TurnMetricRow[] {
  const input = sanitizeMetricList(rawMetrics);
  if (input.length === 0) return [];

  const byKey = new Map<string, TurnMetricRow>();
  let wholeTurnSpeed: string | null = null;
  let responseSpeed: string | null = null;

  for (const row of input) {
    const key = row.label.trim().toLowerCase();
    if (key === "whole turn") {
      wholeTurnSpeed = row.value;
      continue;
    }
    if (key === "response") {
      responseSpeed = row.value;
      continue;
    }
    if (key === "model") {
      const cleaned = formatPiModelLabel(row.value) ?? row.value;
      byKey.set("model", { label: "Model", value: cleaned });
      continue;
    }
    if (key === "cache") {
      const pct = parseCachePercent(row.value);
      const tone = row.tone ?? (pct !== null ? cacheHitTone(pct) : undefined);
      byKey.set("cache", { label: "Cache", value: row.value, ...(tone ? { tone } : {}) });
      continue;
    }
    byKey.set(key, row);
  }

  if (!byKey.has("speed")) {
    const mapped = wholeTurnSpeed ?? responseSpeed;
    if (mapped) {
      byKey.set("speed", { label: "Speed", value: mapped });
    } else {
      const outTok = parseOutputTokensFromPair(byKey.get("tokens")?.value);
      const modelMs = parseDurationLabelMs(byKey.get("model time")?.value);
      if (outTok !== null && outTok > 0 && modelMs !== null && modelMs >= MIN_SPEED_DURATION_MS) {
        const rate = formatMetricRate(outTok / (modelMs / 1000));
        if (rate) byKey.set("speed", { label: "Speed", value: rate });
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => rowSortKey(a.label) - rowSortKey(b.label));
}

function extractEffortFromModelValue(modelVal: string | undefined): string | null {
  if (!modelVal) return null;
  const m = /\(([^()]+)\)\s*$/.exec(modelVal.trim());
  return normalizeEffortTag(m?.[1]);
}

/**
 * Merges Paseo's live `props.metrics` with server-extracted native Pi metrics so:
 * - Sparse live metrics (e.g. Antigravity's Model-only or Codex's empty list) get full Pi stats
 * - Live-only measurements Paseo captured (e.g. Claude/Pi live TTFT or Cost) are preserved
 * - Every supported harness renders in Pi's exact row order and style
 */
export function mergePiTurnMetrics(
  liveRaw: readonly unknown[] | undefined,
  serverRaw: readonly TurnMetricRow[] | undefined,
): TurnMetricRow[] {
  const live = normalizeTurnMetricsToPi(liveRaw);
  const server = normalizeTurnMetricsToPi(serverRaw);
  if (server.length === 0) return live;
  if (live.length === 0) return server;

  const liveMap = new Map<string, TurnMetricRow>();
  for (const row of live) liveMap.set(row.label.toLowerCase(), row);
  const serverMap = new Map<string, TurnMetricRow>();
  for (const row of server) serverMap.set(row.label.toLowerCase(), row);

  const liveHasRichStats =
    liveMap.has("tokens") || liveMap.has("elapsed") || liveMap.has("model time");
  const merged = new Map<string, TurnMetricRow>();

  // Model: keep live base model if live has rich stats, upgrading with server's effort tag if live lacks one.
  const liveModel = liveMap.get("model");
  const serverModel = serverMap.get("model");
  if (liveModel && serverModel) {
    const liveEffort = extractEffortFromModelValue(liveModel.value);
    const serverEffort = extractEffortFromModelValue(serverModel.value);
    if (!liveHasRichStats) {
      merged.set("model", serverEffort ? serverModel : { label: "Model", value: formatPiModelLabel(liveModel.value, serverEffort) ?? serverModel.value });
    } else if (!liveEffort && serverEffort) {
      const upgraded = formatPiModelLabel(liveModel.value, serverEffort);
      merged.set("model", { label: "Model", value: upgraded ?? liveModel.value });
    } else {
      merged.set("model", liveModel);
    }
  } else if (liveModel || serverModel) {
    merged.set("model", (liveHasRichStats ? liveModel ?? serverModel : serverModel ?? liveModel)!);
  }

  // Prefer live rows when live already captured full stats (preserving live TTFT/Cost), filling missing rows from server.
  const allKeys = new Set<string>([...liveMap.keys(), ...serverMap.keys()]);
  allKeys.delete("model");

  const liveHasTtft = liveMap.has("ttft") || liveMap.has("average ttft");
  const serverHasTtft = serverMap.has("ttft") || serverMap.has("average ttft");

  for (const key of allKeys) {
    if (key === "ttft" || key === "average ttft") continue;
    const liveRow = liveMap.get(key);
    const serverRow = serverMap.get(key);
    if (liveHasRichStats) {
      merged.set(key, liveRow ?? serverRow!);
    } else {
      merged.set(key, serverRow ?? liveRow!);
    }
  }

  // Handle TTFT / Average TTFT as one slot so both never appear simultaneously.
  if (liveHasTtft && (!serverHasTtft || liveHasRichStats)) {
    const row = liveMap.get("average ttft") ?? liveMap.get("ttft")!;
    merged.set(row.label.toLowerCase(), row);
  } else if (serverHasTtft) {
    const row = serverMap.get("average ttft") ?? serverMap.get("ttft")!;
    merged.set(row.label.toLowerCase(), row);
  }

  return Array.from(merged.values()).sort((a, b) => rowSortKey(a.label) - rowSortKey(b.label));
}

const OPENCODE_SESSION_ROW_ORDER = ["tokens", "cache (last reply)", "cost"] as const;

function sessionRowSortKey(label: string): number {
  const idx = (OPENCODE_SESSION_ROW_ORDER as readonly string[]).indexOf(label.toLowerCase());
  return idx === -1 ? OPENCODE_SESSION_ROW_ORDER.length : idx;
}

/**
 * Normalizes any provider's sessionMetrics array into OpenCode's consistent Context Window rows:
 * `Tokens` (`<in> ↑ · <out> ↓`), `Cache (last reply)` (`<pct>%`, green when >= 50%), and optional `Cost`.
 * Strips provider-specific extras (such as Pi's `Tool calls`) and standardizes Claude's `Cache (last turn)`.
 */
export function normalizeSessionMetricsToOpenCode(
  rawMetrics: readonly unknown[] | undefined,
): TurnMetricRow[] {
  const input = sanitizeMetricList(rawMetrics);
  if (input.length === 0) return [];

  const byKey = new Map<string, TurnMetricRow>();
  for (const row of input) {
    const key = row.label.trim().toLowerCase();
    if (key === "tokens") {
      byKey.set("tokens", { label: "Tokens", value: row.value });
      continue;
    }
    if (key === "cache (last reply)" || key === "cache (last turn)" || key === "cache") {
      const pct = parseCachePercent(row.value);
      const tone = row.tone ?? (pct !== null ? cacheHitTone(pct) : undefined);
      byKey.set("cache (last reply)", {
        label: "Cache (last reply)",
        value: row.value,
        ...(tone ? { tone } : {}),
      });
      continue;
    }
    if (key === "cost") {
      if (row.value && row.value !== "$0.00" && row.value !== "$0.000" && row.value !== "$0") {
        byKey.set("cost", { label: "Cost", value: row.value });
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => sessionRowSortKey(a.label) - sessionRowSortKey(b.label));
}

/** Zero-pads single-digit 24-hour clock hours ("0:29" -> "00:29") while leaving 12-hour AM/PM untouched. */
export function padZeroHourInTimeString(value: string): string {
  if (/[AaPp]\.?[Mm]\.?/.test(value)) return value;
  return value.replace(/(^|[\s,·])(\d):(\d{2})(?=$|[\s,·])/g, "$10$2:$3");
}

/** Formats a Date, epoch ms/s, or ISO string in local time as `"DD/MM/YYYY HH:MM"` (e.g. `"18/12/2026 00:08"`). */
export function formatDateTimeDdMmYyyyHhMm(
  input: Date | number | string | null | undefined,
): string | null {
  let date: Date | null = null;
  if (input instanceof Date) {
    date = input;
  } else if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    date = new Date(input > 1e12 ? input : input * 1000);
  } else if (typeof input === "string" && input.trim()) {
    const parsed = Date.parse(input);
    if (Number.isFinite(parsed)) date = new Date(parsed);
  }
  if (!date || !Number.isFinite(date.getTime())) return null;
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = String(date.getFullYear()).padStart(4, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}
