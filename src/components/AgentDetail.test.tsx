// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Approval } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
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

const renderDrawer = (agent: (typeof demoSnapshot.agents)[number], onResolve: ResolveApproval, readOnly = false) =>
  render(
    <AgentDetail
      agent={agent}
      agents={demoSnapshot.agents}
      approvals={demoSnapshot.approvals}
      events={demoSnapshot.events}
      readOnly={readOnly}
      onClose={noop}
      onOpenAgent={noop}
      onControl={noop}
      onResolve={onResolve}
      onCopy={noop}
    />
  );

describe("AgentDetail inline approvals", () => {
  it("approves a high-risk request only on a second, deliberate click", async () => {
    const { agent } = agentAwaiting("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    renderDrawer(agent, onResolve);

    fireEvent.click(screen.getByRole("button", { name: /批准执行/ }));
    fireEvent.click(screen.getByRole("button", { name: /再次点击确认/ }));
    expect(onResolve).not.toHaveBeenCalled();

    await wait(400);
    fireEvent.click(screen.getByRole("button", { name: /再次点击确认/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][1]).toBe("approved");
  });

  it("approves a lower-risk request in one click and locks every request while it is in flight", () => {
    const { agent } = agentAwaiting("medium");
    const onResolve = vi.fn<ResolveApproval>(() => new Promise<boolean>(() => undefined));
    renderDrawer(agent, onResolve);

    fireEvent.click(screen.getByRole("button", { name: /批准执行/ }));
    fireEvent.click(screen.getByRole("button", { name: /批准执行/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /批准执行/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("disables the decisions and the stop control in read-only mode", () => {
    const { agent } = agentAwaiting("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    renderDrawer(agent, onResolve, true);

    expect((screen.getByRole("button", { name: /批准执行/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "停止" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).not.toHaveBeenCalled();
  });
});
