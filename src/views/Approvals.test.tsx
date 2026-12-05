// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Approval, DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { SETTLE_MS } from "../components/confirm";
import { Approvals } from "./Approvals";
import { Sessions } from "./Sessions";

afterEach(cleanup);

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const snapshotWith = (settings: Partial<DashboardSnapshot["settings"]> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  settings: { ...demoSnapshot.settings, ...settings }
});

type ResolveApproval = (approval: Approval, decision: "approved" | "denied") => Promise<boolean>;

const pendingApproval = (risk: Approval["risk"]) => {
  const approval = demoSnapshot.approvals.find(
    (item) => item.status === "pending" && item.risk === risk
  );
  if (!approval) throw new Error(`demo data has no pending ${risk} request`);
  return approval;
};

const activeId = () =>
  document.querySelector<HTMLElement>(".approval-list-item.is-active")?.dataset.approvalId;

const noop = () => undefined;

describe("Approvals", () => {
  it("approves a high-risk request only after two deliberate clicks", async () => {
    const high = pendingApproval("high");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={high.id} />);

    const approve = screen.getByRole("button", { name: /批准并继续/ });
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

    fireEvent.click(screen.getByRole("button", { name: /批准并继续/ }));
    fireEvent.click(screen.getByRole("button", { name: /config\/limits\.yaml/ }));

    expect(onResolve).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /批准并继续/ })).toBeTruthy();
  });

  it("approves a lower-risk request in one click and locks the buttons while it is in flight", () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>(() => new Promise<boolean>(() => undefined));
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    const approve = screen.getByRole("button", { name: /批准并继续/ });
    fireEvent.click(approve);
    fireEvent.click(approve);
    fireEvent.click(approve);

    expect(onResolve).toHaveBeenCalledTimes(1);
    expect(onResolve.mock.calls[0][0].id).toBe(medium.id);
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the lock for a moment after a decision, so an extra click cannot reach the next request", async () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(true);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /批准并继续/ }));
    expect(onResolve).toHaveBeenCalledTimes(1);

    // The panel has moved on, but both decisions stay locked while the result is shown.
    await waitFor(() => expect(screen.getByRole("button", { name: /已批准/ })).toBeTruthy());
    const done = screen.getByRole("button", { name: /已批准/ }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.click(done);
    expect(onResolve).toHaveBeenCalledTimes(1);

    await wait(SETTLE_MS + 150);
    fireEvent.click(screen.getByRole("button", { name: /拒绝/ }));
    expect(onResolve).toHaveBeenCalledTimes(2);
    expect(onResolve.mock.calls[1][0].id).not.toBe(medium.id);
    expect(onResolve.mock.calls[1][1]).toBe("denied");
  });

  it("returns to a request whose decision the gateway did not accept", async () => {
    const medium = pendingApproval("medium");
    const onResolve = vi.fn<ResolveApproval>().mockResolvedValue(false);
    render(<Approvals snapshot={snapshotWith()} onResolve={onResolve} onOpenAgent={noop} focusId={medium.id} />);

    fireEvent.click(screen.getByRole("button", { name: /批准并继续/ }));
    expect(activeId()).not.toBe(medium.id);

    await waitFor(() => expect(activeId()).toBe(medium.id));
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

    fireEvent.click(screen.getByRole("button", { name: /批准并继续/ }));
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

    const approve = screen.getByRole("button", { name: /批准并继续/ }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approve.title).toBe("只读模式下不能处理审批");
    expect((screen.getByRole("button", { name: /拒绝/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/只读模式已开启/)).toBeTruthy();
    expect(screen.getByText("只读模式下不可用")).toBeTruthy();
    fireEvent.keyDown(window, { key: "a" });
    expect(onResolve).not.toHaveBeenCalled();
  });
});

describe("Sessions source filter", () => {
  it("reads the filter shared with the sidebar and writes changes back to it", () => {
    const onProviderChange = vi.fn();
    const { rerender } = render(
      <Sessions
        snapshot={snapshotWith()}
        activeProvider={null}
        onProviderChange={onProviderChange}
        onOpenAgent={noop}
        onControl={noop}
      />
    );

    const select = screen.getByLabelText("按来源筛选") as HTMLSelectElement;
    expect(select.value).toBe("all");
    fireEvent.change(select, { target: { value: "codex" } });
    expect(onProviderChange).toHaveBeenCalledWith("codex");

    rerender(
      <Sessions
        snapshot={snapshotWith()}
        activeProvider="codex"
        onProviderChange={onProviderChange}
        onOpenAgent={noop}
        onControl={noop}
      />
    );
    expect(select.value).toBe("codex");
    expect(screen.getByText(/显示 1 \/ 10 个会话/)).toBeTruthy();
  });

  it("counts only the filtered source in the heading", () => {
    const codex = demoSnapshot.agents.filter((agent) => agent.provider === "codex").length;
    render(
      <Sessions
        snapshot={snapshotWith()}
        activeProvider="codex"
        onProviderChange={() => undefined}
        onOpenAgent={noop}
        onControl={noop}
      />
    );
    expect(screen.getByText(new RegExp(`${codex} 个会话.*Codex CLI`))).toBeTruthy();
  });
});
