import type { Agent, QuotaWindow } from "../types";

export type QuotaSeverity = "low" | "critical";

export interface QuotaAlert {
  key: string;
  agentId: string;
  agentName: string;
  quotaId: string;
  label: string;
  text: string;
  severity: QuotaSeverity;
}

/** A window is "low" at 15% remaining and "critical" at 5% remaining. */
const WARN_USED_PCT = 85;
const CRITICAL_USED_PCT = 95;
/** Absolute plan-token balance thresholds. */
const LOW_REMAINING_UNITS = 20_000;
const CRITICAL_REMAINING_UNITS = 5_000;
/** Account cash balance thresholds. */
const LOW_BALANCE_CNY = 20;
const CRITICAL_BALANCE_CNY = 5;
const LOW_BALANCE_USD = 3;
const CRITICAL_BALANCE_USD = 1;

function severityForPercent(usedPct: number): QuotaSeverity | null {
  if (!Number.isFinite(usedPct)) return null;
  if (usedPct >= CRITICAL_USED_PCT) return "critical";
  if (usedPct >= WARN_USED_PCT) return "low";
  return null;
}

function parseBalance(detail: string | null | undefined): { amount: number; currency: "CNY" | "USD" } | null {
  if (!detail) return null;
  const match = detail.match(/([¥$])\s*([\d,]+(?:\.\d+)?)/);
  if (!match) return null;
  const amount = Number(match[2].replace(/,/g, ""));
  if (!Number.isFinite(amount)) return null;
  return { amount, currency: match[1] === "$" ? "USD" : "CNY" };
}

function parseRemainingUnits(detail: string | null | undefined): number | null {
  if (!detail) return null;
  const match = detail.match(/剩余\s*([\d.]+)\s*(亿|万|k|K)?/);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = match[2] ?? "";
  if (unit === "亿") return value * 100_000_000;
  if (unit === "万") return value * 10_000;
  if (unit === "k" || unit === "K") return value * 1_000;
  return value;
}

function percentAlert(agent: Agent, quota: QuotaWindow, severity: QuotaSeverity): QuotaAlert {
  const remaining = Math.max(0, Math.round(100 - quota.usedPct));
  return {
    key: `quota:${agent.id}:${quota.id}:${severity}`,
    agentId: agent.id,
    agentName: agent.name,
    quotaId: quota.id,
    label: quota.label,
    text: `剩余约 ${remaining}%`,
    severity
  };
}

function quotaAlert(agent: Agent, quota: QuotaWindow): QuotaAlert | null {
  if (quota.kind === "balance") {
    const balance = parseBalance(quota.detail);
    if (!balance) return null;
    const threshold =
      balance.currency === "USD"
        ? { low: LOW_BALANCE_USD, critical: CRITICAL_BALANCE_USD }
        : { low: LOW_BALANCE_CNY, critical: CRITICAL_BALANCE_CNY };
    const severity =
      balance.amount <= threshold.critical
        ? "critical"
        : balance.amount <= threshold.low
          ? "low"
          : null;
    if (!severity) return null;
    return {
      key: `balance:${agent.id}:${quota.id}:${severity}`,
      agentId: agent.id,
      agentName: agent.name,
      quotaId: quota.id,
      label: quota.label,
      text: quota.detail ?? "余额不足",
      severity
    };
  }

  if (quota.kind === "credits") {
    const remaining = parseRemainingUnits(quota.detail);
    if (remaining !== null) {
      const severity =
        remaining <= CRITICAL_REMAINING_UNITS
          ? "critical"
          : remaining <= LOW_REMAINING_UNITS
            ? "low"
            : null;
      if (severity) {
        return {
          key: `credits:${agent.id}:${quota.id}:${severity}`,
          agentId: agent.id,
          agentName: agent.name,
          quotaId: quota.id,
          label: quota.label,
          text: quota.detail ?? "额度不足",
          severity
        };
      }
    }
  }

  const severity = severityForPercent(quota.usedPct);
  if (!severity) return null;
  return percentAlert(agent, quota, severity);
}

/** Find all quota windows that are low enough to warn about. */
export function findQuotaAlerts(agents: Agent[]): QuotaAlert[] {
  const alerts: QuotaAlert[] = [];
  for (const agent of agents) {
    for (const quota of agent.quota) {
      const alert = quotaAlert(agent, quota);
      if (alert) alerts.push(alert);
    }
  }
  return alerts.sort((left, right) => {
    if (left.severity !== right.severity) return left.severity === "critical" ? -1 : 1;
    return left.agentName.localeCompare(right.agentName);
  });
}
