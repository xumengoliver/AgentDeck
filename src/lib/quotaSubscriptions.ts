import type { DashboardSnapshot, ProviderId, QuotaWindow, ZcodeAccountStatus } from "../types";
import { providerOf } from "./providers";

export type QuotaSubscriptionStatus =
  | "ready"
  | "exhausted"
  | "cooldown"
  | "expired"
  | "disabled"
  | "unconfigured"
  | "pending"
  | "error";

export interface QuotaLane {
  usedPct: number;
  resetsAt: string | null;
  label: string;
}

export interface QuotaSubscription {
  id: string;
  provider: ProviderId;
  name: string;
  meta: string;
  plan?: string;
  current?: boolean;
  status: QuotaSubscriptionStatus;
  five?: QuotaLane;
  weekly?: QuotaLane;
}

export interface QuotaReset {
  subscription: QuotaSubscription;
  lane: QuotaLane;
  laneLabel: "5 小时" | "本周";
  remainingMs: number;
}

const HOST_LABEL: Record<string, string> = {
  bigmodel: "BigModel",
  zai: "Z.ai"
};

/**
 * Status words shared with the ZCode account pool (copy.md Q-09): one word per
 * state so the panel and the pool never describe the same account differently.
 */
const STATUS_LABEL: Record<QuotaSubscriptionStatus, string> = {
  ready: "可用",
  exhausted: "额度用尽",
  cooldown: "冷却中",
  expired: "已到期",
  disabled: "已停用",
  unconfigured: "缺少 Key",
  pending: "等待数据",
  error: "查询失败"
};

export function quotaStatusLabel(status: QuotaSubscriptionStatus): string {
  return STATUS_LABEL[status];
}

function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0));
}

function laneFromQuota(quota: QuotaWindow): QuotaLane {
  return {
    usedPct: clampPercent(quota.usedPct),
    resetsAt: quota.resetsAt ?? null,
    label: quota.label
  };
}

function isFiveHourQuota(quota: QuotaWindow): boolean {
  const text = `${quota.id} ${quota.label}`.toLowerCase();
  return quota.kind === "session" && /(5\s*(小时|h)|five.?hour|5h)/.test(text);
}

function isWeeklyQuota(quota: QuotaWindow): boolean {
  return quota.kind === "weekly";
}

function subscriptionStatus(
  five: QuotaLane | undefined,
  weekly: QuotaLane | undefined,
  fallback: QuotaSubscriptionStatus = "ready"
): QuotaSubscriptionStatus {
  if ((five?.usedPct ?? 0) >= 100 || (weekly?.usedPct ?? 0) >= 100) return "exhausted";
  return fallback;
}

/**
 * Build the deduplicated 5h/weekly subscription list.
 *
 * Claude Code and Codex can have many sessions that share one subscription.
 * They are grouped by provider so the HUD shows one reset clock per account,
 * while ZCode pool accounts are individual subscriptions.
 *
 * A provider is turned into a card when it reports either window. Some
 * providers (DeepSeek Harness subscriptions, for example) only expose a weekly
 * quota; dropping them for the lack of a 5h lane made the panel silently
 * incomplete (LOGIC-21), so a weekly-only provider becomes a card whose 5h lane
 * reads "无数据".
 */
