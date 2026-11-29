import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CornerDownRight,
  ExternalLink,
  GripVertical,
  LayoutDashboard,
  Loader2,
  Maximize2,
  RefreshCw,
  ShieldAlert,
  Square,
  Users,
  X
} from "lucide-react";
import type { Agent, Approval, DashboardSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { groupAgents, type AgentGroup } from "../lib/agents";
import { PROVIDERS, STATUS, providerOf } from "../lib/providers";
import { cn, compactNumber, money, relativeTime, riskLabel } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";
import { ProgressBar } from "../components/Progress";
import "./widget.css";

const COLLAPSED = { width: 20, height: 190 };
const EXPANDED = { width: 372, height: 600 };
const RAIL_TIMEOUT = 1_100;

function isPreview(): boolean {
  return !isTauriRuntime();
}

async function applyWindowExpanded(expanded: boolean): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { getCurrentWindow, currentMonitor, LogicalSize, PhysicalPosition } = await import(
      "@tauri-apps/api/window"
    );
    const win = getCurrentWindow();
    const logical = expanded ? EXPANDED : COLLAPSED;
    await win.setSize(new LogicalSize(logical.width, logical.height));
    const monitor = await currentMonitor();
    if (!monitor) return;
    const scale = await win.scaleFactor();
    const physicalWidth = Math.round(logical.width * scale);
    const physicalHeight = Math.round(logical.height * scale);
    const x = monitor.position.x + monitor.size.width - physicalWidth - Math.round(6 * scale);
    const y = Math.round(
      monitor.position.y + (monitor.size.height - physicalHeight) / 2
    );
    await win.setPosition(new PhysicalPosition(x, y));
  } catch {
    /* window geometry is best-effort; never block the UI */
  }
}

function activeCount(agents: Agent[]): number {
  return agents.filter(
    (agent) => agent.status === "working" || agent.status === "approval"
  ).length;
}

function groupHasAttention(group: AgentGroup): boolean {
  return (
    group.agent.status === "approval" ||
    group.agent.status === "error" ||
    group.children.some((child) => child.status === "approval" || child.status === "error")
  );
}

