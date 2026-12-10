import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Approval, DashboardSnapshot, DeckSettings, Integration, ProviderId } from "./types";
import { copyToClipboard, deck, type ConnectionStatus } from "./lib/deckClient";
import { primaryWorkspaceAgent } from "./lib/agents";
import { ensureModelCatalogFresh } from "./lib/modelCatalog";
import { AgentDeckLogo } from "./components/AgentDeckLogo";
import { TopBar } from "./components/TopBar";
import { Sidebar, type ViewId } from "./components/Sidebar";
import { AgentDetail } from "./components/AgentDetail";
import { CommandPalette } from "./components/CommandPalette";
import { Toasts, type ToastItem } from "./components/Toasts";
import { UnsavedChangesDialog } from "./components/UnsavedChangesDialog";
import { Overview } from "./views/Overview";
import { Sessions } from "./views/Sessions";
import { Approvals } from "./views/Approvals";
import { Activity } from "./views/Activity";
import { Integrations } from "./views/Integrations";
import { Settings, type SettingsGuard } from "./views/Settings";

interface FatalError {
  /** One sentence of plain Chinese for the error screen. */
  reason: string;
  /** Raw exception text, folded into the diagnostics section. */
  detail: string;
}

const VIEW_TITLES: Record<ViewId, string> = {
  overview: "指挥中心",
  sessions: "会话",
  approvals: "审批",
  activity: "活动",
  integrations: "接入",
  settings: "设置"
};

/** Initial connection: 1s/2s/4s/8s/15s after the first failure — six tries in total. */
const CONNECT_DELAYS = [1_000, 2_000, 4_000, 8_000, 15_000];
const MAX_CONNECT_ATTEMPTS = CONNECT_DELAYS.length + 1;
const STALE_AFTER_MS = 20_000;
const STALE_CHECK_MS = 5_000;
const STALE_PROBE_MS = 15_000;

function rawErrorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause ?? "");
}

/** Turn gateway/IPC exceptions into a Chinese sentence instead of "Failed to fetch". */
function humanizeError(cause: unknown): string {
  const raw = rawErrorText(cause);
  if (/failed to fetch|networkerror|network request failed|fetch failed|load failed|net::err/i.test(raw)) {
    return "本地网关没有响应";
  }
  if (/timeout|timed out|超时/i.test(raw)) return "本地网关响应超时";
  if (/[一-鿿]/.test(raw)) return raw;
  return "本地网关暂时不可用";
}

function logFailure(label: string, cause: unknown): void {
  // The raw (often English) exception belongs in the console, not in a toast.
  console.warn(`[AgentDeck] ${label}`, cause);
}

