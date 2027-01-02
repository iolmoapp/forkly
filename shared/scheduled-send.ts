const AGY_ACCOUNT_META_KEY = "antigravitly.agyAccountId";
const AGY_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.agyAccountSelectedAt";
const WEB_ACCOUNT_META_KEY = "antigravitly.webAccountId";
const WEB_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.webAccountSelectedAt";

export interface SchedulePresetOption {
  id: string;
  label: string;
  targetMs: number;
  highlight?: boolean;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatLocalDateInput(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatLocalTimeInput(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatScheduledDateTimeLabel(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Parses local `YYYY-MM-DD` and `HH:MM` (or `HH:MM:SS`) strings into an epoch ms timestamp.
 * Returns `null` when either field is malformed or produces an out-of-range calendar date.
 */
export function parseLocalDateTimeInputs(dateStr: string, timeStr: string): number | null {
  const dMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(dateStr.trim());
  const tMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(timeStr.trim());
  if (!dMatch || !tMatch) return null;

  const year = Number(dMatch[1]);
  const month = Number(dMatch[2]);
  const day = Number(dMatch[3]);
  const hour = Number(tMatch[1]);
  const minute = Number(tMatch[2]);
  const second = tMatch[3] ? Number(tMatch[3]) : 0;

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const dt = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    dt.getFullYear() !== year ||
    dt.getMonth() !== month - 1 ||
    dt.getDate() !== day ||
    dt.getHours() !== hour ||
    dt.getMinutes() !== minute
  ) {
    return null;
  }
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function formatRelativeScheduleCountdown(scheduledForMs: number, nowMs: number): string {
  const diffMs = scheduledForMs - nowMs;
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "sending now";
  const totalSec = Math.ceil(diffMs / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) {
    return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `in ${hours}h ${minutes}m` : `in ${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 && minutes < 10 ? `in ${minutes}m ${seconds}s` : `in ${minutes}m`;
  }
  return `in ${seconds}s`;
}

export function buildSchedulePresets(
  nowMs: number,
  nextQuotaResetAt?: string | null,
): SchedulePresetOption[] {
  const presets: SchedulePresetOption[] = [];

  if (nextQuotaResetAt) {
    const resetMs = Date.parse(nextQuotaResetAt);
    if (Number.isFinite(resetMs) && resetMs > nowMs + 15_000) {
      const targetMs = resetMs + 60_000;
      presets.push({
        id: "quota-reset",
        label: `Quota reset +1m (${formatLocalTimeInput(targetMs)})`,
        targetMs,
        highlight: true,
      });
    }
  }

  presets.push(
    { id: "+1m", label: "+1m", targetMs: nowMs + 60_000 },
    { id: "+15m", label: "+15m", targetMs: nowMs + 15 * 60_000 },
    { id: "+30m", label: "+30m", targetMs: nowMs + 30 * 60_000 },
    { id: "+1h", label: "+1h", targetMs: nowMs + 60 * 60_000 },
    { id: "+2h", label: "+2h", targetMs: nowMs + 2 * 60 * 60_000 },
  );

  const tomorrow = new Date(nowMs);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(9, 0, 0, 0);
  presets.push({
    id: "tomorrow-9",
    label: "Tomorrow 09:00",
    targetMs: tomorrow.getTime(),
  });

  return presets;
}

/**
 * Matches the keyboard shortcut for opening Scheduled Send:
 * - When Paseo's `sendShortcut` is `"enter"` (default): `Cmd+Enter` or `Ctrl+Enter`.
 * - When Paseo's `sendShortcut` is `"mod-enter"`: `Cmd+Shift+Enter` or `Ctrl+Shift+Enter`.
 */
export function shouldTriggerScheduleShortcut(
  event: {
    key?: string;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
  },
  sendShortcut?: string | null,
): boolean {
  if (event.key !== "Enter") return false;
  if (event.altKey) return false;
  const hasMod = Boolean(event.metaKey || event.ctrlKey);
  if (!hasMod) return false;
  if (sendShortcut === "mod-enter") {
    return Boolean(event.shiftKey);
  }
  return !event.shiftKey;
}

/**
 * Converts Paseo Composer attachment items into daemon-ready `images` + `attachments` arrays
 * for persisted scheduled sends.
 */
export function serializeComposerAttachmentsForSchedule(rawAttachments: readonly unknown[]): {
  images: Array<{ data: string; mimeType: string }>;
  attachments: Array<Record<string, unknown>>;
} {
  const images: Array<{ data: string; mimeType: string }> = [];
  const attachments: Array<Record<string, unknown>> = [];

  for (const raw of rawAttachments) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;

    if (item.kind === "workspace_file" && typeof item.path === "string" && item.path.trim()) {
      const sel = item.selection as
        | { kind?: string; startLine?: number; endLine?: number }
        | undefined;
      const linesSuffix =
        sel?.kind === "line_range" &&
        typeof sel.startLine === "number" &&
        typeof sel.endLine === "number"
          ? `\nLines: ${sel.startLine}-${sel.endLine}`
          : "";
      attachments.push({
        type: "text",
        text: `Workspace file: ${item.path.trim()}${linesSuffix}`,
      });
      continue;
    }

    if (item.kind === "agent_attachment" || item.kind === "file") {
      const att = item.attachment;
      if (att && typeof att === "object" && !Array.isArray(att)) {
        attachments.push({ ...(att as Record<string, unknown>) });
      }
      continue;
    }

    if (item.kind === "image") {
      const data =
        typeof item.data === "string" && item.data.trim()
          ? item.data.trim()
          : typeof item.base64 === "string" && item.base64.trim()
            ? item.base64.trim()
            : null;
      const meta =
        item.metadata && typeof item.metadata === "object"
          ? (item.metadata as Record<string, unknown>)
          : null;
      const mimeType =
        (typeof item.mimeType === "string" && item.mimeType.trim()) ||
        (typeof meta?.mimeType === "string" && meta.mimeType.trim()) ||
        "image/png";
      if (data) {
        images.push({ data, mimeType });
      }
      continue;
    }

    if (typeof item.type === "string" && item.type.trim()) {
      attachments.push({ ...item });
    }
  }

  return { images, attachments };
}

/**
 * Produces the agent metadata patch that pins a scheduled send's frozen Antigravitly account
 * with a timestamp strictly newer than the latest starred-default change, guaranteeing that
 * starring a different account after scheduling NEVER overrides the scheduled send's account.
 */
export function buildScheduledAccountPinMetadata(params: {
  accountId: string | null;
  accountKind: "antigravity" | "gemini-web" | null;
  defaultAccountUpdatedAt: number;
  activeAgyAccountUpdatedAt: number;
  nowMs?: number;
}): Record<string, string | number> {
  const cleanId = params.accountId?.trim();
  if (!cleanId || !params.accountKind) return {};
  const now = typeof params.nowMs === "number" && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  if (params.accountKind === "antigravity") {
    const pinTs = Math.max(now, (params.activeAgyAccountUpdatedAt || 0) + 1);
    return {
      [AGY_ACCOUNT_META_KEY]: cleanId,
      [AGY_ACCOUNT_SELECTED_AT_META_KEY]: pinTs,
    };
  }
  const pinTs = Math.max(now, (params.defaultAccountUpdatedAt || 0) + 1);
  return {
    [WEB_ACCOUNT_META_KEY]: cleanId,
    [WEB_ACCOUNT_SELECTED_AT_META_KEY]: pinTs,
  };
}

export interface EditableScheduledSendConfigLike {
  provider: string;
  providerOptions: Record<string, unknown>;
  antigravitlyAccountId: string | null;
  antigravitlyAccountKind: "antigravity" | "gemini-web" | null;
  antigravitlyAccountLabel: string | null;
}

export interface EditableScheduledSendLike {
  text: string;
  images: readonly unknown[];
  attachments: readonly unknown[];
  config?: EditableScheduledSendConfigLike;
  scheduledForMs: number;
  status: "pending" | "running" | "sent" | "failed" | "cancelled";
  executedAtMs?: number | null;
  error?: string | null;
}

export interface ScheduledSendAccountPatch {
  id: string;
  kind: "antigravity" | "gemini-web";
  label: string;
}

/**
 * Validates and applies an in-place edit to a pending or failed scheduled send while preserving
 * its frozen execution settings and attachments (and updating the pinned Antigravitly account
 * only when explicitly requested by a manual edit).
 */
export function applyScheduledSendUpdate<T extends EditableScheduledSendLike>(
  record: T,
  patch: {
    text?: string;
    scheduledForMs?: number;
    account?: ScheduledSendAccountPatch;
    nowMs?: number;
  },
): T {
  if (record.status === "running") {
    throw new Error("Scheduled send is already sending and can no longer be edited.");
  }
  if (record.status === "sent") {
    throw new Error("Scheduled send was already sent.");
  }
  if (record.status === "cancelled") {
    throw new Error("Scheduled send was already cancelled.");
  }

  const nowMs =
    typeof patch.nowMs === "number" && Number.isFinite(patch.nowMs) ? patch.nowMs : Date.now();
  const nextText = patch.text !== undefined ? patch.text : record.text;
  if (!nextText.trim() && record.images.length === 0 && record.attachments.length === 0) {
    throw new Error("Add a message or attachment before saving.");
  }

  const nextScheduledForMs =
    patch.scheduledForMs !== undefined
      ? Math.round(patch.scheduledForMs)
      : record.scheduledForMs;

  const mustValidateFuture = patch.scheduledForMs !== undefined || record.status === "failed";
  if (
    !Number.isFinite(nextScheduledForMs) ||
    nextScheduledForMs <= 0 ||
    (mustValidateFuture && nextScheduledForMs < nowMs - 5_000)
  ) {
    throw new Error("Scheduled send time must be in the future.");
  }

  let nextConfig = record.config;
  if (patch.account && record.config) {
    const cleanId = patch.account.id.trim();
    const cleanLabel = patch.account.label.trim() || cleanId.slice(0, 8);
    const nextProviderOptions =
      record.config.provider.trim().toLowerCase() === "antigravitly"
        ? { ...record.config.providerOptions, accountId: cleanId }
        : { ...record.config.providerOptions };
    nextConfig = {
      ...record.config,
      providerOptions: nextProviderOptions,
      antigravitlyAccountId: cleanId,
      antigravitlyAccountKind: patch.account.kind,
      antigravitlyAccountLabel: cleanLabel,
    };
  }

  return {
    ...record,
    text: nextText,
    scheduledForMs: nextScheduledForMs,
    ...(nextConfig !== undefined ? { config: nextConfig } : {}),
    ...(record.status === "failed"
      ? {
          status: "pending",
          executedAtMs: null,
          error: null,
        }
      : {}),
  };
}
