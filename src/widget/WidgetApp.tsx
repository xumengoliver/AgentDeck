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
  LogOut,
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
import { STATUS, providerOf } from "../lib/providers";
import { cn, compactNumber, money, relativeTime, resetCountdown, riskLabel } from "../lib/format";
import { quotaTinyText } from "../lib/quotas";
import { findQuotaAlerts, type QuotaAlert } from "../lib/quotaAlerts";
import { AgentDeckLogo } from "../components/AgentDeckLogo";
import { ProviderMark } from "../components/ProviderMark";
import { ProviderLogo } from "../components/ProviderLogo";
import { ProgressRing } from "../components/Progress";
import { ConfirmButton, useArmedAction, useBusyAction } from "../components/confirm";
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

const LOAD_TIMEOUT_MS = 10_000;

/** Keep raw webview errors out of the HUD (copy P1-13): say what to check. */
function friendlyError(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  if (/failed to fetch|networkerror|load failed|fetch/i.test(raw)) {
    return "无法连接本地网关。请确认 AgentDeck 桌面版正在运行。";
  }
  return raw;
}

/** Demo mode changes are not real decisions; say so in every success message. */
function demoNote(message: string): string {
  return deck.isDemo && !message.includes("演示") ? `${message}（演示）` : message;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * ISO timestamps are UTC; the widget shows a local calendar day (LOGIC-22).
 * Slicing the ISO string showed yesterday's date for late-evening UTC times.
 */
export function localDateStamp(value: string): string | null {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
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

/**
 * Collapsed rail. It used to be a plain div that only opened on hover, so a
 * keyboard user could never expand the widget; it is a real button now and the
 * hover behaviour stays as an extra convenience.
 */
function CollapsedRail({
  side,
  active,
  groupCount,
  statuses,
  pendingCount,
  quotaAlertCount,
  loading,
  failed,
  onExpand
}: {
  side: DockSide;
  active: number;
  groupCount: number;
  statuses: Agent["status"][];
  pendingCount: number;
  quotaAlertCount: number;
  loading: boolean;
  failed: boolean;
  onExpand: () => void;
}) {
  const current = loading ? "…" : failed ? "!" : String(active);
  const label = failed
    ? "展开 AgentDeck 悬浮小组件（连接失败，可重试）"
    : loading
      ? "展开 AgentDeck 悬浮小组件（正在连接）"
      : `展开 AgentDeck 悬浮小组件：${active} 个进行中，${pendingCount} 项待审批`;
  return (
    <button
      type="button"
      className="widget-collapsed-trigger"
      onClick={onExpand}
      aria-expanded="false"
      aria-label={label}
      title={label}
    >
      {side === "top" ? (
        <span className="widget-top-rail">
          <span className={cn("widget-rail-count", failed && "is-failed")}>{current}</span>
          <span className="widget-top-rail-label">AgentDeck · {groupCount} 个会话组</span>
          {pendingCount > 0 && (
            <span className="widget-rail-pending">
              <ShieldAlert size={10} aria-hidden="true" /> {pendingCount}
            </span>
          )}
          {quotaAlertCount > 0 && (
            <span className="widget-rail-warning">
              <AlertTriangle size={10} aria-hidden="true" /> {quotaAlertCount}
            </span>
          )}
          <span className="widget-top-rail-dots" aria-hidden="true">
            {statuses.slice(0, 5).map((status, index) => (
              <span key={index} className={cn("widget-rail-dot", `is-${status}`)} />
            ))}
          </span>
          <ChevronDown size={11} className="widget-top-rail-chevron" aria-hidden="true" />
        </span>
      ) : (
        <span className="widget-rail">
          <span className={cn("widget-rail-count", failed && "is-failed")}>{current}</span>
          {pendingCount > 0 && (
            <span className="widget-rail-pending">
              <ShieldAlert size={11} aria-hidden="true" />
              {pendingCount}
            </span>
          )}
          {quotaAlertCount > 0 && (
            <span className="widget-rail-warning">
              <AlertTriangle size={11} aria-hidden="true" />
              {quotaAlertCount}
            </span>
          )}
          <span className="widget-rail-label">活跃中</span>
          <span className="widget-rail-dots" aria-hidden="true">
            {statuses.slice(0, 4).map((status, index) => (
              <span key={index} className={cn("widget-rail-dot", `is-${status}`)} />
            ))}
          </span>
        </span>
      )}
    </button>
  );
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
  // Quitting is a two-step action: the first click only arms the inline confirm.
  const quitConfirm = useArmedAction();
  const quitArmed = quitConfirm.armedKey !== null;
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
  // Loading / error / connectivity states (UX-10): the HUD must never sit on a
  // silent logo screen or keep claiming data is live after the gateway died.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadingTimedOut, setLoadingTimedOut] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const failCount = useRef(0);
  const interruptedRef = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);

  sideRef.current = side;
  expandedRef.current = expanded;

  const markFailure = useCallback(() => {
    failCount.current += 1;
    if (failCount.current >= 2 && !interruptedRef.current) {
      interruptedRef.current = true;
      setInterrupted(true);
    }
  }, []);

  const markSuccess = useCallback(() => {
    failCount.current = 0;
    if (interruptedRef.current) {
      interruptedRef.current = false;
      setInterrupted(false);
    }
  }, []);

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
    setLoadError(null);
    setLoadingTimedOut(false);
    (async () => {
      try {
        const initial = await deck.getSnapshot();
        if (cancelled) return;
        setSnapshot(initial);
        markSuccess();
        try {
          // LOGIC-15: the subscription resolves asynchronously, so a widget
          // that unmounted meanwhile has to release it immediately.
          const cleanup = await deck.subscribe((next) => {
            if (cancelled) return;
            setSnapshot(next);
            markSuccess();
          });
          if (cancelled) cleanup();
          else unsubscribe = cleanup;
        } catch (cause) {
          console.error("AgentDeck widget: failed to subscribe", cause);
          if (!cancelled) {
            failCount.current = 2;
            markFailure();
          }
        }
      } catch (cause) {
        console.error("AgentDeck widget: failed to load snapshot", cause);
        if (!cancelled) {
          setLoadError(friendlyError(cause));
          failCount.current = 2;
          markFailure();
        }
      }
    })();
    const poll = window.setInterval(() => {
      if (!deck.isDemo || cancelled) return;
      void deck
        .getSnapshot()
        .then((next) => {
          if (cancelled) return;
          setSnapshot(next);
          markSuccess();
        })
        .catch(() => {
          if (!cancelled) markFailure();
        });
    }, 3_000);
    return () => {
      cancelled = true;
      unsubscribe?.();
      window.clearInterval(poll);
    };
  }, [markFailure, markSuccess, reloadKey]);

  // A first snapshot that never arrives (gateway hung) must become an error
  // state with a retry, not an eternal logo.
  useEffect(() => {
    if (snapshot || loadError) return;
    const timer = window.setTimeout(() => setLoadingTimedOut(true), LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [snapshot, loadError]);

  // Esc collapses the expanded HUD back to the rail (A11Y-08 mitigation).
  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      if (!hovered.current) {
        // Keyboard users are not hovering; do not let the rail re-expand under them.
        suppressHoverUntil.current = Date.now() + 450;
      }
      setExpanded(false);
      void applyWindowLayout(false, sideRef.current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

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
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await deck.refresh();
      setSnapshot(next);
      markSuccess();
      setMessage(demoNote("已刷新"));
    } catch (cause) {
      markFailure();
      setMessage(friendlyError(cause));
    } finally {
      setRefreshing(false);
    }
  };

  const resolve = (approval: Approval, decision: "approved" | "denied") =>
    void lock.run(approval.id, async () => {
      try {
        const result = await deck.resolveApproval({ approvalId: approval.id, decision });
        setMessage(demoNote(result.message));
        const next = await deck.getSnapshot();
        setSnapshot(next);
        markSuccess();
        return result.ok;
      } catch (cause) {
        setMessage(friendlyError(cause));
        return false;
      }
    });

  const retryLoad = useCallback(() => {
    setLoadError(null);
    setLoadingTimedOut(false);
    failCount.current = 0;
    interruptedRef.current = false;
    setInterrupted(false);
    setReloadKey((key) => key + 1);
  }, []);

  const expandFromRail = useCallback(() => {
    setExpanded(true);
    void applyWindowLayout(true, sideRef.current);
    // The control that was just used unmounts; keep focus inside the HUD.
    window.setTimeout(() => panelRef.current?.focus(), 0);
  }, []);

  const openConsole = useCallback(async () => {
    try {
      const result = await deck.openDashboard();
      setMessage(result.message);
    } catch (cause) {
      setMessage(friendlyError(cause));
    }
  }, []);

  const quit = async () => {
    try {
      const result = await deck.quitApp();
      // On the desktop the process is already exiting here; in the browser
      // preview this message is the honest answer instead of a silent click.
      setMessage(result.message);
    } catch (cause) {
      setMessage(friendlyError(cause));
    }
  };

  const armQuit = () => {
    quitConfirm.run("quit", true, () => {
      void quit();
    });
  };

  if (!expanded) {
    return (
      <div
        className={cn("widget-shell", "is-collapsed", `dock-${side}`)}
        role="region"
        aria-label="AgentDeck 悬浮小组件"
        onMouseEnter={cancelCollapse}
        onMouseLeave={scheduleCollapse}
      >
        <h1 className="widget-sr-only">AgentDeck 悬浮小组件</h1>
        <CollapsedRail
          side={side}
          active={active}
          groupCount={groups.length}
          statuses={groups.map((group) => group.agent.status)}
          pendingCount={pending.length}
          quotaAlertCount={quotaAlerts.length}
          loading={!snapshot}
          failed={Boolean(loadError) || loadingTimedOut}
          onExpand={expandFromRail}
        />
      </div>
    );
  }

  if (!snapshot) {
    const failed = Boolean(loadError) || loadingTimedOut;
    return (
      <div
        className={cn("widget-shell", "is-expanded", `dock-${side}`, failed && "is-unavailable")}
        role="region"
        aria-label="AgentDeck 悬浮小组件"
        onMouseEnter={cancelCollapse}
        onMouseLeave={scheduleCollapse}
      >
        <h1 className="widget-sr-only">AgentDeck 悬浮小组件</h1>
        <div className="widget-panel" id="widget-panel" ref={panelRef} tabIndex={-1}>
          {failed ? (
            <div className="widget-error" role="alert">
              <AlertTriangle size={18} aria-hidden="true" />
              <strong>无法连接本地网关</strong>
              <p>{loadError ?? "连接超时，请确认 AgentDeck 桌面版正在运行。"}</p>
              <div className="widget-error-actions">
                <button type="button" className="widget-btn widget-btn-approve" onClick={retryLoad}>
                  <RefreshCw size={12} /> 重试
                </button>
                <button type="button" className="widget-btn" onClick={() => void openConsole()}>
                  打开控制台
                </button>
              </div>
              {message && (
                <p className="widget-error-note" role="status" aria-live="polite">
                  {message}
                </p>
              )}
            </div>
          ) : (
            <div className="widget-loading-state" role="status" aria-live="polite" aria-busy="true">
              <span className="widget-loading-logo" aria-hidden="true">
                <AgentDeckLogo size={26} />
              </span>
              <span>正在连接本地网关…</span>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn("widget-shell is-expanded", `dock-${side}`)}
      role="region"
      aria-label="AgentDeck 悬浮小组件"
      onMouseEnter={cancelCollapse}
      onMouseLeave={scheduleCollapse}
    >
      <h1 className="widget-sr-only">AgentDeck 悬浮小组件</h1>
      <div className="widget-panel" id="widget-panel" ref={panelRef} tabIndex={-1}>
        <header className="widget-head">
          <div
            className="widget-drag-handle"
            data-tauri-drag-region
            onPointerDown={() => {
              dragging.current = true;
            }}
            title="拖动到屏幕边缘可停靠"
          >
            <GripVertical size={12} className="widget-grip" aria-hidden="true" />
            <span className="widget-brand-mark" aria-hidden="true">
              <AgentDeckLogo size={30} />
            </span>
            <div className="widget-brand-copy">
              <span className="widget-brand-name">AgentDeck</span>
              <span className="widget-brand-sub">
                <span
                  title={`${active} 个进行中 · ${groups.length} 组${subagentCount > 0 ? ` · ${subagentCount} 个子 Agent` : ""}`}
                >
                  {active} 个进行中 · {groups.length} 组
                  {subagentCount > 0 ? ` · ${subagentCount} 个子 Agent` : ""}
                </span>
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
                aria-label={`额度提醒，${quotaAlerts.length} 条`}
              >
                <AlertTriangle size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="widget-icon-button"
              onClick={() => {
                void deck
                  .openQuotaWidget()
                  .then((result) => setMessage(result.message))
                  .catch((error) => setMessage(friendlyError(error)));
              }}
              title="打开限额面板"
              aria-label="打开限额面板"
            >
              <Timer size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="widget-icon-button"
              onClick={() => void refresh()}
              title="刷新"
              aria-label="刷新数据"
              aria-busy={refreshing}
            >
              <RefreshCw size={13} className={refreshing ? "spin" : undefined} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="widget-icon-button"
              onClick={() => toggleExpanded(false)}
              title="收起悬浮小组件"
              aria-label="收起悬浮小组件"
            >
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className="widget-sr-only" role="status" aria-live="polite">
          {pending.length > 0 ? `待审批 ${pending.length} 项` : "没有待审批请求"}
        </div>

        {interrupted && (
          <div className="widget-conn-banner" role="status">
            <span className="widget-status-dot tone-error" aria-hidden="true" />
            <span className="widget-conn-text">连接中断 · 自动重试中</span>
            <button
              type="button"
              className="widget-conn-retry"
              onClick={retryLoad}
              aria-label="立即重试连接"
            >
              重试
            </button>
          </div>
        )}

        {message && (
          <div className="widget-message" role="status" aria-live="polite">
            <span title={message}>{message}</span>
            <button
              type="button"
              className="widget-message-close"
              onClick={() => setMessage(null)}
              aria-label="关闭提示"
              title="关闭提示"
            >
              <X size={11} aria-hidden="true" />
            </button>
          </div>
        )}

        {!focusGroup && !focusPool && quotaAlerts.length > 0 && quotaBannerOpen && (
          <section
            className={cn(
              "widget-quota-alert",
              quotaAlerts.some((alert) => alert.severity === "critical") && "is-critical"
            )}
          >
            <AlertTriangle size={11} aria-hidden="true" />
            <span className="widget-quota-alert-text">
              「{quotaAlerts[0].agentName}」{quotaAlerts[0].label}：{quotaAlerts[0].text}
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
              <X size={10} aria-hidden="true" />
            </button>
          </section>
        )}

        {!focusGroup && !focusPool && pending.length > 0 && (
          <section className="widget-alert" aria-label="待审批">
            <div className="widget-alert-head">
              <ShieldAlert size={12} aria-hidden="true" />
              <span>待审批</span>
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
                      {agent?.isSubagent ? "子 Agent · " : ""}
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
                      <X size={11} aria-hidden="true" /> 拒绝
                    </button>
                    {approval.risk === "high" ? (
                      <ConfirmButton
                        className="widget-btn widget-btn-approve"
                        confirmLabel={<><AlertTriangle size={11} /> 再次点击确认</>}
                        confirmTitle="高风险操作：再次点击确认批准"
                        disabled={lock.busy || readOnly}
                        title={readOnly ? "只读模式下不能处理审批" : "高风险操作：再次点击确认批准"}
                        onConfirm={() => resolve(approval, "approved")}
                      >
                        <Check size={11} aria-hidden="true" /> 批准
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
                          <Loader2 size={11} className="spin" aria-hidden="true" />
                        ) : (
                          <Check size={11} aria-hidden="true" />
                        )}
                        批准
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
            <button
              type="button"
              className="widget-alert-viewall"
              onClick={() => void openConsole()}
              title="在控制台打开审批页查看全部待审批请求"
            >
              待审批共 {pending.length} 条 · 查看全部
            </button>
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
                  <span className="widget-pool-icon" aria-hidden="true">
                    <Wallet size={12} />
                  </span>
                  <span className="widget-pool-strip-main">
                    <span className="widget-pool-strip-title">
                      ZCode 账号池 · {poolCurrent?.label ?? "未选择"}
                    </span>
                    <span className="widget-pool-strip-meta">{poolSummary(poolCurrent)}</span>
                  </span>
                  <ChevronRight size={12} className="widget-pool-chevron" aria-hidden="true" />
                </button>
              )}
              <div className="widget-section-head">
                <span>Agent 进度</span>
                <span className="widget-section-hint">
                  {pending.length > 0 ? `${pending.length} 项待审批` : `${groups.length} 组`}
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
                    <span>暂无进行中的会话</span>
                    <p>已完成、已暂停或已结束的会话不会显示在悬浮小组件。</p>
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
            onClick={() => void openConsole()}
            title="打开控制台"
          >
            <LayoutDashboard size={13} aria-hidden="true" />
            打开控制台
          </button>
          {quitArmed ? (
            <span className="widget-foot-confirm">
              <button type="button" className="widget-foot-cancel" onClick={quitConfirm.reset}>
                取消
              </button>
              <button
                type="button"
                className="widget-foot-quit is-confirming"
                onClick={armQuit}
                title="再次点击确认退出 AgentDeck（会停止监控与审批接收）"
              >
                确认退出
              </button>
              <span className="widget-sr-only" role="status" aria-live="polite">
                再次点击确认退出 AgentDeck，会停止监控与审批接收
              </span>
            </span>
          ) : (
            <button
              type="button"
              className="widget-foot-quit"
              onClick={armQuit}
              title="退出 AgentDeck"
              aria-label="退出 AgentDeck"
            >
              <LogOut size={12} aria-hidden="true" /> 退出
            </button>
          )}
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
      onClick={onOpen}
      aria-label={`查看 ${agent.name} 详情`}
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
          {children.length > 0 ? `子 Agent ×${children.length}` : progress}
          {children.length > 0 && agent.todos.length > 0 ? ` · ${progress}` : ""}
          {quotaLine ? ` · ${quotaLine}` : ""}
        </span>
      </span>
      {pendingHere > 0 ? (
        <span className="widget-agent-pending">
          <ShieldAlert size={10} aria-hidden="true" /> {pendingHere}
        </span>
      ) : (
        <span className={cn("widget-status-dot", `tone-${status.tone}`)} aria-hidden="true" />
      )}
      <ChevronRight size={12} className="widget-agent-chevron" aria-hidden="true" />
    </button>
  );
}

function poolSummary(account: ZcodeAccountView | null): string {
  if (!account) return "查看账号额度与重置时间";
  const five = account.quota.fiveHourRemainingPct;
  const weekly = account.quota.weeklyRemainingPct;
  const fiveText = five == null ? "—" : `${Math.round(five)}%`;
  const weeklyText = weekly == null ? "—" : `${Math.round(weekly)}%`;
  return `5h 剩 ${fiveText} · 周剩 ${weeklyText}`;
}

function poolStatusLabel(status: string): string {
  return (
    {
      ready: "可用",
      pending: "等待数据",
      error: "查询失败",
      cooldown: "冷却中",
      exhausted: "额度用尽",
      expired: "已到期",
      disabled: "已停用",
      unconfigured: "缺少 Key"
    }[status] ?? status
  );
}

/** Show the expiry on the local calendar day (LOGIC-22), never the UTC date prefix. */
export function poolExpiry(value?: string | null): string {
  if (!value) return "到期未设置";
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return value;
  const days = Math.ceil((stamp - Date.now()) / 86_400_000);
  if (days < 0) return "订阅已到期";
  return `${localDateStamp(value) ?? value} 到期（${days} 天）`;
}

/** The compact variant used inside the account rows. */
export function poolExpiryShort(value?: string | null): string {
  if (!value) return "到期未设置";
  const stamp = Date.parse(value);
  if (Number.isNaN(stamp)) return value;
  if (stamp < Date.now()) return "订阅已到期";
  return `${localDateStamp(value) ?? value} 到期`;
}

function WidgetPool({ pool, onBack }: { pool: ZcodePoolSnapshot; onBack: () => void }) {
  return (
    <div className="widget-pool-view">
      <div className="widget-pool-view-head">
        <button
          type="button"
          className="widget-icon-button"
          onClick={onBack}
          title="返回"
          aria-label="返回 Agent 进度"
        >
          <ChevronLeft size={14} aria-hidden="true" />
        </button>
        <Wallet size={13} aria-hidden="true" />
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
                <span>
                  5h 剩 <strong>{five == null ? "—" : `${Math.round(five)}%`}</strong>
                </span>
                <span>
                  周剩 <strong>{weekly == null ? "—" : `${Math.round(weekly)}%`}</strong>
                </span>
                <em>{account.quota.planLevel ? account.quota.planLevel.toUpperCase() : account.host}</em>
              </div>
              <div className="widget-pool-account-foot">
                <span>{resetCountdown(account.quota.fiveHourResetsAt) || "重置时间未知"}</span>
                <span>{poolExpiryShort(account.subscriptionExpiresAt)}</span>
              </div>
              {account.quota.error && <span className="widget-pool-error">{account.quota.error}</span>}
            </article>
          );
        })}
        {pool.accounts.length === 0 && (
          <span className="widget-focus-empty">还没有配置 ZCode 账号</span>
        )}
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
        <button
          type="button"
          className="widget-icon-button"
          onClick={onBack}
          title="返回"
          aria-label="返回 Agent 进度"
        >
          <ChevronLeft size={14} aria-hidden="true" />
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
              {childPending && <ShieldAlert size={10} className="widget-child-alert" aria-hidden="true" />}
              <span
                className={cn("widget-status-dot small", `tone-${STATUS[child.status].tone}`)}
                aria-hidden="true"
              />
            </div>
          );
        })}
        {children.length === 0 && <span className="widget-focus-empty">没有子 Agent</span>}
      </div>
    </div>
  );
}
