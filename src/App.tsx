import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent, Approval, DashboardSnapshot, DeckSettings, Integration, ProviderId } from "./types";
import { deck } from "./lib/deckClient";
import { primaryWorkspaceAgent } from "./lib/agents";
import { ensureModelCatalogFresh } from "./lib/modelCatalog";
import { AgentDeckLogo } from "./components/AgentDeckLogo";
import { TopBar } from "./components/TopBar";
import { Sidebar, type ViewId } from "./components/Sidebar";
import { AgentDetail } from "./components/AgentDetail";
import { CommandPalette } from "./components/CommandPalette";
import { Toasts, type ToastItem } from "./components/Toasts";
import { Overview } from "./views/Overview";
import { Sessions } from "./views/Sessions";
import { Approvals } from "./views/Approvals";
import { Activity } from "./views/Activity";
import { Integrations } from "./views/Integrations";
import { Settings } from "./views/Settings";

export default function App() {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<ViewId>("overview");
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [focusApprovalId, setFocusApprovalId] = useState<string | null>(null);
  const [settingsAnchor, setSettingsAnchor] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  useEffect(() => {
    // The model catalog updates independently of app releases. Check at most
    // once per day; failure silently falls back to the bundled/local catalog.
    void ensureModelCatalogFresh();
    const timer = window.setInterval(() => void ensureModelCatalogFresh(), 6 * 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, []);

  const toast = useCallback((message: string, tone: ToastItem["tone"] = "info") => {
    const id = Date.now() + Math.random();
    setToasts((current) => [...current, { id, message, tone }].slice(-4));
    window.setTimeout(() => {
      setToasts((current) => current.filter((item) => item.id !== id));
    }, 3_800);
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;
    (async () => {
      try {
        const initial = await deck.getSnapshot();
        if (cancelled) return;
        setSnapshot(initial);
        unsubscribe = await deck.subscribe((next) => {
          if (!cancelled) setSnapshot(next);
        });
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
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
        toast(`发现 AgentDeck 新版本 ${info.latestVersion}，可在设置中检查更新`, "warn");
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

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await deck.refresh();
      setSnapshot(next);
      toast("数据已刷新", "success");
    } catch (cause) {
      toast(`刷新失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      window.setTimeout(() => setRefreshing(false), 500);
    }
  }, [toast]);

  const openAgent = useCallback((agent: Agent) => {
    setSelectedAgentId(agent.id);
  }, []);

  const openAgentById = useCallback(
    (agentId: string) => {
      const agent = snapshot?.agents.find((item) => item.id === agentId);
      if (agent) setSelectedAgentId(agent.id);
    },
    [snapshot]
  );

  const navigate = useCallback((next: ViewId) => {
    setView(next);
    if (next === "approvals") setFocusApprovalId(null);
  }, []);

  const openApproval = useCallback((approval: Approval) => {
    setFocusApprovalId(approval.id);
    setView("approvals");
  }, []);

  const openSettingsSection = useCallback((sectionId: string) => {
    setSettingsAnchor(sectionId);
    setView("settings");
  }, []);

  const control = useCallback(
    async (agent: Agent, action: "stop" | "pause" | "resume" | "open_folder" | "focus") => {
      try {
        const result =
          action === "open_folder"
            ? await deck.openPath(agent.projectPath)
            : await deck.control({ agentId: agent.id, action });
        toast(result.message, result.ok ? "success" : "error");
      } catch (cause) {
        toast(`操作失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
      }
    },
    [toast]
  );

  const resolveApproval = useCallback(
    async (approval: Approval, decision: "approved" | "denied") => {
      try {
        const result = await deck.resolveApproval({ approvalId: approval.id, decision });
        toast(result.message, result.ok ? (decision === "approved" ? "success" : "warn") : "error");
        const next = await deck.refresh();
        setSnapshot(next);
        return result.ok;
      } catch (cause) {
        toast(`审批失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
        return false;
      }
    },
    [toast]
  );

  const saveSettings = useCallback(
    async (settings: DeckSettings) => {
      try {
        const result = await deck.saveSettings(settings);
        if (!result.ok) throw new Error(result.message);
        toast(result.message, "success");
        const next = await deck.refresh();
        setSnapshot(next);
      } catch (cause) {
        // The settings page owns the error toast and keeps the form open.
        throw cause instanceof Error ? cause : new Error(String(cause));
      }
    },
    [toast]
  );

  const installIntegration = useCallback(
    async (integration: Integration) => {
      try {
        const result = await deck.installIntegration(integration);
        toast(result.message, result.ok ? "success" : "error");
        const next = await deck.refresh();
        setSnapshot(next);
      } catch (cause) {
        toast(`接入失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
      }
    },
    [toast]
  );

  const uninstallIntegration = useCallback(
    async (integration: Integration) => {
      try {
        const result = await deck.uninstallIntegration(integration);
        toast(result.message, result.ok ? "success" : "error");
        const next = await deck.refresh();
        setSnapshot(next);
      } catch (cause) {
        toast(`移除失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
      }
    },
    [toast]
  );

  const openPath = useCallback(
    async (path: string) => {
      try {
        const result = await deck.openPath(path);
        toast(result.message, result.ok ? "success" : "error");
      } catch (cause) {
        toast(`打开目录失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
      }
    },
    [toast]
  );

  const clearEvents = useCallback(async () => {
    try {
      const result = await deck.clearEvents();
      toast(result.message, result.ok ? "success" : "error");
      const next = await deck.refresh();
      setSnapshot(next);
    } catch (cause) {
      toast(`清空失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    }
  }, [toast]);

  const selectedAgent = useMemo(
    () => snapshot?.agents.find((agent) => agent.id === selectedAgentId) ?? null,
    [snapshot?.agents, selectedAgentId]
  );

  if (error) {
    return (
      <div className="fatal-screen">
        <div className="fatal-card">
          <span className="fatal-mark">!</span>
          <h1>无法连接本地 Agent 网关</h1>
          <p>{error}</p>
          <div className="fatal-actions">
            <button type="button" className="button button-primary" onClick={() => window.location.reload()}>
              重试连接
            </button>
          </div>
          <span className="fatal-hint">请确认 AgentDeck 桌面应用正在运行。</span>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="loading-screen">
        <div className="loading-brand">
          <span className="loading-mark">
            <AgentDeckLogo size={26} />
          </span>
          <span className="loading-name">AgentDeck</span>
        </div>
        <span className="loading-text">正在连接本地 Agent 网关…</span>
        <div className="loading-bar">
          <span />
        </div>
      </div>
    );
  }

  const pendingCount = snapshot.approvals.filter((approval) => approval.status === "pending").length;
  const workspaceAgent =
    selectedAgent?.projectPath?.trim() ? selectedAgent : primaryWorkspaceAgent(snapshot.agents);

  return (
    <div className="app-shell">
      <div className="ambient ambient-one" />
      <div className="ambient ambient-two" />
      <TopBar
        snapshot={snapshot}
        refreshing={refreshing}
        pendingCount={pendingCount}
        workspaceAgent={workspaceAgent}
        onRefresh={refresh}
        onOpenSearch={() => setSearchOpen(true)}
        onOpenNotifications={() => setView("approvals")}
        onOpenSettings={() => openSettingsSection("setting-demo-mode")}
      />
      <div className="app-body">
        <Sidebar
          view={view}
          snapshot={snapshot}
          activeProvider={activeProvider}
          onNavigate={navigate}
          onProvider={(provider) => {
            setActiveProvider(provider);
            // The sessions list follows the same filter; only leave views that cannot show it.
            if (view !== "sessions") setView("overview");
          }}
        />
        <main className="main-scroll">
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
              onCopy={(message) => toast(message, "success")}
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
              onToast={toast}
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

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
