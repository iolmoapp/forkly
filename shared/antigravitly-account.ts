export const AGY_ACCOUNT_META_KEY = "antigravitly.agyAccountId";
export const AGY_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.agyAccountSelectedAt";
export const WEB_ACCOUNT_META_KEY = "antigravitly.webAccountId";
export const WEB_ACCOUNT_SELECTED_AT_META_KEY = "antigravitly.webAccountSelectedAt";
export const RUNNING_AGY_ACCOUNT_META_KEY = "antigravitly.runningAgyAccountId";
export const RUNNING_WEB_ACCOUNT_META_KEY = "antigravitly.runningWebAccountId";
export const LAST_TURN_ACCOUNT_META_KEY = "antigravitly.lastTurnAccountId";
export const LAST_TURN_AGY_ACCOUNT_META_KEY = "antigravitly.lastTurnAgyAccountId";
export const LAST_TURN_WEB_ACCOUNT_META_KEY = "antigravitly.lastTurnWebAccountId";

const GEMINI_WEB_HARNESS_MODEL_RE =
  /^(?:gemini|antigravitly)[/:](.+)$|^gemini-(?:neon|helium|carbon|hydrogen|auto|pro|flash|thinking|ultra)(?:$|[-_:@])/i;

export function isGeminiWebModelForHarness(
  provider: string,
  model?: string | null,
): boolean {
  const prov = provider.trim().toLowerCase();
  if (prov === "antigravitly") return true;
  if (prov !== "pi" && prov !== "opencode" && prov !== "codex") return false;
  const raw = (model ?? "").trim();
  return raw.length > 0 && GEMINI_WEB_HARNESS_MODEL_RE.test(raw);
}

export interface ResolvedAgentAccountIds {
  /**
   * Active manual override account ID for quota display (`null` means follow the starred default).
   * Matches Antigravitly's composer selection rule identically so input bar and quota popover never disagree.
   */
  quotaAccountId: string | null;
  /** Account configured for the next turn (manual override if active, else `null` -> starred default). */
  configuredAccountId: string | null;
  /** Account that warmed the prompt cache on the latest completed turn (lastTurn -> running -> manual). */
  activeAccountId: string | null;
  /** Active manual Antigravity account override (`null` -> starred default). */
  agyAccountId: string | null;
  /** Active manual Gemini Web account override (`null` -> starred default). */
  webAccountId: string | null;
  /** Latest completed turn account ID for the effective provider. */
  lastTurnAccountId: string | null;
}

function readStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function readEpochMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function isGeminiWebCapableProvider(provider: string): boolean {
  return (
    provider === "antigravitly" ||
    provider === "pi" ||
    provider === "opencode" ||
    provider === "codex"
  );
}

/**
 * Extracts the Google account UUID from an isolated Antigravity session symlink target such as
 * `.../plugin-data/antigravitly/accounts/<uuid>/agy-home/.gemini/antigravity-cli`.
 */
export function extractAgyAccountIdFromSessionLink(targetPath: string): string | null {
  const match =
    /[/\\]accounts[/\\]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[/\\]agy-home(?:[/\\]|$)/i.exec(
      targetPath,
    );
  return match?.[1] ? match[1].toLowerCase() : null;
}

/**
 * Resolves Antigravitly per-session account bindings using the exact same timestamped rule as
 * Antigravitly's composer:
 * - Both new and old sessions follow the starred/default account (`quotaAccountId = null`).
 * - A manual selection (or scheduled-send pin) overrides the starred default ONLY when its
 *   `SelectedAt` epoch is `> 0` and `>= starredDefaultUpdatedAt`.
 * - `activeAccountId` / `lastTurnAccountId` still reflect the latest completed turn strictly for
 *   warm-cache invalidation.
 */
