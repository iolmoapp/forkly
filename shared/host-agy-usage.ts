/**
 * Pure helpers for:
 * 1. Labeling Paseo's built-in host Antigravity usage card (`sourceId: "antigravity"`) with
 *    its email address when the host report omits `account.label`, and normalizing Antigravity /
 *    Gemini usage labels to email-only strings.
 * 2. Ordering Antigravity and Gemini usage cards consistently with Antigravitly's account order:
 *    all Antigravity accounts first, followed by all Gemini accounts in the same account order.
 * 3. Matching Google emails across dots/plus aliases (`@gmail.com` / `@googlemail.com`).
 */

export function canonicalizeGoogleEmailForMatch(email: string): string {
  const lower = email.trim().toLowerCase();
  const at = lower.indexOf("@");
  if (at <= 0) return lower;
  let local = lower.slice(0, at);
  let domain = lower.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") {
    const plus = local.indexOf("+");
    if (plus >= 0) local = local.slice(0, plus);
    local = local.replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

/**
 * Strips legacy `"label (email@domain)"` wrappers down to strictly `"email@domain"`.
 */
export function extractEmailOnlyLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const wrapped = /\(([^()\s@]+@[^()\s@]+)\)\s*$/.exec(trimmed);
  if (wrapped?.[1]) {
    return wrapped[1].trim().toLowerCase();
  }
  if (/^[^\s@]+@[^\s@]+$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

export function formatHostAntigravityAccountLabel(
  signedInEmail: string,
  _accounts: readonly { email?: unknown; label?: unknown }[] = [],
): string | null {
  const cleanEmail = signedInEmail.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) return null;
  return cleanEmail;
}

const SINGLE_REPORT_KEYS = [
  "report",
  "entry",
  "usage",
  "usageReport",
  "usageEntry",
  "reportEntry",
  "card",
  "row",
  "record",
] as const;

const ARRAY_REPORT_KEYS = ["reports", "entries", "rows", "cards"] as const;

const REACT_MEMO_TYPE = Symbol.for("react.memo");
const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");

const UNSAFE_LIST_SCROLL_GESTURE_PROPS = [
  "renderItem",
  "renderScrollComponent",
  "getItem",
  "getItemCount",
  "keyExtractor",
  "CellRendererComponent",
  "onScroll",
  "onContentSizeChange",
  "onLayout",
  "onGestureHandlerEvent",
  "onGestureHandlerStateChange",
  "collapsable",
  "scrollEnabled",
  "showsVerticalScrollIndicator",
  "showsHorizontalScrollIndicator",
  "contentContainerStyle",
  "keyboardShouldPersistTaps",
  "viewabilityConfig",
  "nestedScrollEnabled",
] as const;

function isPlainFunctionComponent(type: unknown): boolean {
  if (typeof type !== "function") return false;
  const proto = (type as { prototype?: { isReactComponent?: unknown } }).prototype;
  return !(proto && proto.isReactComponent);
}

/**
 * Only allow wrapping plain function components (or React.memo of one) without refs or
 * ScrollView/FlatList/GestureHandler props so native mobile GestureHandler ref attachment
 * (e.g. NativeViewGestureHandler wrapping RN.ScrollView in UsageList's DraggableList) is untouched.
 */
export function isSafeUsageWrapperTarget(
  type: unknown,
  props: Record<string, unknown>,
): boolean {
  if ("ref" in props && props.ref != null) return false;
  for (const key of UNSAFE_LIST_SCROLL_GESTURE_PROPS) {
    if (key in props) return false;
  }
  if (typeof type === "function") {
    return isPlainFunctionComponent(type);
  }
  if (typeof type === "object" && type !== null) {
    const tagged = type as { $$typeof?: unknown; type?: unknown };
    if (tagged.$$typeof === REACT_FORWARD_REF_TYPE) return false;
    if (tagged.$$typeof === REACT_MEMO_TYPE) {
      return isPlainFunctionComponent(tagged.type);
    }
  }
  return false;
}

const ANTIGRAVITY_SOURCE_IDS = new Set(["antigravity", "antigravitly-agy-accounts"]);
const GEMINI_SOURCE_ID = "antigravitly-gemini-web";

type UsageReportLike = Record<string, unknown> & {
  id?: string;
  sourceId: string;
  account?: { label?: string | null };
  report: Record<string, unknown>;
};

function isUsageReportObj(value: unknown): value is UsageReportLike {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.sourceId !== "string" || !obj.sourceId) return false;
  if (!obj.report || typeof obj.report !== "object" || Array.isArray(obj.report)) return false;
  return true;
}

