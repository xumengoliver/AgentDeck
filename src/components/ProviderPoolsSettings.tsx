import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Copy, KeyRound, Pencil, Plus, RefreshCw, Trash2, Wallet } from "lucide-react";
import type {
  ProviderAccountInput,
  ProviderPoolAccount,
  ProviderPoolStrategy,
  ProviderPoolView,
  ProviderPoolsSnapshot
} from "../types";
import { copyToClipboard, deck } from "../lib/deckClient";
import { cn } from "../lib/format";
import "./ProviderPoolsSettings.css";

interface Props {
  pool?: ProviderPoolsSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

const SHORT: Record<string, string> = {
  kimi: "Kimi",
  minimax: "MiniMax",
  openai: "GPT",
  claude: "Claude"
};

const STATUS: Record<string, string> = {
  ready: "可用",
  error: "错误",
  cooldown: "冷却中",
  disabled: "已停用",
  unconfigured: "缺少 Key"
};

function emptyForm(provider: ProviderPoolView): ProviderAccountInput {
  return { label: "", apiKey: "", baseUrl: "", enabled: true };
}

function AccountRow({ account, busy, supportsBalance, onEdit, onDelete }: {
  account: ProviderPoolAccount;
  busy: boolean;
  supportsBalance: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const balance = account.balance;
  return (
    <article className={cn("prov-account", account.current && "is-current", `status-${account.status}`)}>
      <div className="prov-account-main">
        <div className="prov-account-title">
          <strong>{account.label}</strong>
          {account.current && <span className="prov-current">当前</span>}
          <span className={cn("prov-status", `status-${account.status}`)}>{STATUS[account.status] ?? account.status}</span>
        </div>
        <span className="prov-account-meta">{account.hasKey ? "API Key 已保存" : "缺少 API Key"} · {account.baseUrl}</span>
        {account.error && <span className="prov-account-error">{account.error}</span>}
      </div>
      <div className="prov-account-metric">
        {supportsBalance ? (
          <>
            <span>余额</span>
            <strong>{balance ? `¥${balance.total.toFixed(2)}` : "—"}</strong>
            {!balance && <small>等待读取</small>}
          </>
        ) : (
          <>
            <span>切换</span>
            <strong>仅 Key</strong>
            <small>无余额接口</small>
          </>
        )}
      </div>
      <div className="prov-account-actions">
        <button type="button" className="prov-icon" onClick={onEdit} disabled={busy} title="编辑"><Pencil size={14} /></button>
        <button type="button" className="prov-icon danger" onClick={onDelete} disabled={busy} title="删除"><Trash2 size={14} /></button>
      </div>
    </article>
  );
}

export function ProviderPoolsSettings({ pool, onRefresh, onToast }: Props) {
  const providers = pool?.providers ?? [];
  const initial = useMemo(
    () => providers.find((provider) => provider.accounts.length > 0)?.provider ?? "kimi",
    [providers]
  );
  const [selected, setSelected] = useState(initial);
  const [editing, setEditing] = useState<ProviderAccountInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);

  useEffect(() => {
    if (!providers.some((provider) => provider.provider === selected)) setSelected(initial);
  }, [initial, providers, selected]);

  if (!pool) {
    return (
      <section className="settings-card prov-pools-card">
        <div className="settings-card-head">
          <span className="settings-card-icon"><Wallet size={16} /></span>
          <div><h2>其他账号池</h2><p>Kimi · MiniMax · GPT · Claude</p></div>
        </div>
        <p className="prov-empty">演示模式不读取本机其他账号池。</p>
      </section>
    );
  }

  const current = providers.find((provider) => provider.provider === selected) ?? providers[0];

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
    if (!editing || !current) return;
    await act(async () => {
      const result = await deck.saveProviderPoolAccount(current.provider, editing);
      if (result.ok) setEditing(null);
      return result;
    });
  };

  const remove = async (account: ProviderPoolAccount) => {
    if (!current || !window.confirm(`删除「${account.label}」？`)) return;
    await act(() => deck.deleteProviderPoolAccount(current.provider, account.id));
  };

  const copy = async (value: string, label: string) => {
    await copyToClipboard(value);
    onToast(`已复制${label}`);
  };