export function resolveAgentAccountIds(params: {
  agentProvider: string;
  effectiveProvider?: string | null;
  metadata: Readonly<Record<string, unknown>> | null | undefined;
  optionAccountId?: string | null;
  liveDetectedAgyAccountId?: string | null;
  defaultAccountUpdatedAt?: number | null;
  activeAgyAccountUpdatedAt?: number | null;
}): ResolvedAgentAccountIds {
  const meta = params.metadata ?? {};
  const agentProvider = params.agentProvider.trim();
  const effectiveProvider = params.effectiveProvider?.trim() || agentProvider;
  const sameAsAgentProvider = effectiveProvider === agentProvider;

  const agyStarredAt =
    typeof params.activeAgyAccountUpdatedAt === "number" &&
    Number.isFinite(params.activeAgyAccountUpdatedAt)
      ? params.activeAgyAccountUpdatedAt
      : 0;
  const webStarredAt =
    typeof params.defaultAccountUpdatedAt === "number" &&
    Number.isFinite(params.defaultAccountUpdatedAt)
      ? params.defaultAccountUpdatedAt
      : 0;

  const explicitAgy = readStr(meta[AGY_ACCOUNT_META_KEY]);
  const agySelectedAt = readEpochMs(meta[AGY_ACCOUNT_SELECTED_AT_META_KEY]);
  const manualAgy =
    explicitAgy && agySelectedAt > 0 && agySelectedAt >= agyStarredAt ? explicitAgy : null;

  const runningAgy =
    readStr(meta[RUNNING_AGY_ACCOUNT_META_KEY]) ?? readStr(params.liveDetectedAgyAccountId);
  const lastTurnAgy = readStr(meta[LAST_TURN_AGY_ACCOUNT_META_KEY]);

  const webSelectedAt = readEpochMs(meta[WEB_ACCOUNT_SELECTED_AT_META_KEY]);
  const explicitWeb =
    readStr(meta[WEB_ACCOUNT_META_KEY]) ??
    (sameAsAgentProvider && webSelectedAt > 0 ? readStr(params.optionAccountId) : null);
  const manualWeb =
    explicitWeb && webSelectedAt > 0 && webSelectedAt >= webStarredAt ? explicitWeb : null;

  const runningWeb = readStr(meta[RUNNING_WEB_ACCOUNT_META_KEY]);
  const lastTurnWeb = readStr(meta[LAST_TURN_WEB_ACCOUNT_META_KEY]);

  const rawLegacyLastTurn = readStr(meta[LAST_TURN_ACCOUNT_META_KEY]);

  const legacyAgyLastTurn =
    rawLegacyLastTurn !== null &&
    rawLegacyLastTurn !== lastTurnWeb &&
    !(runningWeb !== null && runningAgy === null && lastTurnAgy === null) &&
    (agentProvider === "antigravity" ||
      lastTurnAgy !== null ||
      runningAgy !== null ||
      explicitAgy !== null)
      ? rawLegacyLastTurn
      : null;

  const legacyWebLastTurn =
    rawLegacyLastTurn !== null &&
    rawLegacyLastTurn !== lastTurnAgy &&
    !(runningAgy !== null && runningWeb === null && lastTurnWeb === null) &&
    (isGeminiWebCapableProvider(agentProvider) ||
      lastTurnWeb !== null ||
      runningWeb !== null ||
      explicitWeb !== null)
      ? rawLegacyLastTurn
      : null;

  const effectiveLastTurnAgy = lastTurnAgy ?? legacyAgyLastTurn;
  const effectiveLastTurnWeb = lastTurnWeb ?? legacyWebLastTurn;

  if (effectiveProvider === "antigravity") {
    return {
      quotaAccountId: manualAgy,
      configuredAccountId: manualAgy,
      activeAccountId: effectiveLastTurnAgy ?? runningAgy ?? manualAgy,
      agyAccountId: manualAgy,
      webAccountId: manualWeb,
      lastTurnAccountId: effectiveLastTurnAgy,
    };
  }

  if (isGeminiWebCapableProvider(effectiveProvider)) {
    return {
      quotaAccountId: manualWeb,
      configuredAccountId: manualWeb,
      activeAccountId: effectiveLastTurnWeb ?? runningWeb ?? manualWeb,
      agyAccountId: manualAgy,
      webAccountId: manualWeb,
      lastTurnAccountId: effectiveLastTurnWeb,
    };
  }

  return {
    quotaAccountId: null,
    configuredAccountId: null,
    activeAccountId: rawLegacyLastTurn,
    agyAccountId: manualAgy,
    webAccountId: manualWeb,
    lastTurnAccountId: rawLegacyLastTurn,
  };
}

export interface HostUsageReportCandidate {
  id: string;
  sourceId: string;
  account?: {
    label?: string | null;
  } | null;
}

export function canonicalizeGoogleEmail(email: string): string {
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

/**
 * Pure single-account host report selector guaranteeing that Antigravity and Gemini Web
 * quota popovers NEVER silently display a different account's report when the target account
 * is missing from cached host reports.
 */
export function selectExactAccountHostReports<T extends HostUsageReportCandidate>(params: {
  hostReports: readonly T[];
  provider: string;
  model?: string | null;
  targetAccountId: string | null;
  expectedReportId: string | null;
  targetAccountEmail: string | null;
  hostAgyEmail: string | null;
}): T[] {
  const prov = params.provider.trim().toLowerCase();

  if (prov === "antigravity") {
    const hostAgy = params.hostReports.find((r) => r.sourceId.toLowerCase() === "antigravity");
    if (params.targetAccountId) {
      if (params.expectedReportId) {
        const isolated = params.hostReports.find((r) => r.id === params.expectedReportId);
        if (isolated) return [isolated];
      }
      const targetEmail = params.targetAccountEmail?.trim() || null;
      const hostEmail = params.hostAgyEmail?.trim() || null;
      const hostReportLabel = hostAgy?.account?.label?.trim() || null;
      const matchesHostEmail =
        Boolean(targetEmail && hostEmail) &&
        canonicalizeGoogleEmail(targetEmail!) === canonicalizeGoogleEmail(hostEmail!);
      const matchesHostReport =
        Boolean(targetEmail && hostReportLabel && hostReportLabel.includes("@")) &&
        canonicalizeGoogleEmail(targetEmail!) === canonicalizeGoogleEmail(hostReportLabel!);
      if (hostAgy && (matchesHostEmail || matchesHostReport)) {
        return [hostAgy];
      }
      return [];
    }
    return hostAgy ? [hostAgy] : [];
  }

  if (isGeminiWebModelForHarness(prov, params.model)) {
    const geminiReports = params.hostReports.filter(
      (r) => r.sourceId.toLowerCase() === "antigravitly-gemini-web",
    );
    if (params.targetAccountId) {
      if (params.expectedReportId) {
        const exact = geminiReports.find((r) => r.id === params.expectedReportId);
        if (exact) return [exact];
      }
      return [];
    }
    return geminiReports[0] ? [geminiReports[0]] : [];
  }

  return [];
}
