import type { Agent, AgentStatus } from "../types";

export interface AgentGroup {
  agent: Agent;
  children: Agent[];
}

/**
 * Ids that sit on a `parentId` cycle (A→B→A, self references, longer rings).
 * A malformed snapshot must never make sessions vanish from every list, so the
 * grouping below downgrades any node touching a cycle back to a root.
 */
function agentsOnParentCycle(agents: Agent[], byId: Map<string, Agent>): Set<string> {
  const cycle = new Set<string>();
  for (const agent of agents) {
    const path: string[] = [];
    const seenAt = new Map<string, number>();
    let current: Agent | undefined = agent;
    while (current) {
      const known = seenAt.get(current.id);
      if (known != null) {
        for (let index = known; index < path.length; index += 1) cycle.add(path[index]);
        break;
      }
      seenAt.set(current.id, path.length);
      path.push(current.id);
      const parentId: string | null = current.parentId;
      current = parentId ? byId.get(parentId) : undefined;
    }
  }
  return cycle;
}

/**
 * Group flat agent sessions into parent/root sessions plus their subagents.
 * Orphans (parent not in the current snapshot) are kept as roots so nothing
 * disappears when a parent session has already gone offline. Parents that
 * point at each other (LOGIC-23) are also kept as roots instead of looping.
 */
export function groupAgents(agents: Agent[]): AgentGroup[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const cyclic = agentsOnParentCycle(agents, byId);
  const childrenByParent = new Map<string, Agent[]>();
  const roots: Agent[] = [];

  for (const agent of agents) {
    const parentId = agent.parentId;
    const hasParent =
      Boolean(agent.isSubagent) &&
      Boolean(parentId) &&
      byId.has(parentId as string) &&
      parentId !== agent.id &&
      !cyclic.has(agent.id) &&
      !cyclic.has(parentId as string);
    if (hasParent) {
      const list = childrenByParent.get(parentId as string) ?? [];
      list.push(agent);
      childrenByParent.set(parentId as string, list);
    } else {
      roots.push(agent);
    }
  }

  for (const children of childrenByParent.values()) {
    children.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  return roots.map((agent) => ({
    agent,
    children: childrenByParent.get(agent.id) ?? []
  }));
}

/**
 * Priority order shared with the backend snapshot (`state.rs` `status_weight`):
 * work that needs a human (approval/error) comes before work that is only
 * running, and everything ended sinks to the bottom.
 */
const STATUS_PRIORITY: Record<AgentStatus, number> = {
  approval: 0,
  error: 1,
  working: 2,
  waiting: 3,
  paused: 4,
  idle: 5,
  offline: 6
};

export function statusPriority(status: AgentStatus): number {
  return STATUS_PRIORITY[status] ?? STATUS_PRIORITY.idle;
}

/** Lowest priority number in a parent/child group, i.e. its most urgent state. */
export function groupPriority(group: AgentGroup): number {
  return Math.min(
    statusPriority(group.agent.status),
    ...group.children.map((child) => statusPriority(child.status))
  );
}

/** Newest update timestamp in a parent/child group. */
export function groupUpdatedAt(group: AgentGroup): number {
  return Math.max(
    Date.parse(group.agent.updatedAt) || 0,
    ...group.children.map((child) => Date.parse(child.updatedAt) || 0)
  );
}

export function countSubagents(agents: Agent[]): number {
  return agents.filter((agent) => agent.isSubagent).length;
}

export function findParent(agent: Agent, agents: Agent[]): Agent | null {
  if (!agent.parentId) return null;
  return agents.find((candidate) => candidate.id === agent.parentId) ?? null;
}

export function flattenGroups(groups: AgentGroup[]): Agent[] {
  return groups.flatMap((group) => [group.agent, ...group.children]);
}

/**
 * Sessions with nothing left to run: the task ended, or the session is open
 * and waiting for its next instruction. Paused sessions are not ended, because
 * the user still has to resume them.
 */
const ENDED_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>(["idle", "offline"]);

/** True while the session is still running or needs the user. */
export function isAgentUnfinished(agent: Agent): boolean {
  return !ENDED_STATUSES.has(agent.status);
}

/** Ended sessions are hidden from the floating widget, and so are paused ones. */
const COMPLETED_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  ...ENDED_STATUSES,
  "paused"
]);

export function activeAgentsForWidget(agents: Agent[]): Agent[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const keep = new Set(
    agents
      .filter((agent) => !COMPLETED_STATUSES.has(agent.status))
      .map((agent) => agent.id)
  );

  // A parent may have gone idle while its children are still working. Keep the
  // parent in the snapshot so the widget can render one group with indented
  // children instead of several orphaned top-level rows.
  for (const agent of agents) {
    if (COMPLETED_STATUSES.has(agent.status)) continue;
    let parentId = agent.parentId;
    const seen = new Set<string>();
    while (parentId && byId.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      keep.add(parentId);
      parentId = byId.get(parentId)?.parentId ?? null;
    }
  }

  return agents.filter((agent) => keep.has(agent.id));
}

/** Most recently updated agent that still has an active workspace. */
export function primaryWorkspaceAgent(agents: Agent[]): Agent | null {
  const withPath = agents.filter((agent) => agent.projectPath.trim().length > 0);
  if (withPath.length === 0) return null;
  const active = withPath.filter((agent) => !COMPLETED_STATUSES.has(agent.status));
  const pool = active.length > 0 ? active : withPath;
  return pool.reduce((latest, agent) => {
    const stamp = Date.parse(agent.updatedAt) || 0;
    const latestStamp = Date.parse(latest.updatedAt) || 0;
    return stamp > latestStamp ? agent : latest;
  }, pool[0]);
}

/** Show the user's home directory as `~` while keeping the project path readable. */
export function compactPath(path: string | null | undefined): string {
  const trimmed = (path ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "本地工作区";
  const unix = trimmed.match(/^\/(?:Users|home)\/[^/]+(?=\/|$)/);
  if (unix) return trimmed.replace(unix[0], "~");
  const windows = trimmed.match(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/);
  if (windows) return trimmed.replace(windows[0], "~");
  return trimmed;
}
