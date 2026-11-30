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
import { compactNumber, cn, money, relativeTime } from "../lib/format";
import { countSubagents, groupAgents } from "../lib/agents";

type QuickFilter = "all" | "working" | "approval" | "error";

const FILTERS: Array<{ id: QuickFilter; label: string }> = [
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
  onTryDemo: () => void;
}

export function Overview({
  snapshot,
  activeProvider,
  onClearProvider,
  onOpenAgent,
  onControl,
  onNavigate,
  onOpenApproval,
  onTryDemo
}: OverviewProps) {
  const [filter, setFilter] = useState<QuickFilter>("all");
  const active = snapshot.agents.filter((agent) => agent.status === "working" || agent.status === "approval");
  const workingCount = snapshot.agents.filter((agent) => agent.status === "working").length;
  const pending = snapshot.approvals.filter((approval) => approval.status === "pending");
  const errors = snapshot.agents.filter((agent) => agent.status === "error");
  const totalTodos = snapshot.agents.reduce((sum, agent) => sum + agent.todos.length, 0);
  const doneTodos = snapshot.agents.reduce(
    (sum, agent) => sum + agent.todos.filter((todo) => todo.status === "completed").length,
    0
  );
  const totalTokens = snapshot.agents.reduce((sum, agent) => sum + agent.tokens.total, 0);
  const totalCost = snapshot.agents.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0);
  const taskPct = totalTodos ? Math.round((doneTodos / totalTodos) * 100) : 0;

  const visibleGroups = useMemo(() => {
    const matches = (agent: Agent) => {
      if (activeProvider && agent.provider !== activeProvider) return false;
      if (filter === "all") return true;
      return agent.status === filter;
    };
    const groups = groupAgents(snapshot.agents).filter(
      (group) => matches(group.agent) || group.children.some(matches)
    );
    const weight = (agent: Agent) => {
      if (agent.status === "approval") return 0;
      if (agent.status === "working") return 1;
      if (agent.status === "error") return 2;
      return 3;
    };
    return groups.sort(
      (a, b) =>
        weight(a.agent) - weight(b.agent) ||
        new Date(b.agent.updatedAt).getTime() - new Date(a.agent.updatedAt).getTime()
    );
  }, [snapshot.agents, activeProvider, filter]);
  const visibleSessionCount = visibleGroups.reduce(
    (sum, group) => sum + 1 + group.children.length,
    0
  );
  const subagentCount = countSubagents(snapshot.agents);

  const quotaAgents = snapshot.agents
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
            本地工作区 · 多 Agent 控制台
          </div>
          <h1 className="page-title">
            指挥中心<span className="title-slash">/</span>
          </h1>
          <p className="page-subtitle">
            一个视野，掌握所有 Agent 的状态、额度、任务与结果。
            <span className="subtitle-live">
              <Sparkles size={12} /> 本地优先 · 数据不出机器
            </span>
          </p>
        </div>
        <div className="page-heading-actions">
          {snapshot.demo && (
            <span className="demo-flag">
              <span />演示模式
            </span>
          )}
          <button type="button" className="button button-ghost" onClick={() => onNavigate("integrations")}>
            <Filter size={14} />
            管理接入
          </button>
          <button type="button" className="button button-primary" onClick={() => onNavigate("integrations")}>
            <Plus size={15} />
            接入 Agent
          </button>
        </div>
      </div>

      <section className="deck-board">
        <div className="deck-board-main">
          <div className="deck-board-head">
            <span className="deck-board-id">DECK / 01</span>
            <span className="deck-board-state">
              <i /> 本地实时 · SCAN 3s
            </span>
          </div>
          <div className="deck-readiness-row">
            <div className="deck-readiness-number">
              <strong>{active.length}</strong>
              <span>/ {snapshot.agents.length}</span>
            </div>
            <div className="deck-readiness-copy">
              <h2>
                {pending.length
                  ? `${pending.length} 项等待放行`
                  : errors.length
                    ? `${errors.length} 个作业异常`
                    : "全部作业在跑道内"}
              </h2>
              <p>
                {workingCount} 个执行中 · {subagentCount} 个子智能体 · {totalTodos} 项任务
              </p>
            </div>
            <div className="deck-tape" aria-label="Agent 状态带">
              {snapshot.agents.slice(0, 18).map((agent) => (
                <span
                  key={agent.id}
                  className={`is-${agent.status}`}
                  title={`${agent.project} · ${agent.name} · ${agent.status}`}
                />
              ))}
              {snapshot.agents.length > 18 && (
                <em>+{snapshot.agents.length - 18}</em>
              )}
            </div>
          </div>
          <div className="deck-metrics">
            <div className="deck-metric">
              <span>任务完成度</span>
              <strong>{taskPct}%</strong>
              <small>{doneTodos}/{totalTodos} 项任务</small>
              <div className="deck-metric-bar">
                <span style={{ width: `${taskPct}%` }} />
              </div>
            </div>
            <div className="deck-metric">
              <span>Token 用量</span>
              <strong>{compactNumber(totalTokens)}</strong>
              <small>≈ {money(totalCost)} · 跨 Agent</small>
            </div>
            <div className="deck-metric">
              <span>活跃作业</span>
              <strong>{workingCount}</strong>
              <small>{snapshot.agents.length} 个会话在册</small>
            </div>
            <div className="deck-metric">
              <span>待放行 / 异常</span>
              <strong>{pending.length}<em> / {errors.length}</em></strong>
              <small>{errors.length ? "需要人工介入" : "队列在有效期内"}</small>
            </div>
          </div>
        </div>
        <aside className="deck-board-side">
          <div className="deck-side-head">
            <span className="deck-side-label">优先级 / NEXT</span>
            {pending[0] && <span className={`deck-risk is-${pending[0].risk}`}>{pending[0].risk === "high" ? "高风险" : pending[0].risk === "medium" ? "中风险" : "低风险"}</span>}
          </div>
          {pending[0] ? (
            <>
              <h3>{pending[0].tool}</h3>
              <code>{pending[0].command}</code>
              <p>
                {pending[0].cwd.split("/").filter(Boolean).pop() ?? "unknown"} · {relativeTime(pending[0].createdAt)}
              </p>
              <button type="button" className="deck-clearance-button" onClick={() => onNavigate("approvals")}>
                进入放行队列 <ArrowUpRight size={14} />
              </button>
            </>
          ) : (
            <div className="deck-clear">
              <CheckCircle2 size={18} />
              <strong>当前无待放行操作</strong>
              <span>所有 Agent 都在自主执行。</span>
            </div>
          )}
          <div className="deck-side-foot">
            <span>GATEWAY 127.0.0.1:{snapshot.server.port}</span>
            <span>{snapshot.demo ? "DEMO" : "LIVE"}</span>
          </div>
        </aside>
      </section>

      <div className="overview-grid">
        <section className="fleet-panel">
          {snapshot.agents.length === 0 ? (
            <div className="onboarding-card">
              <div className="onboarding-top">
                <div className="onboarding-radar">
                  <span className="radar-ring ring-1" />
                  <span className="radar-ring ring-2" />
                  <span className="radar-ring ring-3" />
                  <span className="radar-core">
                    <Sparkles size={20} />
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
                  <Terminal size={16} />
                </div>
                <div className="onboarding-step">
                  <span className="onboarding-step-number">02</span>
                  <div>
                    <strong>一眼掌握状态</strong>
                    <p>额度、上下文、任务清单和结果在同一条事件流里。</p>
                  </div>
                  <Zap size={16} />
                </div>
                <div className="onboarding-step">
                  <span className="onboarding-step-number">03</span>
                  <div>
                    <strong>必要时介入</strong>
                    <p>审批敏感操作、停止异常会话，或打开项目目录。</p>
                  </div>
                  <ShieldCheck size={16} />
                </div>
              </div>
              <div className="onboarding-actions">
                <button type="button" className="button button-primary" onClick={() => onNavigate("integrations")}>
                  <Plus size={15} /> 接入第一个 Agent
                </button>
                <button type="button" className="button button-ghost" onClick={onTryDemo}>
                  <Sparkles size={14} /> 先看演示数据
                </button>
              </div>
              <div className="onboarding-note">
                <ShieldCheck size={13} />
                本地只读 · 不需要账号 · 数据不出机器
              </div>
            </div>
          ) : (
            <>
          <div className="section-head">
            <div>
              <h2 className="section-heading-title">
                执行中的舰队
                <span className="section-heading-count">{visibleGroups.length}</span>
                <span className="section-heading-code">SORTIE {String(visibleGroups.length).padStart(2, "0")}</span>
                {subagentCount > 0 && (
                  <span className="section-heading-subagents">
                    {subagentCount} 个子智能体
                  </span>
                )}
              </h2>
              <p className="section-heading-sub">
                {visibleSessionCount} 个会话 · 按优先级排序 · 待审批与异常置顶
              </p>
            </div>
            <div className="fleet-toolbar">
              {activeProvider && (
                <button type="button" className="filter-chip is-provider" onClick={onClearProvider}>
                  来源筛选
                  <X size={12} />
                </button>
              )}
              <div className="segmented">
                {FILTERS.map((item) => {
                  const count =
                    item.id === "all"
                      ? snapshot.agents.length
                      : snapshot.agents.filter((agent) => agent.status === item.id).length;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={cn("segment", filter === item.id && "is-active")}
                      onClick={() => setFilter(item.id)}
                    >
                      {item.label}
                      <span>{count}</span>
                    </button>
                  );
                })}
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
                onOpen={onOpenAgent}
                onOpenSubagent={onOpenAgent}
                onControl={onControl}
              />
            ))}
          </div>
          {visibleGroups.length === 0 && (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>没有匹配的 Agent</p>
              <span>调整筛选条件，或接入一个新的 Agent。</span>
              <button type="button" className="button button-ghost" onClick={onClearProvider}>
                清除筛选
              </button>
            </div>
          )}
            </>
          )}
        </section>

        <aside className="overview-rail">
          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>放行队列</h3>
                <p>{pending.length ? `${pending.length} 个请求正在阻塞执行` : "审批队列为空"}</p>
              </div>
              {pending.length > 0 && <span className="rail-count">{pending.length}</span>}
            </div>
            <ApprovalQueue approvals={pending.slice(0, 2)} agents={snapshot.agents} onOpen={onOpenApproval} />
            {pending.length > 2 && (
              <button type="button" className="rail-more" onClick={() => onNavigate("approvals")}>
                查看其余 {pending.length - 2} 个请求 <ArrowUpRight size={13} />
              </button>
            )}
          </section>

          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>信号日志</h3>
                <p>跨 Agent 事件流</p>
              </div>
              <button type="button" className="rail-link" onClick={() => onNavigate("activity")}>
                全部 <ChevronRight size={12} />
              </button>
            </div>
            <ActivityFeed events={snapshot.events} agents={snapshot.agents} limit={5} onAgent={onOpenAgent} />
          </section>

          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>额度表</h3>
                <p>当前主要限流窗口</p>
              </div>
              <button type="button" className="rail-link" onClick={() => onNavigate("sessions")}>
                详情 <ChevronRight size={12} />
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
                      {quota.usedPct}%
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
              {quotaAgents.length === 0 && <span className="empty-line">暂无额度数据</span>}
            </div>
          </section>

          <section className="rail-panel source-panel">
            <div className="rail-head">
              <div>
                <h3>接入源</h3>
                <p>已检测到的 Agent 平台</p>
              </div>
              <CheckCircle2 size={15} className="rail-check" />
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
                  >
                    <span className="source-dot" style={{ background: integration.accent }} />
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
