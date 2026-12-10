import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  CornerDownRight,
  FolderOpen,
  Pause,
  Play,
  ShieldAlert,
  Square,
  Terminal,
  Users,
  Zap
} from "lucide-react";
import { useId } from "react";
import type { Agent, Approval, QuotaWindow } from "../types";
import { providerOf, STATUS } from "../lib/providers";
import {
  cacheHitRate,
  cn,
  compactNumber,
  money,
  pct,
  relativeTime,
  resetCountdown,
  riskLabel
} from "../lib/format";
import { quotaValueText } from "../lib/quotas";
import { ProviderMark } from "./ProviderMark";
import { ConfirmButton } from "./confirm";
import { statusShortLabel } from "./StatusBadge";

function primaryQuota(quota: QuotaWindow[]): QuotaWindow | null {
  return quota.find((item) => item.kind === "session") ?? quota[0] ?? null;
}

const STATUS_COLOR: Record<string, string> = {
  working: "#2f7a52",
  approval: "#c27a2c",
  waiting: "#c27a2c",
  idle: "#6e756b",
  paused: "#7b8178",
  offline: "#92978f",
  error: "#b5483d"
};

/** Relative moment an approval lapses, e.g. 「4 分钟后过期」. */
function approvalExpiryText(approval: Approval): string {
  if (approval.expiresAt) return resetCountdown(approval.expiresAt).replace("重置", "过期");
  return `${relativeTime(approval.createdAt)}提交`;
}

