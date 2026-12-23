/**
 * Pure helpers for:
 * 1. Labeling Paseo's built-in host Antigravity usage card (`sourceId: "antigravity"`) with
 *    "<name> (<email>)" when the host report omits `account.label`.
 * 2. Matching Google emails across dots/plus aliases (`@gmail.com` / `@googlemail.com`).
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

export function formatHostAntigravityAccountLabel(
  signedInEmail: string,
  accounts: readonly { email?: unknown; label?: unknown }[] = [],
): string | null {
  const cleanEmail = signedInEmail.trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes("@")) return null;
  const canonicalTarget = canonicalizeGoogleEmailForMatch(cleanEmail);
  let friendlyLabel: string | null = null;
  for (const acc of accounts) {
    if (
      typeof acc.email === "string" &&
      canonicalizeGoogleEmailForMatch(acc.email) === canonicalTarget &&
      typeof acc.label === "string" &&
      acc.label.trim()
    ) {
      friendlyLabel = acc.label.trim();
      break;
    }
  }
  const label = friendlyLabel || cleanEmail.split("@")[0] || cleanEmail;
  return `${label} (${cleanEmail})`;
}

const SINGLE_REPORT_KEYS = [
  "report",
  "entry",
  "item",
  "usage",
  "usageReport",
  "usageEntry",
  "reportEntry",
  "card",
  "data",
  "row",
  "record",
] as const;

const ARRAY_REPORT_KEYS = ["reports", "entries", "items", "rows", "cards", "data"] as const;

export function isUnlabeledHostAntigravityReportObj(value: unknown): value is {
  id?: string;
  sourceId: string;
  account?: { label?: string | null };
  report: Record<string, unknown>;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.sourceId !== "antigravity") return false;
  if (
    obj.id !== undefined &&
    (typeof obj.id !== "string" || (obj.id !== "antigravity" && !obj.id.startsWith("antigravity:")))
  ) {
    return false;
  }
  if (!obj.report || typeof obj.report !== "object" || Array.isArray(obj.report)) return false;
  const acc = obj.account as { label?: unknown } | null | undefined;
  return !(typeof acc?.label === "string" && acc.label.trim().length > 0);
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

export type HostAgyPropMatch =
  | { kind: "top" }
  | { kind: "flat" }
  | { kind: "nested"; key: string }
  | { kind: "array"; key: string };

export function findUnlabeledHostAgyPropKind(
  props: Record<string, unknown>,
): HostAgyPropMatch | null {
  if (isUnlabeledHostAntigravityReportObj(props)) {
    return { kind: "top" };
  }
  for (const key of SINGLE_REPORT_KEYS) {
    if (key in props && isUnlabeledHostAntigravityReportObj(props[key])) {
      return { kind: "nested", key };
    }
  }
  for (const key of ARRAY_REPORT_KEYS) {
    if (!(key in props)) continue;
    const val = props[key];
    if (Array.isArray(val) && val.some(isUnlabeledHostAntigravityReportObj)) {
      return { kind: "array", key };
    }
  }
  if (isFlatUnlabeledHostAgyCardProps(props)) {
    return { kind: "flat" };
  }
  return null;
}

export function patchHostAgyLabelInProps(
  props: Record<string, unknown>,
  label: string | null,
): Record<string, unknown> {
  if (!label) return props;
  const match = findUnlabeledHostAgyPropKind(props);
  if (!match) return props;

  if (match.kind === "top") {
    const acc =
      props.account && typeof props.account === "object"
        ? (props.account as Record<string, unknown>)
        : {};
    return { ...props, account: { ...acc, label } };
  }
  if (match.kind === "flat") {
    const next: Record<string, unknown> = { ...props };
    if ("accountLabel" in next) {
      next.accountLabel = label;
    }
    if ("account" in next) {
      const acc =
        next.account && typeof next.account === "object"
          ? (next.account as Record<string, unknown>)
          : {};
      next.account = { ...acc, label };
    }
    return next;
  }
  if (match.kind === "nested") {
    const target = props[match.key] as Record<string, unknown>;
    const acc =
      target.account && typeof target.account === "object"
        ? (target.account as Record<string, unknown>)
        : {};
    return { ...props, [match.key]: { ...target, account: { ...acc, label } } };
  }
  const list = props[match.key] as unknown[];
  return {
    ...props,
    [match.key]: list.map((item) => {
      if (!isUnlabeledHostAntigravityReportObj(item)) return item;
      const acc =
        item.account && typeof item.account === "object"
          ? (item.account as Record<string, unknown>)
          : {};
      return { ...item, account: { ...acc, label } };
    }),
  };
}
