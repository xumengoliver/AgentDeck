import {
  ArrowUpRight,
  FolderOpen,
  Search,
  SlidersHorizontal,
  Square,
  X
} from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, AgentStatus, DashboardSnapshot, ProviderId } from "../types";
import { STATUS, providerOf } from "../lib/providers";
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
  { id: "waiting", label: "等待输入" },
  { id: "idle", label: "空闲" },
  { id: "error", label: "异常" },
  { id: "paused", label: "已暂停" }
];

const READONLY_HINT_ID = "sessions-readonly-hint";

/** Direction-carrying quota value (P1-3): percentages say what they measure. */
function quotaDirectionText(quota: ReturnType<typeof quotaAt>): string {
  if (!quota) return "—";
  if (quota.kind === "balance" || quota.kind === "credits") return quotaValueText(quota);
  return `已用 ${Math.round(quota.usedPct)}%`;
}

function quotaAt(agent: Agent) {
  return agent.quota.find((item) => item.kind === "session") ?? agent.quota[0];
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform ?? "");
}

interface SessionsProps {
  snapshot: DashboardSnapshot;
  /** Platform filter shared with the sidebar; the old in-page dropdown was
   *  removed so there is a single entry point (UX-02 / P1-10). */
  activeProvider: ProviderId | null;
  /** Kept so the page can still clear the shared filter. */
  onProviderChange: (provider: ProviderId | null) => void;
  onOpenAgent: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  /** Optional integration CTA for the "no agents yet" state. */
  onOpenIntegrations?: () => void;
}

