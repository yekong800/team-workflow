import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerRpc } from "./server/rpc";
import { WorkflowService } from "./server/service";
import { createTools, toolsForRole } from "./server/tools";
import { isTeamMember } from "./shared/agent-scope";
import { settings, uiSettings } from "./shared/settings";
import { versionState, versionUpdate } from "./shared/version";
import { VersionService } from "./server/version";
import { pluginDataDir, ProjectStore } from "./server/store";
import { SopService } from "./server/sop-service";
import { paseoJudgePort, paseoSopPort, paseoWorkspacePort } from "./server/sop-port";
import { ScopeJudge } from "./server/sop-judge";
import { checkSopProject, createSopProject, repairSopProject } from "./server/sop-project";
import { canonicalPath, guardReason, writeTarget } from "./server/sop-guard";
import { parseSopText } from "./server/sop-file";
import { planProject, rulesText } from "./shared/sop-project";
import { sopBuiltins, sopProjectCheck, sopProjectCreate, sopProjectPlan, sopProjectRepair } from "./shared/sop-rpc";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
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
  const judge = new ScopeJudge({ port: () => (latestPaseo ? paseoJudgePort(() => latestPaseo) : null), dataDir: pluginDataDir() });
  const sopTools = createSopTools(sopService, () => sopPort.listSessions(), judge);
  const workspacePort = paseoWorkspacePort(() => latestPaseo);

  // The plugin's own tools only change workflow state; decisions inside them are checked against the user's own
  // words. In Claude's default mode every tool call otherwise waits for a click (tech-sop-evaluation 7.6), so the
  // plugin approves its own tools: pre-approved for new sessions, answered for sessions already open.
  const ownTools = new Set([...sopTools, ...tools.common, ...tools.upstream].map((t) => t.name));
  const ownToolOf = (name: string) => {
    const m = name.match(/^mcp__paseo__(.+)$/);
    const tool = m ? m[1]! : name;
    return ownTools.has(tool) ? tool : null;
  };

  // Built-in SOPs ship in <plugin>/sops (F-SOP-9). The daemon passes the plugin directory at startup.
  const pluginDir = (server as unknown as { directory?: string }).directory ?? null;
  const loadBuiltin = async (file: string) => {
    if (!pluginDir) throw new Error("找不到插件目录，内置流程不可用");
    if (file.includes("/") || !file.endsWith(".sop.yaml")) throw new Error(`内置流程文件名不对：${file}`);
    const parsed = parseSopText(await readFile(path.join(pluginDir, "sops", file), "utf8"), "yaml");
    if (!parsed.ok) throw new Error(`内置流程有错误：${parsed.errors.map((e) => e.message).join("；")}`);
    return parsed.sop;
  };
  server.handle(sopBuiltins, async (_input, ctx) => {
    seePaseo(ctx.paseo);
    const files = pluginDir ? (await readdir(path.join(pluginDir, "sops")).catch(() => [])).filter((f) => f.endsWith(".sop.yaml")) : [];
    const sops = [];
    for (const file of files) {
      const sop = await loadBuiltin(file).catch(() => null);
      if (sop) sops.push({ file, id: sop.id, name: sop.name, version: sop.version, category: sop.category, optional: sop.nodes.filter((n) => n.optional).map((n) => ({ id: n.id, name: n.name })) });
    }
    return { sops };
  });
  server.handle(sopProjectPlan, async (input, ctx) => {
    seePaseo(ctx.paseo);
    const plan = planProject({ ...input, sop: await loadBuiltin(input.builtin) });
    return { root: plan.root, nodes: plan.nodes, problems: plan.problems };
  });
  server.handle(sopProjectCreate, async (input, ctx) => {
    seePaseo(ctx.paseo);
    const sop = await loadBuiltin(input.builtin);
    const fullSop = { ...sop, nodes: sop.nodes.map((n) => (n.workspace && input.dirs?.[n.id] ? { ...n, workspace: { ...n.workspace, path: input.dirs[n.id]! } } : n)) };
    return createSopProject({ ...input, sop, fullSop }, { workspaces: latestPaseo ? workspacePort : null });
  });
  const sopProjectById = async (projectId: string) => {
    const found = (await sopService.sopProjects()).find((p) => p.project.id === projectId);
    if (!found) throw new Error(`没有绑定流程的工程：${projectId}`);
    return { ...found, sop: await sopService.loadSop(found.store, found.project) };
  };
  server.handle(sopProjectCheck, async ({ projectId }, ctx) => {
    seePaseo(ctx.paseo);
    const { project, sop } = await sopProjectById(projectId);
    return { problems: await checkSopProject(project, sop, latestPaseo ? workspacePort : null), judgeFailures: judge.failureCount(projectId) };
  });
  server.handle(sopProjectRepair, async ({ projectId }, ctx) => {
    seePaseo(ctx.paseo);
    const { project, sop } = await sopProjectById(projectId);
    const steps = await repairSopProject(project, sop, latestPaseo ? workspacePort : null);
    // Remember the (re)created workspaces in the binding.
    if (latestPaseo) {
      const all = await workspacePort.list().catch(() => []);
      const { realpath } = await import("node:fs/promises");
      const real = async (p: string) => realpath(p).catch(() => p);
      const byDir = new Map<string, { workspaceId: string; projectId: string | null }>();
      for (const w of all) if (!w.archived) byDir.set(await real(w.dir), w);
      const store = new ProjectStore(project.rootPath);
      const fresh = await store.readProject();
      if (fresh?.sop) {
        const workspaces = { ...fresh.sop.workspaces };
        for (const n of sop.nodes.filter((x) => x.workspace)) {
          const dir = fresh.sop.workspaces[n.id]?.dir ?? n.workspace!.path;
          workspaces[n.id] = { dir, workspaceId: byDir.get(await real(path.join(project.rootPath, dir)))?.workspaceId ?? null };
        }
        const rootWs = byDir.get(await real(project.rootPath));
        await store.writeProject({ ...fresh, sop: { ...fresh.sop, workspaces, ...(rootWs?.projectId ? { paseoProjectId: rootWs.projectId } : {}) }, updatedAt: new Date().toISOString() });
      }
    }
    return { steps };
  });

  // F-WS-5: a session created inside an SOP project gets its node's rules (or the root's) in the system prompt.
  const removeCreateHook = server.addHook("agent.create.before", async ({ request }, { paseo }) => {
    seePaseo(paseo);
    const cwd = request.config.cwd;
    const place = await sopService.placeOf(cwd).catch(() => null);
    if (!place) return;
    const sop = await sopService.loadSop(place.store, place.project).catch(() => null);
    if (!sop) return;
    const rules = rulesText(place.project.name, sop, place.node);
    console.log(`[team-workflow] system prompt + SOP rules → new session in ${cwd} (${place.node?.id ?? "总控"})`);
    const preapproved = [...(request.config.toolPolicy?.preapproved ?? []), ...sopTools.map((t) => ({ kind: "mcp" as const, server: "paseo", tool: t.name }))];
    return { ...request, config: { ...request.config, systemPrompt: [request.config.systemPrompt, rules].filter(Boolean).join("\n\n"), toolPolicy: { preapproved } } };
  });

  // F-WS-6: refuse file writes outside the session's workspace (only reached in modes that ask permission).
  const removePermissionHook = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    seePaseo(paseo);
    const own = ownToolOf(request.name);
    if (own) {
      const place = await sopService.placeOf(agent.cwd).catch(() => null);
      const member = !place && (await service.resolveAgent(agent.id).catch(() => null));
      if (place || member) {
        await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "allow" } }).catch((error) => console.error(`[team-workflow] allow ${own} failed: ${error instanceof Error ? error.message : String(error)}`));
        return;
      }
    }
    const target = writeTarget({ name: request.name, input: (request.input ?? null) as Record<string, unknown> | null });
    if (!target) return;
    const place = await sopService.placeOf(agent.cwd).catch(() => null);
    if (!place) return;
    const sop = await sopService.loadSop(place.store, place.project).catch(() => null);
    if (!sop) return;
    const dirs = Object.fromEntries(Object.entries(place.project.sop?.workspaces ?? {}).map(([k, v]) => [k, v.dir]));
    const reason = guardReason({ root: await canonicalPath(place.project.rootPath), sop, dirs, node: place.node, cwd: await canonicalPath(agent.cwd), target: await canonicalPath(path.resolve(agent.cwd, target)) });
    if (!reason) return;
    console.log(`[team-workflow] deny write ${target} from ${agent.id}: ${reason}`);
    await paseo.agents.ref(agent.id).respondToPermission({ requestId: request.id, response: { behavior: "deny", message: reason } }).catch((error) => console.error(`[team-workflow] deny failed: ${error instanceof Error ? error.message : String(error)}`));
  });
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
    removeCreateHook();
    removePermissionHook();
    removeTurnStart();
    removeTurnEnd();
    removeArchiveHook();
    removeWorkspaceArchiveHook();
  };
}
