import rawCatalog from "../modelCatalog.json";

export type ReasoningEffort = "low" | "medium" | "high" | "max";

export interface ModelProfile {
  contextWindow: number;
  maxOutput: number;
  recommendedInput: number;
  reasoningEffort: ReasoningEffort;
  reasoningLevels: string[];
  source: string;
  notes?: string;
}

export interface ModelEntry extends ModelProfile {
  provider: string;
  model: string;
  aliases: string[];
}

interface CatalogFile {
  version: number;
  updatedAt: string;
  defaultProfile: ModelProfile;
  providers: Record<string, ModelProfile>;
  models: ModelEntry[];
}

export interface ResolvedModelProfile extends ModelProfile {
  provider: string;
  model: string;
  matched: "model" | "provider" | "default";
  updatedAt: string;
}

export const modelCatalog = rawCatalog as CatalogFile;

const PROVIDER_ALIASES: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  "codex-cli": "codex",
  dsh: "deepseek",
  deepseek: "deepseek",
  "deepseek-harness": "deepseek",
  zcode: "zcode",
  "z.ai": "zcode",
  zai: "zcode",
  gemini: "gemini",
  "gemini-cli": "gemini",
  kimi: "kimi",
  moonshot: "kimi",
  minimax: "minimax",
  openai: "codex",
  anthropic: "claude",
  generic: "generic"
};

function normalizeProvider(provider: string): string {
  const value = provider.trim().toLowerCase();
  return PROVIDER_ALIASES[value] ?? value;
}

/** Model aliases often include vendor prefixes, dates, and context suffixes. */
export function normalizeModelName(model: string): string {
  return model
    .trim()
    .toLowerCase()
    .split("/")
    .pop()!
    .replace(/@.*$/, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/[-_](20\d{6}|20\d{2}-\d{2}-\d{2})$/, "")
    .replace(/:.*$/, "");
}

export function resolveModel(provider: string, model: string): ResolvedModelProfile {
  const normalizedProvider = normalizeProvider(provider);
  const normalizedModel = normalizeModelName(model);
  const exact = modelCatalog.models.find(
    (entry) =>
      normalizeProvider(entry.provider) === normalizedProvider &&
      (normalizeModelName(entry.model) === normalizedModel ||
        entry.aliases.some((alias) => normalizeModelName(alias) === normalizedModel))
  );
  if (exact) {
    return { ...exact, provider: normalizedProvider, matched: "model", updatedAt: modelCatalog.updatedAt };
  }
  const prefix = modelCatalog.models.find(
    (entry) =>
      normalizeProvider(entry.provider) === normalizedProvider &&
      (normalizedModel.startsWith(normalizeModelName(entry.model)) ||
        entry.aliases.some((alias) => normalizedModel.startsWith(normalizeModelName(alias))))
  );
  if (prefix) {
    return { ...prefix, provider: normalizedProvider, matched: "model", updatedAt: modelCatalog.updatedAt };
  }
  const providerProfile = modelCatalog.providers[normalizedProvider];
  if (providerProfile) {
    return {
      ...providerProfile,
      provider: normalizedProvider,
      model: model.trim(),
      matched: "provider",
      updatedAt: modelCatalog.updatedAt
    };
  }
  return {
    ...modelCatalog.defaultProfile,
    provider: normalizedProvider,
    model: model.trim(),
    matched: "default",
    updatedAt: modelCatalog.updatedAt
  };
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function profileSourceLabel(profile: Pick<ResolvedModelProfile, "matched" | "source">): string {
  if (profile.matched === "default") return "默认兜底";
  if (profile.matched === "provider") return `Provider 默认 · ${profile.source}`;
  return profile.source === "official" ? "模型标准 · 官方" : `模型标准 · ${profile.source}`;
}
