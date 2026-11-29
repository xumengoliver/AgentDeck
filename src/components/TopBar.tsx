import { Bell, Command, RefreshCw, Search, Wifi } from "lucide-react";
import { useEffect, useState } from "react";
import type { DashboardSnapshot } from "../types";
import { cn } from "../lib/format";

interface TopBarProps {
  snapshot: DashboardSnapshot;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenSearch: () => void;
  onOpenNotifications: () => void;
  pendingCount: number;
}

export function TopBar({
  snapshot,
  refreshing,
  onRefresh,
  onOpenSearch,
  onOpenNotifications,
  pendingCount
}: TopBarProps) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <header className="topbar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <span className="brand-mark">
          <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
            <defs>
              <linearGradient id="brand-grad" x1="4" y1="4" x2="28" y2="28" gradientUnits="userSpaceOnUse">
                <stop stopColor="#d9ff8a" />
                <stop offset="1" stopColor="#72e6c0" />
              </linearGradient>
            </defs>
            <path
              d="M16 2.8 28.1 9.6v12.8L16 29.2 3.9 22.4V9.6L16 2.8Z"
              fill="rgba(200, 245, 106, 0.05)"
              stroke="rgba(200, 245, 106, 0.35)"
              strokeWidth="1.1"
            />
            <path d="M9.5 12.2 16 8.5l6.5 3.7v3.1L16 19l-6.5-3.7v-3.1Z" fill="url(#brand-grad)" />
            <path d="m9.5 19.4 6.5 3.7 6.5-3.7" stroke="#72e6c0" strokeWidth="1.4" strokeLinecap="round" opacity="0.65" />
          </svg>
        </span>
        <div className="brand-text">
          <span className="brand-name">AgentDeck</span>
          <span className="brand-tag">多 Agent 控制台</span>
        </div>
      </div>

      <div className="topbar-divider" />

      <div className="topbar-context" data-tauri-drag-region>
        <span className="topbar-context-label">Workspace</span>
        <span className="topbar-context-path">~/Desktop/AgentsAssistant</span>
      </div>

      <div className="topbar-spacer" />

      <button type="button" className="search-trigger" onClick={onOpenSearch}>
        <Search size={15} />
        <span className="search-placeholder">搜索 Agent、会话或命令</span>
        <kbd className="search-kbd">
          <Command size={10} />K
        </kbd>
      </button>

      <div className={cn("live-pill", snapshot.demo && "is-demo")}>
        <span className={cn("live-pill-dot", !snapshot.demo && "is-live")} />
        <span>{snapshot.demo ? "演示数据" : "实时同步"}</span>
        <Wifi size={12} />
      </div>

      <span className="topbar-clock">
        {now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}
      </span>

      <button
        type="button"
        className={cn("icon-button topbar-button", refreshing && "is-spinning")}
        onClick={onRefresh}
        title="刷新数据"
      >
        <RefreshCw size={16} />
      </button>

      <button type="button" className="icon-button topbar-button has-badge" onClick={onOpenNotifications} title="待处理事项">
        <Bell size={16} />
        {pendingCount > 0 && <span className="icon-badge">{pendingCount}</span>}
      </button>

      <div className="avatar" title="本地工作区">
        <span>AD</span>
        <span className="avatar-presence" />
      </div>
    </header>
  );
}
