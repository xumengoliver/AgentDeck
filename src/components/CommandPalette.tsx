import {
  ArrowRight,
  LayoutDashboard,
  MessagesSquare,
  Plug,
  Radio,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { Agent, DashboardSnapshot } from "../types";
import type { ViewId } from "./Sidebar";
import { providerOf } from "../lib/providers";
import { cn, commandKeyLabel, relativeTime, searchShortcutAria } from "../lib/format";
import { ProviderMark } from "./ProviderMark";
import { StatusBadge } from "./StatusBadge";
import { useDialogFocus } from "./dialogFocus";

interface CommandPaletteProps {
  open: boolean;
  snapshot: DashboardSnapshot;
  onClose: () => void;
  onAgent: (agent: Agent) => void;
  onNavigate: (view: ViewId) => void;
  onRefresh: () => void;
}

type Option =
  | { type: "agent"; id: string; agent: Agent }
  | { type: "nav"; id: string; view: ViewId; label: string; icon: typeof LayoutDashboard }
  | { type: "action"; id: string; label: string; icon: typeof LayoutDashboard; action: () => void };

// Labels match the sidebar so a name seen in one place is found in the other.
const NAV_OPTIONS: Array<{ view: ViewId; label: string; icon: typeof LayoutDashboard }> = [
  { view: "overview", label: "指挥中心", icon: LayoutDashboard },
  { view: "sessions", label: "会话", icon: MessagesSquare },
  { view: "approvals", label: "审批", icon: ShieldCheck },
  { view: "activity", label: "活动", icon: Radio },
  { view: "integrations", label: "接入", icon: Plug },
  { view: "settings", label: "设置", icon: Settings2 }
];

/** The list shows at most this many agents; the rest needs a narrower query. */
const MAX_AGENT_RESULTS = 6;

/** A composition session owns ↑/↓/Enter until the IME commits the text. */
function isComposingKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229 || event.key === "Process";
}

