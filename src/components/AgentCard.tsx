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
import { useState } from "react";
import type { Agent, QuotaWindow } from "../types";
import { providerOf, STATUS } from "../lib/providers";
import { cacheHitRate, cn, compactNumber, money, relativeTime } from "../lib/format";
import { quotaValueText } from "../lib/quotas";
import { ProviderMark } from "./ProviderMark";

function primaryQuota(quota: QuotaWindow[]): QuotaWindow | null {
  return quota.find((item) => item.kind === "session") ?? quota[0] ?? null;
}

const CALLSIGN: Record<string, string> = {
  claude: "CL",
  codex: "CX",
  dsh: "DS",
  opencode: "OC",
  gemini: "GM",
  zcode: "ZC",
  cursor: "CU",
  generic: "AG"
};

const STATUS_COLOR: Record<string, string> = {
  working: "#2f7a52",
  approval: "#c27a2c",
  waiting: "#c27a2c",
  idle: "#6e756b",
  paused: "#7b8178",
  offline: "#92978f",
  error: "#b5483d"
};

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
  const statusMeta = STATUS[agent.status];
  const quota = primaryQuota(agent.quota);
  const quotaValue = quotaValueText(quota);
  const cacheRate = cacheHitRate(agent.tokens);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const inProgress = agent.todos.find((todo) => todo.status === "in_progress");
  const hasTodos = agent.todos.length > 0;
  const [confirming, setConfirming] = useState(false);
  const live = agent.status === "working";
  const callsign = `${CALLSIGN[agent.provider] ?? "AG"}-${String(index + 1).padStart(2, "0")}`;
  const nextStep = inProgress
    ? inProgress.text
    : !hasTodos
      ? "任务清单未提供"
      : agent.lastResult
        ? "当前任务已完成"
        : "等待任务下发";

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

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onOpen(agent);
    }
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
      onClick={() => onOpen(agent)}
      onKeyDown={onKeyDown}
      role="button"
      tabIndex={0}
      aria-label={`${agent.project} · ${agent.name} · ${statusMeta.label}`}
    >
      <span className="strip-tab" aria-hidden="true" />
      <div className="strip-main">
        <header className="strip-head">
          <span className="strip-callsign">{callsign}</span>
          <ProviderMark provider={agent.provider} size={24} />
          <span className="strip-provider">{meta.name}</span>
          <span className="strip-project">{agent.project}</span>
          {agent.pid && <span className="strip-pid">PID {agent.pid}</span>}
          {agent.isSubagent && <span className="strip-child-tag">子智能体</span>}
          <span className={cn("strip-status", `is-${statusMeta.tone}`)}>
            <i /> {statusMeta.label}
          </span>
          <div className="strip-tools" onClick={(event) => event.stopPropagation()}>
            {agent.capabilities.message && agent.status === "paused" && (
              <button type="button" className="strip-action" title="恢复" onClick={() => onControl(agent, "resume")}>
                <Play size={13} />
              </button>
            )}
            {agent.status === "working" && agent.capabilities.stop && (
              <button
                type="button"
                className={cn("strip-action", confirming && "is-confirming")}
                title={confirming ? "再次点击确认停止" : "停止"}
                onClick={stop}
              >
                {confirming ? <span className="strip-confirm">确认?</span> : <Square size={12} />}
              </button>
            )}
            {agent.status === "paused" && <Pause size={13} className="strip-paused" />}
            <button
              type="button"
              className="strip-action"
              title="打开项目目录"
              onClick={(event) => {
                event.stopPropagation();
                onControl(agent, "open_folder");
              }}
            >
              <FolderOpen size={13} />
            </button>
          </div>
        </header>

        <div className="strip-body">
          <div className="strip-intro">
            <div className="strip-titleline">
              <h3>{agent.name}</h3>
              {agent.muted && <span className="strip-muted">已静音</span>}
            </div>
            <div className={cn("strip-activity", live && "is-live")}>
              {agent.status === "error" ? (
                <AlertTriangle size={13} />
              ) : agent.status === "approval" ? (
                <ShieldAlert size={13} />
              ) : live ? (
                <span className="activity-spinner" />
              ) : agent.status === "idle" ? (
                <CheckCircle2 size={13} />
              ) : (
                <Terminal size={13} />
              )}
              <span>{agent.activity}</span>
            </div>
          </div>

          <div className="strip-progress">
            <div className="strip-progress-head">
              <span><Zap size={11} /> 进度</span>
              <strong>{hasTodos ? `${agent.progressPct}%` : "—"}</strong>
            </div>
            <div className="strip-bar">
              <span style={{ width: `${hasTodos ? agent.progressPct : 0}%` }} />
            </div>
            <span className="strip-next">
              {hasTodos ? `${completed}/${agent.todos.length} 项 · ` : ""}
              {nextStep}
            </span>
          </div>
        </div>

        <div className="strip-data">
          <span><b>任务</b>{hasTodos ? `${completed}/${agent.todos.length}` : "—"}</span>
          <span><b>上下文</b>{agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}</span>
          <span><b>{quota?.label.replace("窗口", "") ?? "额度"}</b>{quotaValue}</span>
          <span><b>缓存</b>{cacheRate == null ? "—" : `${cacheRate}%`}</span>
          <span><b>成本</b>{money(agent.costUsd)} · {compactNumber(agent.tokens.total)} tok</span>
          <span className="strip-model"><b>模型</b>{agent.model}</span>
          <span><b>更新</b>{relativeTime(agent.updatedAt)}</span>
        </div>

        {agent.error && (
          <div className="strip-error">
            <AlertTriangle size={12} />
            <span>{agent.error}</span>
          </div>
        )}

        {subagents.length > 0 && (
          <div className="strip-children">
            <span className="strip-children-label">
              <Users size={11} /> 子智能体 {subagents.length}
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
                  >
                    <span className="strip-child-dot" />
                    <span className="strip-child-name">{child.name}</span>
                    <span className="strip-child-provider">{childMeta.short}</span>
                    <span className="strip-child-state">{STATUS[child.status].short}</span>
                    <CornerDownRight size={10} />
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
          <ShieldAlert size={13} />
          <span>有操作等待放行</span>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpen(agent);
            }}
          >
            去处理 <ChevronRight size={12} />
          </button>
        </div>
      )}
    </article>
  );
}
