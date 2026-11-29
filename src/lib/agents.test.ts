import { describe, expect, it } from "vitest";
import { demoSnapshot } from "../demo/demoSnapshot";
import { countSubagents, findParent, groupAgents } from "./agents";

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

  it("finds parent sessions", () => {
    const child = demoSnapshot.agents.find((agent) => agent.isSubagent);
    expect(child).toBeTruthy();
    expect(findParent(child!, demoSnapshot.agents)?.id).toBe(child?.parentId);
  });
});
