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
import { useCallback, useMemo, useState } from "react";
import type { Agent, DashboardSnapshot, DeckEvent, EventKind } from "../types";
import { providerOf } from "../lib/providers";
import { cn, clockTime, dateTime } from "../lib/format";
import { ProviderMark } from "../components/ProviderMark";
import { confirm } from "../components/confirm";
import { CLEAR_EVENTS_CONFIRM } from "../lib/confirmCopy";

/** One vocabulary for both the filter chips and the per-event type chip (copy P2-7). */
const KIND_META: Record<EventKind, { label: string; icon: typeof Terminal }> = {
  status: { label: "状态", icon: CircleDot },
  tool: { label: "工具调用", icon: Wrench },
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
  { id: "tool", label: KIND_META.tool.label },
  { id: "approval", label: KIND_META.approval.label },
  { id: "error", label: KIND_META.error.label },
  { id: "result", label: KIND_META.result.label },
  { id: "quota", label: KIND_META.quota.label }
];

/** Record cap kept by the local gateway while it runs. */
const EVENT_LIMIT = 240;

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
  const readOnly = snapshot.settings.readOnly;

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
  const filtering = kind !== "all" || query.trim().length > 0;
  const clearFilters = useCallback(() => {
    setKind("all");
    setQuery("");
  }, []);

  const clearEvents = async () => {
    if (await confirm(CLEAR_EVENTS_CONFIRM)) onClear();
  };

  return (
    <div className="page activity-page">
      <div className="page-heading">
        <div>
          <h1 className="page-title">
            活动<span className="title-slash" aria-hidden="true">/</span>
          </h1>
          <p className="page-subtitle">来自所有 Agent 的统一事件流：状态变化、工具调用、审批、额度与结果。</p>
        </div>
        <div className="page-heading-actions">
          <span className="count-pill">{snapshot.events.length} 条事件</span>
          <button
            type="button"
            className="button button-ghost"
            disabled={readOnly}
            title={readOnly ? "只读模式下不能清空活动记录" : undefined}
            onClick={() => void clearEvents()}
          >
            <Eraser size={14} aria-hidden="true" /> 清空活动记录
          </button>
        </div>
      </div>

      <div className="activity-toolbar">
        <div className="toolbar-chips" role="group" aria-label="按事件类型筛选">
          {KIND_FILTERS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={cn("filter-chip", kind === item.id && "is-active")}
              aria-pressed={kind === item.id}
              onClick={() => setKind(item.id)}
            >
              {item.label}
              <span>{item.id === "all" ? snapshot.events.length : counts[item.id] ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="activity-search">
          <Filter size={13} aria-hidden="true" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索事件"
            aria-label="搜索事件"
          />
        </div>
      </div>

      <div className="activity-layout">
        <div className="activity-timeline-panel">
          {groups.map(([day, dayEvents]) => (
            <section key={day} className="activity-day" aria-label={day}>
              <div className="activity-day-head">
                <span>{day}</span>
                <span className="activity-day-line" aria-hidden="true" />
                <span className="activity-day-count">{dayEvents.length} 条</span>
              </div>
              <ol className="full-timeline">
                {dayEvents.map((event) => {
                  const meta = providerOf(event.provider);
                  const Icon = KIND_META[event.kind].icon;
                  const agent = agentMap.get(event.agentId);
                  const card = (
                    <>
                      <div className="timeline-card-head">
                        <span className="timeline-agent">
                          <ProviderMark provider={event.provider} size={22} />
                          {meta.short}
                          <span className="timeline-agent-project">· {agent?.project ?? "未知项目"}</span>
                        </span>
                        <span className={cn("event-kind-chip", `kind-${event.kind}`)}>
                          {KIND_META[event.kind].label}
                        </span>
                      </div>
                      <p className="timeline-title" title={event.title}>
                        {event.title}
                      </p>
                      {event.detail && (
                        <p className="timeline-detail" title={event.detail}>
                          {event.detail}
                        </p>
                      )}
                    </>
                  );
                  return (
                    <li key={event.id} className={cn("timeline-row", `level-${event.level}`)}>
                      <span className="timeline-time-col" title={dateTime(event.at)}>
                        {clockTime(event.at)}
                      </span>
                      <span className="timeline-rail" aria-hidden="true">
                        <span className={cn("timeline-node", `kind-${event.kind}`)}>
                          <Icon size={13} aria-hidden="true" />
                        </span>
                      </span>
                      {agent ? (
                        <button
                          type="button"
                          className="timeline-card"
                          aria-label={`${event.title} · ${KIND_META[event.kind].label} · ${
                            agent.name
                          } · ${clockTime(event.at)}`}
                          onClick={() => onOpenAgent(agent)}
                        >
                          {card}
                        </button>
                      ) : (
                        <article className="timeline-card is-static">{card}</article>
                      )}
                    </li>
                  );
                })}
              </ol>
            </section>
          ))}
          {events.length === 0 && (
            <div className="empty-panel large">
              <span className="empty-check">◎</span>
              <p>{snapshot.events.length === 0 ? "还没有事件" : "没有匹配的事件"}</p>
              <span>
                {snapshot.events.length === 0
                  ? "Agent 产生动态后，事件会实时出现在这里。"
                  : "清空筛选后重试，或等待新的动态。"}
              </span>
              {snapshot.events.length > 0 && filtering && (
                <button type="button" className="button button-ghost" onClick={clearFilters}>
                  清除筛选
                </button>
              )}
            </div>
          )}
        </div>

        <aside className="activity-rail">
          <section className="rail-panel">
            <div className="rail-head">
              <div>
                <h2>事件类型分布</h2>
                <p>当前记录（最多 {EVENT_LIMIT} 条）</p>
              </div>
            </div>
            <div className="kind-breakdown">
              {(Object.keys(KIND_META) as EventKind[]).map((eventKind) => {
                const count = counts[eventKind] ?? 0;
                const Icon = KIND_META[eventKind].icon;
                const total = snapshot.events.length || 1;
                return (
                  <div key={eventKind} className="kind-row">
                    <span className={cn("kind-row-icon", `kind-${eventKind}`)} aria-hidden="true">
                      <Icon size={12} />
                    </span>
                    <span className="kind-row-label">{KIND_META[eventKind].label}</span>
                    <span className="kind-row-track" aria-hidden="true">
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
                <h2>最活跃会话</h2>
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
                    aria-label={`查看 ${agent.name} 的会话，${count} 条事件`}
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
                <h2>数据来源</h2>
              </div>
            </div>
            <p>
              优先使用各 Agent 官方 Hook 或本地 API；不可用时回退读取会话文件。事件只在本次运行的内存中保留最近{" "}
              {EVENT_LIMIT} 条，完整记录见各 Agent 自己的目录。
            </p>
            <span className="info-panel-foot">仅本机读取</span>
          </section>
        </aside>
      </div>
    </div>
  );
}
