import type { PluginServerContext } from "@getpaseo/plugin/server";
import * as rpc from "../shared/rpc";
import { scanProjectRoot } from "./scan";
import type { WorkflowService } from "./service";

export function registerRpc(server: PluginServerContext, service: WorkflowService, defaults: { defaultProvider: () => Promise<string> }): void {
  server.handle(rpc.projectList, async () => ({ projects: await service.listProjects() }));

  server.handle(rpc.projectGet, async ({ projectId }) => ({ project: await service.getProject(projectId).catch(() => null) }));

  server.handle(rpc.projectScan, ({ rootPath }) => scanProjectRoot(rootPath));

  server.handle(rpc.projectInit, async (input) => ({
    project: await service.initProject({ ...input, defaultProvider: await defaults.defaultProvider() }),
  }));

  server.handle(rpc.projectRemove, async ({ projectId }) => ({ removed: await service.removeProject(projectId) }));

  server.handle(rpc.projectUpdateRole, async ({ projectId, roleKey, patch }) => ({
    project: await service.updateProject(projectId, (project) => {
      const role = project.roles[roleKey];
      if (!role) throw new Error(`Unknown role: ${roleKey}`);
      return { ...project, roles: { ...project.roles, [roleKey]: { ...role, ...stripUndefined(patch) } } };
    }),
  }));

  server.handle(rpc.projectBindRole, async ({ projectId, roleKey, agentId }) => ({
    project: await service.updateProject(projectId, (project) => {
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
    }),
  }));

  server.handle(rpc.projectUpdatePipeline, async ({ projectId, patch }) => ({
    project: await service.updateProject(projectId, (project) => {
      const stages = project.pipeline.stages.map((stage) => {
        const change = patch.stages?.find((s) => s.id === stage.id);
        return change ? { ...stage, ...stripUndefined({ enabled: change.enabled, approval: change.approval }) } : stage;
      });
      return { ...project, pipeline: { ...project.pipeline, stages, maxLoops: patch.maxLoops ?? project.pipeline.maxLoops } };
    }),
  }));

  server.handle(rpc.runList, async ({ projectId }) => ({ runs: await service.listRuns(projectId) }));
  server.handle(rpc.runGet, async ({ projectId, runId }) => ({ run: await service.getRun(projectId, runId) }));
  server.handle(rpc.runCreate, async ({ projectId, title, description }) => ({ run: await service.createRun(projectId, { title, description }) }));
  server.handle(rpc.runControl, async ({ projectId, runId, action }) => ({ run: await service.control(projectId, runId, action) }));

  server.handle(rpc.stageApprove, async ({ projectId, runId, stageId }) => ({ run: await service.approveStage(projectId, runId, stageId) }));
  server.handle(rpc.stageReject, async ({ projectId, runId, stageId, feedback }) => ({ run: await service.rejectStage(projectId, runId, stageId, feedback) }));
  server.handle(rpc.stageRetry, async ({ projectId, runId, stageId }) => ({ run: await service.retryStage(projectId, runId, stageId) }));
  server.handle(rpc.stageForceComplete, async ({ projectId, runId, stageId, summary }) => ({
    run: await service.completeStage(projectId, runId, { stageId, summary: summary || "人工标记完成", by: "user" }),
  }));

  server.handle(rpc.bugReport, async ({ projectId, runId, bugs }) => {
    const { project } = await service.requireProject(projectId);
    const run = await service.getRun(projectId, runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    const stage = service.runningStageForRole(project, run, "qa", "test");
    if (!stage) throw new Error("当前没有正在运行的测试阶段");
    return { run: await service.reportBugs(projectId, runId, { stageId: stage.id, bugs, by: "user" }) };
  });

  server.handle(rpc.bugUpdate, async ({ projectId, runId, bugId, status, note }) => ({
    run: await service.updateBug(projectId, runId, { bugId, status, by: "user", note }),
  }));

  server.handle(rpc.eventsList, async ({ projectId, runId, afterSeq, limit }) => {
    const store = await service.storeFor(projectId);
    return { events: await store.readEvents(runId, { afterSeq, limit }) };
  });

  server.handle(rpc.fileRead, async ({ projectId, relativePath }) => {
    const store = await service.storeFor(projectId);
    return store.readProjectFile(relativePath);
  });
}

function stripUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}