  return (
    <section className="settings-card prov-pools-card">
      <div className="settings-card-head">
        <span className="settings-card-icon"><Wallet size={16} /></span>
        <div>
          <h2>其他账号池</h2>
          <p>API Key 池 · 自动切换 · Kimi / MiniMax / GPT / Claude</p>
        </div>
      </div>

      <div className="prov-tabs">
        {providers.map((provider) => (
          <button
            key={provider.provider}
            type="button"
            className={cn("prov-tab", provider.provider === current?.provider && "is-active")}
            onClick={() => { setSelected(provider.provider); setEditing(null); }}
          >
            <span>{SHORT[provider.provider] ?? provider.title}</span>
            <em>{provider.accounts.length > 0 ? provider.accounts.length : "未配置"}</em>
            {provider.enabled && <i />}
          </button>
        ))}
      </div>

      {current && (
        <div className="prov-panel">
          <div className="prov-toolbar">
            <strong>{current.title}</strong>
            <span className="prov-protocol">{current.protocol === "anthropic" ? "Anthropic Messages" : "OpenAI 兼容"}</span>
            <button
              type="button"
              className={cn("pool-enable-pill", current.enabled && "is-on")}
              onClick={() => void act(() => deck.setProviderPoolEnabled(current.provider, !current.enabled))}
              disabled={busy}
            >
              <span />{current.enabled ? "已启用" : "已停用"}
            </button>
            <button type="button" className="button button-quiet" disabled={busy} onClick={() => void act(() => deck.refreshProviderPools())}>
              <RefreshCw size={13} className={busy ? "spin" : undefined} /> 刷新
            </button>
          </div>

          <div className="prov-strategy">
            <span>切换策略</span>
            <select
              value={current.strategy}
              disabled={busy}
              onChange={(event) => void act(() => deck.setProviderPoolStrategy(current.provider, event.target.value as ProviderPoolStrategy))}
            >
              <option value="smart">智能：当前账号可用时保持</option>
              <option value="sticky">粘性：用尽或报错再切换</option>
              <option value="balance">余额优先</option>
            </select>
            <small>{current.supportsBalance ? "余额每 60 秒读取一次" : "该 Provider 不提供余额接口，只按错误切换"}</small>
          </div>

          <div className="prov-accounts">
            {current.accounts.map((account) => (
              <AccountRow
                key={account.id}
                account={account}
                busy={busy}
                supportsBalance={current.supportsBalance}
                onEdit={() => setEditing({ id: account.id, label: account.label, apiKey: "", baseUrl: account.baseUrl, enabled: account.enabled })}
                onDelete={() => void remove(account)}
              />
            ))}
            {current.accounts.length === 0 && (
              <div className="prov-no-account"><KeyRound size={16} /><span>还没有 {SHORT[current.provider] ?? current.title} 账号</span></div>
            )}
          </div>

          {editing ? (
            <div className="prov-editor">
              <div className="prov-editor-head">
                <strong>{editing.id ? "编辑账号" : `添加 ${SHORT[current.provider] ?? current.title} 账号`}</strong>
                <button type="button" className="prov-icon" onClick={() => setEditing(null)}>×</button>
              </div>
              <div className="prov-editor-grid">
                <label><span>名称</span><input value={editing.label} onChange={(event) => setEditing({ ...editing, label: event.target.value })} placeholder="主号" /></label>
                <label><span>API Key</span><div className="prov-key"><input type={showKey ? "text" : "password"} value={editing.apiKey ?? ""} onChange={(event) => setEditing({ ...editing, apiKey: event.target.value })} placeholder={editing.id ? "留空不改" : "sk-..."} /><button type="button" onClick={() => setShowKey((value) => !value)}>{showKey ? "隐藏" : "显示"}</button></div></label>
                <label><span>Base URL</span><input value={editing.baseUrl ?? ""} onChange={(event) => setEditing({ ...editing, baseUrl: event.target.value })} placeholder={current.proxyUrl.replace(/\/provider-pool\/.*$/, "")} /></label>
              </div>
              <div className="prov-editor-actions">
                <button type="button" className="button button-quiet" onClick={() => setEditing(null)}>取消</button>
                <button type="button" className="button button-primary" disabled={busy || !editing.label.trim()} onClick={() => void save()}>保存</button>
              </div>
            </div>
          ) : (
            <button type="button" className="prov-add" onClick={() => setEditing(emptyForm(current))} disabled={busy}>
              <Plus size={14} /> 添加账号
            </button>
          )}

          <div className="prov-proxy">
            <div className="prov-proxy-title"><KeyRound size={12} /> 代理地址</div>
            <div className="prov-proxy-row"><span>Base URL</span><code>{current.proxyUrl}</code><button type="button" onClick={() => void copy(current.proxyUrl, " Base URL")}><Copy size={12} /></button></div>
            <div className="prov-proxy-row"><span>API Key</span><code>{current.proxyKey}</code><button type="button" onClick={() => void copy(current.proxyKey, "代理 Key")}><Copy size={12} /></button></div>
            <p>{current.protocol === "anthropic" ? "把 Anthropic 客户端的 Base URL 指向这里，使用代理 Key；真实 Key 只保存在本机。" : "把 OpenAI 兼容客户端的 Base URL 指向这里，使用代理 Key；真实 Key 只保存在本机。"} 启动或空闲 5 分钟后会重新评估最佳账号。</p>
          </div>
        </div>
      )}
    </section>
  );
}
