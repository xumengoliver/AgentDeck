import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock3,
  Coins,
  CornerDownRight,
  FolderOpen,
  Gauge,
  Pause,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  Users,
  Zap
} from "lucide-react";
import { useState } from "react";
import type { Agent, QuotaWindow } from "../types";
import { providerOf, STATUS } from "../lib/providers";
import { cn, compactNumber, money, relativeTime } from "../lib/format";
import { quotaValueText } from "../lib/quotas";
import { ProviderMark } from "./ProviderMark";
import { StatusBadge } from "./StatusBadge";
import { ProgressBar } from "./Progress";

function primaryQuota(quota: QuotaWindow[]): QuotaWindow | null {
  return quota.find((item) => item.kind === "session") ?? quota[0] ?? null;
}

export function AgentCard({
  agent,
  subagents = [],
  onOpen,
  onOpenSubagent,
  onControl,
  index
}: {
  agent: Agent;
  subagents?: Agent[];
  onOpen: (agent: Agent) => void;
  onOpenSubagent?: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  index: number;
}) {
  const meta = providerOf(agent.provider);
  const quota = primaryQuota(agent.quota);
  const quotaValue = quotaValueText(quota);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const inProgress = agent.todos.find((todo) => todo.status === "in_progress");
  const hasTodos = agent.todos.length > 0;
  const [confirming, setConfirming] = useState(false);
  const live = agent.status === "working";
  const needsAttention = agent.status === "approval" || agent.status === "error";

  const stop = (event: React.MouseEvent) => {
    event.stopPropagation();
    if (!confirming) {
      setConfirming(true);
      window.setTimeout(() => setConfirming(false), 3_500);
      return;
    }
    setConfirming(false);
    onControl(agent, "stop");
  };

  return (
    <article
      className={cn("agent-card", `is-${agent.status}`, needsAttention && "needs-attention")}
      style={
        {
          "--provider-color": meta.color,
          "--provider-glow": meta.glow,
          "--card-delay": `${Math.min(index, 8) * 45}ms`
        } as React.CSSProperties
      }
      onClick={() => onOpen(agent)}
    >
      <div className="agent-card-accent" />
      <header className="agent-card-head">
        <ProviderMark provider={agent.provider} size={38} />
        <div className="agent-identity">
          <div className="agent-provider-line">
            <span className="agent-provider">{meta.name}</span>
            {agent.pid && <span className="agent-pid">PID {agent.pid}</span>}
          </div>
          <span className="agent-project">{agent.project}</span>
        </div>
        <StatusBadge status={agent.status} />
      </header>

      <div className="agent-card-title-row">
        <h3 className="agent-title">{agent.name}</h3>
        {agent.isSubagent && <span className="subagent-badge">子智能体</span>}
        {agent.muted && <span className="muted-chip">已静音</span>}
      </div>

      <div className={cn("agent-activity", live && "is-live")}>
        {agent.status === "error" ? (
          <AlertTriangle size={14} className="activity-icon error" />
        ) : agent.status === "approval" ? (
          <ShieldAlert size={14} className="activity-icon warn" />
        ) : live ? (
          <span className="activity-spinner" />
        ) : agent.status === "idle" ? (
          <CheckCircle2 size={14} className="activity-icon success" />
        ) : (
          <Terminal size={14} className="activity-icon" />
        )}
        <span>{agent.activity}</span>
      </div>

      <div className="agent-progress">
        <div className="agent-progress-head">
          <span className="progress-label">
            <Zap size={12} />
            任务进度
          </span>
          <span className="progress-count">
            {hasTodos ? (
              <>
                {completed}/{agent.todos.length}
                <span className="progress-percent">{agent.progressPct}%</span>
              </>
            ) : (
              "未提供"
            )}
          </span>
        </div>
        {hasTodos ? (
          <ProgressBar value={agent.progressPct} tone={agent.status === "error" ? "danger" : "accent"} />
        ) : (
          <div className="progress-untracked">
            <span />
          </div>
        )}
        <span className="progress-next">
          {inProgress
            ? `下一步 · ${inProgress.text}`
            : !hasTodos
              ? "暂无任务清单 · 以活动流为准"
              : agent.lastResult
                ? "当前任务已完成"
                : "等待任务下发"}
        </span>
      </div>

      <div className="agent-metrics">
        <div className="agent-metric">
          <span className="metric-icon">
            <Gauge size={13} />
          </span>
          <span className="metric-label">上下文</span>
          <strong className={cn(agent.context.usedPct >= 80 && "is-danger", agent.context.usedPct >= 65 && "is-warn")}>
            {agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}
          </strong>
        </div>
        <div className="agent-metric">
          <span className="metric-icon">
            <Clock3 size={13} />
          </span>
          <span className="metric-label">{quota?.label.replace("窗口", "") ?? "额度"}</span>
          <strong className={cn(quota?.kind !== "balance" && quota && quota.usedPct >= 85 && "is-danger", quota?.kind !== "balance" && quota && quota.usedPct >= 70 && "is-warn")}>
            {quotaValue}
          </strong>
        </div>
        <div className="agent-metric">
          <span className="metric-icon">
            <Coins size={13} />
          </span>
          <span className="metric-label">成本</span>
          <strong>{money(agent.costUsd)}</strong>
        </div>
      </div>

      {agent.error && (
        <div className="agent-error">
          <AlertTriangle size={13} />
          <span>{agent.error}</span>
        </div>
      )}

      {subagents.length > 0 && (
        <div className="subagent-strip">
          <div className="subagent-strip-head">
            <Users size={12} />
            <span>子智能体</span>
            <span className="subagent-count">{subagents.length}</span>
            <span className="subagent-hint">点击查看</span>
          </div>
          <div className="subagent-chips">
            {subagents.slice(0, 3).map((child) => {
              const childMeta = providerOf(child.provider);
              return (
                <button
                  key={child.id}
                  type="button"
                  className={cn("subagent-chip", `is-${child.status}`)}
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpenSubagent?.(child);
                  }}
                  title={`${child.name} · ${child.activity}`}
                >
                  <span className={`subagent-dot tone-${STATUS[child.status].tone}`} />
                  <span className="subagent-name">{child.name}</span>
                  <span className="subagent-provider" style={{ color: childMeta.color }}>
                    {childMeta.short}
                  </span>
                  <CornerDownRight size={10} />
                </button>
              );
            })}
            {subagents.length > 3 && (
              <span className="subagent-more">+{subagents.length - 3}</span>
            )}
          </div>
        </div>
      )}

      <footer className="agent-card-foot">
        <span className="model-chip" title={agent.model}>
          <span className="model-dot" />
          {agent.model}
        </span>
        <span className="tokens-chip">{compactNumber(agent.tokens.total)} tok</span>
        <span className="updated-at">{relativeTime(agent.updatedAt)}</span>
        <div className="card-actions">
          {agent.capabilities.message && agent.status === "paused" && (
            <button
              type="button"
              className="card-icon-button"
              title="恢复"
              onClick={(event) => {
                event.stopPropagation();
                onControl(agent, "resume");
              }}
            >
              <Play size={13} />
            </button>
          )}
          {agent.status === "working" && agent.capabilities.stop && (
            <button
              type="button"
              className={cn("card-icon-button", confirming && "is-confirming")}
              title={confirming ? "再次点击确认停止" : "停止"}
              onClick={stop}
            >
              {confirming ? <span className="confirm-text">确认?</span> : <Square size={12} />}
            </button>
          )}
          {agent.status === "paused" && <Pause size={13} className="paused-icon" />}
          <button
            type="button"
            className="card-icon-button"
            title="打开项目目录"
            onClick={(event) => {
              event.stopPropagation();
              onControl(agent, "open_folder");
            }}
          >
            <FolderOpen size={13} />
          </button>
        </div>
      </footer>

      {agent.status === "approval" && (
        <div className="approval-strip">
          <ShieldAlert size={13} />
          <span>有操作等待你确认</span>
          <span className="approval-strip-action">
            去审批 <ArrowRight size={12} />
          </span>
        </div>
      )}
    </article>
  );
}