export function AgentCard({
  agent,
  subagents = [],
  onOpen,
  onOpenSubagent,
  onControl,
  index,
  readOnly = false,
  approval,
  onOpenApproval
}: {
  agent: Agent;
  subagents?: Agent[];
  onOpen: (agent: Agent) => void;
  onOpenSubagent?: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  index: number;
  /** Disables the controls that change an agent's state. */
  readOnly?: boolean;
  /** Pending approval for this agent, rendered as the clearance information block. */
  approval?: Approval;
  /** Sends "去审批" to the approvals page (UX-06); falls back to the drawer without it. */
  onOpenApproval?: (approval: Approval) => void;
}) {
  const meta = providerOf(agent.provider);
  const statusMeta = STATUS[agent.status];
  const quota = primaryQuota(agent.quota);
  const quotaValue = quotaValueText(quota);
  const cacheRate = cacheHitRate(agent.tokens);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const inProgress = agent.todos.find((todo) => todo.status === "in_progress");
  const hasTodos = agent.todos.length > 0;
  const progress = pct(agent.progressPct);
  const live = agent.status === "working";
  const titleId = useId();
  const readOnlyHintId = useId();
  const nextStep = inProgress
    ? inProgress.text
    : !hasTodos
      ? "任务清单未提供"
      : agent.lastResult
        ? "当前任务已完成"
        : "等待任务下发";

  // Mouse users can click anywhere in the card except its controls. Keyboard
  // users get a real button on the title instead of a `role=button` wrapper,
  // so nested controls keep their own semantics (A11Y-04).
  const handleCardClick = (event: React.MouseEvent<HTMLElement>) => {
    if ((event.target as HTMLElement).closest("button, a")) return;
    onOpen(agent);
  };

  return (
    <article
      className={cn("flight-strip", `is-${agent.status}`)}
      style={
        {
          "--strip-accent": STATUS_COLOR[agent.status] ?? "#6e756b",
          "--strip-delay": `${Math.min(index, 8) * 35}ms`
        } as React.CSSProperties
      }
      aria-labelledby={titleId}
      onClick={handleCardClick}
    >
      <span className="strip-tab" aria-hidden="true" />
      <div className="strip-main">
        <header className="strip-head">
          <ProviderMark provider={agent.provider} size={24} />
          <span className="strip-provider">{meta.name}</span>
          <span className="strip-project" title={agent.project}>{agent.project}</span>
          {agent.pid && <span className="strip-pid">PID {agent.pid}</span>}
          {agent.isSubagent && <span className="strip-child-tag">子 Agent</span>}
          <span className={cn("strip-status", `is-${statusMeta.tone}`)}>
            <i aria-hidden="true" /> {statusMeta.label}
          </span>
          <div className="strip-tools" onClick={(event) => event.stopPropagation()}>
            {agent.capabilities.message && agent.status === "paused" && (
              <button
                type="button"
                className="strip-action"
                title={readOnly ? "只读模式下不能恢复" : "恢复"}
                aria-label={`恢复 ${agent.name}`}
                aria-disabled={readOnly || undefined}
                aria-describedby={readOnly ? readOnlyHintId : undefined}
                disabled={readOnly}
                onClick={() => onControl(agent, "resume")}
              >
                <Play size={13} aria-hidden="true" />
              </button>
            )}
            {agent.status === "working" && agent.capabilities.stop && (
              <ConfirmButton
                className="strip-action"
                title={readOnly ? "只读模式下不能停止" : "停止"}
                aria-label={`停止 ${agent.name}`}
                aria-disabled={readOnly || undefined}
                aria-describedby={readOnly ? readOnlyHintId : undefined}
                confirmTitle="再次点击确认停止"
                confirmLabel="确认停止"
                confirmOverlay
                disabled={readOnly}
                onConfirm={() => onControl(agent, "stop")}
              >
                <Square size={12} aria-hidden="true" />
              </ConfirmButton>
            )}
            {agent.status === "paused" && <Pause size={13} className="strip-paused" aria-hidden="true" />}
            <button
              type="button"
              className="strip-action"
              title="打开项目目录"
              aria-label={`打开 ${agent.name} 的项目目录`}
              onClick={(event) => {
                event.stopPropagation();
                onControl(agent, "open_folder");
              }}
            >
              <FolderOpen size={13} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="strip-body">
          <div className="strip-intro">
            <div className="strip-titleline">
              <h3 id={titleId}>
                <button
                  type="button"
                  className="strip-open"
                  title="打开详情"
                  onClick={(event) => {
                    event.stopPropagation();
                    onOpen(agent);
                  }}
                >
                  {agent.name}
                </button>
              </h3>
              {agent.muted && <span className="strip-muted">已静音</span>}
              {readOnly && (
                <span
                  className="strip-readonly-hint"
                  id={readOnlyHintId}
                  title="只读模式已开启：停止与恢复已禁用"
                >
                  只读模式
                </span>
              )}
            </div>
            <div className={cn("strip-activity", live && "is-live")} title={agent.activity}>
              {agent.status === "error" ? (
                <AlertTriangle size={13} aria-hidden="true" />
              ) : agent.status === "approval" ? (
                <ShieldAlert size={13} aria-hidden="true" />
              ) : live ? (
                <span className="activity-spinner" aria-hidden="true" />
              ) : agent.status === "idle" ? (
                <CheckCircle2 size={13} aria-hidden="true" />
              ) : (
                <Terminal size={13} aria-hidden="true" />
              )}
              <span>{agent.activity}</span>
            </div>
          </div>

          <div className="strip-progress">
            <div className="strip-progress-head">
              <span><Zap size={11} aria-hidden="true" /> 进度</span>
              <strong>{hasTodos ? `${progress}%` : "—"}</strong>
            </div>
            <div className="strip-bar">
              <span style={{ width: `${hasTodos ? progress : 0}%` }} />
            </div>
            <span className="strip-next" title={nextStep}>
              {hasTodos ? `${completed}/${agent.todos.length} 项 · ` : ""}
              {nextStep}
            </span>
          </div>
        </div>

        <div className="strip-data">
          <span><b>任务</b>{hasTodos ? `${completed}/${agent.todos.length}` : "—"}</span>
          <span><b>上下文</b>{agent.context.window > 0 ? `${pct(agent.context.usedPct)}%` : "—"}</span>
          <span><b>{quota?.label.replace("窗口", "") ?? "额度"}</b>{quotaValue}</span>
          <span><b>缓存</b>{cacheRate == null ? "—" : `${cacheRate}%`}</span>
          <span><b>成本</b>{money(agent.costUsd)} · {compactNumber(agent.tokens.total)} tok</span>
          <span className="strip-model" title={agent.model}><b>模型</b>{agent.model}</span>
          <span><b>更新</b>{relativeTime(agent.updatedAt)}</span>
        </div>

        {agent.error && (
          <div className="strip-error">
            <AlertTriangle size={12} aria-hidden="true" />
            <span title={agent.error}>{agent.error}</span>
          </div>
        )}

        {subagents.length > 0 && (
          <div className="strip-children">
            <span className="strip-children-label">
              <Users size={11} aria-hidden="true" /> 子 Agent {subagents.length}
            </span>
            <div className="strip-child-list">
              {subagents.slice(0, 3).map((child) => {
                const childMeta = providerOf(child.provider);
                return (
                  <button
                    key={child.id}
                    type="button"
                    className={cn("strip-child", `is-${child.status}`)}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenSubagent?.(child);
                    }}
                    title={`${child.name} · ${child.activity}`}
                    aria-label={`查看子 Agent ${child.name}：${child.activity}`}
                  >
                    <span className="strip-child-dot" aria-hidden="true" />
                    <span className="strip-child-name">{child.name}</span>
                    <span className="strip-child-provider">{childMeta.short}</span>
                    <span className="strip-child-state">{statusShortLabel(child.status)}</span>
                    <CornerDownRight size={10} aria-hidden="true" />
                  </button>
                );
              })}
              {subagents.length > 3 && <span className="strip-child-more">+{subagents.length - 3}</span>}
            </div>
          </div>
        )}
      </div>

      {agent.status === "approval" && (
        <div className="strip-clearance">
          <span className="strip-clearance-title">有操作等待审批</span>
          <span className="strip-clearance-meta">
            {approval ? `${riskLabel(approval.risk)} · ${approvalExpiryText(approval)}` : "等待你的处理"}
          </span>
          {approval && onOpenApproval ? (
            <button
              type="button"
              title="前往审批页处理该请求"
              onClick={(event) => {
                event.stopPropagation();
                onOpenApproval(approval);
              }}
            >
              去审批 <ChevronRight size={12} aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              title="打开详情查看上下文"
              onClick={(event) => {
                event.stopPropagation();
                onOpen(agent);
              }}
            >
              查看详情 <ChevronRight size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </article>
  );
}
