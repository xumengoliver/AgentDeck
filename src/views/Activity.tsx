import {
  AlertTriangle,
  CheckCircle2,
  CircleDot,
  Eraser,
  Filter,
  MessageSquare,
  ShieldAlert,
  Terminal,
  Timer,
  Wrench
} from "lucide-react";
import { useMemo, useState } from "react";
import type { Agent, DashboardSnapshot, DeckEvent, EventKind } from "../types";
import { providerOf } from "../lib/providers";
import { cn, clockTime, dateTime } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";

const KIND_META: Record<EventKind, { label: string; icon: typeof Terminal }> = {
  status: { label: "状态", icon: CircleDot },
  tool: { label: "工具", icon: Wrench },
  todo: { label: "任务", icon: CheckCircle2 },
  message: { label: "消息", icon: MessageSquare },
  result: { label: "结果", icon: CheckCircle2 },
  error: { label: "异常", icon: AlertTriangle },
  quota: { label: "额度", icon: Timer },
  approval: { label: "审批", icon: ShieldAlert },
  system: { label: "系统", icon: Terminal }
};

const KIND_FILTERS: Array<{ id: "all" | EventKind; label: string }> = [
  { id: "all", label: "全部事件" },
  { id: "tool", label: "工具调用" },
  { id: "approval", label: "审批" },
  { id: "error", label: "异常" },
  { id: "result", label: "结果" },
  { id: "quota", label: "额度" }
];

