import { useMemo, useState } from "react";
import { BookOpen, ChevronDown, Cpu, Info } from "lucide-react";
import { formatTokens, modelCatalog, profileSourceLabel, resolveModel } from "../lib/modelCatalog";
import { cn } from "../lib/format";
import "./ModelCatalogSettings.css";

export function ModelCatalogSettings() {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const rows = useMemo(
    () =>
      modelCatalog.models
        .filter((entry) => `${entry.provider} ${entry.model}`.toLowerCase().includes(query.toLowerCase()))
        .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)),
    [query]
  );
  const defaultProfile = {
    ...modelCatalog.defaultProfile,
    provider: "",
    model: "",
    matched: "default" as const,
    updatedAt: modelCatalog.updatedAt
  };

  return (
    <section className="settings-card model-catalog-card">
      <div className="settings-card-head model-catalog-head">
        <span className="settings-card-icon"><Cpu size={16} /></span>
        <div>
          <h2>模型默认配置</h2>
          <p>按模型推荐上下文、输出和推理深度；未知模型使用安全默认值</p>
        </div>
        <span className="model-catalog-version">v{modelCatalog.version} · {modelCatalog.updatedAt}</span>
        <button
          type="button"
          className="pool-collapse-button"
          onClick={() => setExpanded((value) => !value)}
          title={expanded ? "收起模型配置" : "查看模型配置"}
        >
          <ChevronDown size={14} className={expanded ? undefined : "is-collapsed"} />
        </button>
      </div>

      <div className="model-default-strip">
        <div>
          <span>未匹配模型兜底</span>
          <strong>{formatTokens(defaultProfile.contextWindow)} 上下文</strong>
        </div>
        <div>
          <span>建议输入</span>
          <strong>{formatTokens(defaultProfile.recommendedInput)}</strong>
        </div>
        <div>
          <span>最大输出</span>
          <strong>{formatTokens(defaultProfile.maxOutput)}</strong>
        </div>
        <div>
          <span>推理深度</span>
          <strong>{defaultProfile.reasoningEffort}</strong>
        </div>
        <span className="model-source-chip">{profileSourceLabel(defaultProfile)}</span>
      </div>

      {expanded && (
        <div className="model-catalog-body">
          <div className="model-catalog-toolbar">
            <span><BookOpen size={12} /> 模型标准（参考值，不自动覆盖客户端配置）</span>
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="筛选模型或 Provider"
              aria-label="筛选模型"
            />
          </div>
          <div className="model-table-wrap">
            <table className="model-table">
              <thead>
                <tr>
                  <th>Provider / 模型</th>
                  <th>上下文</th>
                  <th>建议输入</th>
                  <th>最大输出</th>
                  <th>推理</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((entry) => (
                  <tr key={`${entry.provider}:${entry.model}`}>
                    <td>
                      <span className="model-provider">{entry.provider}</span>
                      <code>{entry.model}</code>
                    </td>
                    <td>{formatTokens(entry.contextWindow)}</td>
                    <td>{formatTokens(entry.recommendedInput)}</td>
                    <td>{formatTokens(entry.maxOutput)}</td>
                    <td>{entry.reasoningEffort}</td>
                    <td><span className={cn("model-source", `is-${entry.source}`)}>{entry.source}</span></td>
                  </tr>
                ))}
                {rows.length === 0 && (
                  <tr><td colSpan={6} className="model-empty">没有匹配的模型；未知模型会使用默认配置。</td></tr>
                )}
              </tbody>
            </table>
          </div>
          <p className="model-catalog-help">
            <Info size={12} />
            AgentDeck 读取会话中的模型并显示推荐值，不会静默改写 ZCode / Claude Code / Codex 的上下文或推理设置。
            新模型和新接入 Provider 通过更新 <code>src/modelCatalog.json</code> 维护；客户端本地配置优先。
          </p>
        </div>
      )}
    </section>
  );
}
