// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { Agent, AgentStatus, Approval, DashboardSnapshot, ProviderId } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Overview } from "./Overview";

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

const pendingApproval = (overrides: Partial<Approval> = {}): Approval => ({
  ...structuredClone(demoSnapshot.approvals[0]),
  id: "ap_test",
  agentId: "a:approval",
  status: "pending",
  risk: "high",
  createdAt: new Date(Date.now() - 2 * 60_000).toISOString(),
  expiresAt: new Date(Date.now() + 4 * 60_000).toISOString(),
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

interface RenderOptions {
  activeProvider?: ProviderId | null;
  approvals?: Approval[];
  onClearProvider?: () => void;
  onOpenAgent?: (agent: Agent) => void;
  onOpenApproval?: (approval: Approval) => void;
}

const renderOverview = (list: Agent[], options: RenderOptions = {}) => {
  const onClearProvider = options.onClearProvider ?? vi.fn();
  const onOpenAgent = options.onOpenAgent ?? vi.fn();
  const onOpenApproval = options.onOpenApproval ?? vi.fn();
  const snapshot: DashboardSnapshot = {
    ...structuredClone(demoSnapshot),
    agents: list,
    approvals: options.approvals ?? [],
    events: []
  };
  const view = render(
    <Overview
      snapshot={snapshot}
      activeProvider={options.activeProvider ?? null}
      onClearProvider={onClearProvider}
      onOpenAgent={onOpenAgent}
      onControl={noop}
      onNavigate={noop}
      onOpenApproval={onOpenApproval}
      onOpenDemoSetting={noop}
    />
  );
  return { ...view, onClearProvider, onOpenAgent, onOpenApproval };
};

/** Text of one deck metric's big number, e.g. "1 / 0". */
const deckMetricValue = (label: string): string | null => {
  const metric = [...document.querySelectorAll(".deck-metric")].find(
    (element) => element.querySelector("span")?.textContent === label
  );
  return metric?.querySelector("strong")?.textContent ?? null;
};

const stripHeadings = (container: HTMLElement): string[] =>
  [...container.querySelectorAll(".flight-strip h3")].map((heading) => heading.textContent ?? "");

describe("Overview running list", () => {
  it("lists only unfinished sessions by default", () => {
    renderOverview(agents());
    expect(screen.getByRole("heading", { name: "还在跑的任务" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "被暂停的任务" })).toBeTruthy();
    expect(screen.queryByText("做完的任务")).toBeNull();
    expect(screen.queryByText("已离线的会话")).toBeNull();
  });

  it("counts only open sessions next to the unfinished filter", () => {
    renderOverview([
      session("a:parent", "还在跑的父亲", "working"),
      session("a:child", "做完的子智能体", "idle", { parentId: "a:parent", isSubagent: true })
    ]);
    expect(screen.getByRole("button", { name: /^未结束\s?1$/ })).toBeTruthy();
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
    expect(screen.getByText("没有未结束的 Agent")).toBeTruthy();
    expect(screen.getByText("2 个会话已结束或空闲。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看全部会话" }));
    expect(screen.getByRole("heading", { name: "做完的任务" })).toBeTruthy();
  });

  it("names the section after the active filter", () => {
    renderOverview(agents());
    expect(screen.getByRole("heading", { name: /^未结束的 Agent/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^全部\s?\d+$/ }));
    expect(screen.getByRole("heading", { name: /^Agent 会话/ })).toBeTruthy();
  });
});

describe("Overview zero state", () => {
  it("never claims a healthy fleet when no agent is connected", () => {
    renderOverview([]);
    expect(screen.getByRole("heading", { name: "等待接入第一个 Agent" })).toBeTruthy();
    expect(screen.getByText("接入后这里会显示运行状态与待审批")).toBeTruthy();
    expect(screen.getByText("接入后这里会显示最高优先级的操作")).toBeTruthy();
    expect(screen.queryByText("所有 Agent 运行正常")).toBeNull();
    expect(screen.queryByText(/都在自主执行/)).toBeNull();
    expect(screen.queryByText("没有待处理的审批")).toBeNull();
  });

  it("dims the four deck metrics instead of showing four zeroes", () => {
    const { container } = renderOverview([]);
    expect(container.querySelector(".deck-metrics.is-dimmed")).toBeTruthy();
    expect(screen.getAllByText("接入后统计")).toHaveLength(4);
    expect(deckMetricValue("任务完成度")).toBe("—");
    expect(deckMetricValue("Token 用量")).toBe("—");
    expect(deckMetricValue("执行中会话")).toBe("—");
    expect(deckMetricValue("待审批 / 异常")).toBe("—");
  });

  it("does not call an all-idle fleet healthy", () => {
    renderOverview([
      session("a:done", "做完的任务", "idle"),
      session("a:offline", "已离线的会话", "offline")
    ]);
    expect(screen.getByRole("heading", { name: "当前没有运行中的会话" })).toBeTruthy();
    expect(screen.queryByText("所有 Agent 运行正常")).toBeNull();
  });

  it("counts a waiting session as attention, not as running work", () => {
    renderOverview([session("a:wait", "等待补充需求", "waiting")]);
    expect(screen.getByRole("heading", { name: "1 个 Agent 等待输入" })).toBeTruthy();
    expect(deckMetricValue("执行中会话")).toBe("0");
    expect(screen.getByRole("button", { name: /^未结束\s?1$/ })).toBeTruthy();
    expect(screen.queryByText("所有 Agent 运行正常")).toBeNull();
  });
});

describe("Overview attention metric", () => {
  it("never says there is nothing to approve while approvals are pending", () => {
    renderOverview([session("a:approval", "等待审批的任务", "approval")], {
      approvals: [pendingApproval()]
    });
    expect(deckMetricValue("待审批 / 异常")).toBe("1 / 0");
    expect(screen.getByText("1 项待审批，需人工确认")).toBeTruthy();
    expect(screen.queryByText("没有待处理的审批")).toBeNull();
    expect(screen.queryByText("没有待处理事项")).toBeNull();
  });

  it("reports errors and approvals together", () => {
    renderOverview(
      [session("a:error", "异常的任务", "error")],
      { approvals: [pendingApproval()] }
    );
    expect(deckMetricValue("待审批 / 异常")).toBe("1 / 1");
    expect(screen.getByText("1 项待审批 · 1 个异常")).toBeTruthy();
    expect(screen.getByTitle("1 项待审批，需人工确认 · 1 个会话异常，需人工介入")).toBeTruthy();
  });
});

describe("Overview filtering", () => {
  const providers = (): Agent[] => [
    session("a:claude-1", "Claude 执行中", "working", { provider: "claude" }),
    session("a:claude-2", "Claude 已完成", "idle", { provider: "claude" }),
    session("a:codex-1", "Codex 执行中", "working", { provider: "codex" })
  ];

  it("counts filter chips inside the active platform scope", () => {
    renderOverview(providers(), { activeProvider: "codex" });
    expect(screen.getByRole("button", { name: /^全部\s?1$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^未结束\s?1$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^执行中\s?1$/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^异常\s?0$/ })).toBeTruthy();
    expect(screen.getByText(/1 个未结束的会话/)).toBeTruthy();
  });

  it("clears both the status filter and the platform filter from the empty panel", () => {
    const { onClearProvider } = renderOverview([
      session("a:working", "还在跑的任务", "working")
    ]);
    fireEvent.click(screen.getByRole("button", { name: /^异常\s?0$/ }));
    expect(screen.getByText("没有匹配的会话")).toBeTruthy();
    expect(screen.getByText("当前没有「异常」状态的会话。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(onClearProvider).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "还在跑的任务" })).toBeTruthy();
  });

  it("explains a platform-scoped empty list and clears the platform", () => {
    const { onClearProvider } = renderOverview(
      [session("a:working", "还在跑的任务", "working", { provider: "claude" })],
      { activeProvider: "codex" }
    );
    expect(screen.getByText("当前平台（Codex CLI）没有符合筛选的会话。")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(onClearProvider).toHaveBeenCalledTimes(1);
  });

  it("offers a dedicated platform chip that clears the scope", () => {
    const { onClearProvider } = renderOverview(providers(), { activeProvider: "codex" });
    fireEvent.click(screen.getByRole("button", { name: "清除平台筛选：Codex CLI" }));
    expect(onClearProvider).toHaveBeenCalledTimes(1);
  });
});

describe("Overview ordering", () => {
  it("sorts approval before error before working before waiting before ended", () => {
    const { container } = renderOverview([
      session("a:idle", "空闲的任务", "idle"),
      session("a:waiting", "等待输入的任务", "waiting"),
      session("a:working", "执行中的任务", "working"),
      session("a:error", "异常的任务", "error"),
      session("a:approval", "审批中的任务", "approval")
    ]);
    fireEvent.click(screen.getByRole("button", { name: /^全部\s?\d+$/ }));
    expect(stripHeadings(container)).toEqual([
      "审批中的任务",
      "异常的任务",
      "执行中的任务",
      "等待输入的任务",
      "空闲的任务"
    ]);
    expect(screen.getByText(/按待审批、异常、执行中排序/)).toBeTruthy();
  });

  it("puts a group with an urgent child where its child rank says", () => {
    const { container } = renderOverview([
      session("a:parent-working", "普通父会话", "working"),
      session("a:parent-idle", "空闲父会话", "idle"),
      session("a:child-error", "异常的子任务", "error", {
        parentId: "a:parent-idle",
        isSubagent: true
      })
    ]);
    expect(stripHeadings(container)).toEqual(["空闲父会话", "普通父会话"]);
  });
});

describe("Overview approval clearance block", () => {
  it("shows risk and expiry and routes 去审批 to the approvals page", () => {
    const approval = pendingApproval();
    const { container, onOpenAgent, onOpenApproval } = renderOverview(
      [session("a:approval", "等待审批的任务", "approval")],
      { approvals: [approval] }
    );
    const card = container.querySelector(".flight-strip") as HTMLElement;
    expect(within(card).getByText("有操作等待审批")).toBeTruthy();
    expect(within(card).getByText(/高风险 · \d+ 分钟后过期/)).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: /去审批/ }));
    expect(onOpenApproval).toHaveBeenCalledWith(expect.objectContaining({ id: approval.id }));
    expect(onOpenAgent).not.toHaveBeenCalled();
  });

  it("falls back to the detail drawer when no approval data is available", () => {
    const { container, onOpenAgent } = renderOverview([
      session("a:approval", "等待审批的任务", "approval")
    ]);
    const card = container.querySelector(".flight-strip") as HTMLElement;
    expect(within(card).getByText("等待你的处理")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: /查看详情/ }));
    expect(onOpenAgent).toHaveBeenCalledTimes(1);
  });
});

describe("Overview keyboard behaviour", () => {
  it("does not open the drawer from the card itself or its inline controls", () => {
    const { container, onOpenAgent } = renderOverview([
      session("a:working", "还在跑的任务", "working")
    ]);
    const card = container.querySelector(".flight-strip") as HTMLElement;
    expect(card.getAttribute("role")).toBeNull();

    fireEvent.keyDown(card, { key: "Enter" });
    expect(onOpenAgent).not.toHaveBeenCalled();

    const stop = within(card).getByRole("button", { name: /停止/ });
    fireEvent.keyDown(stop, { key: "Enter" });
    fireEvent.click(stop);
    expect(onOpenAgent).not.toHaveBeenCalled();

    const open = within(card).getByRole("button", { name: "还在跑的任务" });
    fireEvent.click(open);
    expect(onOpenAgent).toHaveBeenCalledTimes(1);

    fireEvent.click(card.querySelector(".strip-data") as HTMLElement);
    expect(onOpenAgent).toHaveBeenCalledTimes(2);
  });
});
