import { Bell, Command, Lock, RefreshCw, Search, Wifi } from "lucide-react";
import { useEffect, useState } from "react";
import type { Agent, DashboardSnapshot } from "../types";
import { compactPath } from "../lib/agents";
import { cn } from "../lib/format";
import { AgentDeckLogo } from "./AgentDeckLogo";

interface TopBarProps {
  snapshot: DashboardSnapshot;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenSearch: () => void;
  onOpenNotifications: () => void;
  onOpenSettings: () => void;
  pendingCount: number;
  workspaceAgent: Agent | null;
}

export function TopBar({
  snapshot,
  refreshing,
  onRefresh,
  onOpenSearch,
  onOpenNotifications,
  onOpenSettings,
  pendingCount,
  workspaceAgent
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
          <AgentDeckLogo size={30} />
        </span>
        <div className="brand-text">
          <span className="brand-name">AgentDeck</span>
          <span className="brand-tag">多 Agent 控制台</span>
        </div>
      </div>

      <div className="topbar-divider" />

      <div className="topbar-context" data-tauri-drag-region>
        <span className="topbar-context-label">工作区</span>
        <span
          className="topbar-context-path"
          title={
            workspaceAgent
              ? `${workspaceAgent.project} · ${workspaceAgent.projectPath}`
              : "未检测到活动工作区"
          }
        >
          {workspaceAgent ? compactPath(workspaceAgent.projectPath) : "本地工作区"}
        </span>
      </div>

      <div className="topbar-spacer" />

      <button type="button" className="search-trigger" onClick={onOpenSearch}>
        <Search size={15} />
        <span className="search-placeholder">搜索 Agent、会话或命令</span>
        <kbd className="search-kbd">
          <Command size={10} />K
        </kbd>
      </button>

      {snapshot.demo ? (
        <button
          type="button"
          className="live-pill is-demo is-button"
          title="当前显示的是演示数据，点击前往设置切换"
          onClick={onOpenSettings}
        >
          <span className="live-pill-dot" />
          <span>演示数据</span>
          <Wifi size={12} />
        </button>
      ) : (
        <div className="live-pill">
          <span className="live-pill-dot is-live" />
          <span>实时同步</span>
          <Wifi size={12} />
        </div>
      )}

      {snapshot.settings.readOnly && (
        <span className="readonly-pill" title="只读模式：控制与写入操作已禁用">
          <Lock size={11} /> 只读
        </span>
      )}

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
        <AgentDeckLogo size={26} title="本地工作区" />
        <span className="avatar-presence" />
      </div>
    </header>
  );
}
