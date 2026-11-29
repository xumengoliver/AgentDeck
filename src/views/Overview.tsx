import {
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Filter,
  ListChecks,
  Plus,
  ShieldAlert,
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
import { Sparkline } from "../components/Sparkline";
import { compactNumber, cn, fullNumber, money } from "../lib/format";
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
            Agent Operations · 本地工作区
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

      <section className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-icon tone-live">
              <Bot size={16} />
            </span>
            <span className="kpi-label">活跃 Agent</span>
            <span className="kpi-delta">
              <span className="delta-dot" /> 实时
            </span>
          </div>
          <div className="kpi-value-row">
            <strong className="kpi-value">{active.length}</strong>
            <span className="kpi-suffix">/ {snapshot.agents.length}</span>
            <Sparkline data={[2, 3, 2, 4, 3, 5, 4, 5]} color="#c8f56a" />
          </div>
          <div className="kpi-foot">
            <span>{snapshot.agents.filter((agent) => agent.status === "working").length} 个执行中</span>
            {subagentCount > 0 && (
              <>
                <span className="kpi-sep" />
                <span>{subagentCount} 个子智能体</span>
              </>
            )}
            <span className="kpi-sep" />
            <span>{pending.length} 个待审批</span>
            <button type="button" className="kpi-link" onClick={() => onNavigate("sessions")}>
              查看全部 <ChevronRight size={12} />
            </button>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-icon tone-violet">
              <ListChecks size={16} />
            </span>
            <span className="kpi-label">任务完成度</span>
            <span className="kpi-delta muted">全部会话</span>
          </div>
          <div className="kpi-value-row">
            <strong className="kpi-value">{taskPct}%</strong>
            <span className="kpi-suffix">
              {doneTodos}/{totalTodos} 项
            </span>
            <Sparkline data={[24, 30, 29, 38, 42, 47, 53, 61]} color="#a78bfa" />
          </div>
          <div className="kpi-foot">
            <span>{snapshot.agents.length} 个会话在跟进</span>
            <span className="kpi-sep" />
            <span>{totalTodos} 项任务</span>
            <button type="button" className="kpi-link" onClick={() => onNavigate("sessions")}>
              任务明细 <ChevronRight size={12} />
            </button>
          </div>
        </div>

        <div className="kpi-card kpi-attention">
          <div className="kpi-top">
            <span className="kpi-icon tone-warn">
              <ShieldAlert size={16} />
            </span>
            <span className="kpi-label">待你决定</span>
            {pending.length > 0 && <span className="kpi-delta warn">需要处理</span>}
          </div>
          <div className="kpi-value-row">
            <strong className="kpi-value">{pending.length}</strong>
            <span className="kpi-suffix">个审批请求</span>
            <Sparkline data={[0, 1, 0, 0, 2, 1, 2, 2]} color="#f0b429" />
          </div>
          <div className="kpi-foot">
            {errors.length > 0 ? (
              <span className="kpi-alert">
                <CircleAlert size={12} /> {errors.length} 个 Agent 异常
              </span>
            ) : (
              <span>所有请求均在有效期内</span>
            )}
            <button type="button" className="kpi-link" onClick={() => onNavigate("approvals")}>
              去处理 <ChevronRight size={12} />
            </button>
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-top">
            <span className="kpi-icon tone-cyan">
              <Zap size={16} />
            </span>
            <span className="kpi-label">Token 用量</span>
            <span className="kpi-delta muted">跨 Agent</span>
          </div>
          <div className="kpi-value-row">
            <strong className="kpi-value">{compactNumber(totalTokens)}</strong>
            <span className="kpi-suffix">≈ {money(totalCost)}</span>
            <Sparkline data={[1.2, 1.8, 1.5, 2.2, 2.8, 2.5, 3.1, 3.6]} color="#6ee7f9" />
          </div>
          <div className="kpi-foot">
            <span>{fullNumber(totalTokens)} tokens</span>
            <span className="kpi-sep" />
            <span>成本按可用数据估算</span>
            <button type="button" className="kpi-link" onClick={() => onNavigate("activity")}>
              用量明细 <ChevronRight size={12} />
            </button>
          </div>
        </div>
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
                  <span className="onboarding-eyebrow">FLEET STANDBY</span>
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

          <div className="agent-grid">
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
                <h3>需要你的决定</h3>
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
                <h3>实时活动</h3>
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
                <h3>额度雷达</h3>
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
