// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Agent, Approval } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { compactPath } from "../lib/agents";
import { AgentDetail } from "./AgentDetail";

afterEach(cleanup);

/** Real waits: the confirm logic reads the clock, so faking timers would not reach it. */
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ResolveApproval = (approval: Approval, decision: "approved" | "denied") => Promise<boolean>;

const agentAwaiting = (risk: Approval["risk"]) => {
  const approval = demoSnapshot.approvals.find(
    (item) => item.status === "pending" && item.risk === risk
  );
  const agent = approval && demoSnapshot.agents.find((item) => item.id === approval.agentId);
  if (!approval || !agent) throw new Error(`demo data has no agent awaiting a ${risk} request`);
  return { approval, agent };
};

const noop = () => undefined;
const resolveNoop: ResolveApproval = () => Promise.resolve(false);

const renderDrawer = (
  agent: (typeof demoSnapshot.agents)[number],
  onResolve: ResolveApproval,
  readOnly = false,
  overrides: { onClose?: () => void; approvals?: Approval[] } = {}
) =>
  render(
    <AgentDetail
      agent={agent}
      agents={demoSnapshot.agents}
      approvals={overrides.approvals ?? demoSnapshot.approvals}
      events={demoSnapshot.events}
      readOnly={readOnly}
      onClose={overrides.onClose ?? noop}
      onOpenAgent={noop}
      onControl={noop}
      onResolve={onResolve}
      onCopy={noop}
    />
  );

const approvalFor = (agent: Agent, risk: Approval["risk"] = "medium"): Approval => ({
  id: `test-${agent.id}`,
  agentId: agent.id,
  provider: agent.provider,
  sessionId: "9f2c4b1d-8a3e-4c5f-9b7d-0e1a2b3c4d5e",
  tool: "Bash",
  command: "pnpm vitest run src/components",
  reason: "运行组件测试以验证改动",
  risk,
  cwd: agent.projectPath,
  createdAt: new Date().toISOString(),
  expiresAt: null,
  status: "pending"
});

