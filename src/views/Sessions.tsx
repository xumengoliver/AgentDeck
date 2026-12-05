import {
  ArrowUpRight,
  ChevronDown,
  FolderOpen,
  Search,
  SlidersHorizontal,
  Square,
  X
} from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, AgentStatus, DashboardSnapshot, ProviderId } from "../types";
import { PROVIDERS, providerOf } from "../lib/providers";
import { cn, compactNumber, relativeTime } from "../lib/format";
import { groupAgents } from "../lib/agents";
import { quotaValueText } from "../lib/quotas";
import { ProviderMark } from "../components/ProviderMark";
import { StatusBadge } from "../components/StatusBadge";
import { ProgressBar } from "../components/Progress";
import { ConfirmButton } from "../components/confirm";

const STATUS_FILTERS: Array<{ id: "all" | AgentStatus; label: string }> = [
  { id: "all", label: "全部状态" },
  { id: "working", label: "执行中" },
  { id: "approval", label: "待审批" },
  { id: "idle", label: "空闲" },
  { id: "error", label: "异常" },
  { id: "paused", label: "已暂停" }
];

interface SessionsProps {
  snapshot: DashboardSnapshot;
  /** Source filter shared with the sidebar, so both controls stay in sync. */
  activeProvider: ProviderId | null;
  onProviderChange: (provider: ProviderId | null) => void;
  onOpenAgent: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
}

