import { describe, expect, it } from "vitest";
import { PROVIDERS, STATUS, providerOf } from "./providers";
import { demoSnapshot } from "../demo/demoSnapshot";

describe("provider metadata", () => {
  it("exposes a complete provider table", () => {
    const ids = Object.keys(PROVIDERS);
    expect(ids).toHaveLength(8);
    for (const id of ids) {
      const meta = providerOf(id as keyof typeof PROVIDERS);
      expect(meta.name).toBeTruthy();
      expect(meta.color).toMatch(/^#/);
    }
  });

  it("has a status label for every agent status", () => {
    for (const meta of Object.values(STATUS)) {
      expect(meta.label).toBeTruthy();
      expect(meta.tone).toBeTruthy();
    }
  });

  it("keeps demo task progress consistent with task checklists", () => {
    for (const agent of demoSnapshot.agents) {
      if (agent.todos.length === 0) continue;
      const done = agent.todos.filter((todo) => todo.status === "completed").length;
      expect(agent.progressPct).toBe(Math.round((done / agent.todos.length) * 100));
    }
  });
});
