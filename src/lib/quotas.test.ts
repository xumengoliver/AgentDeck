import { describe, expect, it } from "vitest";
import { quotaTinyText, quotaValueText } from "./quotas";

describe("quota formatting", () => {
  it("shows account balances directly", () => {
    const quota = {
      id: "dsh-balance",
      label: "账户余额",
      usedPct: 0,
      detail: "¥231.72",
      kind: "balance" as const
    };
    expect(quotaValueText(quota)).toBe("¥231.72");
    expect(quotaTinyText(quota)).toBe("账户余额 ¥231.72");
  });

  it("turns plan token details into a compact remaining value", () => {
    const quota = {
      id: "zcode-plan",
      label: "GLM-5.4 · 日额度",
      usedPct: 25,
      detail: "剩余 225万 / 300万",
      kind: "credits" as const
    };
    expect(quotaValueText(quota)).toBe("剩225万");
    expect(quotaTinyText(quota)).toBe("GLM-5.4 剩225万");
  });

  it("keeps percentage limits for Claude/Codex windows", () => {
    const quota = {
      id: "five_hour",
      label: "5 小时窗口",
      usedPct: 42,
      kind: "session" as const
    };
    expect(quotaValueText(quota)).toBe("42%");
    expect(quotaTinyText(quota)).toBe("5 小时 42%");
  });
});
