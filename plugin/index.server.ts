import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRpc } from "./server/rpc";
import { WorkflowService } from "./server/service";
import { createTools, toolsForRole } from "./server/tools";
import { isTeamMember } from "./shared/agent-scope";
import { settings, uiSettings } from "./shared/settings";
import { versionState, versionUpdate } from "./shared/version";
import { VersionService } from "./server/version";
import { pluginDataDir } from "./server/store";
import { SopService } from "./server/sop-service";
import { paseoSopPort } from "./server/sop-port";
import { createSopTools } from "./server/sop-tools";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export default function contribute(server: PluginServerContext) {
  const persisted = server.registerSettings(settings);
  server.registerSettings(uiSettings);

  const readSettings = async () => {
    const state = await persisted.read();
    return state.status === "ready" ? state.values : null;
  };

  const service = new WorkflowService({
    gitignoreRuntimeState: async () => (await readSettings())?.gitignoreRuntimeState ?? true,
    budgetLimits: async () => {
      const s = await readSettings();
      return { runTokens: s?.budgetTokensPerRun ?? 0, runCostUsd: s?.budgetCostUsdPerRun ?? 0, pause: s?.pauseOnBudget ?? false };
    },
    timeoutMinutes: async () => (await readSettings())?.stageTimeoutMin ?? 30,
  });
  const tools = createTools(service);

  // SOP projects (CR-004): every session under a project bound to an SOP gets the SOP tools (A1); the plugin's
  // own scope-judge session is excluded (review-closure-2 Z5). v0.1 team members keep the tools above.
  let latestPaseo: PluginHandlerContext["paseo"] | null = null;
  const sopPort = paseoSopPort(() => latestPaseo);
  const sopService = new SopService({ port: () => (latestPaseo ? sopPort : null) });
  const sopTools = createSopTools(sopService, () => sopPort.listSessions());
  let sopRecovered = false;
  const seePaseo = (paseo: PluginHandlerContext["paseo"]) => {
    latestPaseo = paseo;
    if (!sopRecovered) {
      sopRecovered = true;
      void sopService.recover().catch((error) => console.error(`[team-workflow] SOP recover: ${error instanceof Error ? error.message : String(error)}`));
    }
  };

  registerRpc(server, service, {
    defaultProvider: async () => (await readSettings())?.defaultProvider ?? "claude/opus",
  });

  // 版本检查与在线更新（CR-003）
  const startup = server as unknown as { directory?: string };
  const version = VersionService.readCurrent(startup.directory).then((current) => {
    const service = new VersionService(pluginDataDir(), current);
    service.start();
    return service;
  });
  server.handle(versionState, async ({ refresh }) => (await version).state(refresh));
  server.handle(versionUpdate, async ({ tag }) => (await version).update(tag));

  // Agents bound to a role get the workflow tools; everyone else is untouched.
  const removeOpenHook = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    if (request.purpose === "history") return;
    service.usePaseo(paseo);
    seePaseo(paseo);
    void service.recover().catch(() => undefined);
    const ctx = await service.resolveAgent(request.agentId);
    if (!ctx) {
      if (request.labels["team-workflow/role"] === "scope-judge") return;
      const place = await sopService.placeOf(request.cwd).catch(() => null);
      if (!place) return;
      console.log(`[team-workflow] inject ${sopTools.length} SOP tools → agent ${request.agentId} (${place.project.name} / ${place.node?.id ?? "总控"})`);
      return { ...request, tools: [...request.tools, ...sopTools] };
    }
    // Only team members get workflow tools; a temporary session stays untouched even if an old binding points at it.
    if (!isTeamMember(ctx.project, request.labels)) {
      console.log(`[team-workflow] skip tools for non-member agent ${request.agentId} (${ctx.project.name} / ${ctx.roleKey})`);
      return;
    }
    const injected = toolsForRole(tools, ctx.project, ctx.roleKey);
    console.log(`[team-workflow] inject ${injected.length} tools → agent ${request.agentId} (${ctx.project.name} / ${ctx.roleKey})`);
    return { ...request, tools: [...request.tools, ...injected] };
  });

  // Unbind a role whose agent was archived outside the plugin so the binding check stays honest.
  // M2 B1/B4: track member turns; when one ends, add its usage and check what it still owes.
  const removeTurnStart = server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    service.usePaseo(paseo);
    seePaseo(paseo);
    service.turnStarted(agent.id);
  });
  const removeTurnEnd = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    service.usePaseo(paseo);
    try {
      await service.turnEnded(agent.id, outcome.kind === "failed" ? { kind: "failed", error: outcome.error.message } : outcome.kind === "canceled" ? { kind: "canceled" } : { kind: "completed" });
    } catch (error) {
      console.error(`[team-workflow] turn end ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    // A canceled turn was stopped on purpose (pause, abort, reassign): no reminder.
    if (outcome.kind !== "canceled") {
      seePaseo(paseo);
      await sopService.turnEnded(agent.id).catch((error) => console.error(`[team-workflow] SOP turn end ${agent.id}: ${error instanceof Error ? error.message : String(error)}`));
    }
  });

  // M5: a member's workspace archived mid-run.
  const removeWorkspaceArchiveHook = server.addHook("workspace.archive.after", async ({ workspace }, { paseo }) => {
    service.usePaseo(paseo);
    await service.workspaceArchived(workspace.id, workspace.name);
  });

  // M2 B2: the watchdog only reads and writes run files, so it needs no live connection.
  const watchdog = setInterval(() => {
    void service.checkTimeouts().catch((error) => console.error(`[team-workflow] watchdog: ${error instanceof Error ? error.message : String(error)}`));
  }, 60_000);

  const removeArchiveHook = server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
    service.usePaseo(paseo);
    const ctx = await service.resolveAgent(agent.id);
    if (!ctx) return;
    await service.updateProject(ctx.project.id, (project) => ({
      ...project,
      roles: { ...project.roles, [ctx.roleKey]: { ...project.roles[ctx.roleKey]!, agentId: undefined } },
    }));
    if (ctx.run) await service.appendEvent(ctx.project.id, ctx.run.id, { level: "warn", type: "role.unbound", role: ctx.roleKey, message: `角色「${ctx.project.roles[ctx.roleKey]?.name}」的 Agent 已归档，绑定已解除` });
  });

  console.log("[team-workflow] server ready");
  return async () => {
    clearInterval(watchdog);
    (await version).stop();
    removeOpenHook();
    removeTurnStart();
    removeTurnEnd();
    removeArchiveHook();
    removeWorkspaceArchiveHook();
  };
}