export function Sessions({
  snapshot,
  activeProvider,
  onProviderChange,
  onOpenAgent,
  onControl
}: SessionsProps) {
  const readOnly = snapshot.settings.readOnly;
  const [status, setStatus] = useState<"all" | AgentStatus>("all");
  const [query, setQuery] = useState("");

  const providers = Object.values(PROVIDERS).filter((item) =>
    snapshot.agents.some((agent) => agent.provider === item.id)
  );

  const agents = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return snapshot.agents
      .filter((agent) => (status === "all" ? true : agent.status === status))
      .filter((agent) => (activeProvider === null ? true : agent.provider === activeProvider))
      .filter((agent) =>
        needle
          ? [agent.name, agent.project, agent.model, agent.activity, agent.sessionId]
              .join(" ")
              .toLowerCase()
              .includes(needle)
          : true
      )
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }, [snapshot.agents, status, activeProvider, query]);

  // The heading counts follow the source filter, which is shared with the sidebar.
  const sourceAgents = useMemo(
    () =>
      activeProvider === null
        ? snapshot.agents
        : snapshot.agents.filter((agent) => agent.provider === activeProvider),
    [snapshot.agents, activeProvider]
  );
  const sourceSubagents = sourceAgents.filter((agent) => agent.isSubagent).length;

  const displayedAgents = useMemo(() => {
    const groups = groupAgents(agents);
    return groups.flatMap((group) => [
      { agent: group.agent, childCount: group.children.length, parentName: null as string | null },
      ...group.children.map((child) => ({
        agent: child,
        childCount: 0,
        parentName: group.agent.name
      }))
    ]);
  }, [agents]);

  const clearFilters = () => {
    setStatus("all");
    onProviderChange(null);
    setQuery("");
  };

  return (
    <div className="page sessions-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            全部会话
          </div>
          <h1 className="page-title">
            会话<span className="title-slash">/</span>
          </h1>
          <p className="page-subtitle">跨平台 Agent 会话总览，点击任意会话查看任务、额度与实时事件。</p>
        </div>
        <div className="page-heading-actions">
          <span
            className="count-pill"
            title={activeProvider ? `只统计 ${providerOf(activeProvider).name} 的会话` : undefined}
          >
            {sourceAgents.length} 个会话
            {sourceSubagents > 0 && ` · ${sourceSubagents} 个子智能体`}
            {activeProvider && ` · ${providerOf(activeProvider).name}`}
          </span>
          <button type="button" className="button button-ghost" onClick={clearFilters}>
            <SlidersHorizontal size={14} />
            重置筛选
          </button>
        </div>
      </div>

      <div className="sessions-toolbar">
        <div className="search-field">
          <Search size={14} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索会话、项目、模型或 Session ID"
            aria-label="搜索会话"
          />
          {query && (
            <button type="button" className="search-clear" onClick={() => setQuery("")}>
              <X size={13} />
            </button>
          )}
        </div>
        <div className="toolbar-chips">
          {STATUS_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn("filter-chip", status === item.id && "is-active")}
              onClick={() => setStatus(item.id)}
            >
              {item.label}
              <span>
                {item.id === "all"
                  ? snapshot.agents.length
                  : snapshot.agents.filter((agent) => agent.status === item.id).length}
              </span>
            </button>
          ))}
        </div>
        <div className="provider-select">
          <select
            value={activeProvider ?? "all"}
            onChange={(event) =>
              onProviderChange(event.target.value === "all" ? null : (event.target.value as ProviderId))
            }
            aria-label="按来源筛选"
          >
            <option value="all">全部来源</option>
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <ChevronDown size={13} />
        </div>
      </div>

      <div className="sessions-table-card">
        <div className="sessions-table-head">
          <span>Agent / 会话</span>
          <span>状态</span>
          <span>当前任务</span>
          <span>任务进度</span>
          <span>上下文</span>
          <span>额度</span>
          <span>更新</span>
          <span />
        </div>
        <div className="sessions-table-body">
          {displayedAgents.map(({ agent, childCount, parentName }) => {
            const meta = providerOf(agent.provider);
            const quota = agent.quota.find((item) => item.kind === "session") ?? agent.quota[0];
            const quotaText = quotaValueText(quota);
            const done = agent.todos.filter((todo) => todo.status === "completed").length;
            return (
              <div
                key={agent.id}
                className={cn(
                  "session-row",
                  `is-${agent.status}`,
                  agent.isSubagent && "is-subagent"
                )}
                onClick={() => onOpenAgent(agent)}
                role="button"
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") onOpenAgent(agent);
                }}
              >
                <div className={cn("session-identity", agent.isSubagent && "has-parent")}>
                  <ProviderMark provider={agent.provider} size={agent.isSubagent ? 28 : 34} />
                  <div>
                    <span className="session-name">
                      {agent.isSubagent && <span className="session-tree-mark">↳</span>}
                      <span className="session-name-text" title={agent.name}>{agent.name}</span>
                      {childCount > 0 && (
                        <span className="session-child-count">
                          {childCount} 子智能体
                        </span>
                      )}
                    </span>
                    <span className="session-project">
                      {agent.isSubagent && parentName
                        ? `${parentName} 的子任务 · ${agent.project}`
                        : `${meta.short} · ${agent.project}`}
                    </span>
                  </div>
                </div>
                <div>
                  <StatusBadge status={agent.status} />
                </div>
                <div className="session-activity-cell">
                  <span className="session-activity-text">{agent.activity}</span>
                  <span className="session-model">{agent.model}</span>
                </div>
                <div className="session-progress-cell">
                  <div className="session-progress-top">
                    <span>
                      {done}/{agent.todos.length}
                    </span>
                    <strong>{agent.progressPct}%</strong>
                  </div>
                  <ProgressBar value={agent.progressPct} height={4} />
                </div>
                <div className="session-context-cell">
                  <span className={cn(agent.context.usedPct >= 80 && "text-danger", agent.context.usedPct >= 65 && "text-warn")}>
                    {agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}
                  </span>
                  <span className="session-sub">
                    {agent.context.window > 0 ? compactNumber(agent.context.usedTokens) : "无数据"}
                  </span>
                </div>
                <div className="session-quota-cell">
                  <span className={cn(quota?.kind !== "balance" && quota && quota.usedPct >= 85 && "text-danger", quota?.kind !== "balance" && quota && quota.usedPct >= 70 && "text-warn")}>
                    {quotaText}
                  </span>
                  <span className="session-sub">{quota?.label ?? "无额度数据"}</span>
                </div>
                <div className="session-updated">{relativeTime(agent.updatedAt)}</div>
                <div className="session-actions">
                  <button
                    type="button"
                    className="icon-button tiny"
                    title="打开项目目录"
                    onClick={(event) => {
                      event.stopPropagation();
                      onControl(agent, "open_folder");
                    }}
                  >
                    <FolderOpen size={14} />
                  </button>
                  {agent.status === "working" && agent.capabilities.stop && (
                    <ConfirmButton
                      className="icon-button tiny"
                      title={readOnly ? "只读模式下不能停止" : "停止"}
                      confirmTitle="再次点击确认停止"
                      confirmLabel="确认停止"
                      confirmOverlay
                      disabled={readOnly}
                      onClick={(event) => event.stopPropagation()}
                      onConfirm={() => onControl(agent, "stop")}
                    >
                      <Square size={12} />
                    </ConfirmButton>
                  )}
                  <button
                    type="button"
                    className="icon-button tiny open-detail"
                    title="查看详情"
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenAgent(agent);
                    }}
                  >
                    <ArrowUpRight size={14} />
                  </button>
                </div>
              </div>
            );
          })}
          {displayedAgents.length === 0 && (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>没有找到匹配的会话</p>
              <span>试试更改筛选条件或搜索关键词。</span>
              <button type="button" className="button button-ghost" onClick={clearFilters}>
                重置筛选
              </button>
            </div>
          )}
        </div>
        <div className="sessions-table-foot">
          <span>
            显示 {displayedAgents.length} / {snapshot.agents.length} 个会话
          </span>
          <span className="table-foot-hint">
            <span className="kbd-hint">↵</span> 打开详情
            <span className="kbd-hint">⌘K</span> 全局搜索
          </span>
        </div>
      </div>
    </div>
  );
}
