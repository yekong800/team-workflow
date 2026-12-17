import { z } from "zod";
import type { ProjectConfig } from "./model";

export const BindingProblemSchema = z.object({
  roleKey: z.string(),
  name: z.string(),
  reason: z.enum(["unknown_role", "unbound", "agent_missing", "agent_archived", "out_of_scope", "lookup_failed"]),
  agentId: z.string().optional(),
  detail: z.string().optional(),
});
export type BindingProblem = z.infer<typeof BindingProblemSchema>;

export const BINDING_REASON_LABEL: Record<BindingProblem["reason"], string> = {
  unknown_role: "阶段引用了不存在的角色",
  unbound: "未绑定 Agent",
  agent_missing: "绑定的 Agent 已不存在",
  agent_archived: "绑定的 Agent 已归档",
  out_of_scope: "绑定的 Agent 不是本项目的团队成员（临时会话不能参与流水线），请改绑团队成员",
  lookup_failed: "无法确认 Agent 状态",
};

/** Roles that some enabled stage needs plus everyone they report to, in pipeline order, without duplicates. */
export function requiredRoles(project: Pick<ProjectConfig, "pipeline" | "roles">): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    result.push(key);
  };
  for (const stage of project.pipeline.stages) {
    if (!stage.enabled) continue;
    // Upstream first so the lead is listed before its team.
    const chain: string[] = [];
    let current: string | undefined = stage.role;
    const guard = new Set<string>();
    while (current && !guard.has(current)) {
      guard.add(current);
      chain.unshift(current);
      current = project.roles[current]?.reportsTo;
    }
    for (const key of chain) add(key);
  }
  return result;
}

/** Problems detectable from project.json alone, without asking Paseo. */
export function staticBindingProblems(project: Pick<ProjectConfig, "pipeline" | "roles">): BindingProblem[] {
  const problems: BindingProblem[] = [];
  for (const key of requiredRoles(project)) {
    const role = project.roles[key];
    if (!role) problems.push({ roleKey: key, name: key, reason: "unknown_role" });
    else if (!role.agentId) problems.push({ roleKey: key, name: role.name, reason: "unbound" });
  }
  return problems;
}

export type AgentLookup = (agentId: string) => Promise<"ok" | "missing" | "archived" | "out_of_scope">;

/** Static problems plus a liveness check of every bound agent. */
export async function checkBindings(project: Pick<ProjectConfig, "pipeline" | "roles">, lookup: AgentLookup): Promise<BindingProblem[]> {
  const problems = staticBindingProblems(project);
  const flagged = new Set(problems.map((p) => p.roleKey));
  const checks = requiredRoles(project)
    .filter((key) => !flagged.has(key))
    .map(async (key): Promise<BindingProblem | null> => {
      const role = project.roles[key]!;
      const agentId = role.agentId!;
      try {
        const state = await lookup(agentId);
        if (state === "ok") return null;
        const reason = state === "archived" ? "agent_archived" : state === "out_of_scope" ? "out_of_scope" : "agent_missing";
        return { roleKey: key, name: role.name, agentId, reason };
      } catch (error) {
        return { roleKey: key, name: role.name, agentId, reason: "lookup_failed", detail: error instanceof Error ? error.message : String(error) };
      }
    });
  for (const result of await Promise.all(checks)) if (result) problems.push(result);
  return problems;
}

export function describeBindingProblems(problems: BindingProblem[]): string {
  return problems.map((p) => `「${p.name}」${BINDING_REASON_LABEL[p.reason]}`).join("；");
}
