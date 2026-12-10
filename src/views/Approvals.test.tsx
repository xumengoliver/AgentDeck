// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Approval, DashboardSnapshot, DeckSettings } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { SETTLE_MS } from "../components/confirm";
import { ApprovalQueue } from "../components/ApprovalQueue";
import { Approvals } from "./Approvals";

afterEach(cleanup);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const snapshotWith = (settings: Partial<DashboardSnapshot["settings"]> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  settings: { ...demoSnapshot.settings, ...settings }
});

const snapshotWithApprovals = (
  approvals: Approval[],
  settings: Partial<DeckSettings> = {}
): DashboardSnapshot => ({
  ...snapshotWith(settings),
  approvals
});

type ResolveApproval = (approval: Approval, decision: "approved" | "denied") => Promise<boolean>;

const pendingApproval = (risk: Approval["risk"]) => {
  const approval = demoSnapshot.approvals.find(
    (item) => item.status === "pending" && item.risk === risk
  );
  if (!approval) throw new Error(`demo data has no pending ${risk} request`);
  return approval;
};

const resolvedApproval = (
  status: Exclude<Approval["status"], "pending">,
  overrides: Partial<Approval> = {}
): Approval => {
  const reference = pendingApproval("high");
  return {
    ...structuredClone(reference),
    id: `ap_${status}`,
    status,
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    expiresAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    ...overrides
  };
};

const activeId = () =>
  document.querySelector<HTMLElement>(".approval-list-item.is-active")?.dataset.approvalId;

const activeElementId = () =>
  (document.activeElement as HTMLElement | null)?.dataset?.approvalId ?? null;

const noop = () => undefined;

const statText = (label: string) =>
  Array.from(document.querySelectorAll(".approval-stat"))
    .find((node) => node.textContent?.includes(label))
    ?.textContent ?? "";