function isAntigravityOrGeminiReportObj(value: unknown): value is UsageReportLike {
  if (!isUsageReportObj(value)) return false;
  return ANTIGRAVITY_SOURCE_IDS.has(value.sourceId) || value.sourceId === GEMINI_SOURCE_ID;
}

function hasWrappedEmailLabel(value: unknown): boolean {
  if (!isAntigravityOrGeminiReportObj(value)) return false;
  const raw = value.account?.label;
  if (typeof raw !== "string") return false;
  const normalized = extractEmailOnlyLabel(raw);
  return Boolean(normalized && normalized !== raw);
}

function isHostAntigravityReportObj(
  value: unknown,
): value is UsageReportLike & { sourceId: "antigravity" } {
  if (!isUsageReportObj(value)) return false;
  if (value.sourceId !== "antigravity") return false;
  if (
    value.id !== undefined &&
    (typeof value.id !== "string" ||
      (value.id !== "antigravity" && !value.id.startsWith("antigravity:")))
  ) {
    return false;
  }
  return true;
}

export function isUnlabeledHostAntigravityReportObj(
  value: unknown,
): value is UsageReportLike & { sourceId: "antigravity" } {
  if (!isHostAntigravityReportObj(value)) return false;
  const acc = value.account as { label?: unknown } | null | undefined;
  return !(typeof acc?.label === "string" && acc.label.trim().length > 0);
}

function clearHostReportLabel(report: UsageReportLike): UsageReportLike {
  const acc =
    report.account && typeof report.account === "object"
      ? { ...(report.account as Record<string, unknown>) }
      : {};
  delete acc.label;
  return { ...report, account: acc };
}

function isFlatUnlabeledHostAgyCardProps(props: Record<string, unknown>): boolean {
  const isHostAgy =
    props.sourceId === "antigravity" ||
    (typeof props.reportId === "string" &&
      (props.reportId === "antigravity" || props.reportId.startsWith("antigravity:")));
  if (!isHostAgy) return false;
  if ("accountLabel" in props) {
    return !(typeof props.accountLabel === "string" && props.accountLabel.trim().length > 0);
  }
  if ("account" in props && props.account && typeof props.account === "object") {
    const acc = props.account as { label?: unknown };
    return !(typeof acc.label === "string" && acc.label.trim().length > 0);
  }
  return false;
}

function isReadyViewWithUsageReports(value: unknown): value is Record<string, unknown> & {
  reports: unknown[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.reports)) return false;
  return arrayNeedsUsagePatchOrOrder(obj.reports);
}

function arrayNeedsUsagePatchOrOrder(val: unknown[]): boolean {
  let managedCount = 0;
  for (const item of val) {
    if (isHostAntigravityReportObj(item) || hasWrappedEmailLabel(item)) {
      return true;
    }
    if (isAntigravityOrGeminiReportObj(item)) {
      managedCount += 1;
    }
  }
  return managedCount >= 2;
}

export type HostAgyPropMatch =
  | { kind: "top" }
  | { kind: "flat" }
  | { kind: "nested"; key: string }
  | { kind: "array"; key: string }
  | { kind: "view" };

export function findUnlabeledHostAgyPropKind(
  props: Record<string, unknown>,
): HostAgyPropMatch | null {
  if (isUnlabeledHostAntigravityReportObj(props) || hasWrappedEmailLabel(props)) {
    return { kind: "top" };
  }
  if ("view" in props && isReadyViewWithUsageReports(props.view)) {
    return { kind: "view" };
  }
  for (const key of SINGLE_REPORT_KEYS) {
    if (
      key in props &&
      (isUnlabeledHostAntigravityReportObj(props[key]) || hasWrappedEmailLabel(props[key]))
    ) {
      return { kind: "nested", key };
    }
  }
  for (const key of ARRAY_REPORT_KEYS) {
    if (!(key in props)) continue;
    const val = props[key];
    if (Array.isArray(val) && arrayNeedsUsagePatchOrOrder(val)) {
      return { kind: "array", key };
    }
  }
  if (isFlatUnlabeledHostAgyCardProps(props)) {
    return { kind: "flat" };
  }
  return null;
}

