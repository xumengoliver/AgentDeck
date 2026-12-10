import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  CircleDot,
  MessageSquare,
  ShieldAlert,
  Terminal,
  Timer,
  Wrench
} from "lucide-react";
import type { Agent, DeckEvent, EventKind } from "../types";
import { providerOf } from "../lib/providers";
import { cn, clockTime, dateTime } from "../lib/format";

const ICONS: Record<EventKind, typeof Terminal> = {
  status: CircleDot,
  tool: Wrench,
  todo: CheckCircle2,
  message: MessageSquare,
  result: CheckCircle2,
  error: AlertTriangle,
  quota: Timer,
  approval: ShieldAlert,
  system: Terminal
};

const KIND_LABEL: Record<EventKind, string> = {
  status: "状态",
  tool: "工具调用",
  todo: "任务",
  message: "消息",
  result: "结果",
  error: "异常",
  quota: "额度",
  approval: "审批",
  system: "系统"
};

interface ActivityFeedProps {
  events: DeckEvent[];
  agents: Agent[];
  limit?: number;
  onAgent?: (agent: Agent) => void;
  dense?: boolean;
}

export function ActivityFeed({ events, agents, limit = 6, onAgent, dense = false }: ActivityFeedProps) {
  const agentMap = new Map(agents.map((agent) => [agent.id, agent]));
  return (
    <ol className={cn("activity-feed", dense && "is-dense")}>
      {events.slice(0, limit).map((event) => {
        const Icon = ICONS[event.kind] ?? CircleDot;
        const agent = agentMap.get(event.agentId);
        const meta = providerOf(event.provider);
        return (
          <li key={event.id} className={cn("activity-item", `level-${event.level}`)}>
            <span className="activity-rail">
              <span
                className={cn("activity-icon-box", `kind-${event.kind}`)}
                style={{ color: meta.color }}
                title={KIND_LABEL[event.kind]}
                aria-hidden="true"
              >
                <Icon size={13} />
              </span>
            </span>
            <div className="activity-content">
              <div className="activity-topline">
                <span className="activity-agent">{agent?.project ?? meta.short}</span>
                <span className="activity-time" title={dateTime(event.at)}>
                  {clockTime(event.at)}
                </span>
              </div>
              <p className="activity-title" title={event.title}>
                {event.title}
              </p>
              {event.detail && !dense && (
                <p className="activity-detail" title={event.detail}>
                  {event.detail}
                </p>
              )}
            </div>
            {agent && onAgent && (
              <button
                type="button"
                className="activity-open"
                onClick={() => onAgent(agent)}
                aria-label={`查看 ${agent.name} 的会话`}
                title="查看会话"
              >
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            )}
          </li>
        );
      })}
      {events.length === 0 && <li className="empty-line">暂无活动记录</li>}
    </ol>
  );
}