describe("Approvals", () => {
  it("approves a high-risk request only after two deliberate clicks", async () => {
    const high = pendingApproval("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={high.id} />);

    const approve = screen.getByRole("button", { name: /^批准$/ });
    fireEvent.click(approve);
    fireEvent.click(approve);
    expect(onResolve).not.toHaveBeenCalled();

    await wait(400);
    fireEvent.click(screen.getByRole("button", { name: /再次点击确认批准/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][0]).toMatchObject({ id: high.id, risk: "high" });
  });

  it("does not carry an armed high-risk confirm over to another request", () => {
    const high = pendingApproval("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={high.id} />);

    fireEvent.click(screen.getByRole("button", { name: /^批准$/ }));
    fireEvent.click(screen.getByRole("option", { name: /config\/limits\.yaml/ }));

    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^批准$/ })).toBeTruthy();
  });

  it("approves a lower-risk request in one click and locks the buttons while it is in flight", () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>(() => new Promise<boolean>(() => undefined));
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    const approve = screen.getByRole("button", { name: /^批准$/ });
    fireEvent.click(approve);
    fireEvent.click(approve);
    fireEvent.click(approve);

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][0].id).toBe(medium.id);
    expect((screen.getByRole("button", { name: /^拒绝$/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the lock for a moment after a decision, so an extra click cannot reach the next request", async () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /^批准$/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);

    // The panel has moved on, but both decisions stay locked while the result is shown.
    await waitFor(() => expect(screen.getByRole("button", { name: /已批准/ })).toBeTruthy());
    const done = screen.getByRole("button", { name: /已批准/ }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.click(done);
    expect(onResolve).toHaveBeenCalledTimes(1);

    await wait(SETTLE_MS + 150);
    fireEvent.click(screen.getByRole("button", { name: /^拒绝$/ }));
    expect(onResolve).toHaveBeenCalledTimes(2);
    expect(onResolve.mock.calls[1][0].id).not.toBe(medium.id);
    expect(onResolve.mock.calls[1][1]).toBe("denied");
  });

  it("returns to a request whose decision the gateway did not accept", async () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(false);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /^批准$/ }));
    expect(activeId()).not.toBe(medium.id);

    await waitFor(() => expect(activeId()).toBe(medium.id));
    await waitFor(() => expect(screen.getByText(/未能处理 风控规则回归 的请求/)).toBeTruthy());
  });

  it("moves between requests with the arrow keys without deciding anything", () => {
    const high = pendingApproval("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={high.id} />);

    expect(activeId()).toBe(high.id);
    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(activeId()).not.toBe(high.id);
    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(activeId()).toBe(high.id);
    fireEvent.keyDown(window, { key: "ArrowUp", shiftKey: true });
    expect(activeId()).toBe(high.id);
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("focuses a request once and then leaves the selection to the user", () => {
    const high = pendingApproval("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    const onFocusConsumed = vi.fn();
    const { rerender } = render(
      <Approvals
        snapshot={snapshotWith()}
        onResolve={onResolve}
        onOpenAgent={noop}
        focusId={high.id}
        onFocusConsumed={onFocusConsumed}
      />
    );
    expect(onFocusConsumed).toHaveBeenCalledTimes(1);
    expect(activeId()).toBe(high.id);

    // The caller clears the focus; the snapshots that keep arriving must not pull the view back.
    fireEvent.keyDown(window, { key: "ArrowDown" });
    const chosen = activeId();
    expect(chosen).not.toBe(high.id);
    for (let tick = 0; tick < 2; tick += 1) {
      rerender(
        <Approvals
          snapshot={snapshotWith()}
          onResolve={onResolve}
          onOpenAgent={noop}
          focusId={null}
          onFocusConsumed={onFocusConsumed}
        />
      );
    }
    expect(onFocusConsumed).toHaveBeenCalledTimes(1);
    expect(activeId()).toBe(chosen);
  });

  it("still lets the arrow keys move while a decision settles", async () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /^批准$/ }));
    const afterDecision = activeId();
    await waitFor(() => expect(screen.getByRole("button", { name: /已批准/ })).toBeTruthy());

    fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(activeId()).not.toBe(afterDecision);
    // Decisions stay blocked, though.
    fireEvent.keyDown(window, { key: "d" });
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("ignores A/D while blocked, held down or combined with a modifier key", () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    const { rerender } = render(
      <Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} shortcutsBlocked />
    );

    // A drawer or the palette is open behind the shortcut.
    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).not.toHaveBeenCalled();

    rerender(
      <Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />
    );
    fireEvent.keyDown(window, { key: "a", repeat: true });
    fireEvent.keyDown(window, { key: "a", ctrlKey: true });
    fireEvent.keyDown(window, { key: "d", metaKey: true });
    expect(onResolve).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).toHaveBeenCalledTimes(1);
  });

  it("disables every decision in read-only mode and says why", () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(
      <Approvals
        snapshot={snapshotWith({ readOnly: true })}
        onResolve={onResolve}
        onOpenAgent={noop}
        focusId={medium.id}
      />
    );

    const approve = screen.getByRole("button", { name: /^批准$/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approve.title).toBe("只读模式下不能处理审批");
    expect((screen.getByRole("button", { name: /^拒绝$/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/只读模式已开启/)).toBeTruthy();
    expect(screen.getByText("只读模式下不可用")).toBeTruthy();
    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).not.toHaveBeenCalled();
  });

  it("shows an expired request as expired — never as denied and never as a decision", () => {
    render(
      <Approvals
        snapshot={snapshotWithApprovals([resolvedApproval("expired")])}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: /已处理/ }));
    expect(screen.getByText("已自动过期")).toBeTruthy();
    expect(screen.getByText(/请求在有效期内未处理，未作出决定/)).toBeTruthy();
    expect(screen.queryByText("已拒绝执行")).toBeNull();
    expect(screen.queryByText(/Agent 已收到决定/)).toBeNull();
    // The expired entry belongs to the processed group, not the pending one.
    expect(screen.getAllByText("已过期").length).toBeGreaterThan(0);
    expect(screen.getByText(/本次运行已处理 1 项（批准 0 · 拒绝 0 · 过期 1）/)).toBeTruthy();
  });

  it("keeps approved and denied result copy separate", () => {
    render(
      <Approvals
        snapshot={snapshotWithApprovals([resolvedApproval("approved"), resolvedApproval("denied")])}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );

    fireEvent.click(screen.getByRole("tab", { name: /已处理/ }));
    fireEvent.click(screen.getByRole("option", { name: /ap_approved|已批准/ }));
    expect(screen.getByText("已批准执行")).toBeTruthy();
    expect(screen.getByText("Agent 已收到批准结果。")).toBeTruthy();

    const deniedOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (node) => node.dataset.approvalId === "ap_denied"
    );
    expect(deniedOption).toBeTruthy();
    fireEvent.click(deniedOption as HTMLElement);
    expect(screen.getByText("已拒绝执行")).toBeTruthy();
    expect(screen.getByText("Agent 已收到拒绝结果。")).toBeTruthy();
  });

  it("describes the actual approval mode instead of always promising a pause", () => {
    const { rerender } = render(
      <Approvals
        snapshot={snapshotWith({ approvalMode: "ask" })}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );
    expect(screen.getByText(/会在这里暂停，等待你的决定/)).toBeTruthy();
    expect(screen.getByText(/当前：逐项审批/)).toBeTruthy();

    rerender(
      <Approvals
        snapshot={snapshotWith({ approvalMode: "auto" })}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );
    expect(screen.getByText(/自动放行模式下，敏感操作不再等待人工确认/)).toBeTruthy();
    expect(screen.getByText(/当前：自动放行（只记录）/)).toBeTruthy();

    rerender(
      <Approvals
        snapshot={snapshotWith({ approvalMode: "off" })}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );
    expect(screen.getByText(/审批拦截已关闭，不会再产生新的审批请求/)).toBeTruthy();
    expect(screen.getByText(/当前：审批拦截已关闭/)).toBeTruthy();
  });

  it("shows session, project, full Session ID, wait duration and an inferred risk reason", async () => {
    const high = pendingApproval("high");
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    });
    render(<Approvals snapshot={snapshotWith()} onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)} onOpenAgent={noop} focusId={high.id} />);

    // Agent name and project are separate fields (the old UI showed only the project).
    expect(screen.getByRole("heading", { name: "多语言文档站" })).toBeTruthy();
    expect(screen.getByText(high.sessionId)).toBeTruthy();
    expect(screen.getByText("判定依据：包含删除命令、递归处理目录、会清理构建缓存或产物、复合命令串联执行。", { exact: false })).toBeTruthy();
    // Waiting duration uses elapsedSince, never relativeTime().replace("前", "").
    expect(statText("最久等待")).toContain("分钟");
    expect(statText("最久等待")).not.toContain("前");
    expect(screen.getAllByText("已等待").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "复制 Session ID" }));
    await waitFor(() => expect(screen.getByText("已复制 Session ID")).toBeTruthy());
  });

  it("keeps one empty state per area and points the detail pane at the list", () => {
    render(
      <Approvals
        snapshot={snapshotWithApprovals([])}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );

    expect(screen.getByText("没有待审批的请求")).toBeTruthy();
    expect(screen.getByText("从左侧选择一条请求")).toBeTruthy();
    expect(screen.queryByText("所有审批都处理完了")).toBeNull();
    expect(screen.queryByText("审批队列已清空")).toBeNull();
  });

  it("explains the auto/off mode in the detail placeholder as well", () => {
    render(
      <Approvals
        snapshot={snapshotWithApprovals([], { approvalMode: "auto" })}
        onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)}
        onOpenAgent={noop}
      />
    );
    expect(screen.getByText("自动放行模式不会产生新的待审批请求。")).toBeTruthy();
  });

  it("moves focus to the next pending request and announces the outcome", async () => {
    const high = pendingApproval("high");
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /^批准$/ }));
    await waitFor(() => expect(activeElementId()).toBe(high.id));
    await waitFor(() => expect(screen.getByText(/已批准 风控规则回归 的请求/)).toBeTruthy());
  });

  it("exposes tab, list and shortcut semantics", () => {
    const high = pendingApproval("high");
    render(<Approvals snapshot={snapshotWith()} onResolve={vi.fn<ResolveApproval>().mockResolvedValue(true)} onOpenAgent={noop} focusId={high.id} />);

    expect(screen.getByRole("tab", { name: /待审批/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: /已处理/ }).getAttribute("aria-selected")).toBe("false");
    const listbox = screen.getByRole("listbox");
    expect(listbox.getAttribute("aria-keyshortcuts")).toContain("ArrowDown");
    const current = screen.getByRole("option", { name: /rm -rf/ });
    expect(current.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: /^批准$/ }).getAttribute("aria-keyshortcuts")).toBe("A");
    expect(screen.getByRole("button", { name: /^拒绝$/ }).getAttribute("aria-keyshortcuts")).toBe("D");
  });
});

describe("ApprovalQueue", () => {
  it("says there is nothing waiting instead of claiming every Agent is autonomous", () => {
    render(<ApprovalQueue approvals={[]} agents={demoSnapshot.agents} onOpen={noop} />);
    expect(screen.getByText("没有待审批的请求")).toBeTruthy();
    expect(screen.getByText("新的审批请求会实时出现在这里")).toBeTruthy();
    expect(screen.queryByText("所有 Agent 都在自主执行")).toBeNull();
  });

  it("names each queue item with risk, Agent and command, and opens the approvals page", () => {
    const high = pendingApproval("high");
    const onOpen = vi.fn();
    render(<ApprovalQueue approvals={[high]} agents={demoSnapshot.agents} onOpen={onOpen} />);
    const item = screen.getByRole("button", { name: /高风险 · 多语言文档站 · rm -rf .next\/cache/ });
    fireEvent.click(item);
    expect(onOpen).toHaveBeenCalledWith(high);
  });
});