describe("AgentDetail inline approvals", () => {
  it("approves a high-risk request only on a second, deliberate click", async () => {
    const { agent } = agentAwaiting("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    renderDrawer(agent, onResolve);

    fireEvent.click(screen.getByRole("button", { name: /批准/ }));
    fireEvent.click(screen.getByRole("button", { name: /再次点击确认批准/ }));
    expect(onResolve).not.toHaveBeenCalled();

    await wait(400);
    fireEvent.click(screen.getByRole("button", { name: /再次点击确认批准/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][1]).toBe("approved");
  });

  it("approves a lower-risk request in one click and locks every request while it is in flight", () => {
    const { agent } = agentAwaiting("medium");
    const onResolve = vi.fn<ResolveApproval>(() => new Promise<boolean>(() => undefined));
    renderDrawer(agent, onResolve);

    fireEvent.click(screen.getByRole("button", { name: /批准/ }));
    fireEvent.click(screen.getByRole("button", { name: /批准/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /批准/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("announces the armed decision through a live region", () => {
    const { agent } = agentAwaiting("high");
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true));

    expect(screen.queryByText(/已进入二次确认/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /批准/ }));
    expect(screen.getByText(/已进入二次确认/)).toBeTruthy();
  });

  it("disables the decisions and the stop control in read-only mode", () => {
    const { agent } = agentAwaiting("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    renderDrawer(agent, onResolve, true);

    expect((screen.getByRole("button", { name: /批准/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /停止/ }) as HTMLButtonElement).disabled).toBe(true);
    const note = document.getElementById(
      screen.getByRole("button", { name: /批准/ }).getAttribute("aria-describedby") ?? ""
    );
    expect(note?.textContent).toContain("只读模式已开启");
    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("keeps decisions available while every adapter leaves approve=false", () => {
    // Real adapters report `approve: false`; the hook/HTTP approval channel is
    // what accepts decisions, so gating on that capability would break the
    // only approval path in production.
    const agent = demoSnapshot.agents.find((item) => !item.capabilities.approve);
    if (!agent) throw new Error("demo data has no agent without the approve capability");
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true), false, {
      approvals: [approvalFor(agent)]
    });

    expect((screen.getByRole("button", { name: /批准/ }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows the approval context: project, full session id and the risk reason", () => {
    const { agent } = agentAwaiting("high");
    const approval = demoSnapshot.approvals.find(
      (item) => item.status === "pending" && item.risk === "high"
    ) as Approval;
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true));

    const inline = document.querySelector(".inline-approval");
    expect(inline?.textContent).toContain(agent.project);
    expect(inline?.textContent).toContain(approval.sessionId);
    expect(inline?.textContent).toContain("高风险");
    expect(inline?.querySelector('[aria-label="复制完整 Session ID"]')).toBeTruthy();
  });
});

describe("AgentDetail dialog semantics and focus", () => {
  it("is a labelled modal dialog named by the agent title", () => {
    const { agent } = agentAwaiting("high");
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true));

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy as string)?.textContent).toBe(agent.name);
    expect(document.querySelector(".drawer-scrim")?.getAttribute("tabindex")).toBe("-1");
  });

  it("keeps Shift+Tab inside the drawer when the drawer container itself is focused", () => {
    const { agent } = agentAwaiting("high");
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true));

    const drawer = document.querySelector<HTMLElement>(".agent-drawer");
    if (!drawer) throw new Error("drawer not rendered");
    expect(document.activeElement).toBe(drawer);

    fireEvent.keyDown(drawer, { key: "Tab", shiftKey: true });
    expect(drawer.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(drawer);

    // Tab from the last control wraps back to the first control, still inside.
    const focusables = Array.from(
      drawer.querySelectorAll<HTMLElement>(
        "button:not([disabled]), a[href], [tabindex]:not([tabindex='-1'])"
      )
    );
    fireEvent.keyDown(focusables[focusables.length - 1], { key: "Tab" });
    expect(drawer.contains(document.activeElement)).toBe(true);
  });

  it("closes on Escape through the focus trap", () => {
    const { agent } = agentAwaiting("high");
    const onClose = vi.fn();
    renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true), false, { onClose });

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("returns focus to the element that opened the drawer", () => {
    const opener = document.createElement("button");
    opener.textContent = "打开详情";
    document.body.appendChild(opener);
    opener.focus();

    const { agent } = agentAwaiting("high");
    const { unmount } = renderDrawer(agent, vi.fn<ResolveApproval>().mockResolvedValue(true));
    expect(document.activeElement).not.toBe(opener);

    unmount();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("starts a switched agent at the top instead of reusing the previous offset", () => {
    const parent = demoSnapshot.agents.find((item) =>
      demoSnapshot.agents.some((child) => child.parentId === item.id)
    );
    const child = parent && demoSnapshot.agents.find((item) => item.parentId === parent.id);
    if (!parent || !child) throw new Error("demo data has no parent/subagent pair");

    const view = renderDrawer(parent, resolveNoop);
    const scroller = document.querySelector<HTMLElement>(".drawer-scroll");
    if (!scroller) throw new Error("drawer scroll container missing");
    scroller.scrollTop = 320;

    view.rerender(
      <AgentDetail
        agent={child}
        agents={demoSnapshot.agents}
        approvals={demoSnapshot.approvals}
        events={demoSnapshot.events}
        onClose={noop}
        onOpenAgent={noop}
        onControl={noop}
        onResolve={resolveNoop}
        onCopy={noop}
      />
    );
    expect(document.querySelector<HTMLElement>(".drawer-scroll")?.scrollTop).toBe(0);
  });
});

describe("AgentDetail copy and capabilities", () => {
  it("labels the project with its compact path and keeps the full path in the title", () => {
    const { agent } = agentAwaiting("high");
    renderDrawer(agent, resolveNoop);

    const project = Array.from(document.querySelectorAll<HTMLElement>(".meta-label")).find(
      (label) => label.textContent === "项目"
    );
    expect(project).toBeTruthy();
    const link = document.querySelector<HTMLButtonElement>(".meta-link");
    expect(link?.textContent).toContain(compactPath(agent.projectPath));
    expect(link?.getAttribute("title")).toBe(agent.projectPath);
  });

  it("shows the reasoning effort in Chinese", () => {
    const { agent } = agentAwaiting("high");
    renderDrawer(agent, resolveNoop);
    expect(document.querySelector(".model-profile-hint")?.textContent).toContain("推理深度");
    expect(document.querySelector(".model-profile-hint")?.textContent).toMatch(/推理深度 (低|中|高|最高)/);
  });

  it("uses the 子 Agent wording", () => {
    const parent = demoSnapshot.agents.find((item) =>
      demoSnapshot.agents.some((child) => child.parentId === item.id)
    );
    if (!parent) throw new Error("demo data has no parent agent");
    renderDrawer(parent, resolveNoop);
    expect(screen.getAllByText("子 Agent").length).toBeGreaterThan(0);
  });

  it("disables the footer actions the adapter cannot perform, with a reason", () => {
    const agent = demoSnapshot.agents.find((item) => !item.capabilities.stop);
    if (!agent) throw new Error("demo data has no agent without the stop capability");
    renderDrawer(agent, resolveNoop);

    const stop = screen.getByRole("button", { name: "停止" }) as HTMLButtonElement;
    expect(stop.disabled).toBe(true);
    expect(stop.getAttribute("title")).toContain("不支持停止");
  });

  it("requires the resume capability before offering resume", () => {
    const agent = demoSnapshot.agents.find(
      (item) => item.status !== "working" && !item.capabilities.resume
    );
    if (!agent) throw new Error("demo data has no idle agent without the resume capability");
    renderDrawer(agent, resolveNoop);

    const resume = screen.getByRole("button", { name: "恢复" }) as HTMLButtonElement;
    expect(resume.disabled).toBe(true);
    expect(resume.getAttribute("title")).toContain("不支持恢复");
  });

  it("disables opening the project folder when the adapter cannot", () => {
    const { agent } = agentAwaiting("high");
    const limited: Agent = {
      ...agent,
      capabilities: { ...agent.capabilities, openFolder: false }
    };
    renderDrawer(limited, resolveNoop);

    const footer = Array.from(document.querySelectorAll<HTMLButtonElement>(".drawer-foot button")).find(
      (button) => button.textContent?.includes("打开项目目录")
    );
    expect(footer?.disabled).toBe(true);
    expect(footer?.getAttribute("title")).toContain("不支持打开项目目录");
    const metaLink = document.querySelector<HTMLButtonElement>(".meta-link");
    expect(metaLink?.disabled).toBe(true);
    expect(metaLink?.getAttribute("title")).toContain("不支持打开项目目录");
  });
});
