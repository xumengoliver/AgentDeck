import { describe, expect, it } from "vitest";
import { findQuotaAlerts } from "./quotaAlerts";
import type { Agent } from "../types";

function agent(overrides: Partial<Agent>): Agent {
  return {
    id: "dsh:1",
    provider: "dsh",
    sessionId: "1",
    parentId: null,
    isSubagent: false,
    name: "测试 Agent",
    status: "working",
    activity: "",
    project: "test",
    projectPath: "/tmp",
    model: "deepseek",
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tokens: { input: 0, output: 0, cached: 0, total: 0 },
    context: { usedPct: 0, usedTokens: 0, window: 1000 },
    costUsd: null,
    quota: [],
    todos: [],
    progressPct: 0,
    toolCalls: 0,
    lastTool: null,
    lastResult: null,
    pid: null,
    source: "test",
    capabilities: {},
    muted: false,
    error: null,
    transcriptPath: null,
    ...overrides
  } as Agent;
}

describe("quota alerts", () => {
  it("warns when a window is nearly exhausted", () => {
    const alerts = findQuotaAlerts([
      agent({ quota: [{ id: "5h", label: "5 小时窗口", usedPct: 88, kind: "session" }] })
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe("low");
    expect(alerts[0].text).toContain("12%");
  });

  it("escalates a nearly empty window to critical", () => {
    const alerts = findQuotaAlerts([
      agent({ quota: [{ id: "5h", label: "5 小时窗口", usedPct: 97, kind: "session" }] })
    ]);
    expect(alerts[0].severity).toBe("critical");
  });

  it("warns on a low account balance", () => {
    const alerts = findQuotaAlerts([
      agent({ quota: [{ id: "dsh-balance", label: "账户余额", usedPct: 0, detail: "¥6.20", kind: "balance" }] })
    ]);
    expect(alerts[0].text).toBe("¥6.20");
    expect(alerts[0].severity).toBe("low");
  });

  it("leaves healthy quotas alone", () => {
    const alerts = findQuotaAlerts([
      agent({ quota: [{ id: "dsh-balance", label: "账户余额", usedPct: 0, detail: "¥228.00", kind: "balance" }] }),
      agent({ id: "zcode:1", quota: [{ id: "plan", label: "日额度", usedPct: 0, detail: "剩余 300万 / 300万", kind: "credits" }] })
    ]);
    expect(alerts).toHaveLength(0);
  });
});
