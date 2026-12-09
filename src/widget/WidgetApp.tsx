import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  LayoutDashboard,
  Loader2,
  RefreshCw,
  ShieldAlert,
  Timer,
  Wallet,
  X
} from "lucide-react";
import type { Agent, Approval, DashboardSnapshot, QuotaWindow, ZcodeAccountView, ZcodePoolSnapshot } from "../types";
import { deck, isTauriRuntime } from "../lib/deckClient";
import { activeAgentsForWidget, groupAgents, type AgentGroup } from "../lib/agents";
import { dockSideForBounds, dockWindowPosition, type DockSide } from "../lib/dock";
import { PROVIDERS, STATUS, providerOf } from "../lib/providers";
import { cn, compactNumber, money, relativeTime, resetCountdown, riskLabel } from "../lib/format";
import { quotaTinyText } from "../lib/quotas";
import { findQuotaAlerts, type QuotaAlert } from "../lib/quotaAlerts";
import { AgentDeckLogo } from "../components/AgentDeckLogo";
import { ProviderMark } from "../components/ProviderMark";
import { ProviderLogo } from "../components/ProviderLogo";
import { ProgressRing } from "../components/Progress";
import { ConfirmButton, useBusyAction } from "../components/confirm";
import "./widget.css";

const EXPANDED = { width: 260, height: 360 };
const SIDE_COLLAPSED = { width: 18, height: 150 };
const TOP_COLLAPSED = { width: 240, height: 24 };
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
    // Both the collapsed rail and the expanded panel sit flush on the screen
    // edge: the panel's rounded corners are part of its own drawing, so an
    // inset would only show as a gap that the rail does not have.
    const { x, y } = dockWindowPosition(
      {
        x: monitor.workArea.position.x,
        y: monitor.workArea.position.y,
        width: monitor.workArea.size.width,
        height: monitor.workArea.size.height
      },
      { width, height },
      side
    );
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
  const [focusGroupId, setFocusGroupId] = useState<string | null>(null);
  const [focusPool, setFocusPool] = useState(false);
  // One decision at a time, held briefly afterwards so a stray click cannot
  // land on the next request that moves under the pointer.
  const lock = useBusyAction();
  const [message, setMessage] = useState<string | null>(null);
  const [quotaBannerOpen, setQuotaBannerOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  // Fades the bottom edge of the list while there is more to scroll.
  const [moreBelow, setMoreBelow] = useState(false);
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
            x: monitor.workArea.position.x,
            y: monitor.workArea.position.y,
            width: monitor.workArea.size.width,
            height: monitor.workArea.size.height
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

  const readOnly = snapshot?.settings.readOnly ?? false;
  const pending = useMemo(
    () => snapshot?.approvals.filter((approval) => approval.status === "pending") ?? [],
    [snapshot?.approvals]
  );
  const widgetAgents = useMemo(
    () => (snapshot ? activeAgentsForWidget(snapshot.agents) : []),
    [snapshot?.agents]
  );
  const groups = useMemo(() => groupAgents(widgetAgents), [widgetAgents]);
  const pool = snapshot?.zcodePool;
  const poolAccounts = pool?.accounts.filter((account) => account.enabled) ?? [];
  const poolCurrent =
    pool?.accounts.find((account) => account.id === pool.currentAccountId) ??
    pool?.accounts.find((account) => account.status === "ready") ??
    pool?.accounts[0] ??
    null;
  const subagentCount = widgetAgents.filter((agent) => agent.isSubagent).length;
  const active = widgetAgents.filter(
    (agent) => agent.status === "working" || agent.status === "approval"
  ).length;
  const quotaAlerts = useMemo<QuotaAlert[]>(
    () => findQuotaAlerts(widgetAgents),
    [widgetAgents]
  );
  const alertSignature = quotaAlerts.map((alert) => alert.key).join("|");
  const focusGroup = focusGroupId
    ? groups.find((group) => group.agent.id === focusGroupId) ?? null
    : null;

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

  const trackMore = useCallback(() => {
    const node = scrollRef.current;
    if (node) setMoreBelow(node.scrollTop + node.clientHeight < node.scrollHeight - 2);
  }, []);

  useLayoutEffect(trackMore, [trackMore, snapshot, focusGroupId, focusPool]);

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

  const resolve = (approval: Approval, decision: "approved" | "denied") =>
    void lock.run(approval.id, async () => {
      try {
        const result = await deck.resolveApproval({ approvalId: approval.id, decision });
        setMessage(result.message);
        const next = await deck.getSnapshot();
        setSnapshot(next);
        return result.ok;
      } catch (cause) {
        setMessage(cause instanceof Error ? cause.message : String(cause));
        return false;
      }
    });

  if (!snapshot) {
    return (
      <div className={cn("widget-shell", "widget-loading", `dock-${side}`)}>
        <div className="widget-rail-loading">
          <AgentDeckLogo size={22} />
        </div>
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
            <span className="widget-rail-label">活跃</span>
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
            <span className="widget-brand-mark">
              <AgentDeckLogo size={30} />
            </span>
            <div className="widget-brand-copy">
              <span className="widget-brand-name">AgentDeck</span>
              <span className="widget-brand-sub">
                {active} 活跃 · {groups.length} 组
                {subagentCount > 0 ? ` · ${subagentCount} 子` : ""}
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
            <button
              type="button"
              className="widget-icon-button"
              onClick={() => {
                void deck
                  .openQuotaWidget()
                  .then((result) => setMessage(result.message))
                  .catch((error) => setMessage(error instanceof Error ? error.message : String(error)));
              }}
              title="打开菜单栏限额监控"
            >
              <Timer size={13} />
            </button>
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

        {!focusGroup && quotaAlerts.length > 0 && quotaBannerOpen && (
          <section
            className={cn(
              "widget-quota-alert",
              quotaAlerts.some((alert) => alert.severity === "critical") && "is-critical"
            )}
          >
            <AlertTriangle size={11} />
            <span className="widget-quota-alert-text">
              {quotaAlerts[0].agentName} · {quotaAlerts[0].label} {quotaAlerts[0].text}
            </span>
            {quotaAlerts.length > 1 && (
              <span className="widget-quota-alert-count">+{quotaAlerts.length - 1}</span>
            )}
            <button
              type="button"
              className="widget-quota-alert-close"
              onClick={() => setQuotaBannerOpen(false)}
              aria-label="关闭额度提醒"
            >
              <X size={10} />
            </button>
          </section>
        )}

        {!focusGroup && pending.length > 0 && (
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
                  <ClippedCommand text={approval.command} />
                  <div className="widget-approval-actions">
                    <button
                      type="button"
                      className="widget-btn widget-btn-deny"
                      disabled={lock.busy || readOnly}
                      title={readOnly ? "只读模式下不能处理审批" : undefined}
                      onClick={() => resolve(approval, "denied")}
                    >
                      <X size={11} /> 拒绝
                    </button>
                    {approval.risk === "high" ? (
                      <ConfirmButton
                        className="widget-btn widget-btn-approve"
                        confirmLabel={<><AlertTriangle size={11} /> 再次确认</>}
                        confirmTitle="高风险操作：再次点击确认批准"
                        disabled={lock.busy || readOnly}
                        title={readOnly ? "只读模式下不能处理审批" : "高风险操作：需要点击两次才能批准"}
                        onConfirm={() => resolve(approval, "approved")}
                      >
                        <Check size={11} /> 批准
                      </ConfirmButton>
                    ) : (
                      <button
                        type="button"
                        className="widget-btn widget-btn-approve"
                        disabled={lock.busy || readOnly}
                        title={readOnly ? "只读模式下不能处理审批" : undefined}
                        onClick={() => resolve(approval, "approved")}
                      >
                        {lock.job && !lock.job.settling ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <Check size={11} />
                        )}
                        批准
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

          </section>
        )}

        <div className={cn("widget-body-scroll", moreBelow && "has-more")} ref={scrollRef} onScroll={trackMore}>
          {focusPool && pool ? (
            <WidgetPool pool={pool} onBack={() => setFocusPool(false)} />
          ) : focusGroup ? (
            <WidgetFocus
              group={focusGroup}
              pending={pending}
              onBack={() => setFocusGroupId(null)}
            />
          ) : (
            <>
              {pool && pool.enabled && poolAccounts.length > 0 && (
                <button
                  type="button"
                  className="widget-pool-strip"
                  onClick={() => setFocusPool(true)}
                  title={poolAccounts
                    .map((account) => {
                      const five = account.quota.fiveHourRemainingPct;
                      const weekly = account.quota.weeklyRemainingPct;
                      return `${account.label} · 5h ${five == null ? "—" : `${Math.round(five)}%`} · 周 ${weekly == null ? "—" : `${Math.round(weekly)}%`} · ${resetCountdown(account.quota.fiveHourResetsAt)} · ${poolExpiry(account.subscriptionExpiresAt)}`;
                    })
                    .join("\n")}
                >
                  <span className="widget-pool-icon">
                    <Wallet size={12} />
                  </span>
                  <span className="widget-pool-strip-main">
                    <span className="widget-pool-strip-title">账号池 · {poolCurrent?.label ?? "未选择"}</span>
                    <span className="widget-pool-strip-meta">{poolSummary(poolCurrent)}</span>
                  </span>
                  <ChevronRight size={12} className="widget-pool-chevron" />
                </button>
              )}
              <div className="widget-section-head">
                <span>Agent 进度</span>
                <span className="widget-section-hint">
                  {pending.length > 0 ? "需要操作" : `${groups.length} 组`}
                </span>
              </div>
              <div className="widget-agent-list">
                {groups.map((group) => (
                  <WidgetAgentCard
                    key={group.agent.id}
                    group={group}
                    pending={pending}
                    onOpen={() => setFocusGroupId(group.agent.id)}
                  />
                ))}
                {groups.length === 0 && (
                  <div className="widget-empty">
                    <span>暂无进行中的 Agent</span>
                    <p>已完成或已结束的会话不会显示在浮窗。</p>
                  </div>
                )}
              </div>
            </>
          )}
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
          <span className="widget-foot-mode">拖到边缘停靠</span>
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

function effectiveGroupStatus(agent: Agent, children: Agent[]): Agent["status"] {
  if (agent.status === "working" || agent.status === "approval" || agent.status === "error") {
    return agent.status;
  }
  if (children.some((child) => child.status === "error")) return "error";
  if (children.some((child) => child.status === "approval")) return "approval";
  if (children.some((child) => child.status === "working")) return "working";
  if (children.some((child) => child.status === "waiting")) return "waiting";
  return agent.status;
}

/** The command being approved, faded at the bottom when it runs past the lines shown. */
function ClippedCommand({ text }: { text: string }) {
  const ref = useRef<HTMLElement>(null);
  const [clipped, setClipped] = useState(false);

  useLayoutEffect(() => {
    const node = ref.current;
    if (node) setClipped(node.scrollHeight > node.clientHeight + 1);
  }, [text]);

  return (
    <code
      ref={ref}
      className={cn("widget-approval-command", clipped && "is-clipped")}
      title={clipped ? text : undefined}
    >
      {text}
    </code>
  );
}

function WidgetAgentCard({
  group,
  pending,
  onOpen
}: {
  group: AgentGroup;
  pending: Approval[];
  onOpen: () => void;
}) {
  const { agent, children } = group;
  const effectiveStatus = effectiveGroupStatus(agent, children);
  const status = STATUS[effectiveStatus];
  const meta = providerOf(agent.provider);
  const completed = agent.todos.filter((todo) => todo.status === "completed").length;
  const pendingHere = pending.filter(
    (approval) =>
      approval.agentId === agent.id || children.some((child) => child.id === approval.agentId)
  ).length;
  const quotaLine = groupQuotaText(agent);
  const tone =
    effectiveStatus === "error" ? "danger" : effectiveStatus === "approval" ? "warn" : "accent";
  const progress = agent.todos.length > 0 ? `${completed}/${agent.todos.length}` : meta.short;

  return (
    <button
      type="button"
      className={cn(
        "widget-agent-row",
        (agent.status === "approval" || agent.status === "error") && "has-attention",
        children.length > 0 && "has-children"
      )}
      onClick={children.length > 0 ? onOpen : undefined}
      title={quotaLine ? `${agent.name} · ${quotaLine}` : agent.name}
    >
      <ProgressRing
        value={agent.progressPct}
        size={26}
        stroke={2.5}
        tone={tone as "accent" | "warn" | "danger"}
        icon={<ProviderLogo provider={agent.provider} size={18} />}
        title={`${meta.name} · ${Math.round(agent.progressPct)}%`}
        ringColor={meta.color}
      />
      <span className="widget-agent-row-main">
        <span className="widget-agent-name">{agent.name}</span>
        <span className="widget-agent-row-meta">
          {children.length > 0 ? `${children.length} 子` : progress}
          {children.length > 0 && agent.todos.length > 0 ? ` · ${progress}` : ""}
          {quotaLine ? ` · ${quotaLine}` : ""}
        </span>
      </span>
      {pendingHere > 0 ? (
        <span className="widget-agent-pending">
          <ShieldAlert size={10} /> {pendingHere}
        </span>
      ) : (
        <span className={cn("widget-status-dot", `tone-${status.tone}`)} />
      )}
      {children.length > 0 && <ChevronRight size={12} className="widget-agent-chevron" />}
    </button>
  );
}

function poolSummary(account: ZcodeAccountView | null): string {
  if (!account) return "查看账号额度与重置时间";
  const five = account.quota.fiveHourRemainingPct;
  const weekly = account.quota.weeklyRemainingPct;
  const fiveText = five == null ? "—" : `${Math.round(five)}%`;
  const weeklyText = weekly == null ? "—" : `${Math.round(weekly)}%`;
  return `5h 余 ${fiveText} · 周余 ${weeklyText}`;
}

function poolStatusLabel(status: string): string {
  return (
    {
      ready: "可用",
      pending: "待刷新",
      error: "异常",
      cooldown: "冷却中",
      exhausted: "已用尽",
      expired: "已到期",
      disabled: "停用",
      unconfigured: "缺 Key"
    }[status] ?? status
  );
}

function poolExpiry(value?: string | null): string {
  if (!value) return "到期未设置";
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return value;
  const days = Math.ceil((stamp - Date.now()) / 86_400_000);
  if (days < 0) return "订阅已到期";
  return `${value.slice(0, 10)} 到期 · ${days} 天`;
}

function poolExpiryShort(value?: string | null): string {
  if (!value) return "到期未设置";
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return value;
  if (stamp < Date.now()) return "订阅已到期";
  return `${value.slice(0, 10)} 到期`;
}

function WidgetPool({ pool, onBack }: { pool: ZcodePoolSnapshot; onBack: () => void }) {
  return (
    <div className="widget-pool-view">
      <div className="widget-pool-view-head">
        <button type="button" className="widget-icon-button" onClick={onBack} title="返回">
          <ChevronLeft size={14} />
        </button>
        <Wallet size={13} />
        <span className="widget-pool-view-title">ZCode 账号池</span>
        <span className="widget-pool-view-count">{pool.accounts.length} 个</span>
      </div>
      <div className="widget-pool-accounts">
        {pool.accounts.map((account) => {
          const current = account.id === pool.currentAccountId;
          const five = account.quota.fiveHourRemainingPct;
          const weekly = account.quota.weeklyRemainingPct;
          return (
            <article key={account.id} className={cn("widget-pool-account", current && "is-current")}>
              <div className="widget-pool-account-head">
                <strong>{account.label}</strong>
                {current && <span className="widget-pool-current">当前</span>}
                <span className={cn("widget-pool-status", `status-${account.status}`)}>
                  {poolStatusLabel(account.status)}
                </span>
              </div>
              <div className="widget-pool-account-stats">
                <span>5h <strong>{five == null ? "—" : `${Math.round(five)}%`}</strong></span>
                <span>周 <strong>{weekly == null ? "—" : `${Math.round(weekly)}%`}</strong></span>
                <em>{account.quota.planLevel ? account.quota.planLevel.toUpperCase() : account.host}</em>
              </div>
              <div className="widget-pool-account-foot">
                <span>{resetCountdown(account.quota.fiveHourResetsAt) || "重置未知"}</span>
                <span>{poolExpiryShort(account.subscriptionExpiresAt)}</span>
              </div>
              {account.quota.error && <span className="widget-pool-error">{account.quota.error}</span>}
            </article>
          );
        })}
        {pool.accounts.length === 0 && <span className="widget-focus-empty">还没有配置账号</span>}
      </div>
    </div>
  );
}


function WidgetFocus({
  group,
  pending,
  onBack
}: {
  group: AgentGroup;
  pending: Approval[];
  onBack: () => void;
}) {
  const { agent, children } = group;
  const effectiveStatus = effectiveGroupStatus(agent, children);
  const tone =
    effectiveStatus === "error" ? "danger" : effectiveStatus === "approval" ? "warn" : "accent";

  return (
    <div className="widget-focus">
      <div className="widget-focus-head">
        <button type="button" className="widget-icon-button" onClick={onBack} title="返回">
          <ChevronLeft size={14} />
        </button>
        <ProviderMark provider={agent.provider} size={19} />
        <span className="widget-focus-name">{agent.name}</span>
        <ProgressRing value={agent.progressPct} size={26} stroke={2.5} tone={tone as "accent" | "warn" | "danger"} />
      </div>
      <div className="widget-focus-meta">
        <span>{STATUS[effectiveStatus].label}</span>
        <span>{agent.todos.filter((todo) => todo.status === "completed").length}/{agent.todos.length} 任务</span>
        {groupQuotaText(agent) && <span className="widget-focus-quota">{groupQuotaText(agent)}</span>}
      </div>
      <div className="widget-focus-summary">
        <div>
          <span>上下文</span>
          <strong>{agent.context.window > 0 ? `${agent.context.usedPct}%` : "—"}</strong>
        </div>
        <div>
          <span>成本</span>
          <strong>{money(agent.costUsd)}</strong>
        </div>
        <div>
          <span>Token</span>
          <strong>{compactNumber(agent.tokens.total)}</strong>
        </div>
        <div>
          <span>更新</span>
          <strong>{relativeTime(agent.updatedAt)}</strong>
        </div>
      </div>
      <div className="widget-focus-next">
        <span>当前动作</span>
        <p>{agent.activity}</p>
      </div>
      <div className="widget-focus-children">
        {children.map((child) => {
          const childPending = pending.some((approval) => approval.agentId === child.id);
          const done = child.todos.filter((todo) => todo.status === "completed").length;
          return (
            <div
              key={child.id}
              className={cn("widget-focus-child", childPending && "needs-action")}
            >
              <ProgressRing
                value={child.progressPct}
                size={22}
                stroke={2}
                tone={STATUS[child.status].tone === "error" ? "danger" : "accent"}
                icon={<ProviderLogo provider={child.provider} size={15} />}
                title={`${providerOf(child.provider).name} · ${Math.round(child.progressPct)}%`}
                ringColor={providerOf(child.provider).color}
              />
              <span className="widget-focus-child-main">
                <span className="widget-focus-child-name">{child.name}</span>
                <span className="widget-focus-child-state">
                  {STATUS[child.status].label}
                  {child.todos.length > 0 ? ` · ${done}/${child.todos.length}` : ""}
                </span>
              </span>
              {childPending && <ShieldAlert size={10} className="widget-child-alert" />}
              <span className={cn("widget-status-dot small", `tone-${STATUS[child.status].tone}`)} />
            </div>
          );
        })}
        {children.length === 0 && <span className="widget-focus-empty">没有子智能体</span>}
      </div>
    </div>
  );
}
