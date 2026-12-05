import { describe, expect, it } from "vitest";
import { formatTokens, normalizeModelName, resolveModel } from "./modelCatalog";

describe("model catalog", () => {
  it("matches known models and dated aliases", () => {
    const exact = resolveModel("deepseek", "deepseek-v4-pro");
    expect(exact.matched).toBe("model");
    expect(exact.contextWindow).toBe(1000000);
    expect(exact.maxOutput).toBe(384000);
    const dated = resolveModel("dsh", "deepseek-v4-pro-0813");
    expect(dated.contextWindow).toBe(1000000);
  });

  it("resolves current-generation models", () => {
    expect(resolveModel("claude", "claude-opus-5-5").maxOutput).toBe(128000);
    expect(resolveModel("codex", "gpt-6.2-sol").contextWindow).toBe(1050000);
    expect(resolveModel("gemini", "gemini-3-pro").maxOutput).toBe(64000);
    expect(resolveModel("kimi", "kimi-k3.1-pro").maxOutput).toBe(943718);
    expect(resolveModel("minimax", "minimax-m4").maxOutput).toBe(262144);
    const glm = resolveModel("zcode", "glm-5.4");
    expect(glm.contextWindow).toBe(1000000);
    expect(glm.recommendedInput).toBe(500000);
    expect(glm.maxOutput).toBe(128000);
  });

  it("falls back to provider defaults, then global defaults", () => {
    const claude = resolveModel("claude", "claude-future-9");
    expect(claude.matched).toBe("provider");
    expect(claude.contextWindow).toBe(1000000);
    const unknown = resolveModel("unknown-agent", "made-up-model-20261201");
    expect(unknown.matched).toBe("default");
    expect(unknown.contextWindow).toBe(1000000);
    expect(unknown.maxOutput).toBe(128000);
  });

  it("normalizes vendor prefixes, dates and suffixes", () => {
    expect(normalizeModelName("anthropic/claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(normalizeModelName("deepseek-flash:latest")).toBe("deepseek-flash");
    expect(formatTokens(1000000)).toBe("1M");
    expect(formatTokens(384000)).toBe("384K");
  });
});
