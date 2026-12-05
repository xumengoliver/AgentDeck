// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Agent, AgentStatus, DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Overview } from "./Overview";

afterEach(cleanup);

const noop = () => undefined;

const session = (id: string, name: string, status: AgentStatus, overrides: Partial<Agent> = {}): Agent => ({
  ...structuredClone(demoSnapshot.agents[0]),
  id,
  name,
  status,
  parentId: null,
  isSubagent: false,
  ...overrides
});

// A running and a paused session, two finished ones, and a finished parent
// whose subagent is still working next to a pair that finished together.
const agents = (): Agent[] => [
  session("a:working", "还在跑的任务", "working"),
  session("a:paused", "被暂停的任务", "paused"),
  session("a:done", "做完的任务", "idle"),
  session("a:offline", "已离线的会话", "offline"),
  session("a:parent", "等子任务的父亲", "idle"),
  session("a:child", "还在跑的子智能体", "working", { parentId: "a:parent", isSubagent: true }),
  session("a:done-parent", "全部做完的父亲", "idle"),
  session("a:done-child", "做完的子智能体", "idle", {
    parentId: "a:done-parent",
    isSubagent: true
  })
];

const snapshotWith = (list: Agent[]): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  agents: list,
  approvals: [],
  events: []
});

const renderOverview = (list: Agent[]) =>
  render(
    <Overview
      snapshot={snapshotWith(list)}
      activeProvider={null}
      onClearProvider={noop}
      onOpenAgent={noop}
      onControl={noop}
      onNavigate={noop}
      onOpenApproval={noop}
      onOpenDemoSetting={noop}
    />
  );

describe("Overview running list", () => {
  it("lists only unfinished sessions by default", () => {
    renderOverview(agents());
    expect(screen.getByRole("heading", { name: "还在跑的任务" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "被暂停的任务" })).toBeTruthy();
    expect(screen.queryByText("做完的任务")).toBeNull();
    expect(screen.queryByText("已离线的会话")).toBeNull();
  });

  it("counts only open sessions next to the running filter", () => {
    renderOverview([
      session("a:parent", "还在跑的父亲", "working"),
      session("a:child", "做完的子智能体", "idle", { parentId: "a:parent", isSubagent: true })
    ]);
    expect(screen.getByRole("button", { name: /^运行中\s?1$/ })).toBeTruthy();
    expect(screen.getByText(/1 个未结束的会话/)).toBeTruthy();
    expect(screen.getByText("做完的子智能体")).toBeTruthy();
  });

  it("keeps a finished parent while its subagent is still running", () => {
    renderOverview(agents());
    expect(screen.getByRole("heading", { name: "等子任务的父亲" })).toBeTruthy();
    expect(screen.getByText("还在跑的子智能体")).toBeTruthy();
    expect(screen.queryByText("全部做完的父亲")).toBeNull();
    expect(screen.queryByText("做完的子智能体")).toBeNull();
  });

  it("shows every session under the all filter", () => {
    renderOverview(agents());
    fireEvent.click(screen.getByRole("button", { name: /^全部\s?\d+$/ }));
    expect(screen.getByRole("heading", { name: "做完的任务" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "已离线的会话" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "全部做完的父亲" })).toBeTruthy();
    expect(screen.getByText("做完的子智能体")).toBeTruthy();
  });

  it("explains an empty running list and offers the full list", () => {
    renderOverview([
      session("a:done", "做完的任务", "idle"),
      session("a:offline", "已离线的会话", "offline")
    ]);
    expect(screen.getByText("没有正在运行的 Agent")).toBeTruthy();
    expect(screen.getByText("2 个会话已结束或空闲。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看全部" }));
    expect(screen.getByRole("heading", { name: "做完的任务" })).toBeTruthy();
  });
});
