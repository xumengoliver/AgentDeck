import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  GripVertical,
  LayoutDashboard,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X
} from "lucide-react";
import type { Agent, Approval, DashboardSnapshot, QuotaWindow } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { groupAgents, type AgentGroup } from "../lib/agents";
import { dockSideForBounds, type DockSide } from "../lib/dock";
import { PROVIDERS, STATUS, providerOf } from "../lib/providers";
import { cn, relativeTime, riskLabel } from "../lib/format";
import { quotaTinyText } from "../lib/quotas";
import { findQuotaAlerts, type QuotaAlert } from "../lib/quotaAlerts";
import { ProviderMark } from "../components/ProviderMark";
import { ProgressBar } from "../components/Progress";
import "./widget.css";

const EXPANDED = { width: 320, height: 430 };
const SIDE_COLLAPSED = { width: 20, height: 170 };
const TOP_COLLAPSED = { width: 260, height: 26 };
const SIDE_KEY = "agentdeck:widget-side";
const WARNED_KEY = "agentdeck:quota-warnings";
const WARN_COOLDOWN_MS = 6 * 60 * 60 * 1000;

function loadWarnedQuotas(): Record<string, number> {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(WARNED_KEY) ?? "{}") as Record<string, number>;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function isPreview(): boolean {
  return !isTauriRuntime();
}

function loadSide(): DockSide {
  const preview = new URLSearchParams(window.location.search).get("side");
  if (preview === "left" || preview === "right" || preview === "top") return preview;
  try {
    const value = window.localStorage.getItem(SIDE_KEY);
    if (value === "left" || value === "right" || value === "top") return value;
  } catch {
    /* ignore */
  }
  return "right";
}

function saveSide(side: DockSide): void {
  try {
    window.localStorage.setItem(SIDE_KEY, side);
  } catch {
    /* ignore */
  }
}

function collapsedSize(side: DockSide): { width: number; height: number } {
  return side === "top" ? TOP_COLLAPSED : SIDE_COLLAPSED;
}

let layoutSuspendedUntil = 0;

async function applyWindowLayout(expanded: boolean, side: DockSide): Promise<void> {
  if (!isTauriRuntime()) return;
  try {
    const { getCurrentWindow, currentMonitor, LogicalSize, PhysicalPosition } = await import(
      "@tauri-apps/api/window"
    );
    const win = getCurrentWindow();
    const logical = expanded ? EXPANDED : collapsedSize(side);
    layoutSuspendedUntil = Date.now() + 200;
    await win.setSize(new LogicalSize(logical.width, logical.height));
    const monitor = await currentMonitor();
    if (!monitor) return;
    const scale = await win.scaleFactor();
    const width = Math.round(logical.width * scale);
    const height = Math.round(logical.height * scale);
    const margin = Math.round(6 * scale);
    const topMargin = Math.round(30 * scale);
    const x =
      side === "left"
        ? monitor.position.x + margin
        : side === "top"
          ? monitor.position.x + Math.round((monitor.size.width - width) / 2)
          : monitor.position.x + monitor.size.width - width - margin;
    const y =
      side === "top"
        ? monitor.position.y + topMargin
        : Math.round(monitor.position.y + (monitor.size.height - height) / 2);
    await win.setPosition(new PhysicalPosition(x, y));
  } catch {
    /* window geometry is best-effort; never block the UI */
  }
}

function quotaText(quota: QuotaWindow): string {
  return quotaTinyText(quota);
}

function groupQuotaText(agent: Agent): string | null {
  if (agent.quota.length === 0) return null;
  const preferred = [
    ...agent.quota.filter((quota) => quota.kind === "session" || quota.kind === "weekly"),
    ...agent.quota.filter((quota) => quota.kind === "balance" || quota.kind === "credits")
  ];
  return preferred
    .slice(0, 2)
    .map(quotaText)
    .join(" · ");
}