function resolveSafeHostLabelForArray(
  list: unknown[],
  preferredHostLabel: string | null,
  accountOrder: readonly string[],
): { resolvedLabel: string | null; isolatedEmails: Set<string> } {
  const isolatedEmails = new Set<string>();
  const geminiEmails: string[] = [];

  for (const item of list) {
    if (!isUsageReportObj(item)) continue;
    const raw = typeof item.account?.label === "string" ? item.account.label : null;
    if (!raw) continue;
    const clean = extractEmailOnlyLabel(raw);
    if (!clean) continue;
    if (item.sourceId === "antigravitly-agy-accounts") {
      isolatedEmails.add(canonicalizeGoogleEmailForMatch(clean));
    } else if (item.sourceId === GEMINI_SOURCE_ID) {
      geminiEmails.push(clean);
    }
  }

  const normalizedPreferred = preferredHostLabel ? extractEmailOnlyLabel(preferredHostLabel) : "";
  if (
    normalizedPreferred &&
    !isolatedEmails.has(canonicalizeGoogleEmailForMatch(normalizedPreferred))
  ) {
    return { resolvedLabel: normalizedPreferred, isolatedEmails };
  }

  const remaining: string[] = [];
  const seen = new Set<string>();
  for (const candidate of [...accountOrder, ...geminiEmails]) {
    const clean = extractEmailOnlyLabel(candidate);
    if (!clean || !clean.includes("@")) continue;
    const canonical = canonicalizeGoogleEmailForMatch(clean);
    if (isolatedEmails.has(canonical) || seen.has(canonical)) continue;
    seen.add(canonical);
    remaining.push(clean);
  }
  if (remaining.length === 1) {
    return { resolvedLabel: remaining[0]!, isolatedEmails };
  }

  return { resolvedLabel: null, isolatedEmails };
}

function normalizeSingleReport(
  item: unknown,
  hostLabel: string | null,
  isolatedEmails?: ReadonlySet<string>,
): unknown {
  if (!isUsageReportObj(item)) return item;
  const report: UsageReportLike = item;
  if (isHostAntigravityReportObj(report)) {
    const raw = typeof report.account?.label === "string" ? report.account.label : null;
    const currentClean = raw ? extractEmailOnlyLabel(raw) : "";
    const currentCollides = Boolean(
      currentClean && isolatedEmails?.has(canonicalizeGoogleEmailForMatch(currentClean)),
    );
    const normalizedHost = hostLabel ? extractEmailOnlyLabel(hostLabel) : "";
    const hostAllowed = Boolean(
      normalizedHost && !isolatedEmails?.has(canonicalizeGoogleEmailForMatch(normalizedHost)),
    );
    if (!currentClean || currentCollides || (hostAllowed && currentClean !== normalizedHost)) {
      if (hostAllowed) {
        if (raw === normalizedHost) return report;
        const acc =
          report.account && typeof report.account === "object"
            ? (report.account as Record<string, unknown>)
            : {};
        return { ...report, account: { ...acc, label: normalizedHost } };
      }
      if (currentCollides) {
        return clearHostReportLabel(report);
      }
      return report;
    }
    if (raw && currentClean !== raw) {
      const acc =
        report.account && typeof report.account === "object"
          ? (report.account as Record<string, unknown>)
          : {};
      return { ...report, account: { ...acc, label: currentClean } };
    }
    return report;
  }
  if (hasWrappedEmailLabel(report)) {
    const raw = String(report.account?.label ?? "");
    const normalizedLabel = extractEmailOnlyLabel(raw);
    if (!normalizedLabel || normalizedLabel === raw) return report;
    const acc =
      report.account && typeof report.account === "object"
        ? (report.account as Record<string, unknown>)
        : {};
    return { ...report, account: { ...acc, label: normalizedLabel } };
  }
  return report;
}

