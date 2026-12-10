import {
  ArrowUpRight,
  CheckCircle2,
  ChevronRight,
  Filter,
  Plus,
  ShieldCheck,
  Sparkles,
  Terminal,
  X,
  Zap
} from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, Approval, DashboardSnapshot, ProviderId } from "../types";
import type { ViewId } from "../components/Sidebar";
import { AgentCard } from "../components/AgentCard";
import { ApprovalQueue } from "../components/ApprovalQueue";
import { ActivityFeed } from "../components/ActivityFeed";
import { STATUS, providerOf } from "../lib/providers";
import { clockTime, cn, compactNumber, money, relativeTime, riskLabel } from "../lib/format";
import {
  groupAgents,
  groupPriority,
  groupUpdatedAt,
  isAgentUnfinished,
  type AgentGroup
} from "../lib/agents";

type QuickFilter = "running" | "all" | "working" | "approval" | "error";

const FILTERS: Array<{ id: QuickFilter; label: string }> = [
  { id: "running", label: "未结束" },
  { id: "all", label: "全部" },
  { id: "working", label: "执行中" },
  { id: "approval", label: "待审批" },
  { id: "error", label: "异常" }
];

interface OverviewProps {
  snapshot: DashboardSnapshot;
  activeProvider: ProviderId | null;
  onClearProvider: () => void;
  onOpenAgent: (agent: Agent) => void;
  onControl: (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => void;
  onNavigate: (view: ViewId) => void;
  onOpenApproval: (approval: Approval) => void;
  /** Lands on the demo-mode switch in the settings page. The page-level demo
   *  flag was removed (P2-1); the global pill owns that affordance. */
  onOpenDemoSetting?: () => void;
}

function approvalForGroup(group: AgentGroup, pendingByAgent: Map<string, Approval>): Approval | undefined {
  const own = pendingByAgent.get(group.agent.id);
  if (own) return own;
  for (const child of group.children) {
    const childApproval = pendingByAgent.get(child.id);
    if (childApproval) return childApproval;
  }
  return undefined;
}

export function Overview({
  snapshot,
  activeProvider,
  onClearProvider,
  onOpenAgent,
  onControl,
  onNavigate,
  onOpenApproval
}: OverviewProps) {
  const [filter, setFilter] = useState<QuickFilter>("running");

  const agents = snapshot.agents;
  const pending = useMemo(
    () => snapshot.approvals.filter((approval) => approval.status === "pending"),
    [snapshot.approvals]
  );
  const errors = useMemo(() => agents.filter((agent) => agent.status === "error"), [agents]);
  const waiting = useMemo(() => agents.filter((agent) => agent.status === "waiting"), [agents]);
  const paused = useMemo(() => agents.filter((agent) => agent.status === "paused"), [agents]);
  const working = useMemo(() => agents.filter((agent) => agent.status === "working"), [agents]);
  const activeSessions = useMemo(() => agents.filter(isAgentUnfinished), [agents]);
  const workingCount = working.length;
  const waitingCount = waiting.length;
  const emptyFleet = agents.length === 0;

  const totalTodos = agents.reduce((sum, agent) => sum + agent.todos.length, 0);
  const doneTodos = agents.reduce(
    (sum, agent) => sum + agent.todos.filter((todo) => todo.status === "completed").length,
    0
  );
  const totalTokens = agents.reduce((sum, agent) => sum + agent.tokens.total, 0);
  const totalCost = agents.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0);
  const taskPct = totalTodos ? Math.round((doneTodos / totalTodos) * 100) : 0;

  // Filter counts follow the platform scope, so a chip number always matches
  // the list it filters (LOGIC-05).
  const scopedAgents = useMemo(
    () => (activeProvider ? agents.filter((agent) => agent.provider === activeProvider) : agents),
    [agents, activeProvider]
  );
  const filterCounts = useMemo<Record<QuickFilter, number>>(
    () => ({
      running: scopedAgents.filter(isAgentUnfinished).length,
      all: scopedAgents.length,
      working: scopedAgents.filter((agent) => agent.status === "working").length,
      approval: scopedAgents.filter((agent) => agent.status === "approval").length,
      error: scopedAgents.filter((agent) => agent.status === "error").length
    }),
    [scopedAgents]
  );

