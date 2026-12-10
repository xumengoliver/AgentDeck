import { describe, expect, it } from "vitest";
import type { AgentStatus } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import {
  activeAgentsForWidget,
  compactPath,
  countSubagents,
  findParent,
  flattenGroups,
  groupAgents,
  groupPriority,
  groupUpdatedAt,
  isAgentUnfinished,
  primaryWorkspaceAgent,
  statusPriority
} from "./agents";

describe("agent grouping", () => {
  it("keeps subagents under their parent", () => {
    const groups = groupAgents(demoSnapshot.agents);
    expect(groups.length).toBe(demoSnapshot.agents.length - countSubagents(demoSnapshot.agents));
    const payment = groups.find((group) => group.agent.id === "claude:7f3a91c2");
    expect(payment).toBeTruthy();
    expect(payment?.children.map((child) => child.name)).toContain("并发边界审查");
  });

  it("does not lose orphaned subagents", () => {
    const orphan = {
      ...demoSnapshot.agents[0],
      id: "claude:orphan",
      isSubagent: true,
      parentId: "claude:missing"
    };
    const groups = groupAgents([orphan]);
    expect(groups).toHaveLength(1);
    expect(groups[0].agent.id).toBe("claude:orphan");
  });

  it("hides completed and ended sessions from the widget only", () => {
    const active = activeAgentsForWidget(demoSnapshot.agents);
    expect(active.every((agent) => agent.status !== "idle" && agent.status !== "offline")).toBe(true);
    expect(active.length).toBeLessThan(demoSnapshot.agents.length);
  });

  it("treats only idle and offline sessions as finished", () => {
    const statuses: AgentStatus[] = [
      "working",
      "waiting",
      "approval",
      "idle",
      "error",
      "paused",
      "offline"
    ];
    const unfinished = statuses.filter((status) =>
      isAgentUnfinished({ ...demoSnapshot.agents[0], status })
    );
    expect(unfinished).toEqual(["working", "waiting", "approval", "error", "paused"]);
  });

  it("keeps an idle parent as the group root while a child is still running", () => {
    const parent = {
      ...demoSnapshot.agents[0],
      id: "zcode:parent",
      provider: "zcode" as const,
      status: "idle" as const,
      parentId: null,
      isSubagent: false
    };
    const child = {
      ...demoSnapshot.agents.find((agent) => agent.isSubagent)!,
      id: "zcode:child",
      provider: "zcode" as const,
      parentId: parent.id,
      status: "working" as const,
      isSubagent: true
    };
    const active = activeAgentsForWidget([child, parent]);
    expect(active.map((agent) => agent.id)).toEqual([child.id, parent.id]);
    const groups = groupAgents(active);
    expect(groups).toHaveLength(1);
    expect(groups[0].agent.id).toBe(parent.id);
    expect(groups[0].children.map((agent) => agent.id)).toEqual([child.id]);
  });

  it("still promotes a running child when its parent is not in the snapshot", () => {
    const child = {
      ...demoSnapshot.agents.find((agent) => agent.isSubagent)!,
      id: "zcode:orphan",
      provider: "zcode" as const,
      parentId: "zcode:missing",
      status: "working" as const,
      isSubagent: true
    };
    const active = activeAgentsForWidget([child]);
    expect(active).toHaveLength(1);
    const groups = groupAgents(active);
    expect(groups).toHaveLength(1);
    expect(groups[0].agent.id).toBe(child.id);
  });

  it("finds parent sessions", () => {
    const child = demoSnapshot.agents.find((agent) => agent.isSubagent);
    expect(child).toBeTruthy();
    expect(findParent(child!, demoSnapshot.agents)?.id).toBe(child?.parentId);
  });
});