export function WidgetApp() {
  const previewCollapsed =
    isPreview() && new URLSearchParams(window.location.search).has("collapsed");
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [side, setSide] = useState<DockSide>(loadSide);
  const [expanded, setExpanded] = useState(isPreview() && !previewCollapsed);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [busyApproval, setBusyApproval] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [quotaBannerOpen, setQuotaBannerOpen] = useState(false);
  const collapseTimer = useRef<number | null>(null);
  const autoCollapseTimer = useRef<number | null>(null);
  const hovered = useRef(false);
  const previousPending = useRef(0);
  const suppressHoverUntil = useRef(0);
  const dragging = useRef(false);
  const dragFinishTimer = useRef<number | null>(null);
  const sideRef = useRef(side);
  const expandedRef = useRef(expanded);
  const warnedQuotas = useRef<Record<string, number>>(loadWarnedQuotas());

  sideRef.current = side;
  expandedRef.current = expanded;

  useEffect(() => {
    document.body.classList.add("widget-body");
    if (isPreview()) {
      document.body.classList.add("widget-preview");
      if (previewCollapsed) document.body.classList.add("widget-preview-collapsed");
    }
    void applyWindowLayout(isPreview() && !previewCollapsed, loadSide());
    return () => {
      document.body.classList.remove("widget-body", "widget-preview", "widget-preview-collapsed");
      [collapseTimer, autoCollapseTimer, dragFinishTimer].forEach((timer) => {
        if (timer.current) window.clearTimeout(timer.current);
      });
    };
  }, [previewCollapsed]);

  // Tauri window events: native notification click -> expand; return from
  // dashboard -> collapse; window drag -> dock to nearest edge.
  useEffect(() => {
    if (!isTauriRuntime()) return;
    const cleanups: Array<() => void> = [];
    void import("@tauri-apps/api/event").then(async ({ listen }) => {
      cleanups.push(
        await listen("deck://expand", () => {
          setExpanded(true);
          void applyWindowLayout(true, sideRef.current);
        })
      );
      cleanups.push(
        await listen("deck://collapse", () => {
          setExpanded(false);
          void applyWindowLayout(false, sideRef.current);
        })
      );
      cleanups.push(
        await listen<DockSide>("deck://dock", (event) => {
          const next = event.payload;
          if (next !== "left" && next !== "right" && next !== "top") return;
          setSide(next);
          saveSide(next);
          setExpanded(false);
          void applyWindowLayout(false, next);
        })
      );
    });
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow, currentMonitor }) => {
      const win = getCurrentWindow();
      const finishDrag = async () => {
        dragging.current = false;
        const [monitor, position, size] = await Promise.all([
          currentMonitor(),
          win.outerPosition(),
          win.outerSize()
        ]);
        if (!monitor) return;
        const nextSide = dockSideForBounds(
          {
            x: monitor.position.x,
            y: monitor.position.y,
            width: monitor.size.width,
            height: monitor.size.height
          },
          { x: position.x, y: position.y },
          { width: size.width, height: size.height }
        );
        setSide(nextSide);
        saveSide(nextSide);
        setExpanded(false);
        await applyWindowLayout(false, nextSide);
      };
      const scheduleFinish = () => {
        // Do not depend on the webview receiving pointerdown: Tauri's native
        // drag region may consume it. Any user-initiated window move triggers
        // the same debounce, while geometry changes we perform are suspended.
        if (Date.now() < layoutSuspendedUntil) return;
        if (dragFinishTimer.current) window.clearTimeout(dragFinishTimer.current);
        dragFinishTimer.current = window.setTimeout(() => {
          void finishDrag();
        }, 300);
      };
      cleanups.push(await win.onMoved(scheduleFinish));
      const onPointerUp = () => {
        if (!dragging.current) return;
        if (dragFinishTimer.current) window.clearTimeout(dragFinishTimer.current);
        dragFinishTimer.current = window.setTimeout(() => {
          void finishDrag();
        }, 320);
      };
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
      cleanups.push(() => {
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerUp);
      });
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
        console.error("AgentDeck widget: failed to load snapshot", cause);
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
  const active = snapshot
    ? snapshot.agents.filter(
        (agent) => agent.status === "working" || agent.status === "approval"
      ).length
    : 0;
  const quotaAlerts = useMemo<QuotaAlert[]>(
    () => (snapshot ? findQuotaAlerts(snapshot.agents) : []),
    [snapshot?.agents]
  );
  const alertSignature = quotaAlerts.map((alert) => alert.key).join("|");

  useEffect(() => {
    if (!snapshot) return;
    setOpenGroups((current) => {
      const next = { ...current };
      for (const group of groupAgents(snapshot.agents)) {
        const attention =
          group.agent.status === "approval" ||
          group.agent.status === "error" ||
          group.children.some(
            (child) => child.status === "approval" || child.status === "error"
          );
        if (attention && next[group.agent.id] === undefined) {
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
      setExpanded(true);
      void applyWindowLayout(true, sideRef.current);
      if (autoCollapseTimer.current) window.clearTimeout(autoCollapseTimer.current);
      autoCollapseTimer.current = window.setTimeout(() => {
        if (!hovered.current) {
          suppressHoverUntil.current = Date.now() + 450;
          setExpanded(false);
          void applyWindowLayout(false, sideRef.current);
        }
      }, 8_000);
    }
  }, [pending.length, expanded]);

  useEffect(() => {
    if (!alertSignature) {
      setQuotaBannerOpen(false);
      return;
    }
    const now = Date.now();
    const fresh = quotaAlerts.filter((alert) => {
      const warnedAt = warnedQuotas.current[alert.key];
      return !warnedAt || now - warnedAt > WARN_COOLDOWN_MS;
    });
    setQuotaBannerOpen(true);
    if (fresh.length === 0) return;
    for (const alert of fresh) {
      warnedQuotas.current[alert.key] = now;
    }
    try {
      const pruned = Object.fromEntries(
        Object.entries(warnedQuotas.current).filter(([, at]) => now - at < 24 * 60 * 60 * 1000)
      );
      window.localStorage.setItem(WARNED_KEY, JSON.stringify(pruned));
    } catch {
      /* storage is best-effort */
    }
    if (!expanded) {
      setExpanded(true);
      void applyWindowLayout(true, sideRef.current);
    }
    if (autoCollapseTimer.current) window.clearTimeout(autoCollapseTimer.current);
    autoCollapseTimer.current = window.setTimeout(() => {
      if (!hovered.current) {
        suppressHoverUntil.current = Date.now() + 450;
        setExpanded(false);
        void applyWindowLayout(false, sideRef.current);
      }
    }, 10_000);
    const title = fresh.some((alert) => alert.severity === "critical")
      ? "额度告警 · 即将耗尽"
      : "额度不足提醒";
    const body = fresh
      .slice(0, 2)
      .map((alert) => `${alert.agentName}：${alert.label} ${alert.text}`)
      .join("；");
    void deck.notifyQuotaWarning(title, body);
  }, [alertSignature]);

  const toggleExpanded = useCallback((next: boolean) => {
    if (!next) suppressHoverUntil.current = Date.now() + 450;
    setExpanded(next);
    void applyWindowLayout(next, sideRef.current);
  }, []);

  const scheduleCollapse = useCallback(() => {
    hovered.current = false;
    if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
    collapseTimer.current = window.setTimeout(() => {
      if (!hovered.current) {
        suppressHoverUntil.current = Date.now() + 450;
        setExpanded(false);
        void applyWindowLayout(false, sideRef.current);
      }
    }, 1_100);
  }, []);

  const cancelCollapse = useCallback(() => {
    if (Date.now() < suppressHoverUntil.current) return;
    hovered.current = true;
    if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
    if (autoCollapseTimer.current) window.clearTimeout(autoCollapseTimer.current);
    if (!expanded) {
      setExpanded(true);
      void applyWindowLayout(true, sideRef.current);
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

  if (!snapshot) {
    return (
      <div className={cn("widget-shell", "widget-loading", `dock-${side}`)}>
        <div className="widget-rail-loading">AD</div>
      </div>
    );
  }

  if (!expanded) {
    return (
      <div
        className={cn("widget-shell is-collapsed", `dock-${side}`)}
        onMouseEnter={cancelCollapse}
        onMouseLeave={scheduleCollapse}
        onClick={() => toggleExpanded(true)}
      >
        {side === "top" ? (
          <div className="widget-top-rail">
            <span className="widget-rail-brand">AD</span>
            <span className="widget-rail-count">{active}</span>
            <span className="widget-top-rail-label">AgentDeck · {groups.length} 组</span>
            {pending.length > 0 && (
              <span className="widget-rail-pending">
                <ShieldAlert size={10} /> {pending.length}
              </span>
            )}
            {quotaAlerts.length > 0 && (
              <span className="widget-rail-warning">
                <AlertTriangle size={10} /> {quotaAlerts.length}
              </span>
            )}
            <span className="widget-top-rail-dots">
              {groups.slice(0, 5).map((group) => (
                <span
                  key={group.agent.id}
                  className={cn("widget-rail-dot", `is-${group.agent.status}`)}
                />
              ))}
            </span>
            <ChevronDown size={11} className="widget-top-rail-chevron" />
          </div>
        ) : (
          <div className="widget-rail">
            <span className="widget-rail-brand">AD</span>
            <span className="widget-rail-count">{active}</span>
            {pending.length > 0 && (
              <span className="widget-rail-pending">
                <ShieldAlert size={11} />
                {pending.length}
              </span>
            )}
            {quotaAlerts.length > 0 && (
              <span className="widget-rail-warning">
                <AlertTriangle size={11} />
                {quotaAlerts.length}
              </span>
            )}
            <span className="widget-rail-label">AGENTS</span>
            <span className="widget-rail-dots">
              {groups.slice(0, 4).map((group) => (
                <span
                  key={group.agent.id}
                  className={cn("widget-rail-dot", `is-${group.agent.status}`)}
                />
              ))}
            </span>
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={cn("widget-shell is-expanded", `dock-${side}`)}
      onMouseEnter={cancelCollapse}
      onMouseLeave={scheduleCollapse}
    >
      <div className="widget-panel">
        <header className="widget-head">
          <div
            className="widget-drag-handle"
            data-tauri-drag-region
            onPointerDown={() => {
              dragging.current = true;
            }}
            title="拖动到屏幕边缘停靠"
          >
            <GripVertical size={12} className="widget-grip" />
            <span className="widget-brand-mark">AD</span>
            <div className="widget-brand-copy">
              <span className="widget-brand-name">AgentDeck</span>
              <span className="widget-brand-sub">
                {active} 活跃 · {groups.length} 组 · {subagentCount} 子智能体
                {quotaAlerts.length > 0 ? ` · ${quotaAlerts.length} 额度告警` : ""}
              </span>
            </div>
          </div>
          <div className="widget-head-actions">
            {quotaAlerts.length > 0 && (
              <button
                type="button"
                className="widget-icon-button is-warn"
                onClick={() => setQuotaBannerOpen(true)}
                title="额度提醒"
              >
                <AlertTriangle size={13} />
              </button>
            )}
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

        {quotaAlerts.length > 0 && quotaBannerOpen && (
          <section className="widget-quota-alert">
            <div className="widget-quota-alert-head">
              <AlertTriangle size={12} />
              <span>额度提醒</span>
              <span className="widget-quota-alert-level">
                {quotaAlerts.some((alert) => alert.severity === "critical") ? "紧急" : "注意"}
              </span>
              <button
                type="button"
                className="widget-quota-alert-close"
                onClick={() => setQuotaBannerOpen(false)}
                aria-label="关闭额度提醒"
              >
                <X size={11} />
              </button>
            </div>
            {quotaAlerts.slice(0, 2).map((alert) => (
              <div key={alert.key} className="widget-quota-alert-row">
                <strong>{alert.agentName}</strong>
                <span>
                  {alert.label} · {alert.text}
                </span>
              </div>
            ))}
            {quotaAlerts.length > 2 && (
              <span className="widget-quota-alert-more">还有 {quotaAlerts.length - 2} 项额度提醒</span>
            )}
          </section>
        )}

        {pending.length > 0 && (
          <section className="widget-alert">
            <div className="widget-alert-head">
              <ShieldAlert size={12} />
              <span>需要你决定</span>
              <span className="widget-alert-count">{pending.length}</span>
            </div>
            {pending.slice(0, 1).map((approval) => {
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
            {pending.length > 1 && (
              <span className="widget-alert-more">还有 {pending.length - 1} 个请求待处理</span>
            )}
          </section>
        )}

        <div className="widget-body-scroll">
          <div className="widget-section-head">
            <span>Agent 进度</span>
            <span className="widget-section-hint">{pending.length > 0 ? "需要操作" : "运行概览"}</span>
          </div>
          <div className="widget-groups">
            {groups.map((group) => (
              <WidgetGroup
                key={group.agent.id}
                group={group}
                open={openGroups[group.agent.id] ?? false}
                pending={pending}
                onToggle={() =>
                  setOpenGroups((current) => ({
                    ...current,
                    [group.agent.id]: !current[group.agent.id]
                  }))
                }
              />
            ))}
            {groups.length === 0 && (
              <div className="widget-empty">
                <span>暂无 Agent</span>
                <p>打开完整控制台接入第一个 Agent。</p>
              </div>
            )}
          </div>
        </div>

        <footer className="widget-foot">
          <button
            type="button"
            className="widget-foot-button"
            onClick={() => void deck.openDashboard()}
          >
            <LayoutDashboard size={13} />
            打开控制台
          </button>
          <span className="widget-foot-mode">拖到边缘停靠 · 移开收起</span>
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
  onToggle
}: {
  group: AgentGroup;
  open: boolean;
  pending: Approval[];
  onToggle: () => void;
}) {
  const { agent, children } = group;
  const status = STATUS[agent.status];
  const meta = providerOf(agent.provider);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const pendingHere = pending.filter(
    (approval) =>
      approval.agentId === agent.id || children.some((child) => child.id === approval.agentId)
  ).length;
  const quotaLine = groupQuotaText(agent);

  return (
    <div className={cn("widget-group", (agent.status === "approval" || agent.status === "error") && "has-attention")}>
      <button
        type="button"
        className="widget-group-head"
        onClick={children.length > 0 ? onToggle : undefined}
      >
        <ProviderMark provider={agent.provider} size={25} />
        <span className="widget-group-identity">
          <span className="widget-group-name">{agent.name}</span>
          <span className="widget-group-meta">
            {agent.project}
            {children.length > 0 ? ` · ${children.length} 个子智能体` : ` · ${meta.short}`}
          </span>
        </span>
        {pendingHere > 0 && (
          <span className="widget-group-pending">
            <ShieldAlert size={9} /> {pendingHere}
          </span>
        )}
        <span className={cn("widget-status-dot", `tone-${status.tone}`)} />
        {children.length > 0 && (open ? <ChevronDown size={13} /> : <ChevronRight size={13} />)}
      </button>

      <div className="widget-group-summary">
        <div className="widget-group-progress">
          <ProgressBar value={agent.progressPct} height={3} />
          <span>
            {agent.todos.length > 0 ? `${completed}/${agent.todos.length} · ${agent.progressPct}%` : "进度未知"}
          </span>
        </div>
        {quotaLine && (
          <div className="widget-quota-line">
            <Sparkles size={9} />
            <span>{quotaLine}</span>
          </div>
        )}
      </div>

      {open && children.length > 0 && (
        <div className="widget-children">
          {children.map((child) => {
            const childPending = pending.some((approval) => approval.agentId === child.id);
            const childDone = child.todos.filter((todo) => todo.status === "completed").length;
            return (
              <div
                key={child.id}
                className={cn("widget-child", childPending && "needs-action")}
              >
                <span className="widget-child-line" />
                <ChevronRight size={10} />
                <span className="widget-child-main">
                  <span className="widget-child-name">{child.name}</span>
                  <span className="widget-child-state">
                    {STATUS[child.status].label}
                    {child.todos.length > 0
                      ? ` · ${childDone}/${child.todos.length} · ${child.progressPct}%`
                      : ""}
                  </span>
                </span>
                {childPending && <ShieldAlert size={10} className="widget-child-alert" />}
                <span className={cn("widget-status-dot small", `tone-${STATUS[child.status].tone}`)} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
