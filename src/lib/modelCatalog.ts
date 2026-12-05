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

export interface CatalogFile {
  version: number;
  updatedAt: string;
  defaultProfile: ModelProfile;
  providers: Record<string, ModelProfile>;
  models: ModelEntry[];
}

export interface ResolvedModelProfile extends ModelProfile {
  provider: string;
  model: string;
  matched: "model" | "provider" | "default" | "custom";
  updatedAt: string;
}

export interface CatalogUpdateResult {
  updated: boolean;
  version: number;
  updatedAt: string;
  error?: string;
}

const CATALOG_KEY = "agentdeck:model-catalog";
const CUSTOM_KEY = "agentdeck:model-overrides";
const CHECK_KEY = "agentdeck:model-catalog-check";
const REMOTE_URL = "https://raw.githubusercontent.com/xumengoliver/AgentDeck/main/src/modelCatalog.json";
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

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

const bundledCatalog = rawCatalog as CatalogFile;
let activeCatalog: CatalogFile = loadStoredCatalog() ?? bundledCatalog;
let customModels: ModelEntry[] = loadCustomModels();
let revision = 0;
const listeners = new Set<() => void>();

function isCatalog(value: unknown): value is CatalogFile {
  if (!value || typeof value !== "object") return false;
  const catalog = value as Partial<CatalogFile>;
  return (
    typeof catalog.version === "number" &&
    typeof catalog.updatedAt === "string" &&
    !!catalog.defaultProfile &&
    typeof catalog.defaultProfile.contextWindow === "number" &&
    typeof catalog.defaultProfile.maxOutput === "number" &&
    typeof catalog.defaultProfile.recommendedInput === "number" &&
    !!catalog.providers &&
    typeof catalog.providers === "object" &&
    Array.isArray(catalog.models)
  );
}

function isModelEntry(value: unknown): value is ModelEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<ModelEntry>;
  return (
    typeof entry.provider === "string" &&
    typeof entry.model === "string" &&
    typeof entry.contextWindow === "number" &&
    typeof entry.maxOutput === "number" &&
    typeof entry.recommendedInput === "number" &&
    typeof entry.reasoningEffort === "string" &&
    Array.isArray(entry.reasoningLevels) &&
    Array.isArray(entry.aliases)
  );
}

