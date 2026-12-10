// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Integrations } from "./Integrations";

afterEach(cleanup);

const snapshotWith = (overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  ...overrides
});

const renderPage = (snapshot: DashboardSnapshot = snapshotWith(), readOnly = false) => {
  const handlers = {
    onInstall: vi.fn(),
    onUninstall: vi.fn(),
    onCopy: vi.fn(),
    onOpenPath: vi.fn(),
    onOpenSettingsSection: vi.fn()
  };
  render(
    <Integrations
      snapshot={
        readOnly ? { ...snapshot, settings: { ...snapshot.settings, readOnly: true } } : snapshot
      }
      {...handlers}
    />
  );
  return handlers;
};

const cardNames = () =>
  Array.from(document.querySelectorAll(".integration-identity h3")).map((node) => node.textContent);

const gatewayStats = () =>
  Array.from(document.querySelectorAll(".gateway-stat")).map((node) =>
    (node.textContent ?? "").replace(/\s+/g, "")
  );

describe("Integrations", () => {
  it("counts only connected adapters as ready and lists needs_setup separately", () => {
    const connected = demoSnapshot.integrations.filter((item) => item.status === "connected").length;
    const needsSetup = demoSnapshot.integrations.filter((item) => item.status === "needs_setup").length;
    renderPage();

    const stats = gatewayStats();
    expect(stats.some((stat) => stat.includes(`已接入${connected}/${demoSnapshot.integrations.length}`))).toBe(true);
    expect(stats.some((stat) => stat.includes(`待配置${needsSetup}`))).toBe(true);
    // P2-8: the duplicate heading pills are gone; only the gateway banner counts.
    expect(screen.queryByText(/个适配器就绪/)).toBeNull();
    expect(screen.queryByText(/覆盖 \d+ 个会话/)).toBeNull();
    expect(screen.getByRole("button", { name: /账号与 Key/ })).toBeTruthy();
  });

  it("puts adapters that need action before the ones that already work", () => {
    renderPage();
    expect(cardNames()[0]).toBe("ZCode");
    expect(cardNames()[1]).toBe("Cursor");
    expect(cardNames().indexOf("Claude Code")).toBeGreaterThan(1);
  });

  it("uses the configured gateway port in the copyable examples", () => {
    const snapshot = snapshotWith({ server: { ...demoSnapshot.server, port: 48000 } });
    renderPage(snapshot);

    expect(screen.getByText("http://127.0.0.1:48000")).toBeTruthy();
    const events = document.querySelector(".api-code code")?.textContent ?? "";
    expect(events).toContain("http://127.0.0.1:48000/api/v1/events");

    fireEvent.click(screen.getByRole("tab", { name: /Hook 转发/ }));
    const hooks = document.querySelector(".api-code code")?.textContent ?? "";
    expect(hooks).toContain("http://127.0.0.1:48000/hooks/claude");
    expect(hooks).not.toContain("47823");
  });

  it("opens the data directory instead of the home directory", () => {
    const handlers = renderPage();
    fireEvent.click(screen.getByRole("button", { name: /打开数据目录/ }));
    expect(handlers.onOpenPath).toHaveBeenCalledWith("~/.agentdeck");

    fireEvent.click(screen.getByRole("button", { name: /查看数据目录/ }));
    expect(handlers.onOpenPath).toHaveBeenLastCalledWith("~/.agentdeck");
  });

  it("shows adapter states as text, not as disabled buttons", () => {
    renderPage();
    expect(screen.queryByRole("button", { name: /未检测到/ })).toBeNull();
    expect(screen.getByText("未检测到本机安装")).toBeTruthy();
    // The state itself still appears on the card.
    expect(screen.getAllByText("未检测到").length).toBeGreaterThan(0);
  });

  it("explains unsupported adapters with a status note plus a docs link", () => {
    const snapshot = snapshotWith({
      integrations: demoSnapshot.integrations.map((integration) =>
        integration.id === "cursor" ? { ...integration, status: "unsupported" as const } : integration
      )
    });
    renderPage(snapshot);
    expect(screen.getByText("暂不支持自动接入")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /暂不支持/ })).toBeNull();
    expect(screen.getAllByRole("link", { name: /文档/ }).length).toBeGreaterThan(0);
  });

  it("marks the selected code tab for assistive technology", () => {
    renderPage();
    const eventsTab = screen.getByRole("tab", { name: /通用事件/ });
    const hooksTab = screen.getByRole("tab", { name: /Hook 转发/ });
    expect(eventsTab.getAttribute("aria-selected")).toBe("true");
    expect(hooksTab.getAttribute("aria-selected")).toBe("false");
    fireEvent.click(hooksTab);
    expect(hooksTab.getAttribute("aria-selected")).toBe("true");
    expect(eventsTab.getAttribute("aria-selected")).toBe("false");
  });

  it("disables install and removal actions in read-only mode", () => {
    renderPage(snapshotWith(), true);
    expect((screen.getByRole("button", { name: /重新接入/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /移除接入/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("labels the gateway state and uses Chinese uptime units", () => {
    renderPage();
    expect(screen.getByRole("status").textContent).toContain("网关运行中");
    // 5423s ≈ 1 小时 30 分钟
    expect(screen.getByText("已运行 1 小时 30 分钟")).toBeTruthy();
  });
});
