// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createPortal } from "react-dom";
import { ConfirmButton, confirm, useArmedAction, useBusyAction } from "./confirm";
import { useDialogFocus } from "./dialogFocus";
import { Toasts } from "./Toasts";

afterEach(cleanup);

/** Real waits: the confirm logic reads the clock, so faking timers would not reach it. */
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function ContainerDialog({ onClose = () => undefined }: { onClose?: () => void }) {
  const ref = useDialogFocus<HTMLDivElement>(onClose, { focusContainer: true });
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="测试对话框">
      <button type="button">第一个</button>
      <button type="button">最后一个</button>
    </div>
  );
}

/** Renders a surface whose focus container is a child of a test-only `.app-body`. */
function HostedDialog({ inner = false }: { inner?: boolean }) {
  const outerRef = useDialogFocus<HTMLDivElement>(() => undefined, { focusContainer: true });
  const innerRef = useDialogFocus<HTMLDivElement>(() => undefined, { focusContainer: true });
  return (
    <>
      <div ref={outerRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="外层">
        <button type="button">外层按钮</button>
      </div>
      {inner && (
        <div ref={innerRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="内层">
          <button type="button">内层按钮</button>
        </div>
      )}
    </>
  );
}

const fixture = (className: string, parent: HTMLElement = document.body) => {
  const element = document.createElement("div");
  element.className = className;
  parent.appendChild(element);
  return element;
};

/** Outer modal renders inside the `.drawer-layer` fixture; the inner one portals to body. */
function LayerInner({ open }: { open: boolean }) {
  const innerRef = useDialogFocus<HTMLDivElement>(() => undefined, { focusContainer: true, open });
  if (!open) return null;
  return createPortal(
    <div ref={innerRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="面板">
      <button type="button">面板按钮</button>
    </div>,
    document.body
  );
}

function LayerHosted({ inner }: { inner: boolean }) {
  const outerRef = useDialogFocus<HTMLDivElement>(() => undefined, { focusContainer: true });
  const layer = document.querySelector<HTMLElement>(".drawer-layer");
  return (
    <>
      {layer &&
        createPortal(
          <div ref={outerRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="抽屉">
            <button type="button">抽屉按钮</button>
          </div>,
          layer
        )}
      <LayerInner open={inner} />
    </>
  );
}

describe("ConfirmButton", () => {
  it("acts only on a second click that comes after the reader has seen the new label", async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmButton confirmLabel="再次点击确认" onConfirm={onConfirm}>
        删除
      </ConfirmButton>
    );

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(onConfirm).not.toHaveBeenCalled();

    // A habitual double click is two clicks in quick succession.
    fireEvent.click(screen.getByRole("button", { name: "再次点击确认" }));
    expect(onConfirm).not.toHaveBeenCalled();

    await wait(400);
    fireEvent.click(screen.getByRole("button", { name: "再次点击确认" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("announces the armed second-click state through a live region", () => {
    render(
      <ConfirmButton confirmLabel="再次点击确认" onConfirm={() => undefined}>
        删除
      </ConfirmButton>
    );

    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(status.textContent).toBe("再次点击确认");
    expect(screen.getByRole("button", { name: "再次点击确认" }).getAttribute("data-confirm-armed")).toBe("true");
  });

  it("resets by itself when the second click comes too late", async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmButton confirmLabel="确认?" confirmWindowMs={60} onConfirm={onConfirm}>
        停止
      </ConfirmButton>
    );

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    await wait(120);
    expect(screen.getByRole("button", { name: "停止" })).toBeTruthy();

    // The confirm window has lapsed, so this click only arms again.
    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("drops an armed confirm when the button becomes disabled", async () => {
    const onConfirm = vi.fn();
    const { rerender } = render(
      <ConfirmButton confirmLabel="确认?" onConfirm={onConfirm}>
        停止
      </ConfirmButton>
    );

    fireEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(screen.getByRole("button", { name: "确认?" })).toBeTruthy();
    rerender(
      <ConfirmButton confirmLabel="确认?" disabled onConfirm={onConfirm}>
        停止
      </ConfirmButton>
    );
    const button = screen.getByRole("button", { name: "停止" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    await wait(400);
    fireEvent.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("floats the confirm label for an icon-only button instead of widening it", async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmButton confirmOverlay confirmLabel="确认停止" onConfirm={onConfirm}>
        <span>■</span>
      </ConfirmButton>
    );

    fireEvent.click(screen.getByRole("button", { name: "■" }));
    const armed = screen.getByRole("button", { name: /确认停止/ });
    // The icon keeps the button's box; only the floating label is visible.
    expect(armed.querySelector(".confirm-idle.is-hidden")).toBeTruthy();
    expect(armed.querySelector(".confirm-label")?.textContent).toBe("确认停止");

    await wait(400);
    fireEvent.click(armed);
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

describe("confirm dialog", () => {
  it("focuses the safe choice, returns focus to its opener and resolves with the choice", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const accepted = confirm({ title: "清空活动记录？", message: "会清除全部事件。", confirmLabel: "清空" });
    await waitFor(() => expect(screen.getByRole("alertdialog")).toBeTruthy());
    // The dialog focuses its safe choice in an effect, which can land a tick
    // after the element is in the DOM.
    await waitFor(() => expect(document.activeElement?.textContent).toBe("取消"));

    fireEvent.click(screen.getByRole("button", { name: "清空" }));
    await expect(accepted).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(document.activeElement).toBe(opener);

    const dismissed = confirm({ title: "删除账号？" });
    await waitFor(() => expect(screen.getByRole("alertdialog")).toBeTruthy());
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    await expect(dismissed).resolves.toBe(false);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("keeps Tab inside the dialog and wraps from either end", async () => {
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const choice = confirm({ title: "删除账号？", confirmLabel: "删除" });
    await waitFor(() => expect(screen.getByRole("alertdialog")).toBeTruthy());
    const cancel = screen.getByRole("button", { name: "取消" });
    const remove = screen.getByRole("button", { name: "删除" });
    await waitFor(() => expect(document.activeElement).toBe(cancel));

    fireEvent.keyDown(cancel, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(remove);
    fireEvent.keyDown(remove, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);

    fireEvent.click(cancel);
    await expect(choice).resolves.toBe(false);
  });

  it("cancels the dialog already on screen when a new request arrives", async () => {
    const first = confirm({ title: "第一个" });
    await waitFor(() => expect(screen.getByRole("alertdialog")).toBeTruthy());
    const second = confirm({ title: "第二个" });

    await expect(first).resolves.toBe(false);
    await waitFor(() => expect(screen.getByRole("alertdialog").textContent).toContain("第二个"));
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await expect(second).resolves.toBe(false);
  });
});

describe("useArmedAction", () => {
  it("arms a key and runs it only on a later second call for that same key", async () => {
    const { result } = renderHook(() => useArmedAction());
    const action = vi.fn();
    act(() => {
      expect(result.current.run("a", true, action)).toBe(false);
    });
    expect(result.current.armedKey).toBe("a");

    // Another key replaces the armed one instead of borrowing its confirmation.
    act(() => {
      expect(result.current.run("b", true, action)).toBe(false);
      // Too soon after arming: still not a confirmation.
      expect(result.current.run("b", true, action)).toBe(false);
    });
    expect(result.current.armedKey).toBe("b");

    await act(async () => {
      await wait(400);
    });
    act(() => {
      expect(result.current.run("b", true, action)).toBe(true);
    });
    expect(action).toHaveBeenCalledTimes(1);
    expect(result.current.armedKey).toBeNull();
  });

  it("drops the armed state when the window lapses, and one-step actions run at once", async () => {
    const { result } = renderHook(() => useArmedAction(60));
    const action = vi.fn();
    act(() => {
      result.current.run("a", true, action);
    });
    await act(async () => {
      await wait(120);
    });
    expect(result.current.armedKey).toBeNull();

    act(() => {
      result.current.run("a", true, action);
      expect(result.current.run("x", false, action)).toBe(true);
    });
    expect(result.current.armedKey).toBeNull();
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe("useBusyAction", () => {
  it("runs one action at a time and holds the lock until the settle time passes", async () => {
    const { result } = renderHook(() => useBusyAction(80));
    const slow = () => new Promise<string>((resolve) => setTimeout(() => resolve("done"), 60));

    let first: Promise<{ ok: true; value: string } | { ok: false }> | undefined;
    await act(async () => {
      first = result.current.run("one", slow);
    });
    expect(result.current.isBusy()).toBe(true);

    let second: { ok: boolean; value?: unknown } | undefined;
    await act(async () => {
      second = await result.current.run("two", async () => "skipped");
    });
    expect(second).toEqual({ ok: false });

    await act(async () => {
      await first;
    });
    expect(result.current.job).toMatchObject({ key: "one", settling: true, value: "done" });
    expect(result.current.isBusy()).toBe(true);

    await act(async () => {
      await wait(150);
    });
    expect(result.current.isBusy()).toBe(false);
    expect(result.current.job).toBeNull();
  });
});

describe("Toasts", () => {
  it("announces errors as alerts and keeps the others polite", () => {
    render(
      <Toasts
        toasts={[
          { id: 1, message: "保存失败", tone: "error" },
          { id: 2, message: "已保存", tone: "success" }
        ]}
        onDismiss={() => undefined}
      />
    );

    expect(screen.getByRole("alert").textContent).toContain("保存失败");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "关闭提示" })).toHaveLength(2);
  });
});

describe("useDialogFocus", () => {
  it("does not let Shift+Tab escape when the modal container itself has focus", () => {
    render(<ContainerDialog />);
    const dialog = screen.getByRole("dialog");
    expect(document.activeElement).toBe(dialog);

    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement?.textContent).toBe("最后一个");
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Tab" });
    expect(document.activeElement?.textContent).toBe("第一个");
  });

  it("pulls focus back into the modal after it escaped to the background", () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    render(<ContainerDialog />);
    outside.focus();
    expect(document.activeElement).toBe(outside);

    fireEvent.keyDown(outside, { key: "Tab" });
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
    outside.remove();
  });

  it("inerts the app chrome and locks page scrolling while open, releasing both on close", () => {
    const topbar = fixture("topbar");
    const appBody = fixture("app-body");
    const main = fixture("main-scroll", appBody);

    const view = render(<ContainerDialog />);
    expect(topbar.hasAttribute("inert")).toBe(true);
    expect(appBody.hasAttribute("inert")).toBe(true);
    expect(main.style.overflow).toBe("hidden");

    view.unmount();
    expect(topbar.hasAttribute("inert")).toBe(false);
    expect(appBody.hasAttribute("inert")).toBe(false);
    expect(main.style.overflow).toBe("");
    topbar.remove();
    appBody.remove();
  });

  it("keeps the background locked while a nested modal is still open", () => {
    const appBody = fixture("app-body");
    const view = render(<HostedDialog inner />);
    expect(appBody.hasAttribute("inert")).toBe(true);

    view.rerender(<HostedDialog inner={false} />);
    expect(appBody.hasAttribute("inert")).toBe(true);

    view.unmount();
    expect(appBody.hasAttribute("inert")).toBe(false);
    appBody.remove();
  });

  it("inerts the modal surface underneath a nested modal and restores it on close", () => {
    const drawerLayer = fixture("drawer-layer");
    const view = render(<LayerHosted inner />);
    expect(drawerLayer.hasAttribute("inert")).toBe(true);

    view.rerender(<LayerHosted inner={false} />);
    expect(drawerLayer.hasAttribute("inert")).toBe(false);

    view.unmount();
    drawerLayer.remove();
  });

  it("falls back to the page heading when the opener unmounted instead of stranding focus", () => {
    const main = document.createElement("main");
    const heading = document.createElement("h1");
    heading.textContent = "会话";
    main.appendChild(heading);
    document.body.appendChild(main);
    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const view = render(<ContainerDialog />);
    opener.remove();
    view.unmount();

    expect(document.activeElement).toBe(heading);
    main.remove();
  });
});
