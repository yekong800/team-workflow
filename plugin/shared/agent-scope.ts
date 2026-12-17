import { LABEL_PROJECT, type ProjectConfig } from "./model";

/**
 * PRD F-AGT-17. The daemon is shared by several people, so Team Workflow may only bind, re-model or
 * archive agents that are in the current project or that it created itself. Everything else is
 * read-only. Pure and runtime-neutral: used by the server (enforcement) and the client (UI).
 */
export type AgentScope = "current" | "self" | "readonly";

export interface ScopeInput {
  /** The agent's working directory. */
  cwd: string | null | undefined;
  labels: Readonly<Record<string, string>> | null | undefined;
  /** Root of the Paseo project the agent is placed in, when known. */
  projectRootPath?: string | null;
}

export function normalizeDir(dir: string): string {
  const trimmed = dir.trim().replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

export function isInsideDir(dir: string, root: string): boolean {
  const d = normalizeDir(dir);
  const r = normalizeDir(root);
  if (r === "/") return true;
  return d === r || d.startsWith(r + "/");
}

export function agentScope(project: Pick<ProjectConfig, "rootPath">, input: ScopeInput): AgentScope {
  if (input.labels?.[LABEL_PROJECT]) return "self";
  if (input.projectRootPath && normalizeDir(input.projectRootPath) === normalizeDir(project.rootPath)) return "current";
  if (input.cwd && isInsideDir(input.cwd, project.rootPath)) return "current";
  return "readonly";
}

/**
 * Team membership (2026-11-27): the team is the agents the user created in Team Workflow for this
 * project. Every other Paseo session is a temporary session: never listed in the team, never bound,
 * never modified. Membership is the project label written when the member is created.
 */
export function isTeamMember(project: Pick<ProjectConfig, "id">, labels: Readonly<Record<string, string>> | null | undefined): boolean {
  return labels?.[LABEL_PROJECT] === project.id;
}

export const NOT_MEMBER_REASON = "只能绑定本项目的团队成员。临时会话不属于团队，请在团队视图里新建成员。";

export function isEditable(scope: AgentScope): boolean {
  return scope !== "readonly";
}

export function readonlyReason(projectName: string | null | undefined): string {
  const where = projectName ? `属于「${projectName}」项目` : "不在当前项目里";
  return `只读：这个会话${where}，不是本插件创建的。可以查看和打开会话，不能绑定角色、改模型或归档。`;
}
