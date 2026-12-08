import { describe, expect, it } from "vitest";
import {
  defaultDisplaySettings,
  displayAddress,
  formatPollAge,
  generateDisplayToken,
  moveDisplayPage,
  normalizeDisplaySettings,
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

  it("moves a page one slot at a time and ignores the ends of the list", () => {
    const base = normalizeDisplaySettings({ pages: ["overview", "progress", "tasks"] });
    expect(moveDisplayPage(base, "tasks", -1).pages).toEqual(["overview", "tasks", "progress"]);
    expect(moveDisplayPage(base, "overview", -1)).toBe(base);
    expect(moveDisplayPage(base, "tasks", 1)).toBe(base);
    expect(moveDisplayPage(base, "clock", 1)).toBe(base);
  });

  it("generates 16-character URL-safe tokens that differ from each other", () => {
    const token = generateDisplayToken();
    expect(token).toHaveLength(16);
    expect(token).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(token).not.toBe(generateDisplayToken());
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