export function collectQuotaSubscriptions(snapshot: DashboardSnapshot): QuotaSubscription[] {
  const groups = new Map<
    ProviderId,
    {
      count: number;
      latestUpdated: number;
      latestProject: string;
      latestStatus: string;
      five?: QuotaLane;
      fiveUpdated: number;
      weekly?: QuotaLane;
      weeklyUpdated: number;
    }
  >();

  for (const agent of snapshot.agents) {
    const fiveQuota = agent.quota.find(isFiveHourQuota);
    const weeklyQuota = agent.quota.find(isWeeklyQuota);
    if (!fiveQuota && !weeklyQuota) continue;
    const updated = Date.parse(agent.updatedAt) || 0;
    let group = groups.get(agent.provider);
    if (!group) {
      group = {
        count: 0,
        latestUpdated: 0,
        latestProject: agent.project,
        latestStatus: agent.status,
        fiveUpdated: 0,
        weeklyUpdated: 0
      };
      groups.set(agent.provider, group);
    }
    group.count += 1;
    if (updated >= group.latestUpdated) {
      group.latestUpdated = updated;
      group.latestProject = agent.project;
      group.latestStatus = agent.status;
    }
    if (fiveQuota && updated >= group.fiveUpdated) {
      group.five = laneFromQuota(fiveQuota);
      group.fiveUpdated = updated;
    }
    if (weeklyQuota && updated >= group.weeklyUpdated) {
      group.weekly = laneFromQuota(weeklyQuota);
      group.weeklyUpdated = updated;
    }
  }

  const subscriptions: QuotaSubscription[] = [];
  for (const [provider, group] of groups) {
    if (!group.five && !group.weekly) continue;
    const meta = providerOf(provider);
    subscriptions.push({
      id: `agent:${provider}`,
      provider,
      name: meta.name,
      meta: `${group.count} 个会话${group.latestProject ? ` · ${group.latestProject}` : ""}`,
      status: subscriptionStatus(
        group.five,
        group.weekly,
        group.latestStatus === "error" ? "error" : "ready"
      ),
      five: group.five,
      weekly: group.weekly
    });
  }

  const pool = snapshot.zcodePool;
  if (pool) {
    for (const account of pool.accounts) {
      if (!account.enabled || !account.hasKey) continue;
      const five: QuotaLane | undefined =
        account.quota.fiveHourUsedPct == null
          ? undefined
          : {
              usedPct: clampPercent(account.quota.fiveHourUsedPct),
              resetsAt: account.quota.fiveHourResetsAt ?? null,
              label: "5 小时窗口"
            };
      const weekly: QuotaLane | undefined =
        account.quota.weeklyUsedPct == null
          ? undefined
          : {
              usedPct: clampPercent(account.quota.weeklyUsedPct),
              resetsAt: account.quota.weeklyResetsAt ?? null,
              label: "本周额度"
            };
      const status = account.status as ZcodeAccountStatus;
      subscriptions.push({
        id: `zcode:${account.id}`,
        provider: "zcode",
        name: account.label,
        meta: `ZCode · ${HOST_LABEL[account.host] ?? "账号池"}`,
        plan: account.quota.planLevel?.toUpperCase(),
        current: account.id === pool.currentAccountId,
        status: subscriptionStatus(five, weekly, status === "ready" ? "ready" : (status as QuotaSubscriptionStatus)),
        five,
        weekly
      });
    }
  }

  const now = Date.now();
  return subscriptions.sort((a, b) => {
    if (Boolean(a.current) !== Boolean(b.current)) return a.current ? -1 : 1;
    const aNext = nextLaneResetMs(a, now);
    const bNext = nextLaneResetMs(b, now);
    return aNext - bNext || a.name.localeCompare(b.name);
  });
}

function nextLaneResetMs(subscription: QuotaSubscription, now: number): number {
  const values = [subscription.five?.resetsAt, subscription.weekly?.resetsAt]
    .filter((value): value is string => Boolean(value))
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value) && value > now)
    .sort((a, b) => a - b);
  return values[0] ?? Number.POSITIVE_INFINITY;
}

export function nextQuotaReset(
  subscriptions: QuotaSubscription[],
  now = Date.now()
): QuotaReset | null {
  let best: QuotaReset | null = null;
  for (const subscription of subscriptions) {
    for (const [laneLabel, lane] of [
      ["5 小时", subscription.five],
      ["本周", subscription.weekly]
    ] as const) {
      if (!lane?.resetsAt) continue;
      const remainingMs = Date.parse(lane.resetsAt) - now;
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) continue;
      if (!best || remainingMs < best.remainingMs) {
        best = { subscription, lane, laneLabel, remainingMs };
      }
    }
  }
  return best;
}

export function resetRemainingMs(resetsAt: string | null | undefined, now = Date.now()): number | null {
  if (!resetsAt) return null;
  const value = Date.parse(resetsAt);
  if (!Number.isFinite(value)) return null;
  return value - now;
}

/** 5h clocks keep seconds; multi-day weekly clocks stay compact. */
export function formatQuotaCountdown(remainingMs: number): string {
  if (remainingMs <= 0) return "即将重置";
  const total = Math.ceil(remainingMs / 1000);
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const seconds = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  if (days > 0) return `${days} 天 ${pad(hours)}:${pad(minutes)}`;
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
}

export function formatQuotaResetClock(
  resetsAt: string | null | undefined,
  now = new Date()
): string {
  if (!resetsAt) return "重置时间未知";
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return "重置时间未知";
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  const time = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  if (days === 0) return `今天 ${time} 重置`;
  if (days === 1) return `明天 ${time} 重置`;
  return `${date.getMonth() + 1}月${date.getDate()}日 ${time} 重置`;
}

export function quotaRemainingPct(lane: QuotaLane | undefined): number | null {
  if (!lane) return null;
  return Math.round(clampPercent(100 - lane.usedPct));
}

export function quotaTone(lane: QuotaLane | undefined): "normal" | "warn" | "danger" {
  if (!lane) return "normal";
  const remaining = 100 - clampPercent(lane.usedPct);
  if (remaining <= 15) return "danger";
  if (remaining <= 30) return "warn";
  return "normal";
}
