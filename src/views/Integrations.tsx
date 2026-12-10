import {
  ArrowRight,
  Cable,
  Check,
  CircleDot,
  Copy,
  Database,
  ExternalLink,
  FileJson2,
  Globe2,
  HardDrive,
  KeyRound,
  Plug,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Sparkles,
  Terminal,
  Unplug,
  Webhook
} from "lucide-react";
import { useState } from "react";
import type {
  DashboardSnapshot,
  Integration,
  IntegrationStatus
} from "../types";
import { cn, relativeTime } from "../lib/format";
import { copyToClipboard } from "../lib/deckClient";
import { ProviderMark } from "../components/ProviderMark";
import { confirm } from "../components/confirm";

/**
 * Adapter states use the same words as the settings vocabulary: only
 * `connected` counts as ready — `needs_setup` is work the user still has to do
 * (copy P1-11).
 */
const STATUS_COPY: Record<IntegrationStatus, { label: string; tone: string }> = {
  connected: { label: "已接入", tone: "live" },
  needs_setup: { label: "待配置", tone: "warn" },
  not_installed: { label: "未检测到", tone: "muted" },
  unsupported: { label: "暂不支持", tone: "muted" }
};

/** Requests are copyable, so the port must follow the settings (UX-11 / P2-25). */
function eventExample(endpoint: string): string {
  return `curl -X POST ${endpoint}/api/v1/events \\
  -H 'Content-Type: application/json' \\
  -d '{
    "provider": "generic",
    "sessionId": "job-42",
    "event": "tool",
    "status": "working",
    "title": "运行测试套件",
    "project": "my-agent",
    "cwd": "/Users/me/projects/my-agent",
    "tokens": { "input": 1200, "output": 340 }
  }'`;
}

function hookExample(endpoint: string): string {
  return `# Claude Code Hook：将 stdin 直接转发到本地网关
curl -sS -X POST ${endpoint}/hooks/claude \\
  -H 'Content-Type: application/json' \\
  --data-binary @-`;
}

/** Seconds since the gateway started, written in Chinese units (P2-21). */
function uptimeLabel(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  if (hours <= 0) return `${minutes} 分钟`;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
}

interface IntegrationsProps {
  snapshot: DashboardSnapshot;
  onInstall: (integration: Integration) => void;
  onUninstall: (integration: Integration) => void;
  onCopy: (message: string) => void;
  onOpenPath: (path: string) => void;
  /** Jumps to a section of the settings page, e.g. an account pool. */
  onOpenSettingsSection: (sectionId: string) => void;
}

/** Needs-attention adapters come first (P2-30); the sort is stable within a group. */
const STATUS_PRIORITY: Record<IntegrationStatus, number> = {
  needs_setup: 0,
  not_installed: 1,
  connected: 2,
  unsupported: 3
};

