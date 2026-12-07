// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { ConfirmButton, confirm, useArmedAction, useBusyAction } from "./confirm";
import { Toasts } from "./Toasts";

afterEach(cleanup);

/** Real waits: the confirm logic reads the clock, so faking timers would not reach it. */
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