function orderAndPatchReportArray(
  list: unknown[],
  hostLabel: string | null,
  accountOrder: readonly string[],
): unknown[] {
  const { resolvedLabel, isolatedEmails } = resolveSafeHostLabelForArray(
    list,
    hostLabel,
    accountOrder,
  );
  let changed = false;
  const normalized = list.map((item) => {
    const next = normalizeSingleReport(item, resolvedLabel, isolatedEmails);
    if (next !== item) changed = true;
    return next;
  });

  const managedIndices: number[] = [];
  const agyCards: UsageReportLike[] = [];
  const geminiCards: UsageReportLike[] = [];
  for (let i = 0; i < normalized.length; i += 1) {
    const item = normalized[i];
    if (!isAntigravityOrGeminiReportObj(item)) continue;
    managedIndices.push(i);
    if (ANTIGRAVITY_SOURCE_IDS.has(item.sourceId)) {
      agyCards.push(item);
    } else {
      geminiCards.push(item);
    }
  }

  if (managedIndices.length < 2) {
    return changed ? normalized : list;
  }

  const orderRank = new Map<string, number>();
  for (let i = 0; i < accountOrder.length; i += 1) {
    const canonical = canonicalizeGoogleEmailForMatch(accountOrder[i]!);
    if (canonical && !orderRank.has(canonical)) {
      orderRank.set(canonical, i);
    }
  }

  const compareAccount = (a: UsageReportLike, b: UsageReportLike): number => {
    const labelA = typeof a.account?.label === "string" ? extractEmailOnlyLabel(a.account.label) : "";
    const labelB = typeof b.account?.label === "string" ? extractEmailOnlyLabel(b.account.label) : "";
    const rankA = labelA ? orderRank.get(canonicalizeGoogleEmailForMatch(labelA)) : undefined;
    const rankB = labelB ? orderRank.get(canonicalizeGoogleEmailForMatch(labelB)) : undefined;
    if (rankA !== undefined && rankB !== undefined && rankA !== rankB) return rankA - rankB;
    if (rankA !== undefined && rankB === undefined) return -1;
    if (rankA === undefined && rankB !== undefined) return 1;
    if (labelA !== labelB) {
      if (!labelA) return 1;
      if (!labelB) return -1;
      return labelA.localeCompare(labelB);
    }
    return String(a.id ?? "").localeCompare(String(b.id ?? ""));
  };

  agyCards.sort(compareAccount);
  geminiCards.sort(compareAccount);
  const groupedManaged: unknown[] = [...agyCards, ...geminiCards];

  const firstSlot = managedIndices[0]!;
  const managedSet = new Set<number>(managedIndices);
  const reordered: unknown[] = [];
  let inserted = false;
  for (let i = 0; i < normalized.length; i += 1) {
    if (i === firstSlot && !inserted) {
      reordered.push(...groupedManaged);
      inserted = true;
    }
    if (!managedSet.has(i)) {
      reordered.push(normalized[i]);
    }
  }
  if (!inserted) {
    reordered.push(...groupedManaged);
  }

  if (
    !changed &&
    reordered.length === list.length &&
    reordered.every((item, idx) => item === list[idx])
  ) {
    return list;
  }
  return reordered;
}

export function patchHostAgyLabelInProps(
  props: Record<string, unknown>,
  label: string | null,
  accountOrder: readonly string[] = [],
): Record<string, unknown> {
  const normalizedHostLabel = label ? extractEmailOnlyLabel(label) || null : null;
  const match = findUnlabeledHostAgyPropKind(props);
  if (!match) return props;

  if (match.kind === "top") {
    const next = normalizeSingleReport(props, normalizedHostLabel);
    return next === props ? props : (next as Record<string, unknown>);
  }
  if (match.kind === "flat") {
    if (!normalizedHostLabel) return props;
    const next: Record<string, unknown> = { ...props };
    if ("accountLabel" in next) {
      next.accountLabel = normalizedHostLabel;
    }
    if ("account" in next) {
      const acc =
        next.account && typeof next.account === "object"
          ? (next.account as Record<string, unknown>)
          : {};
      next.account = { ...acc, label: normalizedHostLabel };
    }
    return next;
  }
  if (match.kind === "nested") {
    const target = props[match.key];
    const next = normalizeSingleReport(target, normalizedHostLabel);
    return next === target ? props : { ...props, [match.key]: next };
  }
  if (match.kind === "view") {
    const view = props.view as Record<string, unknown> & { reports: unknown[] };
    const nextReports = orderAndPatchReportArray(view.reports, normalizedHostLabel, accountOrder);
    return nextReports === view.reports
      ? props
      : { ...props, view: { ...view, reports: nextReports } };
  }
  const list = props[match.key] as unknown[];
  const nextList = orderAndPatchReportArray(list, normalizedHostLabel, accountOrder);
  return nextList === list ? props : { ...props, [match.key]: nextList };
}
