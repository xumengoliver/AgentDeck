import { ArrowUpRight, Clock3, ShieldAlert } from "lucide-react";
import type { Agent, Approval } from "../types";
import { providerOf } from "../lib/providers";
import { cn, relativeTime, resetCountdown, riskLabel } from "../lib/format";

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
        <span>所有 Agent 都在自主执行</span>
      </div>
    );
  }
  return (
    <div className="approval-queue">
      {approvals.map((approval) => {
        const agent = agentMap.get(approval.agentId);
        const meta = providerOf(approval.provider);
        return (
          <button
            key={approval.id}
            type="button"
            className={cn("approval-queue-item", `risk-${approval.risk}`)}
            onClick={() => onOpen(approval)}
          >
            <div className="approval-queue-top">
              <span className="approval-provider">
                <span className="approval-provider-dot" style={{ background: meta.color }} />
                {meta.short}
              </span>
              <span className={cn("risk-chip", `risk-${approval.risk}`)}>{riskLabel(approval.risk)}</span>
            </div>
            <p className="approval-queue-command">{approval.command}</p>
            <div className="approval-queue-meta">
              <span>{agent?.project ?? approval.cwd.split("/").pop()}</span>
              <span className="approval-queue-expiry">
                <Clock3 size={11} />
                {approval.expiresAt
                  ? resetCountdown(approval.expiresAt).replace("重置", "过期")
                  : relativeTime(approval.createdAt)}
              </span>
            </div>
            <span className="approval-queue-cta">
              查看并处理 <ArrowUpRight size={12} />
            </span>
          </button>
        );
      })}
      <div className="approval-queue-foot">
        <ShieldAlert size={12} />
        <span>审批决定会直接回传给正在等待的 Agent</span>
      </div>
    </div>
  );
}
