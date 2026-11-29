import {
  Activity,
  BellRing,
  ChevronRight,
  LayoutDashboard,
  MessagesSquare,
  Plug,
  Radio,
  Settings2,
  ShieldCheck,
  Sparkles
} from "lucide-react";
import type { DashboardSnapshot, ProviderId } from "../types";
import { PROVIDERS } from "../lib/providers";
import { cn } from "../lib/format";

export type ViewId = "overview" | "sessions" | "approvals" | "activity" | "integrations" | "settings";

const NAV: Array<{ id: ViewId; label: string; icon: typeof LayoutDashboard; hint?: string }> = [
  { id: "overview", label: "指挥中心", icon: LayoutDashboard, hint: "概览" },
  { id: "sessions", label: "会话", icon: MessagesSquare },
  { id: "approvals", label: "审批", icon: ShieldCheck },
  { id: "activity", label: "活动", icon: Radio },
  { id: "integrations", label: "接入", icon: Plug },
  { id: "settings", label: "设置", icon: Settings2 }
];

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
  const liveAgents = snapshot.agents.filter((agent) => agent.status === "working" || agent.status === "approval").length;

  return (
    <aside className="sidebar">
      <div className="sidebar-section">
        <span className="sidebar-label">工作台</span>
        <nav className="nav-list">
          {NAV.map((item) => {
            const Icon = item.icon;
            const active = view === item.id;
            const badge = item.id === "approvals" ? pending : 0;
            return (
              <button
                key={item.id}
                type="button"
                className={cn("nav-item", active && "is-active")}
                onClick={() => onNavigate(item.id)}
              >
                <Icon size={17} strokeWidth={1.8} />
                <span className="nav-text">{item.label}</span>
                {badge > 0 && <span className="nav-badge">{badge}</span>}
                {item.hint && !active && <span className="nav-hint">{item.hint}</span>}
                {active && <ChevronRight size={14} className="nav-chevron" />}
              </button>
            );
          })}
        </nav>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-label-row">
          <span className="sidebar-label">Agent 来源</span>
          <button
            type="button"
            className={cn("sidebar-filter-clear", !activeProvider && "is-active")}
            onClick={() => onProvider(null)}
          >
            全部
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
                style={{ "--provider-color": provider.color } as React.CSSProperties}
              >
                <span className="provider-dot" />
                <span className="provider-filter-name">{provider.short}</span>
                <span className="provider-filter-count">{count}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="sidebar-spacer" />

      <div className="sidebar-tip">
        <div className="sidebar-tip-icon">
          <Sparkles size={15} />
        </div>
        <div>
          <strong>多 Agent，一个视野</strong>
          <p>跨平台本地优先，数据不出机器。</p>
        </div>
      </div>

      <div className="server-card">
        <div className="server-card-head">
          <span className={cn("server-dot", snapshot.server.running && "is-live")} />
          <span className="server-label">{snapshot.server.running ? "本地服务运行中" : "本地服务未启动"}</span>
          <BellRing size={13} className="server-bell" />
        </div>
        <div className="server-meta">
          <code>
            {snapshot.server.host}:{snapshot.server.port}
          </code>
          <span>v{snapshot.server.version}</span>
        </div>
        <div className="server-agents">
          <Activity size={12} />
          <span>{liveAgents} 个 Agent 活跃</span>
        </div>
      </div>
    </aside>
  );
}
