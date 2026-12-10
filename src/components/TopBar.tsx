import { Bell, Command, Lock, RefreshCw, Search, Wifi } from "lucide-react";
import { useEffect, useState } from "react";
import type { Agent, DashboardSnapshot } from "../types";
import type { ConnectionStatus } from "../lib/deckClient";
import { compactPath } from "../lib/agents";
import { clockTime, cn, commandKeyLabel, formatDate, isMacPlatform, searchShortcutAria } from "../lib/format";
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
  /** Transport health; omitted means the shell has no connection signal. */
  connection?: ConnectionStatus;
  /** Snapshot timestamp to show when the data is older than the freshness budget. */
  staleSince?: string | null;
  stale?: boolean;
}

/** Caps a badge so a huge queue never stretches the top bar (copy §7.2). */
function badgeCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export function TopBar({
  snapshot,
  refreshing,
  onRefresh,
  onOpenSearch,
  onOpenNotifications,
  onOpenSettings,
  pendingCount,
  workspaceAgent,
  connection = "live",
  staleSince = null,
  stale = false
}: TopBarProps) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  const connectionLost = connection === "degraded";
  const shortcut = `${commandKeyLabel()}+K`;
  const clock = now.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const clockTitle = `本机时间 · ${formatDate(now.toISOString())} ${clock}`;

  return (
    <header className="topbar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <span className="brand-mark" aria-hidden="true">
          <AgentDeckLogo size={30} title="" />
        </span>
        <div className="brand-text">
          <span className="brand-name">AgentDeck</span>
          <span className="brand-tag">本地多 Agent 控制台</span>
        </div>
      </div>

      <div className="topbar-divider" />

      <div className="topbar-context" data-tauri-drag-region>
        <span className="topbar-context-label">当前项目</span>
        <span
          className="topbar-context-path"
          title={workspaceAgent ? `${workspaceAgent.project} · ${workspaceAgent.projectPath}` : "未检测到进行中的会话"}
        >
          {workspaceAgent ? compactPath(workspaceAgent.projectPath) : "未检测到项目"}
        </span>
      </div>

      <div className="topbar-spacer" />

      <button
        type="button"
        className="search-trigger"
        onClick={onOpenSearch}
        title="全局搜索"
        aria-keyshortcuts={searchShortcutAria()}
      >
        <Search size={15} aria-hidden="true" />
        <span className="search-placeholder">搜索 Agent、会话或操作</span>
        <kbd className="search-kbd">
          {isMacPlatform() ? (
            <>
              <Command size={10} aria-hidden="true" />K
            </>
          ) : (
            <span className="search-kbd-text">{shortcut}</span>
          )}
        </kbd>
      </button>

      {snapshot.demo ? (
        <button
          type="button"
          className="live-pill is-demo is-button"
          title="当前使用演示数据；点击前往设置切换"
          onClick={onOpenSettings}
        >
          <span className="live-pill-dot" />
          <span role="status" aria-live="polite">
            演示模式
          </span>
          <Wifi size={12} aria-hidden="true" />
        </button>
      ) : (
        <div
          className={cn("live-pill", connectionLost && "is-degraded")}
          title={connectionLost ? "与本地网关的连接中断，正在自动重连" : "数据每 3–4 秒自动更新；文件型适配器为准实时"}
        >
          <span className={cn("live-pill-dot", connectionLost ? "is-degraded" : "is-live")} />
          <span role="status" aria-live="polite">
            {connectionLost ? "连接中断 · 正在重连" : "实时更新"}
          </span>
          <Wifi size={12} aria-hidden="true" />
        </div>
      )}

      {stale && staleSince && (
        <span className="data-stale-pill" role="status" title="超过 20 秒没有收到新数据，仍在尝试重连">
          <i aria-hidden="true" />
          数据已过期 · 最后更新 {clockTime(staleSince)}
        </span>
      )}

      {snapshot.settings.readOnly && (
        <span
          className="readonly-pill"
          role="status"
          title="只读模式：停止、审批、接入修改、账号池与清空记录已禁用"
        >
          <Lock size={11} aria-hidden="true" /> 只读
        </span>
      )}

      <span className="topbar-clock" title={clockTitle}>
        {clock}
      </span>

      <button
        type="button"
        className={cn("icon-button topbar-button", refreshing && "is-spinning")}
        onClick={onRefresh}
        title="刷新"
        aria-label="刷新"
        aria-busy={refreshing}
      >
        <RefreshCw size={16} aria-hidden="true" />
      </button>

      <button
        type="button"
        className="icon-button topbar-button has-badge"
        onClick={onOpenNotifications}
        title={`待审批（${pendingCount}）`}
        aria-label={`待处理事项：${pendingCount} 项待审批`}
      >
        <Bell size={16} aria-hidden="true" />
        {pendingCount > 0 && (
          <span className="icon-badge" aria-hidden="true">
            {badgeCount(pendingCount)}
          </span>
        )}
      </button>

      <div className="avatar" aria-hidden="true">
        <AgentDeckLogo size={26} title="" />
        <span className="avatar-presence" />
      </div>
    </header>
  );
}
