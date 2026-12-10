import { useEffect, useState } from "react";
import {
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Wallet
} from "lucide-react";
import type {
  DeepseekAccountInput,
  DeepseekAccountView,
  DeepseekPoolSnapshot,
  DeepseekStrategy
} from "../types";
import { copyToClipboard, deck } from "../lib/deckClient";
import { cn } from "../lib/format";
import { confirm } from "./confirm";
import "./DeepseekPoolSettings.css";

interface Props {
  pool?: DeepseekPoolSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

const STRATEGY_LABEL: Record<DeepseekStrategy, string> = {
  smart: "智能：当前账号高于阈值时保持，余额不足再切换",
  sticky: "粘性：持续使用当前账号，直到余额不足或报错",
  balance: "余额优先：每次请求选择余额最高的账号"
};

const STATUS_LABEL: Record<string, string> = {
  ready: "可用",
  low: "余额偏低",
  empty: "余额不足",
  error: "查询失败",
  cooldown: "冷却中",
  disabled: "已停用",
  unconfigured: "缺少 Key",
  pending: "等待查询"
};

function money(currency: string, value: number): string {
  const symbol = currency === "USD" ? "$" : currency === "CNY" ? "¥" : `${currency} `;
  return `${symbol}${value.toFixed(2)}`;
}

function emptyForm(): DeepseekAccountInput {
  return {
    label: "",
    apiKey: "",
    baseUrl: "https://api.deepseek.com",
    lowBalanceThreshold: 20,
    enabled: true
  };
}

function AccountRow({
  account,
  busy,
  onEdit,
  onDelete
}: {
  account: DeepseekAccountView;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const balance = account.balances[0];
  return (
    <article className={cn("pool-account-row", `status-${account.status}`, account.current && "is-current")}>
      <div className="pool-account-identity">
        <div className="pool-account-titleline">
          <span className="pool-account-badge">DeepSeek</span>
          <strong>{account.label}</strong>
          {account.current && <span className="pool-current-chip">当前</span>}
          <span className={cn("pool-status-pill", `status-${account.status}`)}>
            {STATUS_LABEL[account.status] ?? account.status}
          </span>
        </div>
        <span className="pool-account-keyline">
          {account.hasKey ? "API Key 已保存" : "缺少 API Key"} · 预警阈值 {money(balance?.currency ?? "CNY", account.lowBalanceThreshold)}
        </span>
        <span className="pool-account-subline">
          <b>余额充值</b>
          <span>{balance ? "参与余额路由" : "等待余额数据"}</span>
        </span>
      </div>
      <div className="pool-account-metrics">
        <div className="pool-row-metric">
          <span>余额</span>
          <strong>{balance ? money(balance.currency, balance.total) : "—"}</strong>
          {balance && (
            <small>
              充值 {money(balance.currency, balance.toppedUp)}
              {balance.granted > 0 ? ` · 赠送 ${money(balance.currency, balance.granted)}` : ""}
            </small>
          )}
        </div>
      </div>
      <div className="pool-row-actions">
        <button type="button" className="pool-icon-button" onClick={onEdit} title="编辑" disabled={busy}>
          <Pencil size={14} />
        </button>
        <button type="button" className="pool-icon-button danger" onClick={onDelete} title="删除" disabled={busy}>
          <Trash2 size={14} />
        </button>
      </div>
      {account.error && <p className="pool-account-error">{account.error}</p>}
    </article>
  );
}

export function DeepseekPoolSettings({ pool, onRefresh, onToast }: Props) {
  const [editing, setEditing] = useState<DeepseekAccountInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [expanded, setExpanded] = useState((pool?.accounts.length ?? 0) > 0);

  useEffect(() => {
    setExpanded((pool?.accounts.length ?? 0) > 0);
  }, [pool?.accounts.length]);

  useEffect(() => {
    if (!pool) setEditing(null);
  }, [pool]);

  if (!pool) {
    return (
      <section className="settings-card zcode-pool-card">
        <div className="settings-card-head">
          <span className="settings-card-icon"><Wallet size={16} /></span>
          <div><h2>DeepSeek 账号池</h2><p>余额充值 · OpenAI 兼容代理</p></div>
        </div>
        <p className="zcode-pool-empty">演示模式不读取本机 DeepSeek 账号池；切换到实时数据后可配置 Key。</p>
      </section>
    );
  }

  const act = async (task: () => Promise<{ ok: boolean; message: string }>) => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await task();
      onToast(result.message);
      if (result.ok) await onRefresh();
    } catch (cause) {
      onToast(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!editing) return;
    await act(async () => {
      const result = await deck.saveDeepseekAccount(editing);
      if (result.ok) setEditing(null);
      return result;
    });
  };

  const remove = async (account: DeepseekAccountView) => {
    const ok = await confirm({
      title: `删除 DeepSeek 账号「${account.label}」？`,
      message: "只从本机的账号池移除这条记录；之后要再用需要重新填写 Key。",
      confirmLabel: "删除"
    });
    if (ok) await act(() => deck.deleteDeepseekAccount(account.id));
  };

  const copy = async (value: string, label: string) => {
    await copyToClipboard(value);
    onToast(`已复制${label}`);
  };

  const accounts = pool.accounts;
  const current = accounts.find((account) => account.id === pool.currentAccountId);
  const low = accounts.filter((account) => account.status === "low" || account.status === "empty");

  return (
    <section
      id="deepseek-pool-card"
      className={cn("settings-card zcode-pool-card ds-pool-card account-pool-card", !expanded && "is-collapsed")}
    >
      <div className="settings-card-head zcode-pool-head">
        <span className="settings-card-icon"><Wallet size={16} /></span>
        <div>
          <h2>DeepSeek 账号池</h2>
          <p>余额充值 · OpenAI 兼容代理 · 自动换 Key</p>
        </div>
        <span className="instant-badge" title="账号池修改会立即保存，不需要页面「保存设置」">即时生效</span>
        <span className="pool-head-actions">
          <button
            type="button"
            className={cn("pool-enable-pill", pool.enabled && "is-on")}
            onClick={() => void act(() => deck.setDeepseekPoolEnabled(!pool.enabled))}
            disabled={busy}
          >
            <span />{pool.enabled ? "已启用" : "已停用"}
          </button>
          <button
            type="button"
            className="button button-quiet pool-refresh"
            onClick={() => void act(() => deck.refreshDeepseekPool())}
            disabled={busy}
          >
            <RefreshCw size={13} className={busy ? "spin" : undefined} /> 刷新余额
          </button>
          <button
            type="button"
            className="pool-collapse-button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-controls="deepseek-pool-card"
            aria-label={expanded ? "收起 DeepSeek 账号池" : "展开 DeepSeek 账号池"}
            title={expanded ? "收起账号池" : "展开账号池"}
          >
            <ChevronDown size={14} className={expanded ? undefined : "is-collapsed"} />
          </button>
        </span>
      </div>

      <div className="pool-collapsed-note">
        <span>{pool.accounts.length === 0 ? "未配置账号 · 默认收起" : `${pool.accounts.length} 个账号 · 已收起`}</span>
        <button type="button" onClick={() => setExpanded(true)} aria-expanded={expanded} aria-controls="deepseek-pool-card">
          {pool.accounts.length === 0 ? "配置账号池" : "展开"}
        </button>
      </div>

      {low.length > 0 && (
        <div className="ds-alert">
          <ShieldAlert size={14} />
          <span>{low.map((account) => account.label).join("、")} 余额已低于预警阈值</span>
        </div>
      )}

      <div className="pool-toolbar">
        <label htmlFor="deepseek-strategy">切换策略</label>
        <div className="pool-select-wrap">
          <select
            id="deepseek-strategy"
            value={pool.strategy}
            onChange={(event) =>
              void act(() => deck.setDeepseekStrategy(event.target.value as DeepseekStrategy))
            }
            disabled={busy}
          >
            {(Object.keys(STRATEGY_LABEL) as DeepseekStrategy[]).map((strategy) => (
              <option key={strategy} value={strategy}>{STRATEGY_LABEL[strategy]}</option>
            ))}
          </select>
          <ChevronDown size={13} />
        </div>
        <span className="pool-toolbar-note">
          {current ? `当前：${current.label}` : "尚未选择当前账号"} · 启动或空闲 5 分钟后重选
        </span>
      </div>

      <div className="pool-account-list">
        {accounts.map((account) => (
          <AccountRow
            key={account.id}
            account={account}
            busy={busy}
            onEdit={() =>
              setEditing({
                id: account.id,
                label: account.label,
                apiKey: "",
                baseUrl: account.baseUrl,
                lowBalanceThreshold: account.lowBalanceThreshold,
                enabled: account.enabled
              })
            }
            onDelete={() => void remove(account)}
          />
        ))}
        {accounts.length === 0 && (
          <div className="pool-empty-box">
            <KeyRound size={18} />
            <strong>还没有添加 DeepSeek Key</strong>
            <p>添加多个不同账号的 API Key 后，余额查询、预警和自动换号会在这里工作。</p>
          </div>
        )}
      </div>

      {editing ? (
        <div className="ds-editor">
          <div className="ds-editor-head">
            <strong>{editing.id ? "编辑 DeepSeek 账号" : "添加 DeepSeek 账号"}</strong>
            <button type="button" className="ds-icon-button" onClick={() => setEditing(null)} title="关闭" aria-label="关闭账号编辑器">
              ×
            </button>
          </div>
          <div className="ds-editor-grid">
            <label>
              <span>账号名称</span>
              <input
                value={editing.label}
                onChange={(event) => setEditing({ ...editing, label: event.target.value })}
                placeholder="例如 DeepSeek 主号"
              />
            </label>
            <label>
              <span>API Key</span>
              <div className="ds-key-input">
                <input
                  type={showKey ? "text" : "password"}
                  value={editing.apiKey ?? ""}
                  onChange={(event) => setEditing({ ...editing, apiKey: event.target.value })}
                  placeholder={editing.id ? "留空表示不修改" : "sk-..."}
                />
                <button
                  type="button"
                  onClick={() => setShowKey((value) => !value)}
                  aria-label={showKey ? "隐藏账号 API Key" : "显示账号 API Key"}
                  title={showKey ? "隐藏账号 API Key" : "显示账号 API Key"}
                >
                  {showKey ? "隐藏" : "显示"}
                </button>
              </div>
            </label>
            <label>
              <span>Base URL</span>
              <input
                value={editing.baseUrl ?? ""}
                onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value })}
                placeholder="https://api.deepseek.com"
              />
            </label>
            <label>
              <span>低余额预警阈值</span>
              <input
                type="number"
                min="0"
                step="1"
                value={editing.lowBalanceThreshold ?? 20}
                onChange={(event) =>
                  setEditing({ ...editing, lowBalanceThreshold: Number(event.target.value) })
                }
              />
            </label>
          </div>
          <div className="ds-editor-actions">
            {!editing.label.trim() && <span className="field-hint">填写账号名称后才能保存</span>}
            <button type="button" className="button button-quiet" onClick={() => setEditing(null)}>取消</button>
            <button type="button" className="button button-primary" onClick={() => void save()} disabled={busy || !editing.label.trim()} title={!editing.label.trim() ? "请先填写账号名称" : undefined}>
              保存账号
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="button button-quiet pool-add-button" onClick={() => setEditing(emptyForm())} disabled={busy}>
          <Plus size={14} /> 添加 DeepSeek Key
        </button>
      )}

      <div className="pool-proxy-box">
        <div className="pool-proxy-head"><KeyRound size={13} /><strong>代理地址</strong></div>
        <div className="pool-copy-row">
          <span>Base URL</span>
          <code>{pool.proxyUrl}</code>
          <button type="button" className="pool-icon-button" onClick={() => void copy(pool.proxyUrl, " Base URL")} title="复制"><Copy size={13} /></button>
        </div>
        <div className="pool-copy-row">
          <span>API Key</span>
          <code>{showKey ? pool.proxyKey : "••••••••••••••••"}</code>
          <button type="button" className="pool-icon-button" onClick={() => void copy(pool.proxyKey, "代理 Key")} title="复制"><Copy size={13} /></button>
          <button type="button" className="pool-icon-button" onClick={() => setShowKey((value) => !value)} title={showKey ? "隐藏" : "显示"} aria-label={showKey ? "隐藏代理 Key" : "显示代理 Key"}>{showKey ? <EyeOff size={13} /> : <Eye size={13} />}</button>
        </div>
        <p className="pool-proxy-help">
          把 OpenAI 客户端的 Base URL 指向这里，使用代理 Key 访问；真实 Key 只保存在本机。
          启动或空闲 5 分钟后会重新评估最佳账号。
        </p>
      </div>
    </section>
  );
}
