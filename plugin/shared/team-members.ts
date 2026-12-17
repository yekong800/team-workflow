import { countByStatus, memberStatus, parseModel, type MemberStatus } from "./agent-classify";
import { isTeamMember } from "./agent-scope";
import { requiredRoles } from "./bindings";
import { downstreamRoles, rootRoles, type ProjectConfig } from "./model";

/**
 * PRD 0.8 §4.1b (F-TM-1, F-TM-2, F-TM-8). Builds the team view from the project's roles and the
 * agents on the host. Pure and runtime-neutral so the client renders it and tests pin it down.
 */

/** The fields of a Paseo agent the team view needs. */
export interface AgentLike {
  id: string;
  title: string;
  provider: string;
  model: string | null;
  status: string;
  cwd: string;
  labels: Readonly<Record<string, string>>;
  archived?: boolean;
}

export interface TeamMember<A extends AgentLike = AgentLike> {
  /** Stable key: the role key for role members, the agent id for members without a role. */
  key: string;
  roleKey: string | null;
  roleName: string | null;
  /** The live session, or null when the session is gone (status "invalid"). */
  agent: A | null;
  /** The agent id the role is bound to, even when that session is gone. */
  agentId: string | null;
  status: MemberStatus;
  name: string;
  provider: string;
  model: string | null;
}

export interface TeamSection<A extends AgentLike = AgentLike> {
  id: string;
  title: string;
  members: TeamMember<A>[];
}

export interface Team<A extends AgentLike = AgentLike> {
  members: TeamMember<A>[];
  sections: TeamSection<A>[];
  /** Roles some enabled stage needs that have no member yet, in pipeline order. */
  gaps: string[];
  counts: Record<MemberStatus, number>;
}

function statusOf(agent: AgentLike): MemberStatus {
  return memberStatus({ status: agent.status, archivedAt: agent.archived ? "archived" : null });
}

/** "claude/opus" → { provider: "claude", model: "opus" }. */
function splitProvider(value: string): { provider: string; model: string | null } {
  const slash = value.indexOf("/");
  return slash < 0 ? { provider: value, model: null } : { provider: value.slice(0, slash), model: value.slice(slash + 1) || null };
}

export function buildTeam<A extends AgentLike>(project: Pick<ProjectConfig, "id" | "name" | "roles" | "pipeline">, agents: readonly A[]): Team<A> {
  const live = new Map(agents.filter((a) => !a.archived).map((a) => [a.id, a] as const));
  const roleKeys = Object.keys(project.roles);
  const bound = new Set<string>();
  const byRole = new Map<string, TeamMember<A>>();

  for (const key of roleKeys) {
    const role = project.roles[key]!;
    if (!role.agentId) continue;
    bound.add(role.agentId);
    const found = live.get(role.agentId) ?? null;
    // A bound session that is gone, archived, or not a member of this project cannot receive work.
    const agent = found && isTeamMember(project, found.labels) ? found : null;
    const fallback = splitProvider(role.provider);
    byRole.set(key, {
      key: `role:${key}`,
      roleKey: key,
      roleName: role.name,
      agent,
      agentId: role.agentId,
      status: agent ? statusOf(agent) : "invalid",
      name: found?.title ?? `${project.name} · ${role.name}`,
      provider: agent?.provider ?? fallback.provider,
      model: agent?.model ?? fallback.model,
    });
  }

  const unassigned: TeamMember<A>[] = agents
    .filter((a) => !a.archived && !bound.has(a.id) && isTeamMember(project, a.labels))
    .map((a) => ({ key: `agent:${a.id}`, roleKey: null, roleName: null, agent: a, agentId: a.id, status: statusOf(a), name: a.title, provider: a.provider, model: a.model }));

  const sections: TeamSection<A>[] = [];
  const isTree = roleKeys.some((k) => {
    const to = project.roles[k]!.reportsTo;
    return Boolean(to && project.roles[to]);
  });
  if (isTree) {
    const roots = rootRoles(project);
    sections.push({ id: "roots", title: roots.map((k) => project.roles[k]!.name).join("、"), members: roots.flatMap((k) => byRole.get(k) ?? []) });
    for (const key of roleKeys) {
      const children = downstreamRoles(project, key);
      if (!children.length) continue;
      const members = children.flatMap((k) => byRole.get(k) ?? []);
      sections.push({ id: `under:${key}`, title: `汇报给${project.roles[key]!.name} · ${members.length}`, members });
    }
  } else {
    const members = roleKeys.flatMap((k) => byRole.get(k) ?? []);
    sections.push({ id: "all", title: `成员 · ${members.length}`, members });
  }
  if (unassigned.length) sections.push({ id: "unassigned", title: `未担任角色 · ${unassigned.length}`, members: unassigned });

  const members = sections.flatMap((s) => s.members);
  const gaps = requiredRoles(project).filter((k) => project.roles[k] && !project.roles[k]!.agentId);
  return { members, sections: sections.filter((s) => s.members.length), gaps, counts: countByStatus(members.map((m) => m.status)) };
}

// ---------------------------------------------------------------------------
// Filters and search (F-TM-8)
// ---------------------------------------------------------------------------

export type MemberFacet = "status" | "provider" | "model" | "role";

export interface MemberFilters {
  status: ReadonlySet<string>;
  provider: ReadonlySet<string>;
  /** Model family names, e.g. "GPT-6.1 Sol". */
  model: ReadonlySet<string>;
  role: ReadonlySet<string>;
}

export const EMPTY_FILTERS: MemberFilters = { status: new Set(), provider: new Set(), model: new Set(), role: new Set() };

export function facetValue(member: TeamMember, facet: MemberFacet): string {
  switch (facet) {
    case "status":
      return member.status;
    case "provider":
      return member.provider;
    case "model":
      return parseModel(member.model)?.family ?? "未知模型";
    case "role":
      return member.roleKey ?? "";
  }
}

/** Matches all active filters (optionally ignoring one facet, for facet counts) and the search text. */
export function memberMatches(member: TeamMember, filters: MemberFilters, search: string, skip?: MemberFacet): boolean {
  for (const facet of ["status", "provider", "model", "role"] as const) {
    if (facet === skip) continue;
    const set = filters[facet];
    if (set.size && !set.has(facetValue(member, facet))) return false;
  }
  const q = search.trim().toLowerCase();
  if (!q) return true;
  const hay = [member.name, member.roleName ?? "", member.agent?.cwd ?? "", member.model ?? "", parseModel(member.model)?.label ?? "", member.provider].join(" ").toLowerCase();
  return hay.includes(q);
}

/** Applies filters to sections; empty sections are dropped. Counts and gaps stay unfiltered. */
export function filterTeam<A extends AgentLike>(team: Team<A>, filters: MemberFilters, search: string): Team<A> {
  const sections = team.sections
    .map((s) => ({ ...s, members: s.members.filter((m) => memberMatches(m, filters, search)) }))
    .filter((s) => s.members.length);
  return { ...team, sections, members: sections.flatMap((s) => s.members) };
}

export function activeFilterCount(filters: MemberFilters): number {
  return filters.status.size + filters.provider.size + filters.model.size + filters.role.size;
}
