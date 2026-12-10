import type { AgentStatus } from "../types";
import { STATUS } from "../lib/providers";

/**
 * Chinese short labels for code-like compact badges (P2-16). The English short
 * codes stay in `STATUS` for dev-facing places; the UI always reads Chinese.
 */
const SHORT_LABEL: Record<AgentStatus, string> = {
  working: "执行",
  approval: "待审批",
  waiting: "等待输入",
  idle: "空闲",
  error: "异常",
  paused: "暂停",
  offline: "结束"
};

export function statusShortLabel(status: AgentStatus): string {
  return SHORT_LABEL[status] ?? STATUS[status].short;
}

export function StatusBadge({
  status,
  compact = false
}: {
  status: AgentStatus;
  compact?: boolean;
}) {
  const meta = STATUS[status];
  return (
    <span
      className={`status-badge tone-${meta.tone}`}
      title={`${meta.label}：${meta.description}`}
      data-status={status}
    >
      <span className={`status-dot${meta.tone === "live" ? " is-pulsing" : ""}`} aria-hidden="true" />
      <span>{compact ? statusShortLabel(status) : meta.label}</span>
    </span>
  );
}
