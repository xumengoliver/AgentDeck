import { useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  Clock3,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Wallet,
  X
} from "lucide-react";
import type {
  ZcodeAccountInput,
  ZcodeAccountView,
  ZcodePoolSnapshot,
  ZcodePoolStrategy
} from "../types";
import { copyToClipboard, deck } from "../lib/deckClient";
import { cn } from "../lib/format";
import { confirm } from "./confirm";
import "./ZcodePoolSettings.css";

interface ZcodePoolSettingsProps {
  pool?: ZcodePoolSnapshot;
  onRefresh: () => Promise<void>;
  onToast: (message: string) => void;
}

const STATUS_LABEL: Record<string, string> = {
  ready: "可用",
  pending: "待刷新",
  error: "额度异常",
  cooldown: "冷却中",
  exhausted: "额度用尽",
  expired: "订阅到期",
  disabled: "已停用",
  unconfigured: "缺少 Key"
};

const HOST_LABEL = { bigmodel: "BigModel", zai: "Z.ai" } as const;

function emptyForm(): ZcodeAccountInput {
  return {
    label: "",
    host: "bigmodel",
    apiKey: "",
    enabled: true
  };
}

function pct(value?: number): string {
  if (value === undefined || value === null || Number.isNaN(value)) return "—";
  return `${Math.round(value)}%`;
}

