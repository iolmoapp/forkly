export const AGY_ACCOUNT_META_KEY = "antigravitly.agyAccountId";
export const WEB_ACCOUNT_META_KEY = "antigravitly.webAccountId";
export const RUNNING_AGY_ACCOUNT_META_KEY = "antigravitly.runningAgyAccountId";
export const RUNNING_WEB_ACCOUNT_META_KEY = "antigravitly.runningWebAccountId";
export const LAST_TURN_ACCOUNT_META_KEY = "antigravitly.lastTurnAccountId";
export const LAST_TURN_AGY_ACCOUNT_META_KEY = "antigravitly.lastTurnAgyAccountId";
export const LAST_TURN_WEB_ACCOUNT_META_KEY = "antigravitly.lastTurnWebAccountId";

export interface ResolvedAgentAccountIds {
  /** Account whose quota should be displayed for this session (explicit -> running -> latest used). */
  quotaAccountId: string | null;
  /** Account configured for the next turn (explicit -> running -> latest used). */
  configuredAccountId: string | null;
  /** Account that warmed the prompt cache on the latest completed turn (lastTurn -> running -> explicit). */
  activeAccountId: string | null;
  /** Resolved effective Antigravity account ID (explicit -> running -> latest used). */
  agyAccountId: string | null;
  /** Resolved effective Gemini Web account ID (explicit/option -> running -> latest used). */
  webAccountId: string | null;
  /** Latest completed turn account ID for the effective provider. */
  lastTurnAccountId: string | null;
}

function readStr(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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
 * Resolves Antigravitly per-session account bindings from agent metadata so both the quota
 * counter and warm-cache awareness follow the explicit selection, currently running account, or
 * latest used account rather than flipping when the user changes the global starred default.
 */
export function resolveAgentAccountIds(params: {
  agentProvider: string;
  effectiveProvider?: string | null;
  metadata: Readonly<Record<string, unknown>> | null | undefined;
  optionAccountId?: string | null;
  liveDetectedAgyAccountId?: string | null;
}): ResolvedAgentAccountIds {
  const meta = params.metadata ?? {};
  const agentProvider = params.agentProvider.trim();
  const effectiveProvider = params.effectiveProvider?.trim() || agentProvider;
  const sameAsAgentProvider = effectiveProvider === agentProvider;

  const explicitAgy = readStr(meta[AGY_ACCOUNT_META_KEY]);
  const runningAgy =
    readStr(meta[RUNNING_AGY_ACCOUNT_META_KEY]) ?? readStr(params.liveDetectedAgyAccountId);
  const lastTurnAgy = readStr(meta[LAST_TURN_AGY_ACCOUNT_META_KEY]);

  const explicitWeb =
    readStr(meta[WEB_ACCOUNT_META_KEY]) ??
    (sameAsAgentProvider ? readStr(params.optionAccountId) : null);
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

  const agyAccountId = explicitAgy ?? runningAgy ?? effectiveLastTurnAgy;
  const webAccountId = explicitWeb ?? runningWeb ?? effectiveLastTurnWeb;

  if (effectiveProvider === "antigravity") {
    return {
      quotaAccountId: agyAccountId,
      configuredAccountId: agyAccountId,
      activeAccountId: effectiveLastTurnAgy ?? runningAgy ?? explicitAgy,
      agyAccountId,
      webAccountId,
      lastTurnAccountId: effectiveLastTurnAgy,
    };
  }

  if (isGeminiWebCapableProvider(effectiveProvider)) {
    return {
      quotaAccountId: webAccountId,
      configuredAccountId: webAccountId,
      activeAccountId: effectiveLastTurnWeb ?? runningWeb ?? explicitWeb,
      agyAccountId,
      webAccountId,
      lastTurnAccountId: effectiveLastTurnWeb,
    };
  }

  return {
    quotaAccountId: null,
    configuredAccountId: null,
    activeAccountId: rawLegacyLastTurn,
    agyAccountId,
    webAccountId,
    lastTurnAccountId: rawLegacyLastTurn,
  };
}
