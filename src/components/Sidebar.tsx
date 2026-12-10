import {
  Activity,
  BellRing,
  ChevronRight,
  LayoutDashboard,
  MessagesSquare,
  Plug,
  Settings2,
  ShieldCheck
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { DashboardSnapshot, ProviderId } from "../types";
import { PROVIDERS } from "../lib/providers";
import { cn } from "../lib/format";

export type ViewId = "overview" | "sessions" | "approvals" | "activity" | "integrations" | "settings";

interface NavItem {
  id: ViewId;
  label: string;
  icon: typeof LayoutDashboard;
}

/** Navigation stays six items in one mental order, split by everyday vs setup duty (§7.1). */
const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "监控",
    items: [
      { id: "overview", label: "指挥中心", icon: LayoutDashboard },
      { id: "sessions", label: "会话", icon: MessagesSquare },
      { id: "approvals", label: "审批", icon: ShieldCheck },
      { id: "activity", label: "活动", icon: Activity }
    ]
  },
  {
    label: "配置",
    items: [
      { id: "integrations", label: "接入", icon: Plug },
      { id: "settings", label: "设置", icon: Settings2 }
    ]
  }
];

/** The platform filter only narrows these two views (UX-02 方案 A). */
const FILTER_VIEWS: ReadonlySet<ViewId> = new Set<ViewId>(["overview", "sessions"]);

function capBadge(count: number): string {
  return count > 99 ? "99+" : String(count);
}

interface SidebarProps {
  view: ViewId;
  snapshot: DashboardSnapshot;
  activeProvider: ProviderId | null;
  onNavigate: (view: ViewId) => void;
  onProvider: (provider: ProviderId | null) => void;
}

export function Sidebar({ view, snapshot, activeProvider, onNavigate, onProvider }: SidebarProps) {
  const pending = snapshot.approvals.filter((approval) => approval.status === "pending").length;
  const providerCounts = new Map<ProviderId, number>();
  snapshot.agents.forEach((agent) => {
    providerCounts.set(agent.provider, (providerCounts.get(agent.provider) ?? 0) + 1);
  });
  const providers = Object.values(PROVIDERS).filter(
    (provider) => provider.id === "generic" || (providerCounts.get(provider.id) ?? 0) > 0
  );
  const workingAgents = snapshot.agents.filter((agent) => agent.status === "working").length;
  const approvalAgents = snapshot.agents.filter((agent) => agent.status === "approval").length;
  const liveAgents = workingAgents + approvalAgents;
  const filterApplies = FILTER_VIEWS.has(view);

  // Announce newly arrived approvals without repeating the whole count on every render.
  const [announcement, setAnnouncement] = useState("");
  const previousPending = useRef(pending);
  const lastAnnounceAt = useRef(0);
  useEffect(() => {
    const previous = previousPending.current;
    previousPending.current = pending;
    if (pending <= previous) return;
    const now = Date.now();
    if (now - lastAnnounceAt.current < 12_000) return;
    lastAnnounceAt.current = now;
    setAnnouncement(`有 ${pending} 项待审批`);
  }, [pending]);

  return (
    <aside className="sidebar">
      {NAV_GROUPS.map((group, groupIndex) => (
        <div className="sidebar-section" key={group.label}>
          <span className="sidebar-label" id={`nav-group-${groupIndex}`}>
            {group.label}
          </span>
          <nav className="nav-list" aria-labelledby={`nav-group-${groupIndex}`}>
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = view === item.id;
              const badge = item.id === "approvals" ? pending : 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={cn("nav-item", active && "is-active")}
                  aria-current={active ? "page" : undefined}
                  onClick={() => onNavigate(item.id)}
                >
                  <Icon size={17} strokeWidth={1.8} aria-hidden="true" />
                  <span className="nav-text">{item.label}</span>
                  {badge > 0 && (
                    <span
                      className="nav-badge"
                      title={`${pending} 项待审批`}
                      aria-label={`${pending} 项待审批`}
                    >
                      {capBadge(badge)}
                    </span>
                  )}
                  {active && <ChevronRight size={14} className="nav-chevron" aria-hidden="true" />}
                </button>
              );
            })}
          </nav>
        </div>
      ))}

      <span className="sr-only" role="status" aria-live="polite">
        {announcement}
      </span>

      <div className="sidebar-section">
        <div className="sidebar-label-row">
          <span className="sidebar-label" title="平台筛选作用于「指挥中心」与「会话」">
            平台
          </span>
          <button
            type="button"
            className={cn("sidebar-filter-clear", !activeProvider && "is-active")}
            onClick={() => onProvider(null)}
            aria-pressed={!activeProvider}
            title="清除平台筛选"
          >
            全部平台
          </button>
        </div>
        <div className="provider-list">
          {providers.map((provider) => {
            const count = providerCounts.get(provider.id) ?? 0;
            const isActive = activeProvider === provider.id;
            return (
              <button
                key={provider.id}
                type="button"
                className={cn("provider-filter", isActive && "is-active")}
                onClick={() => onProvider(isActive ? null : provider.id)}
                aria-pressed={isActive}
                title={provider.name}
                style={{ "--provider-color": provider.color } as React.CSSProperties}
              >
                <span className="provider-dot" aria-hidden="true" />
                <span className="provider-filter-name">{provider.short}</span>
                <span className="provider-filter-count">{count}</span>
              </button>
            );
          })}
        </div>
        {activeProvider && !filterApplies && (
          <p className="provider-scope-hint">平台筛选未在此页生效</p>
        )}
      </div>

      <div className="sidebar-spacer" />

      <div className="server-card">
        <div className="server-card-head">
          <span
            className={cn("server-dot", snapshot.server.running && "is-live")}
            aria-hidden="true"
          />
          <span className="server-label" role="status">
            {snapshot.server.running ? "网关运行中" : "网关未启动"}
          </span>
          <BellRing size={13} className="server-bell" aria-hidden="true" />
        </div>
        <div className="server-meta">
          <code>
            {snapshot.server.host}:{snapshot.server.port}
          </code>
          <span>v{snapshot.server.version}</span>
        </div>
        <div className="server-agents" title={`执行中 ${workingAgents} · 待审批 ${approvalAgents}`}>
          <Activity size={12} aria-hidden="true" />
          <span>{liveAgents} 个会话活跃</span>
        </div>
      </div>
    </aside>
  );
}
