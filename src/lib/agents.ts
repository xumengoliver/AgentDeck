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
