// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { DashboardSnapshot } from "../types";
import { demoSnapshot } from "../demo/demoSnapshot";
import { Settings } from "./Settings";

afterEach(cleanup);

const noop = () => undefined;

const snapshotWith = (overrides: Partial<DashboardSnapshot> = {}): DashboardSnapshot => ({
  ...structuredClone(demoSnapshot),
  ...overrides
});

const renderSettings = (overrides: Partial<DashboardSnapshot> = {}) => {
  const onSave = vi.fn<(settings: DashboardSnapshot["settings"]) => Promise<void>>();
  render(
    <Settings
      snapshot={snapshotWith(overrides)}
      onSave={onSave}
      onOpenPath={noop}
      onClearEvents={noop}
      onToast={noop}
      onRefresh={async () => undefined}
    />
  );
  return { onSave };
};

// A page row starts with its own label; matching by substring would also hit
// the descriptions of other rows.
const pageRow = (label: string) =>
  screen.getByRole("listitem", {
    name: (_name, element) => (element.textContent ?? "").startsWith(label)
  });
const portInput = () => screen.queryByRole("spinbutton", { name: "监视屏端口" });

describe("Settings hardware display section", () => {
  it("keeps the section usable when the gateway sends no display settings", () => {
    const settings = { ...demoSnapshot.settings };
    delete settings.display;
    renderSettings({ settings });
    expect(screen.getByRole("switch", { name: "显示总览页面" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "显示时钟页面" })).toBeTruthy();
  });

  it("reveals the feed controls and explains automatic pairing once enabled", () => {
    renderSettings();
    expect(portInput()).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "启用状态推送" }));

    expect(portInput()).toBeTruthy();
    expect(screen.getByText(/自动找到这台电脑/)).toBeTruthy();
    expect(screen.getByText(/192\.168\.4\.1/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("保存设置后生效");
  });

  it("shows the local address and the last poll while a screen is connected", () => {
    renderSettings({
      settings: {
        ...demoSnapshot.settings,
        display: {
          ...demoSnapshot.settings.display!,
          enabled: true,
          devices: [
            {
              id: "dev-1",
              name: "AgentDeck-1A2B",
              ip: "192.168.1.42",
              pairedAt: new Date(Date.now() - 60_000).toISOString(),
              lastPollAt: new Date().toISOString()
            }
          ]
        }
      },
      displayStatus: {
        enabled: true,
        running: true,
        port: 47824,
        lanIp: "192.168.1.20",
        error: null,
        lastPollAt: new Date().toISOString(),
        devices: [
          {
            id: "dev-1",
            name: "AgentDeck-1A2B",
            ip: "192.168.1.42",
            pairedAt: new Date(Date.now() - 60_000).toISOString(),
            lastPollAt: new Date().toISOString()
          }
        ],
        pairingOpensInSecs: null
      }
    });
    expect(screen.getByText("http://192.168.1.20:47824")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("刚刚");
  });

  it("lists the paired screens with their address and last poll", () => {
    renderSettings({
      settings: {
        ...demoSnapshot.settings,
        display: {
          ...demoSnapshot.settings.display!,
          enabled: true,
          devices: [
            {
              id: "dev-1",
              name: "AgentDeck-1A2B",
              ip: "192.168.1.42",
              pairedAt: new Date().toISOString(),
              lastPollAt: new Date().toISOString()
            }
          ]
        }
      },
      displayStatus: {
        enabled: true,
        running: true,
        port: 47824,
        lanIp: "192.168.1.20",
        devices: [
          {
            id: "dev-1",
            name: "AgentDeck-1A2B",
            ip: "192.168.1.42",
            pairedAt: new Date().toISOString(),
            lastPollAt: new Date().toISOString()
          }
        ],
        pairingOpensInSecs: null
      }
    });
    expect(screen.getByText("AgentDeck-1A2B")).toBeTruthy();
    expect(screen.getByText(/192\.168\.1\.42/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /解除配对/ })).toBeTruthy();
  });

  it("offers the pairing window and explains the automatic-pairing switch", () => {
    renderSettings({
      settings: {
        ...demoSnapshot.settings,
        display: { ...demoSnapshot.settings.display!, enabled: true }
      }
    });
    expect(screen.getByRole("button", { name: /开放配对/ })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "允许新屏幕自动配对" })).toBeTruthy();
    expect(screen.getByText(/还没有屏幕配对过/)).toBeTruthy();
  });

  it("reorders the rotation and saves the new page order", async () => {
    const { onSave } = renderSettings();
    expect(within(pageRow("总览")).getByText("1")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "上移进度页面" }));

    expect(within(pageRow("进度")).getByText("1")).toBeTruthy();
    expect(within(pageRow("总览")).getByText("2")).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    await vi.waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const saved = onSave.mock.calls[0][0].display;
    expect(saved?.pages.slice(0, 3)).toEqual(["progress", "overview", "balance"]);
  });

  it("drops a page from the rotation and returns to it when pinned", () => {
    const { onSave } = renderSettings();
    fireEvent.click(screen.getByRole("switch", { name: "显示时钟页面" }));
    fireEvent.change(screen.getByLabelText("显示方式"), { target: { value: "balance" } });
    expect(screen.queryByLabelText("每页停留时间")).toBeNull();

    fireEvent.click(screen.getByRole("switch", { name: "显示余额页面" }));
    expect(screen.getByLabelText("显示方式")).toHaveProperty("value", "");
    expect(screen.getByLabelText("每页停留时间")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "保存设置" }));
    const saved = onSave.mock.calls[0][0].display;
    expect(saved?.pages).not.toContain("clock");
    expect(saved?.pinned).toBeNull();
  });
});
