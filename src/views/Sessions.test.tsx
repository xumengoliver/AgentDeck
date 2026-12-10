// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Agent, AgentStatus, DashboardSnapshot, ProviderId } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Sessions } from "./Sessions";

afterEach(cleanup);

const noop = () => undefined;

const session = (
  id: string,
  name: string,
  status: AgentStatus,
  overrides: Partial<Agent> = {}
): Agent => ({
  ...structuredClone(demoSnapshot.agents[0]),
  id,
  name,
  status,
  parentId: null,
  isSubagent: false,
  ...overrides
});

interface RenderOptions {
  activeProvider?: ProviderId | null;
  onProviderChange?: (provider: ProviderId | null) => void;
  onOpenAgent?: (agent: Agent) => void;
  onControl?: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  readOnly?: boolean;
}

const renderSessions = (list: Agent[], options: RenderOptions = {}) => {
  const onProviderChange = options.onProviderChange ?? vi.fn();
  const onOpenAgent = options.onOpenAgent ?? vi.fn();
  const onControl = options.onControl ?? vi.fn();
  const snapshot: DashboardSnapshot = {
    ...structuredClone(demoSnapshot),
    agents: list,
    approvals: [],
    events: [],
    settings: { ...demoSnapshot.settings, readOnly: options.readOnly ?? false }
  };
  const view = render(
    <Sessions
      snapshot={snapshot}
      activeProvider={options.activeProvider ?? null}
      onProviderChange={onProviderChange}
      onOpenAgent={onOpenAgent}
      onControl={onControl}
    />
  );
  return { ...view, onProviderChange, onOpenAgent, onControl };
};

// Claude runs a parent plus a subagent, Codex is still working, and one Codex
// session is waiting for input.
const fleet = (): Agent[] => [
  session("a:claude", "Claude 执行中", "working", { provider: "claude" }),
  session("a:claude-child", "Claude 子任务", "working", {
    provider: "claude",
    parentId: "a:claude",
    isSubagent: true
  }),
  session("a:codex", "Codex 执行中", "working", { provider: "codex" }),
  session("a:codex-waiting", "Codex 等待输入", "waiting", { provider: "codex" })
];

const chip = (name: RegExp | string) => screen.getByRole("button", { name });

describe("Sessions table", () => {
  it("exposes table, row and columnheader semantics", () => {
    const { container } = renderSessions(fleet());
    expect(screen.getByRole("table", { name: "Agent 会话列表" })).toBeTruthy();
    expect(screen.getAllByRole("columnheader")).toHaveLength(8);
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(5);
    expect(within(rows[1]).getAllByRole("cell")).toHaveLength(8);
    expect(container.querySelector(".session-row")?.getAttribute("role")).toBe("row");
  });

  it("removes the duplicate source dropdown", () => {
    renderSessions(fleet());
    expect(screen.queryByLabelText("按来源筛选")).toBeNull();
    expect(screen.queryByText("全部来源")).toBeNull();
  });

  it("labels every row action", () => {
    renderSessions(fleet());
    expect(screen.getByRole("button", { name: "停止 Claude 执行中" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "查看 Claude 执行中 详情" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开 Claude 执行中 的项目目录" })).toBeTruthy();
  });
});

describe("Sessions platform scope", () => {
  it("counts status chips inside the active platform", () => {
    renderSessions(fleet(), { activeProvider: "codex" });
    expect(chip(/^全部状态\s?2$/)).toBeTruthy();
    expect(chip(/^执行中\s?1$/)).toBeTruthy();
    expect(chip(/^等待输入\s?1$/)).toBeTruthy();
    expect(chip(/^空闲\s?0$/)).toBeTruthy();
    expect(screen.getByText(/2 个会话.*Codex CLI/)).toBeTruthy();
  });

  it("keeps the footer denominator on the current scope", () => {
    renderSessions(fleet(), { activeProvider: "codex" });
    expect(screen.getByText("显示 2 / 2 个会话")).toBeTruthy();
    fireEvent.click(chip(/^执行中\s?1$/));
    expect(screen.getByText("显示 1 / 2 个会话")).toBeTruthy();
  });

  it("filters waiting sessions and keeps its chip count", () => {
    renderSessions(fleet());
    fireEvent.click(chip(/^等待输入\s?1$/));
    expect(screen.getByText("Codex 等待输入")).toBeTruthy();
    expect(screen.queryByText("Codex 执行中")).toBeNull();
    expect(screen.getByText("显示 1 / 4 个会话")).toBeTruthy();
  });

  it("narrows chips and footer by the search query", () => {
    renderSessions(fleet());
    const search = screen.getByLabelText("搜索会话") as HTMLInputElement;
    fireEvent.change(search, { target: { value: "Codex" } });
    expect(chip(/^全部状态\s?2$/)).toBeTruthy();
    expect(screen.getByText("显示 2 / 2 个会话")).toBeTruthy();
    expect(screen.getByRole("button", { name: "清除搜索" })).toBeTruthy();
  });
});

describe("Sessions keyboard behaviour", () => {
  it("keeps inline buttons from opening the detail drawer", () => {
    const { container, onOpenAgent } = renderSessions([
      session("a:working", "还在跑的任务", "working")
    ]);
    const row = container.querySelector(".session-row") as HTMLElement;
    expect(row.getAttribute("role")).toBe("row");
    expect(row.hasAttribute("tabindex")).toBe(false);

    fireEvent.keyDown(row, { key: "Enter" });
    expect(onOpenAgent).not.toHaveBeenCalled();

    const stop = screen.getByRole("button", { name: "停止 还在跑的任务" });
    fireEvent.keyDown(stop, { key: "Enter" });
    fireEvent.click(stop);
    expect(onOpenAgent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看 还在跑的任务 详情" }));
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
  });

  it("still opens the drawer from the row for mouse users", () => {
    const { container, onOpenAgent } = renderSessions([
      session("a:working", "还在跑的任务", "working")
    ]);
    fireEvent.click(container.querySelector(".session-activity-cell") as HTMLElement);
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
  });
});

describe("Sessions empty states", () => {
  it("explains that no agent is connected yet", () => {
    renderSessions([]);
    expect(screen.getByText("还没有接入 Agent")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("显示 0 / 0 个会话")).toBeTruthy();
  });

  it("offers to clear an empty platform scope", () => {
    const { onProviderChange } = renderSessions(
      [session("a:claude", "Claude 执行中", "working", { provider: "claude" })],
      { activeProvider: "codex" }
    );
    expect(screen.getByText("当前平台没有会话")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "重置筛选" })[0]);
    expect(onProviderChange).toHaveBeenCalledWith(null);
  });

  it("resets status, platform and search when the filtered list is empty", () => {
    const { onProviderChange } = renderSessions(fleet());
    fireEvent.click(chip(/^异常\s?0$/));
    expect(screen.getByText("没有匹配的会话")).toBeTruthy();
    expect(screen.getByText("调整筛选条件或搜索关键词。")).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "重置筛选" })[0]);
    expect(onProviderChange).toHaveBeenCalledWith(null);
    expect(screen.getByText("Claude 执行中")).toBeTruthy();
  });
});

describe("Sessions read-only mode", () => {
  it("disables stop with a visible, described reason", () => {
    renderSessions([session("a:working", "还在跑的任务", "working")], { readOnly: true });
    const stop = screen.getByRole("button", { name: "停止 还在跑的任务" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute("aria-disabled")).toBe("true");
    expect(stop.getAttribute("aria-describedby")).toBe("sessions-readonly-hint");
    expect(screen.getByText("只读模式 · 停止已禁用")).toBeTruthy();
  });
});
