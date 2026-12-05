import { useEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  CloudDownload,
  Cpu,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X
} from "lucide-react";
import {
  formatTokens,
  getCustomModels,
  getModelCatalog,
  getModelCatalogRevision,
  lastCatalogCheck,
  profileSourceLabel,
  refreshModelCatalog,
  removeCustomModel,
  resolveModel,
  resetCatalogToBundled,
  saveCustomModel,
  subscribeModelCatalog,
  type ModelEntry,
  type ReasoningEffort
} from "../lib/modelCatalog";
import { cn } from "../lib/format";
import { confirm } from "./confirm";
import { useDialogFocus } from "./dialogFocus";
import "./ModelConfigEntry.css";

const PROVIDERS = ["claude", "codex", "deepseek", "zcode", "gemini", "kimi", "minimax", "generic"];

function emptyModel(): ModelEntry {
  return {
    provider: "generic",
    model: "",
    aliases: [],
    contextWindow: 128000,
    recommendedInput: 96000,
    maxOutput: 16384,
    reasoningEffort: "medium",
    reasoningLevels: ["low", "medium", "high"],
    source: "custom",
    notes: ""
  };
}

function ModelDialog({ onClose }: { onClose: () => void }) {
  const dialogRef = useDialogFocus<HTMLDivElement>(onClose, { focusContainer: true });
  useSyncExternalStore(subscribeModelCatalog, getModelCatalogRevision, getModelCatalogRevision);
  const catalog = getModelCatalog();
  const custom = getCustomModels();
  const [query, setQuery] = useState("");
  const [checking, setChecking] = useState(false);
  const [status, setStatus] = useState("");
  const [editing, setEditing] = useState<ModelEntry | null>(null);
  const defaultProfile = resolveModel("unknown-provider", "unknown-model");

  const rows = catalog.models
    .filter((entry) => `${entry.provider} ${entry.model}`.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));

  const check = async () => {
    setChecking(true);
    setStatus("正在检查 GitHub…");
    const result = await refreshModelCatalog();
    setChecking(false);
    if (result.error) setStatus(`检查失败：${result.error}`);
    else if (result.updated) setStatus(`已更新到 v${result.version} · ${result.updatedAt}`);
    else setStatus(`已是最新 v${result.version}`);
  };

  const save = () => {
    if (!editing || !editing.model.trim()) return;
    saveCustomModel({
      ...editing,
      aliases: editing.aliases.filter(Boolean).length ? editing.aliases : [editing.model]
    });
    setEditing(null);
    setStatus("已保存自定义配置");
  };

  const resetToBundled = async () => {
    const ok = await confirm({
      title: "恢复内置模型配置？",
      message: "会清除你添加的自定义模型与参数，恢复为随应用内置的配置。",
      confirmLabel: "恢复内置"
    });
    if (ok) resetCatalogToBundled();
  };

  return createPortal(
    <div className="model-config-backdrop" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="model-config-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="模型参数"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="model-dialog-head">
          <span className="settings-card-icon"><Cpu size={16} /></span>
          <div>
            <strong>模型参数</strong>
            <p>上下文 / 输入预算 / 输出 / 推理深度</p>
          </div>
          <span className="model-dialog-version">v{catalog.version} · {catalog.updatedAt}</span>
          <button type="button" className="model-dialog-close" onClick={onClose} title="关闭"><X size={16} /></button>
        </header>

        <div className="model-dialog-status">
          <span className={cn("model-default-pill", defaultProfile.matched === "default" && "is-fallback")}>
            默认 {formatTokens(defaultProfile.contextWindow)} 上下文 · 输入 {formatTokens(defaultProfile.recommendedInput)} · 输出 {formatTokens(defaultProfile.maxOutput)} · {defaultProfile.reasoningEffort}
          </span>
          <span className="model-dialog-check">{lastCatalogCheck() ? `上次检查 ${new Date(lastCatalogCheck()!).toLocaleString("zh-CN")}` : "尚未检查 GitHub"}</span>
          <button type="button" className="button button-quiet" disabled={checking} onClick={() => void check()}>
            <CloudDownload size={13} className={checking ? "spin" : undefined} /> 检查 GitHub 更新
          </button>
          <button
            type="button"
            className="button button-quiet"
            onClick={() => void resetToBundled()}
          >
            <RotateCcw size={13} /> 恢复内置
          </button>
        </div>
        {status && <p className="model-dialog-message"><Check size={12} /> {status}</p>}

        <div className="model-dialog-section">
          <div className="model-dialog-section-head">
            <span>模型标准（参考值，不覆盖客户端设置）</span>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选模型 / Provider"
              aria-label="筛选模型"
            />
            <button type="button" className="model-add-toggle" onClick={() => setEditing(emptyModel())}>
              <Plus size={13} /> 自定义模型
            </button>
          </div>
          <div className="model-table-wrap">
            <table className="model-table">
              <thead>
                <tr><th>Provider / 模型</th><th>上下文</th><th>建议输入</th><th>最大输出</th><th>推理</th><th>来源</th></tr>
              </thead>
              <tbody>
                {rows.map((entry) => (
                  <tr key={`${entry.provider}:${entry.model}`}>
                    <td><span className="model-provider">{entry.provider}</span><code>{entry.model}</code></td>
                    <td>{formatTokens(entry.contextWindow)}</td>
                    <td>{formatTokens(entry.recommendedInput)}</td>
                    <td>{formatTokens(entry.maxOutput)}</td>
                    <td>{entry.reasoningEffort}</td>
                    <td><span className={cn("model-source", `is-${entry.source}`)}>{entry.source}</span></td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={6} className="model-empty">没有匹配项；未知模型自动使用默认配置。</td></tr>}
              </tbody>
            </table>
          </div>
        </div>

        {editing && (
          <div className="model-dialog-section model-editor">
            <div className="model-dialog-section-head">
              <span>{custom.some((item) => normalizeKey(item) === normalizeKey(editing)) ? "编辑自定义模型" : "新增自定义模型"}</span>
              <button type="button" className="model-dialog-close small" onClick={() => setEditing(null)}><X size={13} /></button>
            </div>
            <div className="model-editor-grid">
              <label><span>Provider</span><select value={editing.provider} onChange={(e) => setEditing({ ...editing, provider: e.target.value })}>{PROVIDERS.map((provider) => <option key={provider}>{provider}</option>)}</select></label>
              <label><span>模型 ID</span><input value={editing.model} onChange={(e) => setEditing({ ...editing, model: e.target.value })} placeholder="model-id" /></label>
              <label><span>上下文</span><input type="number" value={editing.contextWindow} onChange={(e) => setEditing({ ...editing, contextWindow: Number(e.target.value) })} /></label>
              <label><span>建议输入</span><input type="number" value={editing.recommendedInput} onChange={(e) => setEditing({ ...editing, recommendedInput: Number(e.target.value) })} /></label>
              <label><span>最大输出</span><input type="number" value={editing.maxOutput} onChange={(e) => setEditing({ ...editing, maxOutput: Number(e.target.value) })} /></label>
              <label><span>推理深度</span><select value={editing.reasoningEffort} onChange={(e) => setEditing({ ...editing, reasoningEffort: e.target.value as ReasoningEffort })}><option>low</option><option>medium</option><option>high</option><option>max</option></select></label>
            </div>
            <div className="model-editor-actions">
              <button type="button" className="button button-quiet" onClick={() => setEditing(null)}>取消</button>
              <button type="button" className="button button-primary" disabled={!editing.model.trim()} onClick={save}>保存</button>
            </div>
          </div>
        )}

        {custom.length > 0 && (
          <div className="model-dialog-section">
            <div className="model-dialog-section-head"><span>自定义覆盖（优先级最高）</span></div>
            <div className="model-custom-list">
              {custom.map((entry) => (
                <span key={`${entry.provider}:${entry.model}`} className="model-custom-chip">
                  {normalizeProviderLabel(entry.provider)} / {entry.model}
                  <button type="button" onClick={() => removeCustomModel(entry.provider, entry.model)} title="删除"><Trash2 size={11} /></button>
                </span>
              ))}
            </div>
          </div>
        )}

        <footer className="model-dialog-foot">
          <span>新模型通过 GitHub 上的 <code>src/modelCatalog.json</code> 独立更新，不依赖 App 发版。</span>
        </footer>
      </div>
    </div>,
    document.body
  );
}

function normalizeKey(entry: ModelEntry): string {
  return `${entry.provider.trim().toLowerCase()}:${entry.model.trim().toLowerCase()}`;
}

function normalizeProviderLabel(provider: string): string {
  return provider.trim().toLowerCase();
}

export function ModelConfigEntry() {
  const [open, setOpen] = useState(false);
  useSyncExternalStore(subscribeModelCatalog, getModelCatalogRevision, getModelCatalogRevision);
  const catalog = getModelCatalog();
  const customCount = getCustomModels().length;

  return (
    <>
      <section className="settings-card model-config-entry">
        <div className="model-entry-row">
          <span className="settings-card-icon"><Cpu size={16} /></span>
          <div>
            <strong>模型参数</strong>
            <p>默认 {formatTokens(catalog.defaultProfile.contextWindow)} 上下文 · {catalog.models.length} 个模型标准 · v{catalog.version}{customCount > 0 ? ` · ${customCount} 个自定义` : ""}</p>
          </div>
          <button type="button" className="button button-quiet" onClick={() => setOpen(true)}>
            检查 / 配置 <ChevronDown size={13} />
          </button>
        </div>
      </section>
      {open && <ModelDialog onClose={() => setOpen(false)} />}
    </>
  );
}
