import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../demo/demoSnapshot";
import {
  collectQuotaSubscriptions,
  formatQuotaCountdown,
  formatQuotaResetClock,
  nextQuotaReset,
  quotaRemainingPct
} from "./quotaSubscriptions";

describe("quotaSubscriptions", () => {
  it("collects Claude, Codex and each ZCode account as one subscription", () => {
    const subscriptions = collectQuotaSubscriptions(demoSnapshot);
    expect(subscriptions).toHaveLength(5);
    expect(subscriptions.map((item) => item.name)).toEqual(
      expect.arrayContaining(["Claude Code", "Codex CLI", "Max 主号", "Max 备号", "Max 三号"])
    );
    expect(subscriptions.filter((item) => item.provider === "zcode")).toHaveLength(3);
  });

  it("keeps ZCode accounts visible when pool routing is disabled", () => {
    const snapshot = {
      ...demoSnapshot,
      zcodePool: { ...demoSnapshot.zcodePool!, enabled: false }
    };
    const zcode = collectQuotaSubscriptions(snapshot).filter((item) => item.provider === "zcode");
    expect(zcode).toHaveLength(3);
  });

  it("lists a keyed ZCode account before its first quota response arrives", () => {
    const pending = {
      ...demoSnapshot,
      zcodePool: {
        ...demoSnapshot.zcodePool!,
        accounts: [
          {
            ...demoSnapshot.zcodePool!.accounts[0],
            status: "pending" as const,
            quota: { planLevel: "max" }
          }
        ]
      }
    };
    const zcode = collectQuotaSubscriptions(pending).filter((item) => item.provider === "zcode");
    expect(zcode).toHaveLength(1);
    expect(zcode[0].status).toBe("pending");
  });

  it("deduplicates multiple Claude sessions into one subscription", () => {
    const claudeSessions = demoSnapshot.agents.filter((agent) => agent.provider === "claude");
    const subscriptions = collectQuotaSubscriptions(demoSnapshot).filter((item) => item.provider === "claude");
    expect(claudeSessions.length).toBeGreaterThan(1);
    expect(subscriptions).toHaveLength(1);
    const withFiveHour = claudeSessions.filter((agent) =>
      agent.quota.some((quota) => quota.kind === "session" && /5/.test(`${quota.id} ${quota.label}`))
    ).length;
    expect(subscriptions[0].meta).toContain(`${withFiveHour} 个会话`);
  });

  it("finds the next reset across 5h and weekly lanes", () => {
    const subscriptions = collectQuotaSubscriptions(demoSnapshot);
    const next = nextQuotaReset(subscriptions, Date.now());
    expect(next).not.toBeNull();
    expect(next!.remainingMs).toBeGreaterThan(0);
  });

  it("formats countdowns and remaining balance", () => {
    expect(formatQuotaCountdown(2 * 3_600_000 + 14 * 60_000 + 32_000)).toBe("02:14:32");
    expect(formatQuotaCountdown(3 * 86_400_000 + 4 * 3_600_000 + 12 * 60_000)).toBe("3天 04:12");
    expect(formatQuotaCountdown(-1)).toBe("即将重置");
    expect(formatQuotaResetClock(null)).toBe("重置时间未知");
    expect(quotaRemainingPct({ usedPct: 62, resetsAt: null, label: "5h" })).toBe(38);
  });
});