export default function App() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [fatal, setFatal] = useState<FatalError | null>(null);
  const [fatalCopied, setFatalCopied] = useState(false);
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const [stale, setStale] = useState(false);
  const [connectEpoch, setConnectEpoch] = useState(0);
  const [view, setView] = useState<ViewId>("overview");
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [focusApprovalId, setFocusApprovalId] = useState<string | null>(null);
  const [settingsAnchor, setSettingsAnchor] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [settingsGuard, setSettingsGuard] = useState<SettingsGuard | null>(null);
  const [pendingNavigation, setPendingNavigation] = useState<ViewId | null>(null);
  const [guardSaving, setGuardSaving] = useState(false);

  const snapshotRef = useRef<DashboardSnapshot | null>(null);
  const lastAcceptedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastReceivedAtRef = useRef(0);
  const staleRef = useRef(false);
  const lastProbeAtRef = useRef(0);
  const toastSeq = useRef(0);
  const mainRef = useRef<HTMLElement>(null);
  const lastInputRef = useRef<"pointer" | "keyboard">("keyboard");
  const demo = snapshot?.demo ?? false;

  // ---------------------------------------------------------------- toasts
  const toast = useCallback((message: string, tone: ToastItem["tone"] = "info") => {
    toastSeq.current += 1;
    const id = Date.now() + toastSeq.current / 1000;
    setToasts((current) => [...current, { id, message, tone }].slice(-4));
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  /** Demo actions must say so; other copy already carries the demo suffix. */
  const actionToast = useCallback(
    (message: string, tone: ToastItem["tone"] = "info") => {
      const text = demo && !message.includes("演示") ? `${message}（演示）` : message;
      toast(text, tone);
    },
    [demo, toast]
  );

  // ---------------------------------------------------- snapshot acceptance
  const applySnapshot = useCallback((next: DashboardSnapshot | null | undefined) => {
    if (!next) return;
    const previous = snapshotRef.current;
    // A mode switch changes the data source; timestamps from the old source
    // must not block the first snapshot of the new one.
    if (previous && previous.demo !== next.demo) {
      lastAcceptedAtRef.current = Number.NEGATIVE_INFINITY;
    }
    const stamp = Date.parse(next.updatedAt);
    if (Number.isFinite(stamp) && stamp < lastAcceptedAtRef.current) return;
    if (Number.isFinite(stamp)) lastAcceptedAtRef.current = stamp;
    lastReceivedAtRef.current = Date.now();
    staleRef.current = false;
    setStale(false);
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  // ------------------------------------------------------ initial connect
  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    let timer: number | null = null;
    let attempt = 1;

    const schedule = () => {
      if (cancelled || timer != null) return;
      const delay = CONNECT_DELAYS[Math.min(attempt - 1, CONNECT_DELAYS.length - 1)];
      const shownAttempt = Math.min(attempt, MAX_CONNECT_ATTEMPTS);
      setRetryAttempt(shownAttempt);
      setRetrying(true);
      attempt += 1;
      timer = window.setTimeout(() => {
        timer = null;
        void connect();
      }, delay);
    };

    const connect = async (): Promise<void> => {
      if (cancelled) return;
      try {
        if (!snapshotRef.current) {
          const initial = await deck.getSnapshot();
          if (cancelled) return;
          applySnapshot(initial);
          setFatal(null);
        }
        if (!unsubscribe) {
          unsubscribe = await deck.subscribe(
            (next) => {
              if (cancelled) return;
              applySnapshot(next);
              setConnection("live");
            },
            {
              onStatus: (status) => {
                if (!cancelled) setConnection(status);
              }
            }
          );
        }
        if (cancelled) {
          unsubscribe?.();
          return;
        }
        attempt = 1;
        setRetryAttempt(0);
        setRetrying(false);
        setConnection("live");
      } catch (cause) {
        if (cancelled) return;
        unsubscribe = null;
        logFailure("连接本地网关失败", cause);
        if (!snapshotRef.current && attempt >= MAX_CONNECT_ATTEMPTS) {
          setFatal({ reason: humanizeError(cause), detail: rawErrorText(cause) });
          setRetrying(false);
          setConnection("degraded");
          return;
        }
        setConnection(snapshotRef.current ? "degraded" : "connecting");
        schedule();
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [applySnapshot, connectEpoch]);

  // A silent stream must degrade instead of pretending to be live (时效诚实).
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (lastReceivedAtRef.current === 0) return;
      const isStale = Date.now() - lastReceivedAtRef.current > STALE_AFTER_MS;
      if (isStale !== staleRef.current) {
        staleRef.current = isStale;
        setStale(isStale);
        if (isStale) {
          setConnection((current) => (current === "live" ? "degraded" : current));
          // Re-open the transport once per stale transition; the retry loop takes over.
          setConnectEpoch((value) => value + 1);
        }
      }
      // While the stream stays silent, probe the gateway so a hung push channel
      // can still recover without waiting for a manual refresh.
      if (isStale && Date.now() - lastProbeAtRef.current > STALE_PROBE_MS) {
        lastProbeAtRef.current = Date.now();
        void deck
          .refresh()
          .then((next) => applySnapshot(next))
          .catch(() => undefined);
      }
    }, STALE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [applySnapshot]);

  // ------------------------------------------------------- catalog/update
  useEffect(() => {
    // The model catalog updates independently of app releases. Check at most
    // once per day; failure silently falls back to the bundled/local catalog.
    void ensureModelCatalogFresh();
    const timer = window.setInterval(() => void ensureModelCatalogFresh(), 6 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const notified = { version: "" };
    const check = async () => {
      try {
        const info = await deck.checkUpdate();
        if (cancelled || !info?.updateAvailable) return;
        if (notified.version === info.latestVersion) return;
        notified.version = info.latestVersion;
        toast(`发现新版本 ${info.latestVersion}，可在「设置 › 关于」中更新`, "warn");
      } catch {
        /* update checks are best-effort */
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 6 * 60 * 60 * 1000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [toast]);

  // ------------------------------------------------------------- keyboard
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((current) => !current);
      }
      if (event.key === "Escape") {
        setSearchOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const onPointerDown = () => {
      lastInputRef.current = "pointer";
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Tab" ||
        event.key === "Enter" ||
        event.key === " " ||
        event.key.startsWith("Arrow")
      ) {
        lastInputRef.current = "keyboard";
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, []);

  // ---------------------------------------------- title / focus / scroll
  useEffect(() => {
    document.title = `${VIEW_TITLES[view]} / AgentDeck`;
  }, [view]);

  useEffect(() => {
    const main = mainRef.current;
    if (!main) return;
    main.scrollTop = 0;
    if (lastInputRef.current === "pointer") return;
    const heading = main.querySelector<HTMLElement>("h1");
    if (heading) {
      if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
      heading.focus();
    } else {
      main.focus();
    }
  }, [view]);

  // -------------------------------------------------------- mutations
  const refreshQuietly = useCallback(async () => {
    try {
      const next = await deck.refresh();
      applySnapshot(next);
    } catch (cause) {
      logFailure("刷新数据失败", cause);
      toast(`刷新失败：${humanizeError(cause)}`, "warn");
    }
  }, [applySnapshot, toast]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await deck.refresh();
      applySnapshot(next);
      setConnection("live");
      toast("数据已刷新", "success");
    } catch (cause) {
      logFailure("手动刷新失败", cause);
      toast(`刷新失败：${humanizeError(cause)}`, "error");
    } finally {
      window.setTimeout(() => setRefreshing(false), 500);
    }
  }, [applySnapshot, toast]);

  const openAgent = useCallback((agent: Agent) => {
    setSelectedAgentId(agent.id);
  }, []);

  const openAgentById = useCallback(
    (agentId: string) => {
      const agent = snapshotRef.current?.agents.find((item) => item.id === agentId);
      if (agent) setSelectedAgentId(agent.id);
    },
    []
  );

  const commitNavigate = useCallback((next: ViewId) => {
    setView(next);
    if (next === "approvals") setFocusApprovalId(null);
  }, []);

  /** Every navigation entry point (sidebar, command palette, top bar) lands here. */
  const navigate = useCallback(
    (next: ViewId) => {
      if (next === view) return;
      if (view === "settings" && settingsGuard?.dirty) {
        setPendingNavigation(next);
        return;
      }
      commitNavigate(next);
    },
    [view, settingsGuard, commitNavigate]
  );

  const stayOnSettings = useCallback(() => {
    setPendingNavigation(null);
  }, []);

  const discardChangesAndNavigate = useCallback(() => {
    const next = pendingNavigation;
    setPendingNavigation(null);
    setSettingsGuard(null);
    if (next) commitNavigate(next);
  }, [pendingNavigation, commitNavigate]);

  const saveChangesAndNavigate = useCallback(async () => {
    const next = pendingNavigation;
    const guard = settingsGuard;
    if (!next || !guard) {
      setPendingNavigation(null);
      return;
    }
    setGuardSaving(true);
    try {
      const saved = await guard.save();
      if (!saved) return; // Settings owns the failure message and keeps the page.
      setSettingsGuard(null);
      setPendingNavigation(null);
      commitNavigate(next);
    } catch (cause) {
      logFailure("保存设置失败", cause);
      toast(`保存失败：${humanizeError(cause)}`, "error");
    } finally {
      setGuardSaving(false);
    }
  }, [pendingNavigation, settingsGuard, commitNavigate, toast]);

  const openApproval = useCallback(
    (approval: Approval) => {
      navigate("approvals");
      setFocusApprovalId(approval.id);
    },
    [navigate]
  );

  const openSettingsSection = useCallback(
    (sectionId: string) => {
      setSettingsAnchor(sectionId);
      navigate("settings");
    },
    [navigate]
  );

  const control = useCallback(
    async (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => {
      try {
        const result =
          action === "open_folder"
            ? await deck.openPath(agent.projectPath)
            : await deck.control({ agentId: agent.id, action });
        actionToast(result.message, result.ok ? "success" : "error");
        if (result.ok) await refreshQuietly();
      } catch (cause) {
        logFailure("Agent 控制失败", cause);
        toast(`操作失败：${humanizeError(cause)}`, "error");
      }
    },
    [actionToast, refreshQuietly, toast]
  );

  const resolveApproval = useCallback(
    async (approval: Approval, decision: "approved" | "denied") => {
      try {
        const result = await deck.resolveApproval({ approvalId: approval.id, decision });
        actionToast(result.message, result.ok ? (decision === "approved" ? "success" : "warn") : "error");
        if (result.ok) await refreshQuietly();
        return result.ok;
      } catch (cause) {
        logFailure("审批操作失败", cause);
        toast(`审批失败：${humanizeError(cause)}`, "error");
        return false;
      }
    },
    [actionToast, refreshQuietly, toast]
  );

  const saveSettings = useCallback(
    async (settings: DeckSettings) => {
      let result;
      try {
        result = await deck.saveSettings(settings);
      } catch (cause) {
        logFailure("保存设置失败", cause);
        // The settings page owns the error toast and keeps the form open.
        throw cause instanceof Error ? cause : new Error(String(cause));
      }
      if (!result.ok) throw new Error(humanizeError(new Error(result.message)));
      actionToast(result.message, "success");
      // A refresh failure after a successful save is not a save failure (LOGIC-17).
      await refreshQuietly();
    },
    [actionToast, refreshQuietly]
  );

  const installIntegration = useCallback(
    async (integration: Integration) => {
      try {
        const result = await deck.installIntegration(integration);
        actionToast(result.message, result.ok ? "success" : "error");
        if (result.ok) await refreshQuietly();
      } catch (cause) {
        logFailure("安装接入失败", cause);
        toast(`接入失败：${humanizeError(cause)}`, "error");
      }
    },
    [actionToast, refreshQuietly, toast]
  );

  const uninstallIntegration = useCallback(
    async (integration: Integration) => {
      try {
        const result = await deck.uninstallIntegration(integration);
        actionToast(result.message, result.ok ? "success" : "error");
        if (result.ok) await refreshQuietly();
      } catch (cause) {
        logFailure("移除接入失败", cause);
        toast(`移除失败：${humanizeError(cause)}`, "error");
      }
    },
    [actionToast, refreshQuietly, toast]
  );

  const openPath = useCallback(
    async (path: string) => {
      try {
        const result = await deck.openPath(path);
        actionToast(result.message, result.ok ? "success" : "error");
      } catch (cause) {
        logFailure("打开目录失败", cause);
        toast(`打开目录失败：${humanizeError(cause)}`, "error");
      }
    },
    [actionToast, toast]
  );

  const clearEvents = useCallback(async () => {
    try {
      const result = await deck.clearEvents();
      actionToast(result.message, result.ok ? "success" : "error");
      if (result.ok) await refreshQuietly();
    } catch (cause) {
      logFailure("清空活动失败", cause);
      toast(`清空失败：${humanizeError(cause)}`, "error");
    }
  }, [actionToast, refreshQuietly, toast]);

  const handleProviderFilter = useCallback(
    (provider: ProviderId | null) => {
      if (view !== "overview" && view !== "sessions") {
        toast("平台筛选只作用于「指挥中心」与「会话」", "info");
        return;
      }
      setActiveProvider(provider);
    },
    [view, toast]
  );

  const reconnect = useCallback(() => {
    setFatal(null);
    setFatalCopied(false);
    setConnection("connecting");
    setRetryAttempt(0);
    setRetrying(false);
    setConnectEpoch((value) => value + 1);
  }, []);

  const copyDiagnostics = useCallback(async () => {
    const current = snapshotRef.current;
    const lines = [
      `时间：${new Date().toISOString()}`,
      `环境：${typeof window !== "undefined" && "__TAURI_INTERNALS__" in window ? "桌面版" : "浏览器预览"}`,
      `版本：${current?.server.version ?? "未知"}`,
      `地址：${typeof window !== "undefined" ? window.location.href : ""}`,
      `网关：${current ? `${current.server.host}:${current.server.port}` : "未连接"}`,
      `原因：${fatal?.reason ?? "未知"}`,
      `原始错误：${fatal?.detail ?? ""}`,
      `UA：${typeof navigator !== "undefined" ? navigator.userAgent : ""}`
    ];
    try {
      await copyToClipboard(lines.join("\n"));
      setFatalCopied(true);
      window.setTimeout(() => setFatalCopied(false), 2_000);
    } catch (cause) {
      logFailure("复制诊断信息失败", cause);
    }
  }, [fatal]);

  const selectedAgent = useMemo(
    () => snapshot?.agents.find((agent) => agent.id === selectedAgentId) ?? null,
    [snapshot?.agents, selectedAgentId]
  );

  const workspaceAgent = useMemo(
    () => primaryWorkspaceAgent(snapshot?.agents ?? []),
    [snapshot?.agents]
  );

  // ------------------------------------------------------------ rendering
  if (fatal) {
    return (
      <div className="fatal-screen">
        <div className="fatal-card">
          <span className="fatal-mark">!</span>
          <h1>无法连接本地 Agent</h1>
          <p>{fatal.reason}</p>
          <ul className="fatal-checklist">
            <li>确认 AgentDeck 桌面应用正在运行。</li>
            <li>确认网关端口没有被其他程序占用或被修改。</li>
            <li>浏览器预览无法访问本地网关，请使用桌面版。</li>
          </ul>
          <div className="fatal-actions">
            <button type="button" className="button button-primary" onClick={reconnect}>
              重试连接
            </button>
            <button type="button" className="button" onClick={() => void copyDiagnostics()}>
              {fatalCopied ? "已复制" : "复制诊断信息"}
            </button>
          </div>
          <details className="fatal-details">
            <summary>查看技术信息</summary>
            <pre>{fatal.detail || fatal.reason}</pre>
          </details>
          <span className="fatal-hint">已自动重试 {MAX_CONNECT_ATTEMPTS} 次仍未成功，可先重试或查看桌面版状态。</span>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="loading-screen" role="status" aria-live="polite" aria-busy="true">
        <div className="loading-brand">
          <span className="loading-mark" aria-hidden="true">
            <AgentDeckLogo size={26} title="" />
          </span>
          <span className="loading-name">AgentDeck</span>
        </div>
        <span className="loading-text">
          {retrying
            ? `正在连接本地 Agent 网关…（第 ${retryAttempt} 次尝试）`
            : "正在连接本地 Agent 网关…"}
        </span>
        {retrying && (
          <span className="loading-hint">连接失败，正在自动重试。请确认 AgentDeck 桌面应用正在运行。</span>
        )}
        <div className="loading-bar" aria-hidden="true">
          <span />
        </div>
        {retrying && (
          <button type="button" className="button" onClick={reconnect}>
            立即重试
          </button>
        )}
      </div>
    );
  }

  const pendingCount = snapshot.approvals.filter((approval) => approval.status === "pending").length;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <div className="ambient ambient-one" aria-hidden="true" />
      <div className="ambient ambient-two" aria-hidden="true" />
      <TopBar
        snapshot={snapshot}
        refreshing={refreshing}
        pendingCount={pendingCount}
        workspaceAgent={workspaceAgent}
        connection={connection}
        stale={!demo && stale}
        staleSince={snapshot.updatedAt}
        onRefresh={() => void refresh()}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenNotifications={() => navigate("approvals")}
        onOpenSettings={() => openSettingsSection("setting-demo-mode")}
      />
      <div className="app-body">
        <Sidebar
          view={view}
          snapshot={snapshot}
          activeProvider={activeProvider}
          onNavigate={navigate}
          onProvider={handleProviderFilter}
        />
        <main className="main-scroll" id="main-content" tabIndex={-1} ref={mainRef}>
          {view === "overview" && (
            <Overview
              snapshot={snapshot}
              activeProvider={activeProvider}
              onClearProvider={() => setActiveProvider(null)}
              onOpenAgent={openAgent}
              onControl={control}
              onNavigate={navigate}
              onOpenApproval={openApproval}
              onOpenDemoSetting={() => openSettingsSection("setting-demo-mode")}
            />
          )}
          {view === "sessions" && (
            <Sessions
              snapshot={snapshot}
              activeProvider={activeProvider}
              onProviderChange={setActiveProvider}
              onOpenAgent={openAgent}
              onControl={control}
              {...{ onOpenIntegrations: () => navigate("integrations") }}
            />
          )}
          {view === "approvals" && (
            <Approvals
              snapshot={snapshot}
              onResolve={resolveApproval}
              onOpenAgent={openAgentById}
              focusId={focusApprovalId}
              onFocusConsumed={() => setFocusApprovalId(null)}
              shortcutsBlocked={searchOpen || selectedAgent != null}
            />
          )}
          {view === "activity" && (
            <Activity snapshot={snapshot} onOpenAgent={openAgent} onClear={clearEvents} />
          )}
          {view === "integrations" && (
            <Integrations
              snapshot={snapshot}
              onInstall={installIntegration}
              onUninstall={uninstallIntegration}
              onCopy={(message) => actionToast(message, "success")}
              onOpenPath={openPath}
              onOpenSettingsSection={openSettingsSection}
            />
          )}
          {view === "settings" && (
            <Settings
              snapshot={snapshot}
              anchor={settingsAnchor}
              onAnchorConsumed={() => setSettingsAnchor(null)}
              onRefresh={refresh}
              onSave={saveSettings}
              onOpenPath={openPath}
              onClearEvents={() => void clearEvents()}
              onToast={(message) => actionToast(message)}
              onGuardChange={setSettingsGuard}
            />
          )}
        </main>
      </div>

      {selectedAgent && (
        <AgentDetail
          agent={selectedAgent}
          agents={snapshot.agents}
          approvals={snapshot.approvals}
          events={snapshot.events}
          readOnly={snapshot.settings.readOnly}
          onClose={() => setSelectedAgentId(null)}
          onOpenAgent={openAgent}
          onControl={control}
          onResolve={resolveApproval}
          onCopy={(message) => toast(message, "success")}
        />
      )}

      <CommandPalette
        open={searchOpen}
        snapshot={snapshot}
        onClose={() => setSearchOpen(false)}
        onAgent={openAgent}
        onNavigate={navigate}
        onRefresh={() => void refresh()}
      />

      <UnsavedChangesDialog
        open={pendingNavigation != null}
        saving={guardSaving}
        onStay={stayOnSettings}
        onDiscard={discardChangesAndNavigate}
        onSaveAndLeave={() => void saveChangesAndNavigate()}
      />

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
