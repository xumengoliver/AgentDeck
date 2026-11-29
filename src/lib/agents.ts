import type { Agent, AgentStatus } from "../types";

export interface AgentGroup {
  agent: Agent;
  children: Agent[];
}

/**
 * Group flat agent sessions into parent/root sessions plus their subagents.
 * Orphans (parent not in the current snapshot) are kept as roots so nothing
 * disappears when a parent session has already gone offline.
 */
export function groupAgents(agents: Agent[]): AgentGroup[] {
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  const childrenByParent = new Map<string, Agent[]>();
  const roots: Agent[] = [];

  for (const agent of agents) {
    const parentId = agent.parentId;
    if (agent.isSubagent && parentId && byId.has(parentId) && parentId !== agent.id) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(agent);
      childrenByParent.set(parentId, list);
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

/** Completed/ended sessions are intentionally hidden from the floating widget. */
const COMPLETED_STATUSES: ReadonlySet<AgentStatus> = new Set<AgentStatus>([
  "idle",
  "offline",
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