export function Integrations({
  snapshot,
  onInstall,
  onUninstall,
  onCopy,
  onOpenPath,
  onOpenSettingsSection
}: IntegrationsProps) {
  const [tab, setTab] = useState<"events" | "hooks">("events");
  const [copied, setCopied] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const readOnly = snapshot.settings.readOnly;
  const endpoint = `http://${snapshot.server.host}:${snapshot.server.port}`;
  const examples = { events: eventExample(endpoint), hooks: hookExample(endpoint) };
  // Only fully wired adapters are "ready"; needs_setup still needs the user.
  const connected = snapshot.integrations.filter(
    (integration) => integration.status === "connected"
  ).length;
  const needsSetup = snapshot.integrations.filter(
    (integration) => integration.status === "needs_setup"
  ).length;
  const total = snapshot.integrations.length;
  const sorted = [...snapshot.integrations].sort(
    (a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
  );

  const copy = async (text: string, label: string) => {
    await copyToClipboard(text);
    setCopied(label);
    window.setTimeout(() => setCopied(null), 2_000);
    onCopy(`已复制${label}`);
  };

  const install = async (integration: Integration) => {
    setBusy(integration.id);
    try {
      await onInstall(integration);
    } finally {
      window.setTimeout(() => setBusy(null), 650);
    }
  };

  const uninstall = async (integration: Integration) => {
    const ok = await confirm({
      title: `移除 ${integration.name} 的接入？`,
      message:
        "会把它本机的 Hook 配置恢复为接入前的状态，原配置备份保留在 ~/.agentdeck/backups。之后可以随时重新接入。",
      confirmLabel: "移除接入"
    });
    if (ok) onUninstall(integration);
  };

  return (
    <div className="page integrations-page">
      <div className="page-heading">
        <div>
          <h1 className="page-title">
            接入<span className="title-slash" aria-hidden="true">/</span>
          </h1>
          <p className="page-subtitle">用官方 Hook、本地 API 和会话文件适配每一种 Agent，统一成一条事件流。</p>
        </div>
        <div className="page-heading-actions">
          <button
            type="button"
            className="button button-ghost"
            onClick={() => onOpenSettingsSection("settings-zcode")}
            title="在设置里添加或切换 ZCode、DeepSeek 等 API 账号"
          >
            <KeyRound size={14} aria-hidden="true" /> 账号与 Key
          </button>
        </div>
      </div>

      <section className="gateway-banner">
        <div className="gateway-left">
          <div className="gateway-icon" aria-hidden="true">
            <Server size={22} />
            <span className="gateway-live" />
          </div>
          <div className="gateway-copy">
            <div className="gateway-title-row">
              <h2>本地网关</h2>
              <span
                className={cn("gateway-status", snapshot.server.running ? "is-live" : "is-offline")}
                role="status"
              >
                <span /> {snapshot.server.running ? "网关运行中" : "网关未启动"}
              </span>
            </div>
            <p>各 Agent 的事件先汇聚到本机网关，再实时推送到界面；数据不出机器。</p>
            <div className="gateway-endpoint">
              <code>{endpoint}</code>
              <button
                type="button"
                className="icon-button tiny"
                title="复制网关地址"
                aria-label="复制网关地址"
                onClick={() => copy(endpoint, "网关地址")}
              >
                {copied === "网关地址" ? (
                  <Check size={12} aria-hidden="true" />
                ) : (
                  <Copy size={12} aria-hidden="true" />
                )}
              </button>
              <span className="gateway-uptime">已运行 {uptimeLabel(snapshot.server.uptimeSec)}</span>
            </div>
          </div>
        </div>
        <div className="gateway-right">
          <div className="gateway-stat">
            <span>已接入</span>
            <strong>{connected}</strong>
            <span>/ {total}</span>
          </div>
          {needsSetup > 0 && (
            <div className="gateway-stat">
              <span>待配置</span>
              <strong>{needsSetup}</strong>
              <span>需要你处理</span>
            </div>
          )}
          <div className="gateway-stat">
            <span>事件入口</span>
            <strong>3</strong>
            <span>Hook / HTTP / 文件</span>
          </div>
          <div className="gateway-privacy">
            <ShieldCheck size={14} aria-hidden="true" />
            <span>
              本地优先
              <br />
              无云端上传
            </span>
          </div>
        </div>
      </section>

      <div className="integrations-section-head">
        <div>
          <h2>Agent 适配器</h2>
          <p>
            带「接入」按钮的适配器会写入 Hook 配置（写入前自动备份）；其余适配器只读取本机会话数据，无需接入或移除。
          </p>
        </div>
        <button
          type="button"
          className="button button-ghost"
          onClick={() => onOpenPath("~/.agentdeck")}
          title="打开 ~/.agentdeck 数据目录"
        >
          <HardDrive size={14} aria-hidden="true" />
          打开数据目录
        </button>
      </div>

      <div className="integration-grid">
        {sorted.map((integration) => {
          const status = STATUS_COPY[integration.status];
          const isBusy = busy === integration.id;
          // Detected but not configured, and AgentDeck cannot write the config for it.
          const manualSetup = integration.status === "needs_setup" && !integration.installable;
          return (
            <article
              key={integration.id}
              className={cn("integration-card", `status-${integration.status}`)}
            >
              <div className="integration-card-head">
                <div className="integration-identity">
                  <ProviderMark provider={integration.id} size={42} />
                  <div>
                    <h3>{integration.name}</h3>
                    <span>
                      {integration.vendor} · {integration.tagline}
                    </span>
                  </div>
                </div>
                <span className={cn("integration-status", `tone-${status.tone}`)}>
                  <span className="status-dot" aria-hidden="true" />
                  {status.label}
                </span>
              </div>
              <p className="integration-description">{integration.description}</p>
              <div className="integration-metrics">
                <div>
                  <span>会话</span>
                  <strong>{integration.sessions}</strong>
                </div>
                <div>
                  <span>事件</span>
                  <strong>{integration.events}</strong>
                </div>
                <div>
                  <span>最近事件</span>
                  <strong>{integration.lastEventAt ? relativeTime(integration.lastEventAt) : "—"}</strong>
                </div>
              </div>
              {integration.note && (
                <div className="integration-note">
                  <CircleDot size={11} aria-hidden="true" />
                  {integration.note}
                </div>
              )}
              <div className="integration-actions">
                {integration.status === "unsupported" ? (
                  <span className="integration-actions-note">暂不支持自动接入</span>
                ) : integration.status === "needs_setup" || integration.status === "not_installed" ? (
                  integration.installable ? (
                    <button
                      type="button"
                      className="button button-primary"
                      onClick={() => install(integration)}
                      disabled={isBusy || readOnly}
                      title={readOnly ? "只读模式下不能修改接入" : undefined}
                    >
                      {isBusy ? (
                        <span className="button-spinner" aria-hidden="true" />
                      ) : (
                        <Plug size={14} aria-hidden="true" />
                      )}
                      {isBusy
                        ? "正在接入…"
                        : integration.status === "needs_setup"
                          ? "完成接入"
                          : "接入"}
                    </button>
                  ) : manualSetup ? (
                    <a
                      className="button button-quiet"
                      href={integration.docsUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="这个适配器不会自动写入配置，需要按文档手动完成接入"
                    >
                      <ExternalLink size={13} aria-hidden="true" /> 手动接入（查看步骤）
                    </a>
                  ) : (
                    <span
                      className="integration-actions-note"
                      title="没有在本机检测到这个工具；安装后重启 AgentDeck 即可"
                    >
                      未检测到本机安装
                    </span>
                  )
                ) : integration.installable ? (
                  <>
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => install(integration)}
                      disabled={isBusy || readOnly}
                      title={
                        readOnly
                          ? "只读模式下不能修改接入"
                          : "重新写入 Hook 配置，用于修复或升级接入"
                      }
                    >
                      <RefreshCw size={13} aria-hidden="true" /> 重新接入
                    </button>
                    <button
                      type="button"
                      className="button button-ghost"
                      onClick={() => void uninstall(integration)}
                      disabled={isBusy || readOnly}
                      title={readOnly ? "只读模式下不能修改接入" : undefined}
                    >
                      <Unplug size={14} aria-hidden="true" /> 移除接入
                    </button>
                  </>
                ) : (
                  <span
                    className="auto-listening"
                    title="这个适配器只读取本机的会话数据，不写入 Hook 配置，所以没有接入或移除"
                  >
                    <Radio size={12} aria-hidden="true" /> 自动读取中
                  </span>
                )}
                {/* The manual-setup link already goes to the docs. */}
                {!manualSetup && (
                  <a className="button button-quiet" href={integration.docsUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={13} aria-hidden="true" /> 文档
                  </a>
                )}
                {integration.id === "zcode" && (
                  <button
                    type="button"
                    className="button button-quiet"
                    onClick={() => onOpenSettingsSection("settings-zcode")}
                    title="在设置里添加或切换 ZCode 的 API 账号"
                  >
                    <KeyRound size={13} aria-hidden="true" /> ZCode 账号池
                  </button>
                )}
                {integration.id === "generic" && (
                  <button
                    type="button"
                    className="button button-quiet"
                    onClick={() => copy(endpoint, "网关地址")}
                  >
                    <Webhook size={13} aria-hidden="true" /> 复制网关地址
                  </button>
                )}
              </div>
            </article>
          );
        })}
      </div>

      <section className="api-section">
        <div className="api-section-copy">
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            通用接入
          </div>
          <h2>任何 Agent，都可以接入</h2>
          <p>
            自研 Agent、脚本或其它 CLI 工具，只需向本地网关 POST 一个标准化事件。也可以把现有 Hook 的 stdin
            原样转发，AgentDeck 会自动归一化字段。
          </p>
          <div className="api-features">
            <div>
              <FileJson2 size={15} aria-hidden="true" />
              <span>标准化事件格式（Schema）</span>
            </div>
            <div>
              <Cable size={15} aria-hidden="true" />
              <span>HTTP / Hook / 文件三种入口</span>
            </div>
            <div>
              <ShieldCheck size={15} aria-hidden="true" />
              <span>仅监听本机 127.0.0.1</span>
            </div>
          </div>
          <div className="api-endpoint-list">
            <div>
              <span className="method get">GET</span>
              <code>/api/health</code>
              <span>健康检查</span>
            </div>
            <div>
              <span className="method post">POST</span>
              <code>/api/v1/events</code>
              <span>通用事件上报</span>
            </div>
            <div>
              <span className="method post">POST</span>
              <code>/hooks/claude</code>
              <span>Claude Code Hook</span>
            </div>
          </div>
        </div>
        <div className="api-code-panel">
          <div className="code-tabs" role="tablist" aria-label="接入示例">
            <button
              type="button"
              role="tab"
              id="code-tab-events"
              aria-selected={tab === "events"}
              aria-controls="code-example"
              className={cn("code-tab", tab === "events" && "is-active")}
              onClick={() => setTab("events")}
            >
              <Globe2 size={13} aria-hidden="true" /> 通用事件
            </button>
            <button
              type="button"
              role="tab"
              id="code-tab-hooks"
              aria-selected={tab === "hooks"}
              aria-controls="code-example"
              className={cn("code-tab", tab === "hooks" && "is-active")}
              onClick={() => setTab("hooks")}
            >
              <Terminal size={13} aria-hidden="true" /> Hook 转发
            </button>
            <button
              type="button"
              className="code-copy"
              aria-label="复制示例代码"
              onClick={() => copy(examples[tab], "示例代码")}
            >
              {copied === "示例代码" ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Copy size={13} aria-hidden="true" />
              )}
              {copied === "示例代码" ? "已复制" : "复制"}
            </button>
          </div>
          <pre className="api-code" id="code-example" aria-label="示例代码">
            <code>{examples[tab]}</code>
          </pre>
          <div className="api-code-foot">
            <span>
              <Radio size={11} aria-hidden="true" /> 支持实时推送，无需轮询
            </span>
            <span>v1 API</span>
          </div>
        </div>
      </section>

      <section className="architecture-section">
        <div className="architecture-head">
          <h2>接入架构</h2>
          <p>官方事件优先，文件解析兜底，统一状态机输出。</p>
        </div>
        <div className="architecture-flow">
          <div className="arch-column">
            <span className="arch-label">事件源</span>
            <div className="arch-chip">
              <Database size={13} aria-hidden="true" /> Hook / 本地 API
            </div>
            <div className="arch-chip">
              <FileJson2 size={13} aria-hidden="true" /> JSONL / SQLite
            </div>
            <div className="arch-chip">
              <Webhook size={13} aria-hidden="true" /> 通用 HTTP
            </div>
          </div>
          <ArrowRight size={18} className="arch-arrow" aria-hidden="true" />
          <div className="arch-column">
            <span className="arch-label">适配层</span>
            <div className="arch-chip accent">
              <Sparkles size={13} aria-hidden="true" /> 归一化状态机
            </div>
            <div className="arch-chip">Token / 额度 / 任务提取</div>
            <div className="arch-chip">进程与 PID 关联</div>
          </div>
          <ArrowRight size={18} className="arch-arrow" aria-hidden="true" />
          <div className="arch-column">
            <span className="arch-label">本地面板</span>
            <div className="arch-chip online">
              <Radio size={13} aria-hidden="true" /> 实时事件推送
            </div>
            <div className="arch-chip">监控 · 审批 · 控制</div>
            <div className="arch-chip">跨平台桌面应用</div>
          </div>
        </div>
        <div className="architecture-foot">
          <ShieldCheck size={14} aria-hidden="true" />
          无账号、无遥测、无云同步；已接入的 Hook 可随时移除。
          <button type="button" className="link-button" onClick={() => onOpenPath("~/.agentdeck")}>
            查看数据目录 <ArrowRight size={12} aria-hidden="true" />
          </button>
        </div>
      </section>
    </div>
  );
}