function relativeReset(value?: string | null): string {
  if (!value) return "重置时间未知";
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return "重置时间未知";
  const delta = stamp - Date.now();
  if (delta <= 0) return "即将重置";
  const minutes = Math.ceil(delta / 60_000);
  if (minutes < 60) return `${minutes} 分钟后重置`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours} 小时 ${rest} 分后重置` : `${hours} 小时后重置`;
  const days = Math.floor(hours / 24);
  return `${days} 天 ${hours % 24} 小时后重置`;
}

function expiryParts(value?: string | null): { date: string; note: string } {
  if (!value) return { date: "未设置", note: "额度接口不提供到期日" };
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return { date: value, note: "手动填写" };
  const days = Math.ceil((stamp - Date.now()) / 86_400_000);
  if (days < 0) return { date: value.slice(0, 10), note: "已到期" };
  return { date: value.slice(0, 10), note: `${days} 天后到期` };
}

function AccountCard({
  account,
  current,
  busy,
  onEdit,
  onDelete,
  onUseReset
}: {
  account: ZcodeAccountView;
  current: boolean;
  busy: boolean;
  onEdit: () => void;
  onDelete: () => void;
  onUseReset: (type: "week" | "five_hour") => void;
}) {
  const quota = account.quota;
  const expiry = expiryParts(account.subscriptionExpiresAt);
  const weekCards = account.resetCards?.week?.length ?? 0;
  const fiveHourCards = account.resetCards?.fiveHour?.length ?? 0;
  const earliestResetExpiry = [...(account.resetCards?.week ?? []), ...(account.resetCards?.fiveHour ?? [])]
    .map((card) => card.expireTime)
    .filter((value): value is string => Boolean(value))
    .sort()[0];
  return (
    <article className={cn("pool-account-row", current && "is-current", `status-${account.status}`)}>
      <div className="pool-account-identity">
        <div className="pool-account-titleline">
          <span className="pool-account-badge">{HOST_LABEL[account.host]}</span>
          <strong>{account.label}</strong>
          {current && <span className="pool-current-chip">当前</span>}
          <span className={cn("pool-status-pill", `status-${account.status}`)}>
            {STATUS_LABEL[account.status] ?? account.status}
          </span>
        </div>
        <span className="pool-account-keyline">
          {account.hasKey ? "API Key 已保存" : "缺少 API Key"} · {account.enabled ? "参与切换" : "已停用"}
        </span>
        <span className="pool-account-subline">
          <b>{quota.planLevel?.toUpperCase() ?? "—"}</b>
          <span>{expiry.date} · {expiry.note}</span>
        </span>
        <div className="pool-reset-cards">
          <span className="pool-reset-label">重置卡</span>
          <span className={cn(weekCards > 0 && "has-cards")}>周 ×{weekCards}</span>
          <span className={cn(fiveHourCards > 0 && "has-cards")}>5h ×{fiveHourCards}</span>
          {earliestResetExpiry && (
            <span className="pool-reset-expire" title={earliestResetExpiry}>
              最早 {earliestResetExpiry.slice(5, 16)} 到期
            </span>
          )}
          {weekCards > 0 && (
            <button type="button" disabled={busy} onClick={() => onUseReset("week")}>
              用周卡
            </button>
          )}
          {fiveHourCards > 0 && (
            <button type="button" disabled={busy} onClick={() => onUseReset("five_hour")}>
              用 5h 卡
            </button>
          )}
          {account.resetCards?.error && (
            <span className="pool-reset-error" title={account.resetCards.error}>读取失败</span>
          )}
          {!account.resetCards?.error && weekCards + fiveHourCards === 0 && (
            <span className="pool-reset-empty">暂无可用</span>
          )}
        </div>
      </div>
      <div className="pool-account-metrics">
        <div className="pool-row-metric">
          <span>5 小时余额</span>
          <strong>{pct(quota.fiveHourRemainingPct)}</strong>
          <small>{relativeReset(quota.fiveHourResetsAt)}</small>
        </div>
        <div className="pool-row-metric">
          <span>周余额</span>
          <strong>{pct(quota.weeklyRemainingPct)}</strong>
          <small>{relativeReset(quota.weeklyResetsAt)}</small>
        </div>
      </div>
      <div className="pool-row-actions">
        <button type="button" className="pool-icon-button" onClick={onEdit} title="编辑账号" aria-label={`编辑 ${account.label}`}>
          <Pencil size={14} />
        </button>
        <button type="button" className="pool-icon-button danger" onClick={onDelete} title="删除账号" aria-label={`删除 ${account.label}`}>
          <Trash2 size={14} />
        </button>
      </div>
      {quota.error && (
        <p className="pool-account-error">
          {quota.error}
          {(quota.error.includes("1113") || quota.error.includes("余额不足") || quota.error.includes("资源包")) && (
            <span className="pool-error-hint">
              该 Key 可能不是 Coding Plan 专用 Key；标准 API Key 与套餐额度不通用。
            </span>
          )}
        </p>
      )}
    </article>
  );
}


export function ZcodePoolSettings({ pool, onRefresh, onToast }: ZcodePoolSettingsProps) {
  const [editing, setEditing] = useState<ZcodeAccountInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [showKey, setShowKey] = useState(false);
  const [expanded, setExpanded] = useState((pool?.accounts.length ?? 0) > 0);

  useEffect(() => {
    setExpanded((pool?.accounts.length ?? 0) > 0);
  }, [pool?.accounts.length]);

  if (!pool) {
    return (
      <section className={cn("settings-card zcode-pool-card account-pool-card", !expanded && "is-collapsed")}>
        <div className="settings-card-head">
          <span className="settings-card-icon">
            <Wallet size={16} />
          </span>
          <div>
            <h2>ZCode 账号池</h2>
            <p>多账号自动切换</p>
          </div>
        </div>
        <p className="zcode-pool-empty">演示模式不读取本机账号池；切换到实时数据后可配置 API Key 账号。</p>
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

  const saveAccount = async () => {
    if (!editing) return;
    await act(async () => {
      const result = await deck.saveZcodeAccount(editing);
      if (result.ok) setEditing(null);
      return result;
    });
  };

  const removeAccount = async (account: ZcodeAccountView) => {
    const ok = await confirm({
      title: `删除账号「${account.label}」？`,
      message: "只从本机的账号池移除这条记录，不影响你的 BigModel 订阅；之后要再用需要重新填写 Key。",
      confirmLabel: "删除"
    });
    if (ok) await act(() => deck.deleteZcodeAccount(account.id));
  };

  const useResetCard = async (account: ZcodeAccountView, type: "week" | "five_hour") => {
    const label = type === "week" ? "周额度重置卡" : "5 小时额度重置卡";
    const ok = await confirm({
      title: `为「${account.label}」使用 1 张${label}？`,
      message: "重置后立即生效，且不可撤销。",
      confirmLabel: "使用重置卡"
    });
    if (ok) await act(() => deck.useZcodeResetCard(account.id, type));
  };

  const current = pool.accounts.find((account) => account.id === pool.currentAccountId);

  const copy = async (value: string, label: string) => {
    await copyToClipboard(value);
    onToast(`已复制${label}`);
  };

  return (
    <section
      id="zcode-pool-card"
      className={cn("settings-card zcode-pool-card account-pool-card", !expanded && "is-collapsed")}
    >
      <div className="settings-card-head zcode-pool-head">
        <span className="settings-card-icon">
          <Wallet size={16} />
        </span>
        <div>
          <h2>ZCode 账号池</h2>
          <p>国内 BigModel Coding Plan · 必须使用 Coding Plan 专用 Key</p>
        </div>
        <span className="instant-badge" title="账号池修改会立即保存，不需要页面「保存设置」">即时生效</span>
        <span className="pool-head-actions">
          <button
            type="button"
            className={cn("pool-enable-pill", pool.enabled && "is-on")}
            onClick={() => void act(() => deck.setZcodePoolEnabled(!pool.enabled))}
            disabled={busy}
          >
            <span />
            {pool.enabled ? "已启用" : "已停用"}
          </button>
          <button
            type="button"
            className="button button-quiet pool-refresh"
            onClick={() => void act(() => deck.refreshZcodePool())}
            disabled={busy}
          >
            <RefreshCw size={13} className={busy ? "spin" : undefined} /> 刷新额度
          </button>
          <button
            type="button"
            className="pool-collapse-button"
            onClick={() => setExpanded((value) => !value)}
            aria-expanded={expanded}
            aria-controls="zcode-pool-card"
            aria-label={expanded ? "收起 ZCode 账号池" : "展开 ZCode 账号池"}
            title={expanded ? "收起账号池" : "展开账号池"}
          >
            <ChevronDown size={14} className={expanded ? undefined : "is-collapsed"} />
          </button>
        </span>
      </div>

      <div className="pool-collapsed-note">
        <span>{pool.accounts.length === 0 ? "未配置账号 · 默认收起" : `${pool.accounts.length} 个账号 · 已收起`}</span>
        <button type="button" onClick={() => setExpanded(true)} aria-expanded={expanded} aria-controls="zcode-pool-card">
          {pool.accounts.length === 0 ? "配置账号池" : "展开"}
        </button>
      </div>

      <div className="pool-toolbar">
        <label htmlFor="pool-strategy">切换策略</label>
        <div className="pool-select-wrap">
          <select
            id="pool-strategy"
            value={pool.strategy}
            onChange={(event) =>
              void act(() => deck.setZcodePoolStrategy(event.target.value as ZcodePoolStrategy))
            }
            disabled={busy}
          >
            <option value="smart">智能：粘性 + 优先消耗将重置额度</option>
            <option value="sticky">粘性：当前账号用尽再切换</option>
            <option value="drain">清仓：优先使用最早重置的账号</option>
          </select>
          <ChevronDown size={13} />
        </div>
        <span className="pool-toolbar-note">
          {current ? `当前：${current.label}` : "尚未选择当前账号"} · 启动或空闲 5 分钟后重选
        </span>
      </div>

      <div className="pool-account-list">
        {pool.accounts.map((account) => (
          <AccountCard
            key={account.id}
            account={account}
            current={account.id === pool.currentAccountId}
            busy={busy}
            onEdit={() =>
              setEditing({
                id: account.id,
                label: account.label,
                host: account.host,
                apiKey: "",
                enabled: account.enabled
              })
            }
            onDelete={() => void removeAccount(account)}
            onUseReset={(type) => void useResetCard(account, type)}
          />
        ))}
        {pool.accounts.length === 0 && (
          <div className="pool-empty-box">
            <KeyRound size={18} />
            <strong>还没有绑定账号</strong>
            <p>添加 3 个 BigModel Coding Plan 专用 API Key，ZCode 就能在同一个会话里自动换号；标准 API Key 会返回 1113。</p>
          </div>
        )}
      </div>

      {editing ? (
        <div className="pool-editor">
          <div className="pool-editor-head">
            <strong>{editing.id ? "编辑账号" : "添加 ZCode 账号"}</strong>
            <button type="button" className="pool-icon-button" onClick={() => setEditing(null)} title="关闭" aria-label="关闭账号编辑器">
              <X size={14} />
            </button>
          </div>
          <div className="pool-editor-grid">
            <label>
              <span>账号名称</span>
              <input
                value={editing.label}
                placeholder="例如：Max 1"
                autoFocus
                onChange={(event) => setEditing({ ...editing, label: event.target.value })}
              />
            </label>
            <label>
              <span>区域</span>
              <select
                value={editing.host}
                onChange={(event) =>
                  setEditing({ ...editing, host: event.target.value as "bigmodel" | "zai" })
                }
              >
                <option value="bigmodel">BigModel（国内）</option>
                <option value="zai">Z.ai（海外）</option>
              </select>
            </label>
            <label className="wide">
              <span>API Key（必须是 Coding Plan 专用 Key）</span>
              <input
                type={showKey ? "text" : "password"}
                value={editing.apiKey ?? ""}
                placeholder={editing.id ? "留空保留原 Key" : "粘贴 Coding Plan API Key"}
                onChange={(event) => setEditing({ ...editing, apiKey: event.target.value })}
              />
              <button
                type="button"
                className="pool-key-toggle"
                onClick={() => setShowKey((value) => !value)}
                aria-label={showKey ? "隐藏账号 API Key" : "显示账号 API Key"}
                title={showKey ? "隐藏账号 API Key" : "显示账号 API Key"}
              >
                {showKey ? "隐藏" : "显示"}
              </button>
            </label>
            <p className="pool-subscription-note">
              订阅到期时间由 BigModel 订阅接口自动读取，无需手动填写。
            </p>
            <label className="pool-checkbox">
              <input
                type="checkbox"
                checked={editing.enabled ?? true}
                onChange={(event) => setEditing({ ...editing, enabled: event.target.checked })}
              />
              <span>参与自动切换</span>
            </label>
          </div>
          <p className="pool-api-key-hint">
            BigModel 自 2026-10-16 起把「模型标准 API Key」和「GLM Coding Plan API Key」分开管理。
            标准 API Key 即使账号有套餐额度，也会返回 1113，必须使用 Coding Plan 专用 Key。
          </p>
          <div className="pool-editor-actions">
            {!editing.label.trim() && <span className="field-hint">填写账号名称后才能保存</span>}
            <button type="button" className="button button-quiet" onClick={() => setEditing(null)}>
              取消
            </button>
            <button
              type="button"
              className="button button-primary"
              onClick={() => void saveAccount()}
              disabled={busy || !editing.label.trim()}
              title={!editing.label.trim() ? "请先填写账号名称" : undefined}
            >
              {busy ? <span className="button-spinner" /> : <Check size={14} />} 保存账号
            </button>
          </div>
        </div>
      ) : (
        <button type="button" className="button button-quiet pool-add-button" onClick={() => setEditing(emptyForm())}>
          <Plus size={14} /> 添加 ZCode 账号
        </button>
      )}

      <div className="pool-proxy-box">
        <div className="pool-proxy-head"><KeyRound size={13} /><strong>代理地址</strong></div>
        <div className="pool-copy-row">
          <span>Base URL</span>
          <code>{pool.proxyUrl}</code>
          <button type="button" className="pool-icon-button" onClick={() => void copy(pool.proxyUrl, " Base URL")} title="复制">
            <Copy size={13} />
          </button>
        </div>
        <div className="pool-copy-row">
          <span>API Key</span>
          <code>{showKey ? pool.proxyKey : "••••••••••••••••"}</code>
          <button type="button" className="pool-icon-button" onClick={() => void copy(pool.proxyKey, "代理 Key")} title="复制">
            <Copy size={13} />
          </button>
          <button type="button" className="pool-icon-button" onClick={() => setShowKey((value) => !value)} title={showKey ? "隐藏" : "显示"} aria-label={showKey ? "隐藏代理 Key" : "显示代理 Key"}>
            {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
          </button>
        </div>
        <p className="pool-proxy-help">
          ZCode → 设置 → 模型设置 → 添加供应商；协议选 Anthropic Messages，模型填 GLM-5.4 / GLM-5.3-Flash。
          真实 Key 只保存在本机，不会上传。
        </p>
      </div>
    </section>
  );
}