describe("workspace context", () => {
  it("uses the most recently updated active workspace", () => {
    const older = {
      ...demoSnapshot.agents[0],
      id: "workspace:older",
      status: "working" as const,
      projectPath: "/Users/me/older",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const newer = {
      ...demoSnapshot.agents[0],
      id: "workspace:newer",
      status: "approval" as const,
      projectPath: "/Users/me/newer",
      updatedAt: "2026-01-02T00:00:00.000Z"
    };
    const done = {
      ...demoSnapshot.agents[0],
      id: "workspace:done",
      status: "idle" as const,
      projectPath: "/Users/me/done",
      updatedAt: "2026-01-03T00:00:00.000Z"
    };
    expect(primaryWorkspaceAgent([older, done, newer])?.id).toBe(newer.id);
  });

  it("falls back to the latest session when nothing is active", () => {
    const first = {
      ...demoSnapshot.agents[0],
      id: "workspace:first",
      status: "idle" as const,
      projectPath: "/Users/me/first",
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const second = {
      ...demoSnapshot.agents[0],
      id: "workspace:second",
      status: "idle" as const,
      projectPath: "/Users/me/second",
      updatedAt: "2026-01-02T00:00:00.000Z"
    };
    expect(primaryWorkspaceAgent([first, second])?.id).toBe(second.id);
    expect(primaryWorkspaceAgent([])).toBeNull();
  });

  it("compacts home paths for the top bar", () => {
    expect(compactPath("/Users/me/Desktop/AgentDeck/")).toBe("~/Desktop/AgentDeck");
    expect(compactPath("/home/me/project")).toBe("~/project");
    expect(compactPath("C:\\Users\\me\\project")).toBe("~\\project");
    expect(compactPath("")).toBe("本地工作区");
    expect(compactPath(null)).toBe("本地工作区");
  });
});

describe("agent grouping with malformed parents", () => {
  const session = (
    id: string,
    parentId: string | null,
    overrides: Partial<(typeof demoSnapshot.agents)[number]> = {}
  ) => ({
    ...demoSnapshot.agents[0],
    id,
    parentId,
    isSubagent: parentId !== null,
    ...overrides
  });

  it("degrades two parents that point at each other to roots", () => {
    const a = session("cycle:a", "cycle:b", { status: "working" as const });
    const b = session("cycle:b", "cycle:a", { status: "idle" as const });
    const groups = groupAgents([a, b]);
    expect(groups).toHaveLength(2);
    expect(groups.map((group) => group.agent.id)).toEqual(["cycle:a", "cycle:b"]);
    expect(flattenGroups(groups).map((agent) => agent.id)).toEqual(["cycle:a", "cycle:b"]);
  });

  it("rounds a longer parent ring back to roots so no session vanishes", () => {
    const a = session("ring:a", "ring:b");
    const b = session("ring:b", "ring:c");
    const c = session("ring:c", "ring:a");
    const groups = groupAgents([a, b, c]);
    expect(groups).toHaveLength(3);
    expect(flattenGroups(groups)).toHaveLength(3);
  });

  it("promotes a child that points into a cycle as well", () => {
    const a = session("ring:a", "ring:b");
    const b = session("ring:b", "ring:a");
    const child = session("ring:child", "ring:a");
    const groups = groupAgents([a, b, child]);
    expect(flattenGroups(groups).map((agent) => agent.id).sort()).toEqual([
      "ring:a",
      "ring:b",
      "ring:child"
    ]);
  });

  it("keeps a self-referencing session visible", () => {
    const self = session("self:ref", "self:ref");
    const groups = groupAgents([self]);
    expect(groups).toHaveLength(1);
    expect(groups[0].agent.id).toBe("self:ref");
  });
});

describe("status priority", () => {
  it("matches the backend snapshot order", () => {
    const statuses: AgentStatus[] = [
      "working",
      "waiting",
      "approval",
      "idle",
      "error",
      "paused",
      "offline"
    ];
    const ranked = [...statuses].sort((a, b) => statusPriority(a) - statusPriority(b));
    expect(ranked).toEqual(["approval", "error", "working", "waiting", "paused", "idle", "offline"]);
  });

  it("ranks a group by its most urgent child and its newest update", () => {
    const parent = {
      ...demoSnapshot.agents[0],
      id: "group:parent",
      status: "idle" as const,
      updatedAt: "2026-01-01T00:00:00.000Z"
    };
    const child = {
      ...demoSnapshot.agents[0],
      id: "group:child",
      parentId: parent.id,
      isSubagent: true,
      status: "error" as const,
      updatedAt: "2026-01-02T00:00:00.000Z"
    };
    const [group] = groupAgents([parent, child]);
    expect(groupPriority(group)).toBe(statusPriority("error"));
    expect(groupUpdatedAt(group)).toBe(Date.parse(child.updatedAt));
  });
});
