import type { DeepseekAccountView } from "../types";
import { ProviderMark } from "../components/ProviderMark";
import { cn } from "../lib/format";

const STATUS_LABEL: Record<string, string> = {
  ready: "可用",
  low: "余额偏低",
  empty: "余额不足",
  error: "查询失败",
  disabled: "已停用",
  unconfigured: "缺少 Key",
  pending: "同步中",
  cooldown: "冷却中"
};

function amount(currency: string, value: number): string {
  const symbol = currency === "USD" ? "$" : currency === "CNY" ? "¥" : `${currency} `;
  return `${symbol}${value.toFixed(2)}`;
}

export function DeepseekQuotaCard({ account }: { account: DeepseekAccountView }) {
  const primary = account.balances[0];
  const status = account.status;
  return (
    <article className={cn("qcard", "qcard-deepseek", `is-${status}`, account.current && "is-current")}>
      <header className="qcard-head">
        <ProviderMark provider="dsh" size={16} />
        <strong className="qcard-name">{account.label}</strong>
        <span className="qcard-meta">DeepSeek · {STATUS_LABEL[status] ?? status}</span>
        {account.current && <span className="qcard-current">当前</span>}
        <span className={cn("qcard-dot", `is-${status}`)} title={STATUS_LABEL[status] ?? status} />
      </header>
      <div className="qcard-ds-body">
        <div className="qcard-ds-balance">
          {primary ? (
            <strong>{amount(primary.currency, primary.total)}</strong>
          ) : (
            <strong className="is-empty">—</strong>
          )}
          <span>当前余额</span>
        </div>
        <div className="qcard-ds-meta">
          {primary ? (
            primary.granted > 0 ? (
              <span>
                充值 {amount(primary.currency, primary.toppedUp)} · 赠送{" "}
                {amount(primary.currency, primary.granted)}
              </span>
            ) : primary.toppedUp !== primary.total ? (
              <span>充值 {amount(primary.currency, primary.toppedUp)}</span>
            ) : null
          ) : (
            <span>{account.error ? `查询失败：${account.error}` : "等待余额数据"}</span>
          )}
          <span>预警阈值 {amount(primary?.currency ?? "CNY", account.lowBalanceThreshold)}</span>
        </div>
      </div>
    </article>
  );
}
