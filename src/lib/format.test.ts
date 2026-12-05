import { describe, expect, it } from "vitest";
import { cacheHitRate, compactNumber, money, pct, resetCountdown } from "./format";

describe("format helpers", () => {
  it("compacts token counts", () => {
    expect(compactNumber(999)).toBe("999");
    expect(compactNumber(1_540)).toBe("1.5K");
    expect(compactNumber(2_200_000)).toBe("2.2M");
  });

  it("formats costs and percentages", () => {
    expect(money(null)).toBe("—");
    expect(money(0.034)).toBe("$0.034");
    expect(money(12.3)).toBe("$12.30");
    expect(pct(-10)).toBe(0);
    expect(pct(103)).toBe(100);
    expect(pct(42.6)).toBe(43);
  });

  it("computes prompt cache hit rate", () => {
    expect(cacheHitRate({ input: 300, cached: 700 })).toBe(70);
    expect(cacheHitRate({ input: 0, cached: 0 })).toBeNull();
  });

  it("renders quota reset countdowns", () => {
    const future = new Date(Date.now() + 90_000).toISOString();
    expect(resetCountdown(future)).toContain("分钟");
    expect(resetCountdown(null)).toBe("");
  });

});
