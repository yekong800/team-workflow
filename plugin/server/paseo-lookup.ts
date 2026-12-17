import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { agentScope, isTeamMember, type AgentScope } from "../shared/agent-scope";
import type { AgentLookup } from "../shared/bindings";
import type { ProjectConfig } from "../shared/model";

type Paseo = PluginHandlerContext["paseo"];

export interface AgentScopeInfo {
  exists: boolean;
  archived: boolean;
  scope: AgentScope;
  /** Created in Team Workflow for this project. Only members may be bound or driven by the pipeline. */
  member: boolean;
  /** Paseo project name the agent is placed in, for messages. */
  projectName: string | null;
}

/** The parts of an SDK refetch result the scope decision needs. */
export interface RefetchLike {
  agent: { cwd?: string | null; labels?: Record<string, string> | null; archivedAt?: string | null };
  project: { projectKey?: string; projectName?: string; checkout?: { cwd?: string } } | null;
}

/** Pure: decides scope from a refetch result and a projectKey → root path map. */
export function scopeFromRefetch(project: Pick<ProjectConfig, "rootPath" | "id">, result: RefetchLike | null, roots: ReadonlyMap<string, string>): AgentScopeInfo {
  if (!result) return { exists: false, archived: false, scope: "readonly", member: false, projectName: null };
  const key = result.project?.projectKey;
  const scope = agentScope(project, {
    cwd: result.agent.cwd ?? result.project?.checkout?.cwd ?? null,
    labels: result.agent.labels ?? {},
    projectRootPath: key ? roots.get(key) ?? null : null,
  });
  const member = isTeamMember(project, result.agent.labels);
  return { exists: true, archived: Boolean(result.agent.archivedAt), scope, member, projectName: result.project?.projectName ?? null };
}

/**
 * Maps a placement key to its project root. An agent's placement `projectKey` is the project list's
 * `projectId` (e.g. prj_…), not its `projectKey` (host:…:/path), so both are indexed.
 */
export async function projectRoots(paseo: Paseo): Promise<Map<string, string>> {
  const roots = new Map<string, string>();
  try {
    const { projects } = await paseo.projects.list();
    for (const p of projects) {
      roots.set(p.projectId, p.projectRootPath);
      if (p.projectKey) roots.set(p.projectKey, p.projectRootPath);
    }
  } catch (error) {
    // Fall back to the cwd rule when the project registry is unavailable.
    console.error(`[team-workflow] projects.list failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return roots;
}

export async function resolveAgentScope(paseo: Paseo, project: Pick<ProjectConfig, "rootPath" | "id">, agentId: string, roots?: ReadonlyMap<string, string>): Promise<AgentScopeInfo> {
  const result = (await paseo.agents.ref(agentId).refresh()) as RefetchLike | null;
  return scopeFromRefetch(project, result, roots ?? (await projectRoots(paseo)));
}

/** Liveness and membership check for every bound agent, used before a run may start. */
export function paseoAgentLookup(paseo: Paseo, project: Pick<ProjectConfig, "rootPath" | "id">): AgentLookup {
  let roots: Promise<Map<string, string>> | null = null;
  return async (agentId) => {
    roots ??= projectRoots(paseo);
    const info = await resolveAgentScope(paseo, project, agentId, await roots);
    if (!info.exists) return "missing";
    if (info.archived) return "archived";
    return info.member ? "ok" : "out_of_scope";
  };
}
