import { ArrowUpRight, Clock3, ShieldAlert } from "lucide-react";
import type { Agent, Approval } from "../types";
import { providerOf } from "../lib/providers";
import { cn, relativeTime, resetCountdown, riskLabel } from "../lib/format";

const STATUS_LABEL: Record<Approval["status"], string> = {
  pending: "待审批",
  approved: "已批准",
  denied: "已拒绝",
  expired: "已过期"
};

function expiryLabel(approval: Approval): string {
  if (approval.status !== "pending") return STATUS_LABEL[approval.status];
  if (!approval.expiresAt) return relativeTime(approval.createdAt);
  const countdown = resetCountdown(approval.expiresAt);
  if (!countdown) return relativeTime(approval.createdAt);
  if (countdown === "即将重置") return "即将自动过期";
  return countdown.replace("重置", "自动过期");
}

export function ApprovalQueue({
  approvals,
  agents,
  onOpen
}: {
  approvals: Approval[];
  agents: Agent[];
  onOpen: (approval: Approval) => void;
}) {
  const agentMap = new Map(agents.map((agent) => [agent.id, agent]));
  if (approvals.length === 0) {
    return (
      <div className="empty-panel">
        <span className="empty-check">✓</span>
        <p>没有待审批的请求</p>
        <span>新的审批请求会实时出现在这里</span>
      </div>
    );
  }
  return (
    <div className="approval-queue">
      {approvals.map((approval) => {
        const agent = agentMap.get(approval.agentId);
        const meta = providerOf(approval.provider);
        const project = agent?.project ?? approval.cwd.split("/").pop() ?? "未知项目";
        return (
          <button
            key={approval.id}
            type="button"
            className={cn("approval-queue-item", `risk-${approval.risk}`)}
            aria-label={`${riskLabel(approval.risk)} · ${agent?.name ?? meta.short} · ${approval.command} · ${project}`}
            onClick={() => onOpen(approval)}
          >
            <div className="approval-queue-top">
              <span className="approval-provider">
                <span
                  className="approval-provider-dot"
                  style={{ background: meta.color }}
                  aria-hidden="true"
                />
                {meta.short}
              </span>
              <span className={cn("risk-chip", `risk-${approval.risk}`)}>{riskLabel(approval.risk)}</span>
            </div>
            <p className="approval-queue-command" title={approval.command}>
              {approval.command}
            </p>
            <div className="approval-queue-meta">
              <span>{project}</span>
              <span className="approval-queue-expiry">
                <Clock3 size={11} aria-hidden="true" />
                {expiryLabel(approval)}
              </span>
            </div>
            <span className="approval-queue-cta">
              去审批 <ArrowUpRight size={12} aria-hidden="true" />
            </span>
          </button>
        );
      })}
      <div className="approval-queue-foot">
        <ShieldAlert size={12} aria-hidden="true" />
        <span>审批决定会直接回传给正在等待的 Agent</span>
      </div>
    </div>
  );
}
