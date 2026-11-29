import {
  ArrowRight,
  Command,
  LayoutDashboard,
  MessagesSquare,
  Plug,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  Sparkles
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Agent, DashboardSnapshot } from "../types";
import type { ViewId } from "./Sidebar";
import { providerOf } from "../lib/providers";
import { cn, relativeTime } from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { StatusBadge } from "./StatusBadge";

interface CommandPaletteProps {
  open: boolean;
  snapshot: DashboardSnapshot;
  onClose: () => void;
  onAgent: (agent: Agent) => void;
  onNavigate: (view: ViewId) => void;
  onRefresh: () => void;
  onToggleDemo: () => void;
}

type Option =
  | { type: "agent"; id: string; agent: Agent }
  | { type: "nav"; id: string; view: ViewId; label: string; icon: typeof LayoutDashboard }
  | { type: "action"; id: string; label: string; icon: typeof LayoutDashboard; action: () => void };

const NAV_OPTIONS: Array<{ view: ViewId; label: string; icon: typeof LayoutDashboard }> = [
  { view: "overview", label: "指挥中心", icon: LayoutDashboard },
  { view: "sessions", label: "全部会话", icon: MessagesSquare },
  { view: "approvals", label: "审批队列", icon: ShieldCheck },
  { view: "activity", label: "活动事件流", icon: Radio },
  { view: "integrations", label: "接入管理", icon: Plug },
  { view: "settings", label: "设置", icon: Settings2 }
];

export function CommandPalette({
  open,
  snapshot,
  onClose,
  onAgent,
  onNavigate,
  onRefresh,
  onToggleDemo
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  const options = useMemo<Option[]>(() => {
    const needle = query.trim().toLowerCase();
    const agents: Option[] = snapshot.agents
      .filter((agent) => {
        if (!needle) return true;
        return [agent.name, agent.project, agent.provider, agent.activity, agent.model]
          .join(" ")
          .toLowerCase()
          .includes(needle);
      })
      .slice(0, 6)
      .map((agent) => ({ type: "agent", id: `agent-${agent.id}`, agent }));
    const navs: Option[] = NAV_OPTIONS.filter((item) => !needle || item.label.toLowerCase().includes(needle)).map(
      (item) => ({ type: "nav", id: `nav-${item.view}`, ...item })
    );
    const actions: Option[] = [
      {
        type: "action",
        id: "action-refresh",
        label: "刷新所有数据",
        icon: RefreshCw,
        action: onRefresh
      },
      {
        type: "action",
        id: "action-demo",
        label: snapshot.demo ? "切换到真实数据" : "切换到演示数据",
        icon: Sparkles,
        action: onToggleDemo
      }
    ].filter((item) => !needle || item.label.toLowerCase().includes(needle)) as Option[];
    return [...agents, ...navs, ...actions];
  }, [snapshot.agents, snapshot.demo, query, onRefresh, onToggleDemo]);

  useEffect(() => {
    setSelected((current) => Math.min(current, Math.max(0, options.length - 1)));
  }, [options.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelected((current) => (current + 1) % Math.max(1, options.length));
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelected((current) => (current - 1 + options.length) % Math.max(1, options.length));
      }
      if (event.key === "Enter") {
        event.preventDefault();
        const option = options[selected];
        if (!option) return;
        if (option.type === "agent") onAgent(option.agent);
        if (option.type === "nav") onNavigate(option.view);
        if (option.type === "action") option.action();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, options, selected, onClose, onAgent, onNavigate]);

  if (!open) return null;

  const agents = options.filter((option): option is Extract<Option, { type: "agent" }> => option.type === "agent");
  const navs = options.filter((option): option is Extract<Option, { type: "nav" }> => option.type === "nav");
  const actions = options.filter((option): option is Extract<Option, { type: "action" }> => option.type === "action");

  const renderOption = (option: Option) => {
    const index = options.indexOf(option);
    const active = index === selected;
    if (option.type === "agent") {
      const meta = providerOf(option.agent.provider);
      return (
        <button
          key={option.id}
          type="button"
          className={cn("palette-option", active && "is-active")}
          onMouseEnter={() => setSelected(index)}
          onClick={() => {
            onAgent(option.agent);
            onClose();
          }}
        >
          <ProviderMark provider={option.agent.provider} size={28} />
          <span className="palette-option-main">
            <span className="palette-option-title">{option.agent.name}</span>
            <span className="palette-option-sub">
              {option.agent.isSubagent ? "子智能体 · " : ""}
              {meta.short} · {option.agent.project} · {relativeTime(option.agent.updatedAt)}
            </span>
          </span>
          <StatusBadge status={option.agent.status} compact />
          <ArrowRight size={13} className="palette-arrow" />
        </button>
      );
    }
    if (option.type === "nav") {
      const Icon = option.icon;
      return (
        <button
          key={option.id}
          type="button"
          className={cn("palette-option", active && "is-active")}
          onMouseEnter={() => setSelected(index)}
          onClick={() => {
            onNavigate(option.view);
            onClose();
          }}
        >
          <span className="palette-nav-icon">
            <Icon size={15} />
          </span>
          <span className="palette-option-main">
            <span className="palette-option-title">{option.label}</span>
            <span className="palette-option-sub">页面</span>
          </span>
          <ArrowRight size={13} className="palette-arrow" />
        </button>
      );
    }
    const Icon = option.icon;
    return (
      <button
        key={option.id}
        type="button"
        className={cn("palette-option", active && "is-active")}
        onMouseEnter={() => setSelected(index)}
        onClick={() => {
          option.action();
          onClose();
        }}
      >
        <span className="palette-nav-icon">
          <Icon size={15} />
        </span>
        <span className="palette-option-main">
          <span className="palette-option-title">{option.label}</span>
          <span className="palette-option-sub">操作</span>
        </span>
        <ArrowRight size={13} className="palette-arrow" />
      </button>
    );
  };

  return (
    <div className="palette-layer" role="dialog" aria-modal="true" aria-label="全局搜索">
      <button type="button" className="palette-scrim" onClick={onClose} aria-label="关闭搜索" />
      <div className="palette">
        <div className="palette-input-row">
          <Search size={17} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
            placeholder="搜索 Agent、会话、页面或操作…"
            aria-label="搜索"
          />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-body">
          {agents.length > 0 && (
            <div className="palette-group">
              <span className="palette-group-label">Agent 会话</span>
              {agents.map(renderOption)}
            </div>
          )}
          {navs.length > 0 && (
            <div className="palette-group">
              <span className="palette-group-label">跳转</span>
              {navs.map(renderOption)}
            </div>
          )}
          {actions.length > 0 && (
            <div className="palette-group">
              <span className="palette-group-label">操作</span>
              {actions.map(renderOption)}
            </div>
          )}
          {options.length === 0 && (
            <div className="palette-empty">
              <Search size={18} />
              <span>没有找到「{query}」</span>
            </div>
          )}
        </div>
        <div className="palette-foot">
          <span>
            <kbd>↑</kbd><kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>↵</kbd> 打开
          </span>
          <span className="palette-foot-brand">
            <Command size={11} /> AgentDeck 快速跳转
          </span>
        </div>
      </div>
    </div>
  );
}