function dayKey(iso: string): string {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "今天";
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

interface ActivityProps {
  snapshot: DashboardSnapshot;
  onOpenAgent: (agent: Agent) => void;
  onClear: () => void;
}

export function Activity({ snapshot, onOpenAgent, onClear }: ActivityProps) {
  const [kind, setKind] = useState<"all" | EventKind>("all");
  const [query, setQuery] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);

  const events = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return snapshot.events
      .filter((event) => kind === "all" || event.kind === kind)
      .filter((event) =>
        needle
          ? [event.title, event.detail ?? "", event.agentId].join(" ").toLowerCase().includes(needle)
          : true
      )
      .sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }, [snapshot.events, kind, query]);

  const groups = useMemo(() => {
    const map = new Map<string, DeckEvent[]>();
    events.forEach((event) => {
      const key = dayKey(event.at);
      const existing = map.get(key) ?? [];
      existing.push(event);
      map.set(key, existing);
    });
    return Array.from(map.entries());
  }, [events]);

  const agentMap = new Map(snapshot.agents.map((agent) => [agent.id, agent]));
  const counts = snapshot.events.reduce<Record<string, number>>((acc, event) => {
    acc[event.kind] = (acc[event.kind] ?? 0) + 1;
    return acc;
  }, {});
  const errors = snapshot.events.filter((event) => event.level === "error").length;
  const approvals = snapshot.events.filter((event) => event.kind === "approval").length;
  const toolEvents = counts.tool ?? 0;

  return (
    <div className="page activity-page">
      <div className="page-heading">
        <div>
          <div className="eyebrow">
            <span className="eyebrow-pulse" />
            Activity · 事件流
          </div>
          <h1 className="page-title">
            活动<span className="title-slash">/</span>
          </h1>
          <p className="page-subtitle">来自所有 Agent 的统一事件流：状态变化、工具调用、审批、额度与结果。</p>
        </div>
        <div className="page-heading-actions">
          <span className="count-pill">{snapshot.events.length} 条事件</span>
          <button
            type="button"
            className={cn("button button-ghost", confirmClear && "is-confirming")}
            onClick={() => {
              if (confirmClear) {
                onClear();
                setConfirmClear(false);
              } else {
                setConfirmClear(true);
                window.setTimeout(() => setConfirmClear(false), 3_000);
              }
            }}
          >
            <Eraser size={14} /> {confirmClear ? "确认清空?" : "清空活动"}
          </button>
        </div>
      </div>

      <div className="activity-summary-strip">
        <div className="activity-summary">
          <span className="summary-dot live" />
          <span>事件总数</span>
          <strong>{snapshot.events.length}</strong>
        </div>
        <div className="activity-summary">
          <span className="summary-dot violet" />
          <span>工具调用</span>
          <strong>{toolEvents}</strong>
        </div>
        <div className="activity-summary">
          <span className="summary-dot warn" />
          <span>审批事件</span>
          <strong>{approvals}</strong>
        </div>
        <div className="activity-summary">
          <span className="summary-dot danger" />
          <span>异常</span>
          <strong>{errors}</strong>
        </div>
        <div className="activity-summary">
          <span className="summary-dot cyan" />
          <span>覆盖 Agent</span>
          <strong>{new Set(snapshot.events.map((event) => event.agentId)).size}</strong>
        </div>
      </div>

      <div className="activity-toolbar">
        <div className="toolbar-chips">
          {KIND_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn("filter-chip", kind === item.id && "is-active")}
              onClick={() => setKind(item.id)}
            >
              {item.label}
              <span>{item.id === "all" ? snapshot.events.length : counts[item.id] ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="activity-search">
          <Filter size={13} />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="筛选事件关键词"
            aria-label="筛选事件"
          />
        </div>
      </div>

      <div className="activity-layout">
        <div className="activity-timeline-panel">
          {groups.map(([day, dayEvents]) => (
            <section key={day} className="activity-day">
              <div className="activity-day-head">
                <span>{day}</span>
                <span className="activity-day-line" />
                <span className="activity-day-count">{dayEvents.length} 条</span>
              </div>
              <ol className="full-timeline">
                {dayEvents.map((event) => {
                  const meta = providerOf(event.provider);
                  const Icon = KIND_META[event.kind].icon;
                  const agent = agentMap.get(event.agentId);
                  return (
                    <li key={event.id} className={cn("timeline-row", `level-${event.level}`)}>
                      <span className="timeline-time-col">{clockTime(event.at)}</span>
                      <span className="timeline-rail">
                        <span className={cn("timeline-node", `kind-${event.kind}`)}>
                          <Icon size={13} />
                        </span>
                      </span>
                      <button type="button" className="timeline-card" onClick={() => agent && onOpenAgent(agent)}>
                        <div className="timeline-card-head">
                          <span className="timeline-agent">
                            <ProviderMark provider={event.provider} size={22} />
                            {meta.short}
                            <span className="timeline-agent-project">· {agent?.project ?? "未知项目"}</span>
                          </span>
                          <span className={cn("event-kind-chip", `kind-${event.kind}`)}>{KIND_META[event.kind].label}</span>
                        </div>
                        <p className="timeline-title">{event.title}</p>
                        {event.detail && <p className="timeline-detail">{event.detail}</p>}
                        <span className="timeline-fulltime">{dateTime(event.at)}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
          {events.length === 0 && (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>没有匹配的事件</p>
              <span>调整筛选条件，或等待 Agent 产生新的动态。</span>
            </div>
          )}
        </div>

        <aside className="activity-rail">
          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>事件类型分布</h3>
                <p>当前会话窗口</p>
              </div>
            </div>
            <div className="kind-breakdown">
              {(Object.keys(KIND_META) as EventKind[]).map((eventKind) => {
                const count = counts[eventKind] ?? 0;
                const Icon = KIND_META[eventKind].icon;
                const total = snapshot.events.length || 1;
                return (
                  <div key={eventKind} className="kind-row">
                    <span className={cn("kind-row-icon", `kind-${eventKind}`)}>
                      <Icon size={12} />
                    </span>
                    <span className="kind-row-label">{KIND_META[eventKind].label}</span>
                    <span className="kind-row-track">
                      <span
                        className={cn("kind-row-fill", `kind-${eventKind}`)}
                        style={{ width: `${(count / total) * 100}%` }}
                      />
                    </span>
                    <span className="kind-row-count">{count}</span>
                  </div>
                );
              })}
            </div>
          </section>

          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h3>最活跃会话</h3>
                <p>按事件数量排序</p>
              </div>
            </div>
            <div className="active-agents-list">
              {snapshot.agents
                .map((agent) => ({
                  agent,
                  count: snapshot.events.filter((event) => event.agentId === agent.id).length
                }))
                .sort((a, b) => b.count - a.count)
                .slice(0, 4)
                .map(({ agent, count }, index) => (
                  <button
                    key={agent.id}
                    type="button"
                    className="active-agent-row"
                    onClick={() => onOpenAgent(agent)}
                  >
                    <span className="active-agent-rank">{String(index + 1).padStart(2, "0")}</span>
                    <ProviderMark provider={agent.provider} size={26} />
                    <span className="active-agent-name">
                      {agent.name}
                      <span>{agent.project}</span>
                    </span>
                    <span className="active-agent-count">{count}</span>
                  </button>
                ))}
            </div>
          </section>

          <section className="rail-panel info-panel">
            <div className="rail-head">
              <div>
                <h3>事件从哪来</h3>
              </div>
            </div>
            <p>
              优先使用各 Agent 的官方 hooks / 本地 API；没有事件源时，才回退到会话文件尾随。
              事件流只保留最近记录，完整记录仍在各 Agent 自己的目录中。
            </p>
            <span className="info-panel-foot">隐私优先 · 仅本机读取</span>
          </section>
        </aside>
      </div>
    </div>
  );
}
