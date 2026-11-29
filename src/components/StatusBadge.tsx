import type { AgentStatus } from "../types";
import { STATUS } from "../lib/providers";

export function StatusBadge({
  status,
  compact = false
}: {
  status: AgentStatus;
  compact?: boolean;
}) {
  const meta = STATUS[status];
  return (
    <span className={`status-badge tone-${meta.tone}`} title={meta.description}>
      <span className={`status-dot${meta.tone === "live" ? " is-pulsing" : ""}`} />
      <span>{compact ? meta.short : meta.label}</span>
    </span>
  );
}
