// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { demoSnapshot } from "../demo/demoSnapshot";
import { CommandPalette } from "./CommandPalette";

afterEach(cleanup);

interface PaletteProps {
  open?: boolean;
  onClose?: () => void;
  onAgent?: (agent: (typeof demoSnapshot.agents)[number]) => void;
  onNavigate?: (view: string) => void;
  onRefresh?: () => void;
}

const renderPalette = (props: PaletteProps = {}) => {
  const {
    open = true,
    onClose = () => undefined,
    onAgent = () => undefined,
    onNavigate = () => undefined,
    onRefresh = () => undefined
  } = props;
  return render(
    <CommandPalette
      open={open}
      snapshot={demoSnapshot}
      onClose={onClose}
      onAgent={onAgent as never}
      onNavigate={onNavigate as never}
      onRefresh={onRefresh}
    />
  );
};

const activeOptionId = () =>
  screen.getByRole("combobox").getAttribute("aria-activedescendant") ?? "";

describe("CommandPalette semantics", () => {
  it("exposes a labelled modal dialog and a combobox/listbox selection model", () => {
    renderPalette();

    const dialog = screen.getByRole("dialog", { name: "全局搜索" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.querySelector(".palette-scrim")?.getAttribute("tabindex")).toBe("-1");

    const input = screen.getByRole("combobox", { name: "全局搜索" });
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    const listId = input.getAttribute("aria-controls");
    expect(listId).toBeTruthy();
    const list = document.getElementById(listId as string);
    expect(list?.getAttribute("role")).toBe("listbox");

    const active = activeOptionId();
    expect(active).not.toBe("");
    expect(document.getElementById(active)?.getAttribute("role")).toBe("option");
    expect(document.getElementById(active)?.getAttribute("aria-selected")).toBe("true");
    expect(document.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(1);
    expect(screen.getAllByRole("option")).toHaveLength(13);
  });

  it("renames the navigation group to 页面 and keeps the 操作 group for refresh", () => {
    renderPalette();

    expect(screen.getByRole("group", { name: "页面" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "跳转" })).toBeNull();
    expect(screen.getByRole("group", { name: "操作" })).toBeTruthy();
    expect(screen.getByRole("option", { name: /刷新/ })).toBeTruthy();
  });

  it("moves the active option and its aria-activedescendant with the arrow keys", () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    const first = activeOptionId();

    fireEvent.keyDown(window, { key: "ArrowDown" });
    const second = activeOptionId();
    expect(second).not.toBe(first);
    expect(document.getElementById(second)?.getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById(first)?.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(activeOptionId()).toBe(first);
  });

  it("keeps the highlighted option inside the scroll box and returns to the top", () => {
    renderPalette();
    const body = document.querySelector<HTMLElement>(".palette-body");
    if (!body) throw new Error("palette body missing");
    body.getBoundingClientRect = () =>
      ({ top: 0, bottom: 380, left: 0, right: 560, width: 560, height: 380, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
    const options = Array.from(document.querySelectorAll<HTMLElement>(".palette-option"));
    options.forEach((option, index) => {
      option.getBoundingClientRect = () =>
        ({
          top: index * 60,
          bottom: index * 60 + 40,
          left: 0,
          right: 560,
          width: 560,
          height: 40,
          x: 0,
          y: index * 60,
          toJSON: () => ({})
        }) as DOMRect;
    });

    for (let step = 0; step < 7; step += 1) fireEvent.keyDown(window, { key: "ArrowDown" });
    expect(body.scrollTop).toBeGreaterThan(0);

    for (let step = 0; step < 7; step += 1) fireEvent.keyDown(window, { key: "ArrowUp" });
    expect(body.scrollTop).toBe(0);
  });

  it("announces the result count and suggests clearing a search with no results", () => {
    renderPalette();
    const status = () => document.querySelector('.palette [role="status"]');
    expect(status()?.textContent).toContain("共 13 个结果");

    const input = screen.getByRole("combobox");
    fireEvent.change(input, { target: { value: "会话" } });
    expect(status()?.textContent).toContain("共 ");
    expect(screen.getByRole("group", { name: "页面" })).toBeTruthy();

    fireEvent.change(input, { target: { value: "zzzz" } });
    expect(status()?.textContent).toBe("没有找到结果");
    expect(screen.getByText(/没有找到「zzzz」/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "清除搜索" }));
    expect((input as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByRole("option")).toHaveLength(13);
  });

  it("explains that the agent list is truncated and how to narrow it", () => {
    renderPalette();
    expect(screen.getByText(/显示前 6 个会话，输入更多筛选/)).toBeTruthy();
  });

  it("leaves Enter and the arrow keys to the IME while composing", () => {
    const onAgent = vi.fn();
    const onClose = vi.fn();
    renderPalette({ onAgent, onClose });
    const input = screen.getByRole("combobox");
    const first = activeOptionId();

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, isComposing: true }));
    expect(activeOptionId()).toBe(first);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }));
    expect(onAgent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("activates the highlighted option on Enter", () => {
    const onAgent = vi.fn();
    const onClose = vi.fn();
    renderPalette({ onAgent, onClose });

    fireEvent.keyDown(window, { key: "Enter" });
    expect(onAgent).toHaveBeenCalledTimes(1);
    expect(onAgent).toHaveBeenCalledWith(demoSnapshot.agents[0]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and returns focus to the search trigger it was opened from", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "搜索";
    document.body.appendChild(trigger);
    trigger.focus();

    const onClose = vi.fn();
    const { rerender } = renderPalette({ onClose });
    expect(document.activeElement).toBe(screen.getByRole("combobox"));

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <CommandPalette
        open={false}
        snapshot={demoSnapshot}
        onClose={onClose}
        onAgent={() => undefined}
        onNavigate={() => undefined}
        onRefresh={() => undefined}
      />
    );
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("shows the platform shortcut and exposes it through aria-keyshortcuts", () => {
    renderPalette();
    const input = screen.getByRole("combobox");
    expect(input.getAttribute("aria-keyshortcuts")).toMatch(/Control\+K|Meta\+K/);
    const brand = document.querySelector(".palette-foot-brand");
    expect(brand?.textContent).toMatch(/(⌘|Ctrl)K? 全局搜索|⌘.*K.*全局搜索|Ctrl.*K.*全局搜索/);
  });
});
