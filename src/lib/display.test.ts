import { describe, expect, it } from "vitest";
import {
  defaultDisplaySettings,
  displayAddress,
  formatPollAge,
  moveDisplayPage,
  displayDeviceActivity,
  normalizeDisplaySettings,
  sortedDisplayDevices,
  toggleDisplayPage
} from "./display";

describe("display settings", () => {
  it("fills defaults for a settings object without a display section", () => {
    expect(normalizeDisplaySettings(undefined)).toEqual(defaultDisplaySettings());
    expect(normalizeDisplaySettings(null).pages).toHaveLength(6);
  });

  it("drops unknown and duplicate pages while keeping the saved order", () => {
    const settings = normalizeDisplaySettings({
      pages: ["balance", "clock", "balance", "tasks"]
    });
    expect(settings.pages).toEqual(["balance", "clock", "tasks"]);
    expect(settings.enabled).toBe(false);
    expect(settings.pinned).toBeNull();
  });

  it("appends a page when it is switched on and removes it when it is switched off", () => {
    const base = normalizeDisplaySettings({ pages: ["tasks", "balance"] });
    const added = toggleDisplayPage(base, "clock", true);
    expect(added.pages).toEqual(["tasks", "balance", "clock"]);
    expect(toggleDisplayPage(added, "clock", false).pages).toEqual(["tasks", "balance"]);
    expect(toggleDisplayPage(base, "tasks", true)).toBe(base);
  });

  it("returns to rotation when the pinned page is switched off", () => {
    const pinned = { ...defaultDisplaySettings(), pinned: "balance" as const };
    expect(toggleDisplayPage(pinned, "balance", false).pinned).toBeNull();
    expect(toggleDisplayPage(pinned, "clock", false).pinned).toBe("balance");
  });

  it("drops a pin whose page is not in the rotation", () => {
    const off = normalizeDisplaySettings({
      pages: ["overview", "tasks"],
      pinned: "balance"
    });
    expect(off.pinned).toBeNull();
    expect(
      normalizeDisplaySettings({ pages: ["overview", "tasks"], pinned: "tasks" }).pinned
    ).toBe("tasks");
  });

  it("moves a page one slot at a time and ignores the ends of the list", () => {
    const base = normalizeDisplaySettings({ pages: ["overview", "progress", "tasks"] });
    expect(moveDisplayPage(base, "tasks", -1).pages).toEqual(["overview", "tasks", "progress"]);
    expect(moveDisplayPage(base, "overview", -1)).toBe(base);
    expect(moveDisplayPage(base, "tasks", 1)).toBe(base);
    expect(moveDisplayPage(base, "clock", 1)).toBe(base);
  });

  it("labels how recently a paired screen polled", () => {
    const base = { id: "a", name: "AgentDeck-1A2B", ip: "192.168.1.7", pairedAt: "2026-01-01T00:00:00Z" };
    const now = Date.parse("2026-01-01T12:00:00Z");
    expect(displayDeviceActivity({ ...base, lastPollAt: null }, now)).toBe("等待第一次轮询");
    expect(displayDeviceActivity({ ...base, lastPollAt: "2026-01-01T11:59:40Z" }, now)).toBe(
      "20 秒前轮询"
    );
    expect(displayDeviceActivity({ ...base, lastPollAt: "2026-01-01T11:30:00Z" }, now)).toBe(
      "30 分钟前轮询"
    );
    expect(displayDeviceActivity({ ...base, lastPollAt: "2026-01-01T06:00:00Z" }, now)).toBe(
      "6 小时前轮询"
    );
  });

  it("sorts paired screens by their latest poll", () => {
    const devices = [
      { id: "a", name: "a", ip: "", pairedAt: "", lastPollAt: "2026-01-01T10:00:00Z" },
      { id: "b", name: "b", ip: "", pairedAt: "", lastPollAt: "2026-01-01T12:00:00Z" },
      { id: "c", name: "c", ip: "", pairedAt: "", lastPollAt: null }
    ];
    expect(sortedDisplayDevices(devices).map((device) => device.id)).toEqual(["b", "a", "c"]);
  });

  it("only names an address while the feed is running on a known LAN address", () => {
    expect(displayAddress(undefined)).toBeNull();
    expect(displayAddress({ enabled: true, running: false, port: 47824 })).toBeNull();
    expect(
      displayAddress({ enabled: true, running: true, port: 47824, lanIp: null })
    ).toBeNull();
    expect(
      displayAddress({ enabled: true, running: true, port: 47824, lanIp: "192.168.1.20" })
    ).toBe("192.168.1.20:47824");
  });

  it("describes the age of the last poll", () => {
    const now = Date.UTC(2026, 11, 8, 10, 0, 0);
    expect(formatPollAge(null, now)).toBeNull();
    expect(formatPollAge("not a date", now)).toBeNull();
    expect(formatPollAge(new Date(now - 2_000).toISOString(), now)).toBe("刚刚");
    expect(formatPollAge(new Date(now - 42_000).toISOString(), now)).toBe("42 秒前");
    expect(formatPollAge(new Date(now - 180_000).toISOString(), now)).toBe("3 分钟前");
    expect(formatPollAge(new Date(now - 7_200_000).toISOString(), now)).toBe("2 小时前");
  });
});