  const visibleGroups = useMemo(() => {
    const matches = (agent: Agent) => {
      if (activeProvider && agent.provider !== activeProvider) return false;
      if (filter === "all") return true;
      if (filter === "running") return isAgentUnfinished(agent);
      return agent.status === filter;
    };
    return groupAgents(agents)
      .filter((group) => matches(group.agent) || group.children.some(matches))
      .sort((a, b) => groupPriority(a) - groupPriority(b) || groupUpdatedAt(b) - groupUpdatedAt(a));
  }, [agents, activeProvider, filter]);

  const visibleSessionCount = visibleGroups.reduce(
    (sum, group) => sum + 1 + group.children.length,
    0
  );
  // Finished subagents stay listed under a running parent, so the running view
  // counts only the sessions that are still open.
  const openSessionCount = visibleGroups.reduce(
    (sum, group) =>
      sum + Number(isAgentUnfinished(group.agent)) + group.children.filter(isAgentUnfinished).length,
    0
  );
  const subagentCount = visibleGroups.reduce((sum, group) => sum + group.children.length, 0);
  const sessionSummary =
    filter === "running" ? `${openSessionCount} 个未结束的会话` : `${visibleSessionCount} 个会话`;
  // An empty running list without a platform filter means every session ended.
  const allFinished = filter === "running" && !activeProvider && agents.length > 0;
  const hasIntegration = snapshot.integrations.some((item) => item.status === "connected");
  const activeFilterLabel = FILTERS.find((item) => item.id === filter)?.label ?? "";
  const sectionTitle = filter === "running" ? "未结束的 Agent" : "Agent 会话";

  const pendingByAgent = useMemo(() => {
    const map = new Map<string, Approval>();
    for (const approval of pending) {
      if (!map.has(approval.agentId)) map.set(approval.agentId, approval);
    }
    return map;
  }, [pending]);

  const priority = pending[0];
  const priorityAgent = priority ? agents.find((agent) => agent.id === priority.agentId) : undefined;
  const priorityProject =
    priorityAgent?.project ??
    priority?.cwd.split("/").filter(Boolean).pop() ??
    "unknown";

  const readinessTitle = emptyFleet
    ? "等待接入第一个 Agent"
    : pending.length
      ? `${pending.length} 项等待审批`
      : errors.length
        ? `${errors.length} 个 Agent 异常`
        : waitingCount
          ? `${waitingCount} 个 Agent 等待输入`
          : paused.length
            ? `${paused.length} 个 Agent 已暂停`
            : workingCount
              ? "所有 Agent 运行正常"
              : "当前没有运行中的会话";

  const readinessDetail = emptyFleet
    ? "接入后这里会显示运行状态与待审批"
    : activeSessions.length === 0
      ? `${agents.length} 个会话已结束或空闲`
      : [
          `${workingCount} 个执行中`,
          waitingCount ? `${waitingCount} 个等待输入` : null,
          `${subagentCount} 个子 Agent`,
          `${totalTodos} 项任务`
        ]
          .filter(Boolean)
          .join(" · ");

  const attentionTitle = [
    pending.length ? `${pending.length} 项待审批，需人工确认` : null,
    errors.length ? `${errors.length} 个会话异常，需人工介入` : null
  ]
    .filter(Boolean)
    .join(" · ");
  const attentionDetail =
    pending.length && errors.length
      ? `${pending.length} 项待审批 · ${errors.length} 个异常`
      : attentionTitle || "没有待处理事项";

  const emptyHint = activeProvider
    ? `当前平台（${providerOf(activeProvider).name}）没有符合筛选的会话。`
    : filter === "running"
      ? "所有会话都已结束；查看全部会话，或接入新的 Agent。"
      : `当前没有「${activeFilterLabel}」状态的会话。`;

  const clearFilters = () => {
    setFilter("running");
    onClearProvider();
  };

  const quotaAgents = agents
    .filter((agent) => agent.quota.length > 0)
    .slice(0, 4)
    .map((agent) => ({
      agent,
      quota: agent.quota.find((quota) => quota.kind === "session") ?? agent.quota[0]
    }));