function loadStoredCatalog(): CatalogFile | null {
  try {
    const value = localStorage.getItem(CATALOG_KEY);
    if (!value) return null;
    const parsed: unknown = JSON.parse(value);
    return isCatalog(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function loadCustomModels(): ModelEntry[] {
  try {
    const value = localStorage.getItem(CUSTOM_KEY);
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter(isModelEntry).map((entry) => ({ ...entry, source: "custom" })) : [];
  } catch {
    return [];
  }
}

function persistCustom() {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(customModels));
  } catch {
    // Storage may be unavailable in private browser contexts.
  }
}

function emit() {
  revision += 1;
  for (const listener of listeners) listener();
}

export function subscribeModelCatalog(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getModelCatalogRevision(): number {
  return revision;
}

export function getModelCatalog(): CatalogFile {
  return activeCatalog;
}

export function getCustomModels(): ModelEntry[] {
  return customModels;
}

export function lastCatalogCheck(): string | null {
  try {
    return localStorage.getItem(CHECK_KEY);
  } catch {
    return null;
  }
}

export function normalizeProvider(provider: string): string {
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

function matchModel(entries: ModelEntry[], provider: string, model: string): ModelEntry | undefined {
  const normalizedProvider = normalizeProvider(provider);
  const normalizedModel = normalizeModelName(model);
  const exact = entries.find(
    (entry) =>
      normalizeProvider(entry.provider) === normalizedProvider &&
      (normalizeModelName(entry.model) === normalizedModel ||
        entry.aliases.some((alias) => normalizeModelName(alias) === normalizedModel))
  );
  if (exact) return exact;
  return entries.find(
    (entry) =>
      normalizeProvider(entry.provider) === normalizedProvider &&
      (normalizedModel.startsWith(normalizeModelName(entry.model)) ||
        entry.aliases.some((alias) => normalizedModel.startsWith(normalizeModelName(alias))))
  );
}

export function resolveModel(provider: string, model: string): ResolvedModelProfile {
  const normalizedProvider = normalizeProvider(provider);
  const custom = matchModel(customModels, provider, model);
  if (custom) {
    return {
      ...custom,
      source: "custom",
      provider: normalizedProvider,
      matched: "custom",
      updatedAt: activeCatalog.updatedAt
    };
  }
  const entry = matchModel(activeCatalog.models, provider, model);
  if (entry) {
    return { ...entry, provider: normalizedProvider, matched: "model", updatedAt: activeCatalog.updatedAt };
  }
  const providerProfile = activeCatalog.providers[normalizedProvider];
  if (providerProfile) {
    return {
      ...providerProfile,
      provider: normalizedProvider,
      model: model.trim(),
      matched: "provider",
      updatedAt: activeCatalog.updatedAt
    };
  }
  return {
    ...activeCatalog.defaultProfile,
    provider: normalizedProvider,
    model: model.trim(),
    matched: "default",
    updatedAt: activeCatalog.updatedAt
  };
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`;
  if (value >= 1000) return `${Math.round(value / 1000)}K`;
  return String(value);
}

export function profileSourceLabel(profile: Pick<ResolvedModelProfile, "matched" | "source">): string {
  if (profile.matched === "custom") return "自定义配置";
  if (profile.matched === "default") return "默认兜底";
  if (profile.matched === "provider") return `Provider 默认 · ${profile.source}`;
  return profile.source === "official" ? "模型标准 · 官方" : `模型标准 · ${profile.source}`;
}

export function saveCustomModel(entry: ModelEntry): void {
  const normalized: ModelEntry = {
    ...entry,
    provider: normalizeProvider(entry.provider),
    aliases: entry.aliases.length > 0 ? entry.aliases : [entry.model],
    source: "custom"
  };
  customModels = [normalized, ...customModels.filter((item) => !(item.provider === normalized.provider && item.model === normalized.model))];
  persistCustom();
  emit();
}

export function removeCustomModel(provider: string, model: string): void {
  customModels = customModels.filter((item) => !(item.provider === provider && item.model === model));
  persistCustom();
  emit();
}

export function resetCatalogToBundled(): void {
  activeCatalog = bundledCatalog;
  customModels = [];
  try {
    localStorage.removeItem(CATALOG_KEY);
    localStorage.removeItem(CUSTOM_KEY);
  } catch {
    // ignore
  }
  emit();
}

export async function refreshModelCatalog(): Promise<CatalogUpdateResult> {
  try {
    const response = await fetch(`${REMOTE_URL}?_=${Date.now()}`, {
      cache: "no-store",
      headers: { Accept: "application/json" }
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const remote: unknown = await response.json();
    if (!isCatalog(remote)) throw new Error("远端模型配置格式不正确");
    const newer =
      remote.version > activeCatalog.version ||
      (remote.version === activeCatalog.version && remote.updatedAt > activeCatalog.updatedAt);
    if (newer) {
      activeCatalog = remote;
      try {
        localStorage.setItem(CATALOG_KEY, JSON.stringify(remote));
      } catch {
        // ignore
      }
      emit();
    }
    try {
      localStorage.setItem(CHECK_KEY, new Date().toISOString());
    } catch {
      // ignore
    }
    return { updated: newer, version: remote.version, updatedAt: remote.updatedAt };
  } catch (error) {
    return {
      updated: false,
      version: activeCatalog.version,
      updatedAt: activeCatalog.updatedAt,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

/** Check GitHub at most once a day, independent of app releases. */
export async function ensureModelCatalogFresh(): Promise<void> {
  const last = lastCatalogCheck();
  if (last) {
    const checked = Date.parse(last);
    if (Number.isFinite(checked) && Date.now() - checked < CHECK_INTERVAL_MS) return;
  }
  await refreshModelCatalog();
}
