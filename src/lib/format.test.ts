import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cacheHitRate,
  commandKeyLabel,
  compactNumber,
  fullNumber,
  isMacPlatform,
  money,
  pct,
  resetCountdown,
  searchShortcutAria
} from "./format";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("format helpers", () => {
  it("compacts token counts", () => {
    expect(compactNumber(999)).toBe("999");
    expect(compactNumber(1_540)).toBe("1.5K");
    expect(compactNumber(2_200_000)).toBe("2.2M");
  });

  it("compacts token counts at the 1M boundary", () => {
    expect(compactNumber(99_999)).toBe("100K");
    expect(compactNumber(999_000)).toBe("999K");
    expect(compactNumber(999_999)).toBe("1.0M");
    expect(compactNumber(1_000_000)).toBe("1.0M");
    expect(compactNumber(9_999_999)).toBe("10M");
    expect(compactNumber(10_000_000)).toBe("10M");
    expect(compactNumber(-1_500)).toBe("-1.5K");
  });

  it("renders non-finite numbers as a dash", () => {
    expect(compactNumber(Number.NaN)).toBe("—");
    expect(compactNumber(Number.POSITIVE_INFINITY)).toBe("—");
    expect(compactNumber(null)).toBe("—");
    expect(fullNumber(Number.NaN)).toBe("—");
    expect(fullNumber(Number.NEGATIVE_INFINITY)).toBe("—");
    expect(money(Number.NaN)).toBe("—");
    expect(pct(Number.NaN)).toBe(0);
  });

  it("formats costs and percentages", () => {
    expect(money(null)).toBe("—");
    expect(money(0)).toBe("$0.00");
    expect(money(0.034)).toBe("$0.034");
    expect(money(12.3)).toBe("$12.30");
    expect(pct(-10)).toBe(0);
    expect(pct(103)).toBe(100);
    expect(pct(42.6)).toBe(43);
  });

  it("money keeps two decimals above one dollar", () => {
    expect(money(0.9994)).toBe("$0.999");
    expect(money(0.9995)).toBe("$1.00");
    expect(money(1)).toBe("$1.00");
    expect(money(-1.5)).toBe("$-1.50");
  });

  it("computes prompt cache hit rate", () => {
    expect(cacheHitRate({ input: 300, cached: 700 })).toBe(70);
    expect(cacheHitRate({ input: 0, cached: 0 })).toBeNull();
  });

  it("renders quota reset countdowns", () => {
    const future = new Date(Date.now() + 90_000).toISOString();
    expect(resetCountdown(future)).toContain("分钟");
    expect(resetCountdown(null)).toBe("");
    expect(resetCountdown("not-a-date")).toBe("");
  });

  it("labels the search shortcut for the current platform", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh)" });
    expect(isMacPlatform()).toBe(true);
    expect(commandKeyLabel()).toBe("⌘");
    expect(searchShortcutAria()).toBe("Meta+K");

    vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0)" });
    expect(isMacPlatform()).toBe(false);
    expect(commandKeyLabel()).toBe("Ctrl");
    expect(searchShortcutAria()).toBe("Control+K");
  });
});