export function WidgetApp() {
  const previewCollapsed =
    isPreview() && new URLSearchParams(window.location.search).has("collapsed");
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [expanded, setExpanded] = useState(isPreview() && !previewCollapsed);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [busyApproval, setBusyApproval] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const collapseTimer = useRef<number | null>(null);
  const hovered = useRef(false);
  const previousPending = useRef(0);
  const autoCollapseTimer = useRef<number | null>(null);
  const suppressHoverUntil = useRef(0);

  useEffect(() => {
    document.body.classList.add("widget-body");
    if (isPreview()) {
      document.body.classList.add("widget-preview");
      if (previewCollapsed) document.body.classList.add("widget-preview-collapsed");
    }
    void applyWindowExpanded(isPreview() && !previewCollapsed);
    return () => {
      document.body.classList.remove(
        "widget-body",
        "widget-preview",
        "widget-preview-collapsed"
      );
      if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
      if (autoCollapseTimer.current) window.clearTimeout(autoCollapseTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return;
    const cleanups: Array<() => void> = [];
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      cleanups.push(
        await listen("deck://expand", () => {
          setExpanded(true);
          void applyWindowExpanded(true);
        })
      );
      cleanups.push(
        await listen("deck://collapse", () => {
          setExpanded(false);
          void applyWindowExpanded(false);
        })
      );
    });
    return () => cleanups.forEach((cleanup) => cleanup());
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    (async () => {
      try {
        const initial = await deck.getSnapshot();
        if (cancelled) return;
        setSnapshot(initial);
        unsubscribe = await deck.subscribe((next) => setSnapshot(next));
      } catch (cause) {
        if (!cancelled) setMessage(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    const poll = window.setInterval(() => {
      if (!deck.isDemo || cancelled) return;
      void deck
        .getSnapshot()
        .then((next) => {
          if (!cancelled) setSnapshot(next);
        })
        .catch(() => undefined);
    }, 3_000);
    return () => {
      cancelled = true;
      unsubscribe?.();
      window.clearInterval(poll);
    };
  }, []);

  const pending = useMemo(
    () => snapshot?.approvals.filter((approval) => approval.status === "pending") ?? [],
    [snapshot?.approvals]
  );
  const groups = useMemo(
    () => (snapshot ? groupAgents(snapshot.agents) : []),
    [snapshot?.agents]
  );
  const subagentCount = snapshot?.agents.filter((agent) => agent.isSubagent).length ?? 0;
  const active = snapshot ? activeCount(snapshot.agents) : 0;
  const selectedAgent = snapshot?.agents.find((agent) => agent.id === selectedId) ?? null;
  const selectedGroup = groups.find((group) => group.agent.id === selectedId) ?? null;

  useEffect(() => {
    if (!snapshot) return;
    setOpenGroups((current) => {
      const next = { ...current };
      for (const group of groupAgents(snapshot.agents)) {
        if (groupHasAttention(group) && next[group.agent.id] === undefined) {
          next[group.agent.id] = true;
        }
      }
      return next;
    });
  }, [snapshot]);

  useEffect(() => {
    const previous = previousPending.current;
    previousPending.current = pending.length;
    if (pending.length > previous && !expanded) {
      // Necessary supervision: surface quick approval actions without stealing focus,
      // then get out of the way again if the pointer never enters the widget.
      setExpanded(true);
      void applyWindowExpanded(true);
      if (autoCollapseTimer.current) window.clearTimeout(autoCollapseTimer.current);
      autoCollapseTimer.current = window.setTimeout(() => {
        if (!hovered.current) {
          suppressHoverUntil.current = Date.now() + 450;
          setExpanded(false);
          void applyWindowExpanded(false);
        }
      }, 8_000);
    }
  }, [pending.length, expanded]);

  const toggleExpanded = useCallback((next: boolean) => {
    if (!next) suppressHoverUntil.current = Date.now() + 450;
    setExpanded(next);
    void applyWindowExpanded(next);
  }, []);

  const scheduleCollapse = useCallback(() => {
    hovered.current = false;
    if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
    collapseTimer.current = window.setTimeout(() => {
      if (!hovered.current) {
        suppressHoverUntil.current = Date.now() + 450;
        setExpanded(false);
        void applyWindowExpanded(false);
      }
    }, RAIL_TIMEOUT);
  }, []);

  const cancelCollapse = useCallback(() => {
    if (Date.now() < suppressHoverUntil.current) return;
    hovered.current = true;
    if (collapseTimer.current) {
      window.clearTimeout(collapseTimer.current);
      collapseTimer.current = null;
    }
    if (autoCollapseTimer.current) {
      window.clearTimeout(autoCollapseTimer.current);
      autoCollapseTimer.current = null;
    }
    if (!expanded) {
      setExpanded(true);
      void applyWindowExpanded(true);
    }
  }, [expanded]);

  const refresh = async () => {
    try {
      const next = await deck.refresh();
      setSnapshot(next);
      setMessage("已刷新");
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const resolve = async (approval: Approval, decision: "approved" | "denied") => {
    setBusyApproval(approval.id);
    try {
      const result = await deck.resolveApproval({ approvalId: approval.id, decision });
      setMessage(result.message);
      const next = await deck.getSnapshot();
      setSnapshot(next);
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyApproval(null);
    }
  };

  const openDashboard = async () => {
    try {
      await deck.openDashboard();
    } catch {
      setMessage("无法打开完整控制台");
    }
  };

  const toggleGroup = (groupId: string) => {
    setOpenGroups((current) => ({ ...current, [groupId]: !current[groupId] }));
  };

  if (!snapshot) {
    return (
      <div
        className="widget-shell widget-loading"
        onMouseEnter={cancelCollapse}
        onMouseLeave={scheduleCollapse}
      >
        <div className="widget-rail-loading">AD</div>
      </div>
    );
  }

  if (!expanded) {
    return (
      <div
        className="widget-shell is-collapsed"
        onMouseEnter={cancelCollapse}
        onMouseLeave={scheduleCollapse}
        onClick={() => toggleExpanded(true)}
      >
        <div className="widget-rail">
          <span className="widget-rail-brand">AD</span>
          <span className="widget-rail-count">{active}</span>
          {pending.length > 0 && (
            <span className="widget-rail-pending">
              <ShieldAlert size={11} />
              {pending.length}
            </span>
          )}
          <span className="widget-rail-label">AGENTS</span>
          <span className="widget-rail-dots">
            {groups.slice(0, 4).map((group) => (
              <span
                key={group.agent.id}
                className={cn("widget-rail-dot", `is-${group.agent.status}`)}
                title={group.agent.name}
              />
            ))}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div
      className="widget-shell is-expanded"
      onMouseEnter={cancelCollapse}
      onMouseLeave={scheduleCollapse}
    >
      <div className="widget-panel">
        <header className="widget-head">
          <div className="widget-brand">
            <span className="widget-brand-mark">AD</span>
            <div>
              <span className="widget-brand-name">AgentDeck</span>
              <span className="widget-brand-sub">
                {active} 活跃 · {groups.length} 组 · {subagentCount} 子智能体
              </span>
            </div>
          </div>
          <div className="widget-head-actions">
            <button type="button" className="widget-icon-button" onClick={refresh} title="刷新">
              <RefreshCw size={13} />
            </button>
            <button
              type="button"
              className="widget-icon-button"
              onClick={() => toggleExpanded(false)}
              title="收起"
            >
              <ChevronRight size={15} />
            </button>
          </div>
        </header>

        {message && (
          <div className="widget-message" onClick={() => setMessage(null)}>
            <span>{message}</span>
            <X size={11} />
          </div>
        )}

        {pending.length > 0 && (
          <section className="widget-alert">
            <div className="widget-alert-head">
              <ShieldAlert size={13} />
              <span>需要你决定</span>
              <span className="widget-alert-count">{pending.length}</span>
            </div>
            {pending.slice(0, 2).map((approval) => {
              const agent = snapshot.agents.find((item) => item.id === approval.agentId);
              return (
                <div key={approval.id} className="widget-approval">
                  <div className="widget-approval-top">
                    <span className={cn("risk-chip", `risk-${approval.risk}`)}>
                      {riskLabel(approval.risk)}
                    </span>
                    <span className="widget-approval-agent">
                      {agent?.isSubagent ? "子智能体 · " : ""}
                      {agent?.name ?? "未知会话"}
                    </span>
                    <span className="widget-approval-time">{relativeTime(approval.createdAt)}</span>
                  </div>
                  <code className="widget-approval-command">{approval.command}</code>
                  <div className="widget-approval-actions">
                    <button
                      type="button"
                      className="widget-btn widget-btn-deny"
                      disabled={busyApproval === approval.id}
                      onClick={() => void resolve(approval, "denied")}
                    >
                      <X size={11} /> 拒绝
                    </button>
                    <button
                      type="button"
                      className="widget-btn widget-btn-approve"
                      disabled={busyApproval === approval.id}
                      onClick={() => void resolve(approval, "approved")}
                    >
                      {busyApproval === approval.id ? (
                        <Loader2 size={11} className="spin" />
                      ) : (
                        <Check size={11} />
                      )}
                      批准
                    </button>
                  </div>
                </div>
              );
            })}
            {pending.length > 2 && (
              <span className="widget-alert-more">还有 {pending.length - 2} 个审批请求</span>
            )}
          </section>
        )}

        <div className="widget-body-scroll">
          {selectedAgent ? (
            <AgentFocus
              agent={selectedAgent}
              agents={snapshot.agents}
              pending={pending}
              busyApproval={busyApproval}
              onBack={() => setSelectedId(null)}
              onResolve={resolve}
              onOpenDashboard={openDashboard}
            />
          ) : (
            <>
              <div className="widget-section-head">
                <span>Agent 分组</span>
                <span className="widget-section-hint">
                  {pending.length > 0 ? "有待处理操作" : "一切尽在掌握"}
                </span>
              </div>
              <div className="widget-groups">
                {groups.map((group) => (
                  <WidgetGroup
                    key={group.agent.id}
                    group={group}
                    open={openGroups[group.agent.id] ?? false}
                    pending={pending}
                    onToggle={() => toggleGroup(group.agent.id)}
                    onSelect={setSelectedId}
                  />
                ))}
                {groups.length === 0 && (
                  <div className="widget-empty">
                    <span>暂无 Agent</span>
                    <p>打开完整控制台接入第一个 Agent。</p>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <footer className="widget-foot">
          <button type="button" className="widget-foot-button" onClick={openDashboard}>
            <LayoutDashboard size={13} />
            打开控制台
          </button>
          <span className="widget-foot-mode">贴边悬浮 · 移开收起</span>
          <button
            type="button"
            className="widget-icon-button"
            onClick={() => void deck.quitApp()}
            title="退出 AgentDeck"
          >
            <X size={13} />
          </button>
        </footer>
      </div>
    </div>
  );
}

function WidgetGroup({
  group,
  open,
  pending,
  onToggle,
  onSelect
}: {
  group: AgentGroup;
  open: boolean;
  pending: Approval[];
  onToggle: () => void;
  onSelect: (id: string) => void;
}) {
  const { agent, children } = group;
  const meta = providerOf(agent.provider);
  const status = STATUS[agent.status];
  const attention = groupHasAttention(group);
  const groupPending = pending.filter(
    (approval) =>
      approval.agentId === agent.id || children.some((child) => child.id === approval.agentId)
  ).length;

  return (
    <div className={cn("widget-group", attention && "has-attention")}>
      <button
        type="button"
        className="widget-group-head"
        onClick={children.length > 0 ? onToggle : () => onSelect(agent.id)}
      >
        <ProviderMark provider={agent.provider} size={27} />
        <span className="widget-group-identity">
          <span className="widget-group-name">{agent.name}</span>
          <span className="widget-group-meta">
            {agent.project}
            {children.length > 0 ? ` · ${children.length} 个子智能体` : ` · ${meta.short}`}
          </span>
        </span>
        {groupPending > 0 && (
          <span className="widget-group-pending">
            <ShieldAlert size={10} />
            {groupPending}
          </span>
        )}
        <span className={cn("widget-status-dot", `tone-${status.tone}`)} />
        {children.length > 0 &&
          (open ? <ChevronDown size={14} /> : <ChevronRight size={14} />)}
      </button>
      {open && children.length > 0 && (
        <div className="widget-children">
          {children.map((child) => {
            const childPending = pending.some((approval) => approval.agentId === child.id);
            return (
              <button
                key={child.id}
                type="button"
                className={cn("widget-child", childPending && "needs-action")}
                onClick={() => onSelect(child.id)}
              >
                <span className="widget-child-line" />
                <CornerDownRight size={11} />
                <span className="widget-child-main">
                  <span className="widget-child-name">{child.name}</span>
                  <span className="widget-child-activity">{child.activity}</span>
                </span>
                {child.todos.length > 0 && (
                  <span className="widget-child-progress">{child.progressPct}%</span>
                )}
                {childPending && <ShieldAlert size={11} className="widget-child-alert" />}
                <span className={cn("widget-status-dot small", `tone-${STATUS[child.status].tone}`)} />
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function AgentFocus({
  agent,
  agents,
  pending,
  busyApproval,
  onBack,
  onResolve,
  onOpenDashboard
}: {
  agent: Agent;
  agents: Agent[];
  pending: Approval[];
  busyApproval: string | null;
  onBack: () => void;
  onResolve: (approval: Approval, decision: "approved" | "denied") => void;
  onOpenDashboard: () => void;
}) {
  const meta = providerOf(agent.provider);
  const parent = agent.parentId
    ? agents.find((candidate) => candidate.id === agent.parentId)
    : null;
  const approvals = pending.filter((approval) => approval.agentId === agent.id);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const inProgress = agent.todos.find((todo) => todo.status === "in_progress");

  return (
    <div className="widget-focus">
      <button type="button" className="widget-back" onClick={onBack}>
        <ArrowLeft size={12} /> 返回分组
      </button>
      <div className="widget-focus-head">
        <ProviderMark provider={agent.provider} size={34} />
        <div className="widget-focus-title">
          <span>
            {meta.short}
            {agent.isSubagent && " · 子智能体"}
          </span>
          <strong>{agent.name}</strong>
          {parent && <em>父会话：{parent.name}</em>}
        </div>
        <span className={cn("widget-status-pill", `tone-${STATUS[agent.status].tone}`)}>
          <span />
          {STATUS[agent.status].label}
        </span>
      </div>
      <div className="widget-focus-activity">
        <span>{agent.activity}</span>
        <span>{relativeTime(agent.updatedAt)}</span>
      </div>

      {approvals.map((approval) => (
        <div key={approval.id} className={cn("widget-focus-approval", `risk-${approval.risk}`)}>
          <div>
            <ShieldAlert size={12} />
            <span>{approval.tool}</span>
            <span className="widget-focus-risk">{riskLabel(approval.risk)}</span>
          </div>
          <code>{approval.command}</code>
          <div className="widget-approval-actions">
            <button
              type="button"
              className="widget-btn widget-btn-deny"
              disabled={busyApproval === approval.id}
              onClick={() => onResolve(approval, "denied")}
            >
              <X size={11} /> 拒绝
            </button>
            <button
              type="button"
              className="widget-btn widget-btn-approve"
              disabled={busyApproval === approval.id}
              onClick={() => onResolve(approval, "approved")}
            >
              <Check size={11} /> 批准
            </button>
          </div>
        </div>
      ))}

      {agent.todos.length > 0 && (
        <section className="widget-focus-section">
          <div className="widget-focus-section-head">
            <span>任务进度</span>
            <span>
              {completed}/{agent.todos.length} · {agent.progressPct}%
            </span>
          </div>
          <ProgressBar value={agent.progressPct} height={5} />
          {inProgress && <span className="widget-focus-next">下一步 · {inProgress.text}</span>}
        </section>
      )}

      <section className="widget-focus-section widget-focus-metrics">
        <div>
          <span>上下文</span>
          <strong>{agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}</strong>
        </div>
        <div>
          <span>Token</span>
          <strong>{compactNumber(agent.tokens.total)}</strong>
        </div>
        <div>
          <span>成本</span>
          <strong>{money(agent.costUsd)}</strong>
        </div>
      </section>

      {agent.error && (
        <div className="widget-focus-error">
          <AlertTriangle size={12} />
          <span>{agent.error}</span>
        </div>
      )}

      {agent.lastResult && (
        <section className="widget-focus-section">
          <div className="widget-focus-section-head">
            <span>最近结果</span>
          </div>
          <p className="widget-focus-result">{agent.lastResult}</p>
        </section>
      )}

      <div className="widget-focus-actions">
        <button type="button" className="widget-btn" onClick={onOpenDashboard}>
          <Maximize2 size={12} /> 打开完整控制台
        </button>
      </div>
    </div>
  );
}
