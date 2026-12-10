// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { activeAgentsForWidget, groupAgents } from "../lib/agents";

const deckMock = vi.hoisted(() => ({
  getSnapshot: vi.fn(),
  subscribe: vi.fn(),
  refresh: vi.fn(),
  openDashboard: vi.fn(),
  openQuotaWidget: vi.fn(),
  quitApp: vi.fn(),
  resolveApproval: vi.fn(),
  notifyQuotaWarning: vi.fn(),
  isDemo: true
}));

vi.mock("../lib/deckClient", () => ({
  deck: deckMock,
  isTauriRuntime: () => false
}));

import { WidgetApp, localDateStamp, poolExpiry } from "./WidgetApp";

const makeSnapshot = (): DashboardSnapshot => structuredClone(demoSnapshot);

const renderWidget = () => render(<WidgetApp />);

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  deckMock.isDemo = true;
  deckMock.getSnapshot.mockImplementation(async () => makeSnapshot());
  deckMock.subscribe.mockImplementation(async () => () => undefined);
  deckMock.refresh.mockImplementation(async () => makeSnapshot());
  deckMock.openDashboard.mockResolvedValue({ ok: true, message: "将在桌面版中打开控制台" });
  deckMock.openQuotaWidget.mockResolvedValue({ ok: true, message: "已打开限额面板" });
  deckMock.quitApp.mockResolvedValue({ ok: true, message: "浏览器预览不会退出" });
  deckMock.resolveApproval.mockImplementation(async (request: { decision: string }) => ({
    ok: true,
    message: request.decision === "approved" ? "已批准，Agent 将继续执行" : "已拒绝该操作"
  }));
  deckMock.notifyQuotaWarning.mockResolvedValue(undefined);
  try {
    window.localStorage?.clear();
  } catch {
    /* some test runners expose storage behind a flag; the widget tolerates it */
  }
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("widget pending queue (UX-08)", () => {
  it("shows one card plus a count entry that opens the console", async () => {
    renderWidget();
    const viewAll = await screen.findByRole("button", { name: /待审批共 2 条 · 查看全部/ });
    // Only one request is actionable inline; the entry says how many are left.
    expect(screen.getAllByRole("button", { name: "批准" })).toHaveLength(1);
    fireEvent.click(viewAll);
    await waitFor(() => expect(deckMock.openDashboard).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("将在桌面版中打开控制台")).toBeTruthy();
  });

  it("opens the focus view for a session without sub-agents", async () => {
    const group = groupAgents(activeAgentsForWidget(makeSnapshot().agents)).find(
      (item) => item.children.length === 0
    );
    expect(group).toBeTruthy();
    renderWidget();
    const row = await screen.findByRole("button", { name: `查看 ${group!.agent.name} 详情` });
    fireEvent.click(row);
    expect(await screen.findByText("当前动作")).toBeTruthy();
    expect(screen.getByText("没有子 Agent")).toBeTruthy();
  });
});

describe("widget quit (UX-09)", () => {
  it("needs a confirmation click and reports the browser preview", async () => {
    renderWidget();
    fireEvent.click(await screen.findByRole("button", { name: "退出 AgentDeck" }));
    const armed = await screen.findByRole("button", { name: "确认退出" });
    expect(screen.getByRole("button", { name: "取消" })).toBeTruthy();
    expect(deckMock.quitApp).not.toHaveBeenCalled();
    await wait(400); // two-step confirm ignores a double click this close to arming
    fireEvent.click(armed);
    await waitFor(() => expect(deckMock.quitApp).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("浏览器预览不会退出")).toBeTruthy();
  });
});

describe("widget error and connection states (UX-10)", () => {
  it("shows a retryable error instead of an endless loading logo", async () => {
    deckMock.getSnapshot
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockImplementation(async () => makeSnapshot());
    renderWidget();
    expect(await screen.findByText("无法连接本地网关")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(deckMock.getSnapshot).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Agent 进度")).toBeTruthy();
  });

  it("marks the data as interrupted after repeated refresh failures", async () => {
    deckMock.refresh.mockRejectedValue(new Error("Failed to fetch"));
    renderWidget();
    await screen.findByText("Agent 进度");
    const refresh = screen.getByRole("button", { name: "刷新数据" });
    fireEvent.click(refresh);
    await screen.findByText(/无法连接本地网关/);
    fireEvent.click(refresh);
    expect(await screen.findByText("连接中断 · 自动重试中")).toBeTruthy();
    expect(screen.getByRole("button", { name: "立即重试连接" })).toBeTruthy();
  });
});

describe("widget accessibility surface", () => {
  it("exposes a labelled region, heading and named controls", async () => {
    renderWidget();
    const region = await screen.findByRole("region", { name: "AgentDeck 悬浮小组件" });
    expect(within(region).getByRole("heading", { level: 1, name: "AgentDeck 悬浮小组件" })).toBeTruthy();
    for (const name of ["打开限额面板", "刷新数据", "收起悬浮小组件"]) {
      expect(within(region).getByRole("button", { name })).toBeTruthy();
    }
  });

  it("expands the collapsed rail from the keyboard-accessible button", async () => {
    const quiet = makeSnapshot();
    quiet.agents.forEach((agent) => {
      agent.quota = [];
    });
    quiet.approvals = [];
    deckMock.getSnapshot.mockImplementation(async () => structuredClone(quiet));
    deckMock.subscribe.mockImplementation(async () => () => undefined);
    window.history.replaceState({}, "", "/?window=widget&collapsed");
    renderWidget();
    const rail = await screen.findByRole("button", { name: /展开 AgentDeck 悬浮小组件/ });
    expect(rail.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(rail);
    expect(await screen.findByText("Agent 进度")).toBeTruthy();
  });
});

describe("widget demo feedback", () => {
  it("labels demo-mode decisions as demo", async () => {
    renderWidget();
    await screen.findByRole("button", { name: /待审批共 2 条/ });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(await screen.findByText("已拒绝该操作（演示）")).toBeTruthy();
  });
});

describe("local calendar dates (LOGIC-22)", () => {
  const originalTZ = process.env.TZ;

  afterEach(() => {
    process.env.TZ = originalTZ;
  });

  it("formats the ISO instant with local calendar fields, not the UTC prefix", () => {
    process.env.TZ = "Asia/Shanghai";
    expect(localDateStamp("2026-12-19T23:59:59+00:00")).toBe("2026-12-20");
    process.env.TZ = "America/Los_Angeles";
    expect(localDateStamp("2026-12-19T23:59:59+00:00")).toBe("2026-12-19");
    expect(localDateStamp("not-a-date")).toBeNull();
  });

  it("uses that local day in the account expiry line", () => {
    process.env.TZ = "Asia/Shanghai";
    const expiry = poolExpiry("2026-12-19T23:59:59+00:00");
    expect(expiry.startsWith("2026-12-20 到期（")).toBe(true);
    expect(poolExpiry("2026-12-19T23:59:59+00:00")).not.toContain("2026-12-19 到期");
  });
});
