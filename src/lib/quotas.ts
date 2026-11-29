import type { QuotaWindow } from "../types";

/** Compact value for a quota card/table: USD-ish balance, remaining units, or percentage. */
export function quotaValueText(quota: QuotaWindow | null | undefined): string {
  if (!quota) return "—";
  if (quota.kind === "balance") return quota.detail ?? "—";
  if (quota.kind === "credits") {
    const remaining = quota.detail?.match(/剩余\s*([^\s/]+)/)?.[1];
    if (remaining) return `剩${remaining}`;
  }
  return `${Math.round(quota.usedPct)}%`;
}

/** Short label/value pair for the floating widget, where space is tight. */
export function quotaTinyText(quota: QuotaWindow): string {
  if (quota.kind === "balance") return `${quota.label} ${quota.detail ?? "—"}`;
  if (quota.kind === "credits") {
    const remaining = quota.detail?.match(/剩余\s*([^\s/]+)/)?.[1];
    if (remaining) return `${quota.label.split(" · ")[0]} 剩${remaining}`;
  }
  return `${quota.label.replace("窗口", "")} ${Math.round(quota.usedPct)}%`;
}
