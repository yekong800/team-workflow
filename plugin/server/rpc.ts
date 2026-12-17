import type { PluginServerContext } from "@getpaseo/plugin/server";
import { checkBindings, describeBindingProblems } from "../shared/bindings";
import * as rpc from "../shared/rpc";
import { NOT_MEMBER_REASON } from "../shared/agent-scope";
import { paseoAgentLookup, resolveAgentScope } from "./paseo-lookup";
import { scanProjectRoot } from "./scan";
import { applyDraft, hasErrors, validateDraft, type OrchDraft } from "../shared/orchestration";
import { builtinTemplates, draftToTemplate, templateIdFor } from "../shared/templates";
import * as skills from "./skills";
import { roleBadge, roleSummary, type RoleSummary } from "../shared/native";
import path from "node:path";
import type { WorkflowService } from "./service";

export function registerRpc(server: PluginServerContext, service: WorkflowService, defaults: { defaultProvider: () => Promise<string> }): void {
  // Every handler gets the daemon SDK; the service keeps the latest connection so a run started right
  // after a plugin reload still reaches its agents, and timers have one to use.
  const handle: PluginServerContext["handle"] = (contract, fn) =>
    server.handle(contract, (input, ctx) => {
      service.usePaseo(ctx.paseo);
      void service.recover().catch(() => undefined);
      return fn(input, ctx);
    });
  handle(rpc.projectList, async () => ({ projects: await service.listProjects() }));

  handle(rpc.projectGet, async ({ projectId }) => {
    try {
      return { project: await service.getProject(projectId) };
    } catch (error) {
      return { project: null, error: error instanceof Error ? error.message : String(error) };
    }
  });

  handle(rpc.projectScan, ({ rootPath }) => scanProjectRoot(rootPath));

  handle(rpc.projectInit, async (input) => ({
    project: await service.initProject({ ...input, defaultProvider: await defaults.defaultProvider() }),
  }));

  handle(rpc.projectRemove, async ({ projectId }) => ({ removed: await service.removeProject(projectId) }));

  handle(rpc.projectUpdateRole, async ({ projectId, roleKey, patch }) => ({
    project: await service.updateProject(projectId, (project) => {
      const role = project.roles[roleKey];
      if (!role) throw new Error(`Unknown role: ${roleKey}`);
      return { ...project, roles: { ...project.roles, [roleKey]: { ...role, ...stripUndefined(patch) } } };
    }),
  }));

  handle(rpc.projectBindRole, async ({ projectId, roleKey, agentId }, { paseo }) => {
    if (agentId) {
      // Binding sends this project's tasks into the agent's session, so only team members qualify.
      const { project: current } = await service.requireProject(projectId);
      const info = await resolveAgentScope(paseo, current, agentId);
      if (!info.exists) throw new Error(`Agent ${agentId} 不存在`);
      if (info.archived) throw new Error("Agent 已归档，不能绑定");
      if (!info.member) throw new Error(NOT_MEMBER_REASON);
    }
    return { project: await service.updateProject(projectId, (project) => {
      const role = project.roles[roleKey];
      if (!role) throw new Error(`Unknown role: ${roleKey}`);
      const roles = { ...project.roles };
      // An agent belongs to at most one role in a project.
      if (agentId) {
        for (const [key, other] of Object.entries(roles)) {
          if (key !== roleKey && other.agentId === agentId) roles[key] = { ...other, agentId: undefined };
        }
      }
      roles[roleKey] = { ...role, agentId: agentId ?? undefined };
      return { ...project, roles };
    }) };
  });

  handle(rpc.projectCheckBindings, async ({ projectId }, { paseo }) => {
    const { project } = await service.requireProject(projectId);
    return { problems: await checkBindings(project, paseoAgentLookup(paseo, project)) };
  });

  handle(rpc.projectUpdatePipeline, async ({ projectId, patch }) => ({
    project: await service.updateProject(projectId, (project) => {
      const stages = project.pipeline.stages.map((stage) => {
        const change = patch.stages?.find((s) => s.id === stage.id);
        return change ? { ...stage, ...stripUndefined({ enabled: change.enabled, approval: change.approval }) } : stage;
      });
      return { ...project, pipeline: { ...project.pipeline, stages, maxLoops: patch.maxLoops ?? project.pipeline.maxLoops } };
    }),
  }));

  handle(rpc.runList, async ({ projectId }) => ({ runs: await service.listRuns(projectId) }));
  handle(rpc.runGet, async ({ projectId, runId }) => ({ run: await service.getRun(projectId, runId) }));
  handle(rpc.runCreate, async ({ projectId, title, description }, { paseo }) => {
    // Refuse to start a run that would dispatch to a role without a live agent.
    const { project } = await service.requireProject(projectId);
    const problems = await checkBindings(project, paseoAgentLookup(paseo, project));
    if (problems.length) throw new Error(`无法启动：${describeBindingProblems(problems)}。请先在团队视图为这些角色新建或绑定 Agent。`);
    return { run: await service.createRun(projectId, { title, description }) };
  });
  handle(rpc.runControl, async ({ projectId, runId, action }) => ({ run: await service.control(projectId, runId, action) }));

  handle(rpc.stageApprove, async ({ projectId, runId, stageId }) => ({ run: await service.approveStage(projectId, runId, stageId) }));
  handle(rpc.stageReject, async ({ projectId, runId, stageId, feedback }) => ({ run: await service.rejectStage(projectId, runId, stageId, feedback) }));
  handle(rpc.stageRetry, async ({ projectId, runId, stageId }) => ({ run: await service.retryStage(projectId, runId, stageId) }));
  handle(rpc.stageForceComplete, async ({ projectId, runId, stageId, summary }) => ({
    run: await service.completeStage(projectId, runId, { stageId, summary: summary || "人工标记完成", by: "user" }),
  }));

  handle(rpc.taskApprove, async ({ projectId, runId, taskId }) => ({ run: await service.approveTask(projectId, runId, taskId) }));
  handle(rpc.taskReject, async ({ projectId, runId, taskId, feedback }) => ({ run: await service.rejectTask(projectId, runId, taskId, feedback) }));
  handle(rpc.taskRedispatch, async ({ projectId, runId, taskId }) => ({ run: await service.redispatchTask(projectId, runId, taskId) }));
  handle(rpc.questionAnswer, async ({ projectId, runId, questionId, answer }) => ({ run: await service.answer(projectId, runId, { by: "user", questionId, answer }) }));
  handle(rpc.runMessage, async ({ projectId, runId, role, text }) => {
    // A message to a role that is waiting on the user's answer closes that question.
    const run = await service.getRun(projectId, runId);
    if (run?.questions.some((q) => !q.answeredAt && q.toRole === null && q.fromRole === role)) {
      await service.answer(projectId, runId, { by: "user", fromRole: role, answer: text });
      return { sent: true };
    }
    await service.sendToRole(projectId, runId, { role, text, from: "user" });
    return { sent: true };
  });

  handle(rpc.bugReport, async ({ projectId, runId, bugs }) => {
    const { project } = await service.requireProject(projectId);
    const run = await service.getRun(projectId, runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    if (run.mode === "lead") {
      const qa = Object.entries(project.roles).find(([, r]) => r.platform === "qa")?.[0] ?? "user";
      return { run: await service.reportBugsLead(projectId, runId, { role: qa, bugs }) };
    }
    const stage = service.runningStageForRole(project, run, "qa", "test");
    if (!stage) throw new Error("当前没有正在运行的测试阶段");
    return { run: await service.reportBugs(projectId, runId, { stageId: stage.id, bugs, by: "user" }) };
  });

  handle(rpc.bugUpdate, async ({ projectId, runId, bugId, status, note }) => ({
    run: await service.updateBug(projectId, runId, { bugId, status, by: "user", note }),
  }));

  handle(rpc.eventsList, async ({ projectId, runId, afterSeq, limit, beforeSeq, tail }) => {
    const store = await service.storeFor(projectId);
    return { events: await store.readEvents(runId, { afterSeq, limit, beforeSeq, tail }) };
  });

  // ---- orchestration canvas (M3) ----

  /** Validation with a live member check: a node counts as staffed when its bound session is a live team member. */
  async function checkDraft(projectId: string, draft: OrchDraft, paseo: Parameters<typeof paseoAgentLookup>[0]) {
    const { project } = await service.requireProject(projectId);
    const lookup = paseoAgentLookup(paseo, project);
    const live = new Set<string>();
    await Promise.all(
      Object.entries(draft.roles).map(async ([key, role]) => {
        if (!role.agentId) return;
        try {
          if ((await lookup(role.agentId)) === "ok") live.add(key);
        } catch {
          // Unknown counts as not staffed; it is a warning, not an error.
        }
      }),
    );
    return { project, issues: validateDraft(draft, { modules: project.modules, hasMember: (k) => live.has(k) }) };
  }

  handle(rpc.orchTemplates, async ({ projectId }) => {
    const { store, project } = await service.requireProject(projectId);
    return { builtin: builtinTemplates(project, await defaults.defaultProvider()), saved: await store.listTemplates() };
  });

  handle(rpc.orchSaveTemplate, async ({ projectId, name, description, draft, replaceId }) => {
    const { store } = await service.requireProject(projectId);
    const existing = await store.listTemplates();
    const id = replaceId && existing.some((t) => t.id === replaceId) ? replaceId : templateIdFor(name, existing.map((t) => t.id));
    const template = draftToTemplate(draft, { id, name, description, now: new Date().toISOString() });
    await store.writeTemplate(template);
    return { template };
  });

  handle(rpc.orchDeleteTemplate, async ({ projectId, id }) => {
    const { store } = await service.requireProject(projectId);
    return { deleted: await store.deleteTemplate(id) };
  });

  handle(rpc.orchValidate, async ({ projectId, draft }, { paseo }) => ({ issues: (await checkDraft(projectId, draft, paseo)).issues }));

  handle(rpc.orchDeploy, async ({ projectId, draft }, { paseo }) => {
    const { issues } = await checkDraft(projectId, draft, paseo);
    if (hasErrors(issues)) throw new Error(`编排有 ${issues.filter((i) => i.level === "error").length} 个错误，先在画布上修正：${issues.filter((i) => i.level === "error").map((i) => i.message).join("；")}`);
    // Runs read the live project config, so changing the team under an active run would mix two teams.
    const active = (await service.listRuns(projectId)).find((r) => r.status === "running" || r.status === "paused" || r.status === "needs_human");
    if (active) throw new Error(`运行「${active.title}」还没结束（${active.status}），完成或中止后再部署`);
    const project = await service.updateProject(projectId, (current) => applyDraft(current, draft, current.updatedAt));
    return { project, issues };
  });

  handle(rpc.orchSaveLayout, async ({ projectId, layout }) => ({
    project: await service.updateProject(projectId, (current) => ({ ...current, layout: Object.fromEntries(Object.entries(layout).filter(([k]) => current.roles[k])) })),
  }));

  // ---- skills (M3.5) ----

  handle(rpc.skillsList, async ({ projectId }) => {
    const { project } = await service.requireProject(projectId);
    return skills.scanSkills(project);
  });

  handle(rpc.skillsSessions, async ({ projectId }, { paseo }) => {
    const { project } = await service.requireProject(projectId);
    const lookup = paseoAgentLookup(paseo, project);
    // Only this project's live team members are asked; other sessions on the shared daemon are never touched.
    const results = await Promise.all(
      Object.entries(project.roles).map(async ([role, def]) => {
        if (!def.agentId) return null;
        try {
          if ((await lookup(def.agentId)) !== "ok") return null;
          const res = await Promise.race([
            paseo.agents.ref(def.agentId).commands(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("超时")), 20_000)),
          ]);
          return { role, commands: res.commands.map((c) => ({ name: c.name, description: c.description ?? undefined, kind: c.kind ?? undefined })), error: res.error ?? undefined };
        } catch (error) {
          return { role, commands: [], error: error instanceof Error ? error.message : String(error) };
        }
      }),
    );
    return { sessions: results.filter((r): r is NonNullable<typeof r> => r !== null) };
  });

  handle(rpc.skillsRead, async ({ projectId, id }) => {
    const { project } = await service.requireProject(projectId);
    return skills.readSkillFile(project, id);
  });

  handle(rpc.skillsWrite, async ({ projectId, id, content }) => {
    const { project } = await service.requireProject(projectId);
    await skills.writeSkillFile(project, id, content);
    return { ok: true };
  });

  handle(rpc.skillsCreate, async ({ projectId, target, name, description }) => {
    const { project } = await service.requireProject(projectId);
    return { id: await skills.createSkill(project, { target, name, description }) };
  });

  handle(rpc.skillsDelete, async ({ projectId, id }) => {
    const { project } = await service.requireProject(projectId);
    await skills.deleteSkill(project, id);
    return { ok: true };
  });

  handle(rpc.skillsSetEnabled, async ({ projectId, id, enabled }) => {
    const { project } = await service.requireProject(projectId);
    await skills.setSkillEnabled(project, id, enabled);
    return { ok: true };
  });

  handle(rpc.skillsInstall, async ({ projectId, id, roleKey }) => {
    const { project } = await service.requireProject(projectId);
    const role = project.roles[roleKey];
    if (!role) throw new Error(`未知角色 ${roleKey}`);
    return { path: await skills.installSkill(project, id, role.module) };
  });

  // ---- native integration (M4) ----

  handle(rpc.ctxAgent, async ({ agentId }) => {
    const ctx = await service.resolveAgent(agentId);
    return { roles: ctx ? [roleSummary(ctx.project, ctx.roleKey, ctx.run)] : [] };
  });

  /** Bound members of every project with the workspace each one lives in. Only bound members are looked up. */
  async function memberPlacements(paseo: Parameters<typeof paseoAgentLookup>[0]) {
    const out: { summary: RoleSummary; workspaceId: string | null; moduleDir: string }[] = [];
    for (const entry of await service.listProjects()) {
      let project;
      try {
        project = (await service.requireProject(entry.id)).project;
      } catch {
        continue;
      }
      const run = await service.activeRun(entry.id);
      for (const [roleKey, role] of Object.entries(project.roles)) {
        const moduleDir = path.join(project.rootPath, project.modules[role.module]?.dir ?? "");
        let workspaceId: string | null = null;
        if (role.agentId) {
          try {
            workspaceId = (await paseo.agents.ref(role.agentId).refresh())?.agent.workspaceId ?? null;
          } catch {
            workspaceId = null;
          }
        }
        out.push({ summary: roleSummary(project, roleKey, run), workspaceId, moduleDir });
      }
    }
    return out;
  }

  handle(rpc.ctxWorkspace, async ({ workspaceId, directory }, { paseo }) => {
    const inside = (dir: string) => Boolean(directory) && (directory === dir || directory!.startsWith(`${dir}${path.sep}`));
    const placements = await memberPlacements(paseo);
    const byWorkspace = placements.filter((p) => p.workspaceId === workspaceId);
    const roles = byWorkspace.length ? byWorkspace : placements.filter((p) => inside(p.moduleDir));
    return { roles: roles.map((p) => p.summary) };
  });

  handle(rpc.ctxMemberWorkspaces, async (_input, { paseo }) => {
    const groups = new Map<string, RoleSummary[]>();
    for (const p of await memberPlacements(paseo)) {
      if (!p.workspaceId) continue;
      groups.set(p.workspaceId, [...(groups.get(p.workspaceId) ?? []), p.summary]);
    }
    return { workspaces: [...groups.entries()].map(([workspaceId, roles]) => ({ workspaceId, label: roles.map(roleBadge).join(" / "), roles })) };
  });

  handle(rpc.runActiveAll, async () => {
    const runs = [];
    for (const entry of await service.listProjects()) {
      try {
        const run = await service.activeRun(entry.id);
        if (run) runs.push({ projectId: entry.id, projectName: entry.name, run });
      } catch {
        // A broken project must not hide the others.
      }
    }
    return { runs };
  });

  handle(rpc.fileRead, async ({ projectId, relativePath }) => {
    const store = await service.storeFor(projectId);
    return store.readProjectFile(relativePath);
  });
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