  return (
    <div className="page overview-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            {activeProvider ? `平台：${providerOf(activeProvider).name}` : "全部平台"} ·{" "}
            {activeFilterLabel}
          </div>
          <h1 className="page-title">
            指挥中心<span className="title-slash" aria-hidden="true">/</span>
          </h1>
          <p className="page-subtitle">所有 Agent 的状态、审批与额度，一屏掌握。</p>
        </div>
        <div className="page-heading-actions">
          <button
            type="button"
            className={cn("button", hasIntegration ? "button-ghost" : "button-primary")}
            onClick={() => onNavigate("integrations")}
          >
            {hasIntegration ? (
              <>
                <Filter size={14} aria-hidden="true" /> 管理接入
              </>
            ) : (
              <>
                <Plus size={15} aria-hidden="true" /> 接入第一个 Agent
              </>
            )}
          </button>
        </div>
      </div>

      <section className="deck-board">
        <div className="deck-board-main">
          <div className="deck-board-head">
            <span className="deck-board-id">运行总览</span>
            <span className="deck-board-state">
              <i aria-hidden="true" /> 自动刷新 · 更新于 {clockTime(snapshot.updatedAt)}
            </span>
          </div>
          <div className="deck-readiness-row">
            <div className={cn("deck-readiness-number", emptyFleet && "is-empty")}>
              <strong>{activeSessions.length}</strong>
              <span>/ {agents.length}</span>
            </div>
            <div className="deck-readiness-copy">
              <h2>{readinessTitle}</h2>
              <p>{readinessDetail}</p>
            </div>
            <div className="deck-tape" role="img" aria-label="Agent 状态带">
              {agents.slice(0, 18).map((agent) => (
                <span
                  key={agent.id}
                  className={`is-${agent.status}`}
                  title={`${agent.project} · ${agent.name} · ${STATUS[agent.status].label}`}
                />
              ))}
              {agents.length > 18 && <em>+{agents.length - 18}</em>}
            </div>
          </div>
          <div className={cn("deck-metrics", emptyFleet && "is-dimmed")}>
            <div className={cn("deck-metric", emptyFleet && "is-empty")}>
              <span>任务完成度</span>
              <strong>{emptyFleet ? "—" : `${taskPct}%`}</strong>
              <small>{emptyFleet ? "接入后统计" : `${doneTodos}/${totalTodos} 项任务`}</small>
              {!emptyFleet && (
                <div className="deck-metric-bar">
                  <span style={{ width: `${taskPct}%` }} />
                </div>
              )}
            </div>
            <div className={cn("deck-metric", emptyFleet && "is-empty")}>
              <span>Token 用量</span>
              <strong>{emptyFleet ? "—" : compactNumber(totalTokens)}</strong>
              <small>{emptyFleet ? "接入后统计" : `≈ ${money(totalCost)} · 估算成本`}</small>
            </div>
            <div className={cn("deck-metric", emptyFleet && "is-empty")}>
              <span>执行中会话</span>
              <strong>{emptyFleet ? "—" : workingCount}</strong>
              <small>{emptyFleet ? "接入后统计" : `共 ${agents.length} 个会话`}</small>
            </div>
            <div className={cn("deck-metric", emptyFleet && "is-empty")}>
              <span>待审批 / 异常</span>
              <strong>
                {emptyFleet ? "—" : pending.length}
                {!emptyFleet && <em> / {errors.length}</em>}
              </strong>
              <small>{emptyFleet ? "接入后统计" : <span title={attentionTitle || undefined}>{attentionDetail}</span>}</small>
            </div>
          </div>
        </div>
        <aside className="deck-board-side">
          <div className="deck-side-head">
            <span className="deck-side-label">优先处理</span>
            {priority && (
              <span className={`deck-risk is-${priority.risk}`}>{riskLabel(priority.risk)}</span>
            )}
          </div>
          {priority ? (
            <>
              <h3>{`${priorityProject} 请求执行 ${priority.tool}`}</h3>
              <code title={priority.command}>{priority.command}</code>
              <p>
                项目 {priorityProject} · {relativeTime(priority.createdAt)}
              </p>
              <button
                type="button"
                className="deck-clearance-button"
                onClick={() => onOpenApproval(priority)}
              >
                去审批 <ArrowUpRight size={14} aria-hidden="true" />
              </button>
            </>
          ) : (
            <div className="deck-clear">
              <CheckCircle2 size={18} aria-hidden="true" />
              <strong>{emptyFleet ? "等待接入 Agent" : "当前没有待审批的操作"}</strong>
              <span>
                {emptyFleet ? "接入后这里会显示最高优先级的操作" : "当前没有需要你决定的审批。"}
              </span>
            </div>
          )}
          <div className="deck-side-foot">
            <span>网关 127.0.0.1:{snapshot.server.port}</span>
            <span>{snapshot.demo ? "演示数据" : "实时数据"}</span>
          </div>
        </aside>
      </section>

      <div className="overview-grid">
        <section className="fleet-panel">
          {emptyFleet ? (
            <div className="onboarding-card">
              <div className="onboarding-top">
                <div className="onboarding-radar">
                  <span className="radar-ring ring-1" />
                  <span className="radar-ring ring-2" />
                  <span className="radar-ring ring-3" />
                  <span className="radar-core">
                    <Sparkles size={20} aria-hidden="true" />
                  </span>
                </div>
                <div className="onboarding-copy">
                  <span className="onboarding-eyebrow">待命中</span>
                  <h2>指挥中心已就绪，等你的第一个 Agent</h2>
                  <p>
                    AgentDeck 会在本机只读发现 Claude Code、Codex、DSH、OpenCode、ZCode 与 Gemini
                    会话；也可以让任何自研 Agent 通过 HTTP 上报状态。
                  </p>
                </div>
              </div>
              <div className="onboarding-steps">
                <div className="onboarding-step">
                  <span className="onboarding-step-number">01</span>
                  <div>
                    <strong>接入一个 Agent</strong>
                    <p>自动检测本地会话，或安装 hooks 获取实时审批。</p>
                  </div>
                  <Terminal size={16} aria-hidden="true" />
                </div>
                <div className="onboarding-step">
                  <span className="onboarding-step-number">02</span>
                  <div>
                    <strong>一眼掌握状态</strong>
                    <p>额度、上下文、任务清单和结果在同一条事件流里。</p>
                  </div>
                  <Zap size={16} aria-hidden="true" />
                </div>
                <div className="onboarding-step">
                  <span className="onboarding-step-number">03</span>
                  <div>
                    <strong>必要时介入</strong>
                    <p>审批敏感操作、停止异常会话，或打开项目目录。</p>
                  </div>
                  <ShieldCheck size={16} aria-hidden="true" />
                </div>
              </div>
              <div className="onboarding-actions">
                <button type="button" className="button button-primary" onClick={() => onNavigate("integrations")}>
                  <Plus size={15} aria-hidden="true" /> 接入第一个 Agent
                </button>
              </div>
              <div className="onboarding-note">
                <ShieldCheck size={13} aria-hidden="true" />
                本地只读 · 不需要账号 · 数据不出机器
              </div>
            </div>
          ) : (
            <>
              <div className="section-head">
                <div>
                  <h2 className="section-heading-title">
                    {sectionTitle}
                    <span className="section-heading-count">{visibleGroups.length}</span>
                    {subagentCount > 0 && (
                      <span className="section-heading-subagents">{subagentCount} 个子 Agent</span>
                    )}
                  </h2>
                  <p className="section-heading-sub">
                    {sessionSummary} · 按待审批、异常、执行中排序
                  </p>
                </div>
                <div className="fleet-toolbar">
                  {activeProvider && (
                    <button
                      type="button"
                      className="filter-chip is-provider"
                      onClick={onClearProvider}
                      aria-label={`清除平台筛选：${providerOf(activeProvider).name}`}
                    >
                      平台：{providerOf(activeProvider).name}
                      <X size={12} aria-hidden="true" />
                    </button>
                  )}
                  <div className="segmented" role="group" aria-label="会话筛选">
                    {FILTERS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={cn("segment", filter === item.id && "is-active")}
                        aria-pressed={filter === item.id}
                        onClick={() => setFilter(item.id)}
                      >
                        {item.label}
                        <span>{filterCounts[item.id]}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <div className="strip-list">
                {visibleGroups.map((group, index) => (
                  <AgentCard
                    key={group.agent.id}
                    agent={group.agent}
                    subagents={group.children}
                    index={index}
                    readOnly={snapshot.settings.readOnly}
                    approval={approvalForGroup(group, pendingByAgent)}
                    onOpen={onOpenAgent}
                    onOpenSubagent={onOpenAgent}
                    onControl={onControl}
                    onOpenApproval={onOpenApproval}
                  />
                ))}
              </div>
              {visibleGroups.length === 0 && (
                <div className="empty-panel large">
                  <span className="empty-check" aria-hidden="true">◎</span>
                  {allFinished ? (
                    <>
                      <p>没有未结束的 Agent</p>
                      <span>{agents.length} 个会话已结束或空闲。</span>
                      <button type="button" className="button button-ghost" onClick={() => setFilter("all")}>
                        查看全部会话
                      </button>
                    </>
                  ) : (
                    <>
                      <p>没有匹配的会话</p>
                      <span>{emptyHint}</span>
                      <button type="button" className="button button-ghost" onClick={clearFilters}>
                        清除筛选
                      </button>
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </section>

        <aside className="overview-rail">
          <h2 className="sr-only">侧栏</h2>
          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>审批队列</h3>
                <p>{pending.length ? `${pending.length} 项待审批` : "没有待审批"}</p>
              </div>
              {pending.length > 0 && <span className="rail-count">{pending.length}</span>}
            </div>
            {pending.length > 0 ? (
              <ApprovalQueue
                approvals={pending.slice(0, 2)}
                agents={agents}
                onOpen={onOpenApproval}
              />
            ) : (
              <div className="empty-panel">
                <span className="empty-check" aria-hidden="true">✓</span>
                <p>{emptyFleet ? "等待接入第一个 Agent" : "没有待审批的请求"}</p>
                <span>
                  {emptyFleet
                    ? "接入后这里会显示需要你决定的敏感操作"
                    : "新的审批请求会出现在这里"}
                </span>
              </div>
            )}
            {pending.length > 2 && (
              <button type="button" className="rail-more" onClick={() => onNavigate("approvals")}>
                查看其余 {pending.length - 2} 项待审批 <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            )}
          </section>

          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>最近事件</h3>
                <p>跨 Agent 事件</p>
              </div>
              <button type="button" className="rail-link" onClick={() => onNavigate("activity")}>
                查看全部 <ChevronRight size={12} aria-hidden="true" />
              </button>
            </div>
            <ActivityFeed events={snapshot.events} agents={agents} limit={5} onAgent={onOpenAgent} />
          </section>

          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>额度</h3>
                <p>5 小时与本周额度</p>
              </div>
              <button type="button" className="rail-link" onClick={() => onNavigate("sessions")}>
                查看会话 <ChevronRight size={12} aria-hidden="true" />
              </button>
            </div>
            <div className="quota-radar">
              {quotaAgents.map(({ agent, quota }) => (
                <div key={agent.id} className="quota-radar-row">
                  <div className="quota-radar-head">
                    <span className="quota-radar-agent">{agent.project}</span>
                    <span
                      className={cn(
                        "quota-radar-value",
                        quota.usedPct >= 85 ? "is-danger" : quota.usedPct >= 70 ? "is-warn" : ""
                      )}
                    >
                      已用 {Math.round(quota.usedPct)}%
                    </span>
                  </div>
                  <div className="quota-radar-track">
                    <span
                      className={cn(
                        "quota-radar-fill",
                        quota.usedPct >= 85 ? "is-danger" : quota.usedPct >= 70 ? "is-warn" : ""
                      )}
                      style={{ width: `${Math.min(100, quota.usedPct)}%`, background: agent.provider === "claude" ? "#d97757" : undefined }}
                    />
                  </div>
                  <span className="quota-radar-label">{quota.label}</span>
                </div>
              ))}
              {quotaAgents.length === 0 && <span className="empty-line">暂未获取到额度数据</span>}
            </div>
          </section>

          <section className="rail-panel source-panel">
            <div className="rail-head">
              <div>
                <h3>已接入平台</h3>
                <p>本机检测到的平台与会话数</p>
              </div>
              <CheckCircle2 size={15} className="rail-check" aria-hidden="true" />
            </div>
            <div className="source-chips">
              {snapshot.integrations
                .filter((integration) => integration.sessions > 0)
                .map((integration) => (
                  <button
                    key={integration.id}
                    type="button"
                    className="source-chip"
                    onClick={() => onNavigate("integrations")}
                    title={`查看 ${integration.name} 的接入配置`}
                  >
                    <span className="source-dot" style={{ background: integration.accent }} aria-hidden="true" />
                    {integration.name}
                    <span className="source-count">{integration.sessions}</span>
                  </button>
                ))}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}