export function CommandPalette({
  open,
  snapshot,
  onClose,
  onAgent,
  onNavigate,
  onRefresh
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const listId = useId();
  const agentGroupId = useId();
  const pageGroupId = useId();
  const actionGroupId = useId();
  const paletteRef = useDialogFocus<HTMLDivElement>(onClose, { initialFocus: inputRef, open });

  const optionDomId = (index: number) => `${listId}-option-${index}`;

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setSelected(0);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [open]);

  const optionGroups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matches = (value: string) => !needle || value.toLowerCase().includes(needle);
    const matchingAgents = snapshot.agents.filter((agent) => {
      if (!needle) return true;
      return [agent.name, agent.project, agent.provider, agent.activity, agent.model]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
    const agents: Option[] = matchingAgents.slice(0, MAX_AGENT_RESULTS).map((agent) => ({
      type: "agent",
      id: `agent-${agent.id}`,
      agent
    }));
    const navs: Option[] = NAV_OPTIONS.filter((item) => matches(item.label)).map((item) => ({
      type: "nav",
      id: `nav-${item.view}`,
      ...item
    }));
    const actions: Option[] = [
      {
        type: "action",
        id: "action-refresh",
        label: "刷新",
        icon: RefreshCw,
        action: onRefresh
      }
    ].filter((item) => matches(item.label)) as Option[];
    return { agents, navs, actions, agentTotal: matchingAgents.length };
  }, [snapshot.agents, query, onRefresh]);

  const options = useMemo(
    () => [...optionGroups.agents, ...optionGroups.navs, ...optionGroups.actions],
    [optionGroups]
  );

  useEffect(() => {
    setSelected((current) => Math.min(current, Math.max(0, options.length - 1)));
  }, [options.length]);

  // Keep the active option inside the scroll box: arrow keys moved the
  // selection but the list never followed (A11Y-02).
  useEffect(() => {
    if (!open) return;
    const body = bodyRef.current;
    if (!body) return;
    if (selected === 0) {
      body.scrollTop = 0;
      return;
    }
    const active = body.querySelector<HTMLElement>(".palette-option.is-active");
    if (!active) return;
    const box = body.getBoundingClientRect();
    const rect = active.getBoundingClientRect();
    if (rect.top < box.top) body.scrollTop += rect.top - box.top;
    else if (rect.bottom > box.bottom) body.scrollTop += rect.bottom - box.bottom;
  }, [selected, options.length, open]);

  const activate = (option: Option | undefined) => {
    if (!option) return;
    if (option.type === "agent") onAgent(option.agent);
    if (option.type === "nav") onNavigate(option.view);
    if (option.type === "action") option.action();
    onClose();
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      // While an IME is composing, ↑/↓/Enter belong to the candidate window.
      if (isComposingKey(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSelected((current) => (current + 1) % Math.max(1, options.length));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSelected((current) => (current - 1 + options.length) % Math.max(1, options.length));
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        activate(options[selected] ?? options[0]);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, options, selected, onClose, onAgent, onNavigate]);

  if (!open) return null;

  const activeIndex = options.length === 0 ? -1 : Math.min(selected, options.length - 1);
  const modKey = commandKeyLabel();

  const renderOption = (option: Option) => {
    const index = options.indexOf(option);
    const active = index === activeIndex;
    const common = {
      id: optionDomId(index),
      role: "option" as const,
      "aria-selected": active,
      className: cn("palette-option", active && "is-active"),
      onMouseEnter: () => setSelected(index),
      onClick: () => activate(option)
    };
    if (option.type === "agent") {
      const meta = providerOf(option.agent.provider);
      return (
        <div key={option.id} {...common}>
          <ProviderMark provider={option.agent.provider} size={28} />
          <span className="palette-option-main">
            <span className="palette-option-title">{option.agent.name}</span>
            <span className="palette-option-sub">
              {option.agent.isSubagent ? "子 Agent · " : ""}
              {meta.short} · {option.agent.project} · {relativeTime(option.agent.updatedAt)}
            </span>
          </span>
          <StatusBadge status={option.agent.status} compact />
          <ArrowRight size={13} className="palette-arrow" aria-hidden="true" />
        </div>
      );
    }
    const Icon = option.icon;
    return (
      <div key={option.id} {...common}>
        <span className="palette-nav-icon">
          <Icon size={15} aria-hidden="true" />
        </span>
        <span className="palette-option-main">
          <span className="palette-option-title">{option.label}</span>
          <span className="palette-option-sub">{option.type === "nav" ? "页面" : "操作"}</span>
        </span>
        <ArrowRight size={13} className="palette-arrow" aria-hidden="true" />
      </div>
    );
  };

  const clearSearch = () => {
    setQuery("");
    setSelected(0);
    inputRef.current?.focus();
  };

  const statusText =
    options.length === 0
      ? "没有找到结果"
      : optionGroups.agentTotal > MAX_AGENT_RESULTS
        ? `共 ${options.length} 个结果，仅显示前 ${MAX_AGENT_RESULTS} 个会话`
        : `共 ${options.length} 个结果`;

  return (
    <div className="palette-layer" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <button
        type="button"
        className="palette-scrim"
        tabIndex={-1}
        onClick={onClose}
        aria-label="关闭搜索"
      />
      <div ref={paletteRef} tabIndex={-1} className="palette">
        <h2 className="sr-only" id={titleId}>
          全局搜索
        </h2>
        <div className="palette-input-row">
          <Search size={17} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
            }}
            placeholder="搜索 Agent、会话或操作…"
            role="combobox"
            aria-expanded={options.length > 0}
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeIndex >= 0 ? optionDomId(activeIndex) : undefined}
            aria-keyshortcuts={searchShortcutAria()}
            aria-label="全局搜索"
          />
          <kbd>Esc</kbd>
        </div>
        <div className="sr-only" role="status" aria-live="polite">
          {statusText}
        </div>
        <div className="palette-body" id={listId} role="listbox" aria-labelledby={titleId} ref={bodyRef}>
          {optionGroups.agents.length > 0 && (
            <div className="palette-group" role="group" aria-labelledby={agentGroupId}>
              <span className="palette-group-label" id={agentGroupId}>
                Agent 会话
              </span>
              {optionGroups.agents.map(renderOption)}
            </div>
          )}
          {optionGroups.navs.length > 0 && (
            <div className="palette-group" role="group" aria-labelledby={pageGroupId}>
              <span className="palette-group-label" id={pageGroupId}>
                页面
              </span>
              {optionGroups.navs.map(renderOption)}
            </div>
          )}
          {optionGroups.actions.length > 0 && (
            <div className="palette-group" role="group" aria-labelledby={actionGroupId}>
              <span className="palette-group-label" id={actionGroupId}>
                操作
              </span>
              {optionGroups.actions.map(renderOption)}
            </div>
          )}
          {options.length === 0 && (
            <div className="palette-empty">
              <Search size={18} aria-hidden="true" />
              {query.trim() ? (
                <span>没有找到「{query.trim()}」，试试 Agent 名称、项目或页面名。</span>
              ) : (
                <span>没有可用的结果。</span>
              )}
              <button type="button" className="palette-empty-action" onClick={clearSearch}>
                清除搜索
              </button>
            </div>
          )}
        </div>
        {/* Kept outside the listbox: a text note is not a valid listbox child. */}
        {optionGroups.agentTotal > MAX_AGENT_RESULTS && (
          <p className="palette-hint">
            显示前 {MAX_AGENT_RESULTS} 个会话，输入更多筛选
          </p>
        )}
        <div className="palette-foot">
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> 选择
          </span>
          <span>
            <kbd>↵</kbd> 打开
          </span>
          <span className="palette-foot-brand">
            <kbd>{modKey}</kbd>
            <kbd>K</kbd> 全局搜索
          </span>
        </div>
      </div>
    </div>
  );
}