export function Sessions({
  snapshot,
  activeProvider,
  onProviderChange,
  onOpenAgent,
  onControl,
  onOpenIntegrations
}: SessionsProps) {
  const readOnly = snapshot.settings.readOnly;
  const [status, setStatus] = useState<"all" | AgentStatus>("all");
  const [query, setQuery] = useState("");
  const searchShortcut = isMacPlatform() ? "⌘K" : "Ctrl+K";

  // Platform scope is shared with the sidebar, so every count on this page
  // derives from it (LOGIC-05 / UX-14).
  const sourceAgents = useMemo(
    () =>
      activeProvider === null
        ? snapshot.agents
        : snapshot.agents.filter((agent) => agent.provider === activeProvider),
    [snapshot.agents, activeProvider]
  );
  const sourceSubagents = sourceAgents.filter((agent) => agent.isSubagent).length;

  const searchAgents = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return sourceAgents;
    return sourceAgents.filter((agent) =>
      [agent.name, agent.project, agent.model, agent.activity, agent.sessionId]
        .join(" ")
        .toLowerCase()
        .includes(needle)
    );
  }, [sourceAgents, query]);

  const statusCounts = useMemo<Record<"all" | AgentStatus, number>>(() => {
    const counts = {
      all: searchAgents.length,
      working: 0,
      approval: 0,
      waiting: 0,
      idle: 0,
      error: 0,
      paused: 0,
      offline: 0
    } as Record<"all" | AgentStatus, number>;
    for (const agent of searchAgents) counts[agent.status] += 1;
    return counts;
  }, [searchAgents]);

  const agents = useMemo(
    () =>
      searchAgents
        .filter((agent) => (status === "all" ? true : agent.status === status))
        .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()),
    [searchAgents, status]
  );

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

  const currentStatusLabel = status === "all" ? "全部" : STATUS[status].label;
  const scopeLabel = activeProvider ? `平台：${providerOf(activeProvider).name}` : "平台：全部";
  const scopeEmpty = sourceAgents.length === 0;
  const noAgentsAtAll = scopeEmpty && snapshot.agents.length === 0;

  const openRow = (agent: Agent) => onOpenAgent(agent);
  const handleRowClick = (agent: Agent) => (event: React.MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button, a, input, select")) return;
    openRow(agent);
  };

  return (
    <div className="page sessions-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            {scopeLabel} · 状态：{currentStatusLabel}
          </div>
          <h1 className="page-title">
            会话<span className="title-slash" aria-hidden="true">/</span>
          </h1>
          <p className="page-subtitle">跨平台会话列表；点击行查看任务、额度与事件。</p>
        </div>
        <div className="page-heading-actions">
          <span
            className="count-pill"
            title={activeProvider ? `只统计 ${providerOf(activeProvider).name} 的会话` : undefined}
          >
            {sourceAgents.length} 个会话
            {sourceSubagents > 0 && ` · ${sourceSubagents} 个子 Agent`}
            {activeProvider && ` · ${providerOf(activeProvider).name}`}
          </span>
          <button type="button" className="button button-ghost" onClick={clearFilters}>
            <SlidersHorizontal size={14} aria-hidden="true" />
            重置筛选
          </button>
        </div>
      </div>

      <div className="sessions-toolbar">
        <div className="search-field">
          <Search size={14} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索会话、项目、模型或 Session ID"
            aria-label="搜索会话"
          />
          {query && (
            <button type="button" className="search-clear" onClick={() => setQuery("")} aria-label="清除搜索">
              <X size={13} aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="toolbar-chips" role="group" aria-label="按状态筛选会话">
          {STATUS_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn("filter-chip", status === item.id && "is-active")}
              aria-pressed={status === item.id}
              onClick={() => setStatus(item.id)}
            >
              {item.label}
              <span>{statusCounts[item.id]}</span>
            </button>
          ))}
        </div>
        {readOnly && (
          <span className="session-readonly-note" id={READONLY_HINT_ID}>
            只读模式 · 停止已禁用
          </span>
        )}
      </div>

      <h2 className="sr-only">全部会话</h2>
      <div
        className="sessions-table-card"
        role={displayedAgents.length > 0 ? "table" : undefined}
        aria-label={displayedAgents.length > 0 ? "Agent 会话列表" : undefined}
      >
        <div className="sessions-table-head" role={displayedAgents.length > 0 ? "row" : undefined}>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>Agent 会话</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>状态</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>正在执行</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>待办进度</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>上下文占用</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>额度已用</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined}>最后更新</span>
          <span role={displayedAgents.length > 0 ? "columnheader" : undefined} aria-label="操作" />
        </div>
        <div className="sessions-table-body" role={displayedAgents.length > 0 ? "rowgroup" : undefined}>
          {displayedAgents.map(({ agent, childCount, parentName }) => {
            const meta = providerOf(agent.provider);
            const quota = quotaAt(agent);
            const quotaText = quotaDirectionText(quota);
            const done = agent.todos.filter((todo) => todo.status === "completed").length;
            return (
              <div
                key={agent.id}
                className={cn(
                  "session-row",
                  `is-${agent.status}`,
                  agent.isSubagent && "is-subagent"
                )}
                onClick={handleRowClick(agent)}
                role="row"
              >
                <div className={cn("session-identity", agent.isSubagent && "has-parent")} role="cell">
                  <ProviderMark provider={agent.provider} size={agent.isSubagent ? 28 : 34} />
                  <div>
                    <span className="session-name">
                      {agent.isSubagent && <span className="session-tree-mark" aria-hidden="true">↳</span>}
                      <span className="session-name-text" title={agent.name}>{agent.name}</span>
                      {childCount > 0 && (
                        <span className="session-child-count">{childCount} 个子 Agent</span>
                      )}
                    </span>
                    <span
                      className="session-project"
                      title={
                        agent.isSubagent && parentName
                          ? `父会话：${parentName} · ${agent.project}`
                          : `${meta.short} · ${agent.project}`
                      }
                    >
                      {agent.isSubagent && parentName
                        ? `父会话：${parentName} · ${agent.project}`
                        : `${meta.short} · ${agent.project}`}
                    </span>
                  </div>
                </div>
                <div role="cell">
                  <StatusBadge status={agent.status} />
                </div>
                <div className="session-activity-cell" role="cell">
                  <span className="session-activity-text" title={agent.activity}>{agent.activity}</span>
                  <span className="session-model" title={agent.model}>{agent.model}</span>
                </div>
                <div className="session-progress-cell" role="cell">
                  <div className="session-progress-top">
                    <span>
                      {done}/{agent.todos.length}
                    </span>
                    <strong>{agent.progressPct}%</strong>
                  </div>
                  <ProgressBar
                    value={agent.progressPct}
                    height={4}
                    label={`${agent.name} 的待办进度`}
                  />
                </div>
                <div className="session-context-cell" role="cell">
                  <span className={cn(agent.context.usedPct >= 80 && "text-danger", agent.context.usedPct >= 65 && "text-warn")}>
                    {agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}
                  </span>
                  <span className="session-sub">
                    {agent.context.window > 0 ? compactNumber(agent.context.usedTokens) : "未提供"}
                  </span>
                </div>
                <div className="session-quota-cell" role="cell">
                  <span className={cn(quota?.kind !== "balance" && quota && quota.usedPct >= 85 && "text-danger", quota?.kind !== "balance" && quota && quota.usedPct >= 70 && "text-warn")}>
                    {quotaText}
                  </span>
                  <span className="session-sub">{quota?.label ?? "未提供额度"}</span>
                </div>
                <div className="session-updated" role="cell">{relativeTime(agent.updatedAt)}</div>
                <div className="session-actions" role="cell">
                  <button
                    type="button"
                    className="icon-button tiny"
                    title="打开项目目录"
                    aria-label={`打开 ${agent.name} 的项目目录`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onControl(agent, "open_folder");
                    }}
                  >
                    <FolderOpen size={14} aria-hidden="true" />
                  </button>
                  {agent.status === "working" && agent.capabilities.stop && (
                    <ConfirmButton
                      className="icon-button tiny"
                      title={readOnly ? "只读模式下不能停止" : "停止"}
                      aria-label={`停止 ${agent.name}`}
                      aria-disabled={readOnly || undefined}
                      aria-describedby={readOnly ? READONLY_HINT_ID : undefined}
                      confirmTitle="再次点击确认停止"
                      confirmLabel="确认停止"
                      confirmOverlay
                      disabled={readOnly}
                      onClick={(event) => event.stopPropagation()}
                      onConfirm={() => onControl(agent, "stop")}
                    >
                      <Square size={12} aria-hidden="true" />
                    </ConfirmButton>
                  )}
                  <button
                    type="button"
                    className="icon-button tiny open-detail"
                    title="查看详情"
                    aria-label={`查看 ${agent.name} 详情`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenAgent(agent);
                    }}
                  >
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </button>
                </div>
              </div>
            );
          })}
          {displayedAgents.length === 0 && (
            <div className="empty-panel large">
              <span className="empty-check" aria-hidden="true">◎</span>
              {noAgentsAtAll ? (
                <>
                  <p>还没有接入 Agent</p>
                  <span>在「接入」页添加适配器后，会话会出现在这里。</span>
                  {onOpenIntegrations && (
                    <button type="button" className="button button-ghost" onClick={onOpenIntegrations}>
                      前往接入
                    </button>
                  )}
                </>
              ) : scopeEmpty ? (
                <>
                  <p>当前平台没有会话</p>
                  <span>清除平台筛选，或切换其他平台。</span>
                  <button type="button" className="button button-ghost" onClick={clearFilters}>
                    重置筛选
                  </button>
                </>
              ) : (
                <>
                  <p>没有匹配的会话</p>
                  <span>调整筛选条件或搜索关键词。</span>
                  <button type="button" className="button button-ghost" onClick={clearFilters}>
                    重置筛选
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        <div className="sessions-table-foot">
          <span>
            显示 {displayedAgents.length} / {searchAgents.length} 个会话
          </span>
          <span className="table-foot-hint">
            <span className="kbd-hint">Enter</span> 打开详情
            <span className="kbd-hint">{searchShortcut}</span> 全局搜索
          </span>
        </div>
      </div>
    </div>
  );
}
