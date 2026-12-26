import path from "node:path";
import {
  downstreamRoles,
  featureDir,
  leadRole,
  projectMode,
  type BugStatus,
  type NewEvent,
  type ProjectConfig,
  type RegistryEntry,
  type ReportedBug,
  type Run,
  type StageDef,
  slugify,
} from "../shared/model";
import { describeBindingProblems, staticBindingProblems } from "../shared/bindings";
import { buildProjectConfig } from "../shared/pipeline-template";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { isTeamMember } from "../shared/agent-scope";
import { loggingDispatcher, PaseoDispatcher, paseoPort, type AgentPort, type Dispatcher } from "./dispatcher";
import * as engine from "./engine";
import * as ledger from "./ledger";
import * as prompts from "./prompts";
import { newId, ProjectStore, RegistryStore } from "./store";
import * as watch from "./watch";

export type { Dispatcher } from "./dispatcher";
export { loggingDispatcher } from "./dispatcher";

type AnyEffect = engine.Effect | ledger.LedgerEffect | watch.WatchEffect;
type AnyTransition = { run: Run; effects: AnyEffect[]; events: NewEvent[] };

/** Not finished: running, paused, or waiting for a human. */
const isInProgress = (run: Run) => run.status === "running" || run.status === "paused" || run.status === "needs_human";

export interface ServiceOptions {
  registry?: RegistryStore;
  dispatcher?: Dispatcher;
  /** Live access to member sessions; defaults to the latest Paseo connection seen (see `usePaseo`). */
  port?: AgentPort;
  now?: () => string;
  gitignoreRuntimeState?: () => Promise<boolean>;
  /** Run budgets from settings (M2 B4). */
  budgetLimits?: () => Promise<watch.BudgetLimits>;
  /** Default minutes of silence before the watchdog warns; 0 disables (M2 B2). */
  timeoutMinutes?: () => Promise<number>;
}

/** Where a calling agent sits: its project, role, and the run it is working on, if any. */
export interface AgentContext {
  project: ProjectConfig;
  roleKey: string;
  run: Run | null;
}

export class WorkflowService {
  private readonly registry: RegistryStore;
  private dispatcher: Dispatcher;
  private readonly now: () => string;
  private readonly gitignoreRuntimeState: () => Promise<boolean>;
  /** One queue per project keeps transitions serial even when hooks and RPCs overlap. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly storeCache = new Map<string, ProjectStore>();
  private readonly port: AgentPort;
  private paseo: PluginHandlerContext["paseo"] | null = null;
  private readonly budgetLimits: () => Promise<watch.BudgetLimits>;
  private readonly timeoutMinutes: () => Promise<number>;
  /** When each member's current turn started, from the turn-start hook. Memory only. */
  private readonly turnStarts = new Map<string, string>();
  private recovered = false;

  constructor(options: ServiceOptions = {}) {
    this.registry = options.registry ?? new RegistryStore();
    this.dispatcher = options.dispatcher ?? loggingDispatcher;
    this.now = options.now ?? (() => new Date().toISOString());
    this.gitignoreRuntimeState = options.gitignoreRuntimeState ?? (async () => true);
    this.port = options.port ?? paseoPort(() => this.paseo);
    this.budgetLimits = options.budgetLimits ?? (async () => ({ runTokens: 0, runCostUsd: 0, pause: false }));
    this.timeoutMinutes = options.timeoutMinutes ?? (async () => 0);
  }

  /**
   * Called with the SDK connection of every RPC, hook and tool call. Keeps the latest for timers and
   * deferred work, and installs the real dispatcher the first time.
   */
  usePaseo(paseo: PluginHandlerContext["paseo"]): void {
    this.paseo = paseo;
    if (this.dispatcher === loggingDispatcher) this.dispatcher = new PaseoDispatcher(this.port.send, this.port.card?.bind(this.port));
  }

  /** Whether a live connection has been seen since the plugin started. */
  get connected(): boolean {
    return this.paseo !== null;
  }

  setDispatcher(dispatcher: Dispatcher): void {
    this.dispatcher = dispatcher;
  }


  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------

  async listProjects(): Promise<RegistryEntry[]> {
    return (await this.registry.read()).projects.sort((a, b) => (a.addedAt < b.addedAt ? 1 : -1));
  }

  private async entry(projectId: string): Promise<RegistryEntry> {
    const found = (await this.registry.read()).projects.find((p) => p.id === projectId);
    if (!found) throw new Error(`Unknown project: ${projectId}`);
    return found;
  }

  async storeFor(projectId: string): Promise<ProjectStore> {
    const cached = this.storeCache.get(projectId);
    if (cached) return cached;
    const entry = await this.entry(projectId);
    const store = new ProjectStore(entry.rootPath);
    this.storeCache.set(projectId, store);
    return store;
  }

  async getProject(projectId: string): Promise<ProjectConfig | null> {
    const store = await this.storeFor(projectId);
    return store.readProject();
  }

  async requireProject(projectId: string): Promise<{ store: ProjectStore; project: ProjectConfig }> {
    const store = await this.storeFor(projectId);
    const project = await store.readProject();
    if (!project) throw new Error(`Project ${projectId} has no .team-workflow/project.json`);
    return { store, project };
  }

  async initProject(input: {
    rootPath: string;
    name?: string;
    modules: Record<string, string>;
    providers?: Record<string, string>;
    defaultProvider?: string;
    lead?: boolean;
  }): Promise<ProjectConfig> {
    const rootPath = path.resolve(input.rootPath);
    const store = new ProjectStore(rootPath);
    const existing = await store.readProject();
    const now = this.now();
    const project = existing
      ? { ...existing, modules: Object.fromEntries(Object.entries(input.modules).map(([k, dir]) => [k, { ...existing.modules[k], dir }])), updatedAt: now }
      : buildProjectConfig({
          id: newId("prj"),
          name: input.name?.trim() || path.basename(rootPath),
          rootPath,
          modules: input.modules,
          providers: input.providers,
          defaultProvider: input.defaultProvider,
          lead: input.lead,
          now,
        });
    await store.ensureLayout(await this.gitignoreRuntimeState());
    await store.writeProject(project);
    await this.registry.upsert({ id: project.id, rootPath, name: project.name, addedAt: now });
    this.storeCache.set(project.id, store);
    return project;
  }

  async updateProject(projectId: string, update: (project: ProjectConfig) => ProjectConfig): Promise<ProjectConfig> {
    return this.enqueue(projectId, async () => {
      const { store, project } = await this.requireProject(projectId);
      const next = { ...update(project), updatedAt: this.now() };
      await store.writeProject(next);
      return next;
    });
  }

  async removeProject(projectId: string): Promise<boolean> {
    await this.registry.remove(projectId);
    this.storeCache.delete(projectId);
    return true;
  }

  /** Finds which project and role an agent is bound to. Used by hooks and tools. */
  async resolveAgent(agentId: string): Promise<AgentContext | null> {
    for (const entry of await this.listProjects()) {
      let project: ProjectConfig | null;
      try {
        project = await (await this.storeFor(entry.id)).readProject();
      } catch {
        continue;
      }
      if (!project) continue;
      const roleKey = Object.entries(project.roles).find(([, r]) => r.agentId === agentId)?.[0];
      if (!roleKey) continue;
      return { project, roleKey, run: await this.activeRun(project.id) };
    }
    return null;
  }

  async activeRun(projectId: string): Promise<Run | null> {
    const runs = await this.listRuns(projectId);
    return runs.find((r) => r.status === "running") ?? runs.find((r) => r.status === "paused" || r.status === "needs_human") ?? null;
  }

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  async listRuns(projectId: string): Promise<Run[]> {
    const store = await this.storeFor(projectId);
    return store.listRuns();
  }

  async getRun(projectId: string, runId: string): Promise<Run | null> {
    const store = await this.storeFor(projectId);
    return store.readRun(runId);
  }

  async createRun(projectId: string, input: { title: string; description?: string }): Promise<Run> {
    return this.enqueue(projectId, async () => {
      const { store, project } = await this.requireProject(projectId);
      const unbound = staticBindingProblems(project);
      if (unbound.length) throw new Error(`无法启动：${describeBindingProblems(unbound)}`);
      // A run waiting for a human is still in progress (handled in its session); counting it keeps one active run,
      // so member tools resolving `activeRun` can't report into the wrong run.
      const active = (await store.listRuns()).find(isInProgress);
      if (active) throw new Error(`项目已有进行中的运行「${active.title}」，请先完成或中止它`);
      const now = this.now();
      const slug = await this.uniqueSlug(store, slugify(input.title, new Date(now)));
      const mode = projectMode(project);
      const run: Run = { ...engine.createRun(project, { id: newId("run"), featureSlug: slug, title: input.title.trim(), description: input.description, now }), mode };
      await store.writeProjectFile(
        `${featureDir(project, slug)}/README.md`,
        `# ${run.title}\n\n运行 ID：${run.id}\n创建时间：${now}\n模式：${mode === "lead" ? "项目负责人派发" : "插件托管"}\n\n## 需求描述\n\n${run.description || "（无）"}\n`,
      );
      await store.writeRun(run);
      return this.apply(store, project, run, (p, r) => (mode === "lead" ? ledger.kickoff(p, r, this.now()) : engine.start(p, r, this.now())));
    });
  }

  private async uniqueSlug(store: ProjectStore, base: string): Promise<string> {
    const taken = new Set((await store.listRuns()).map((r) => r.featureSlug));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
    throw new Error("Could not allocate a feature slug");
  }

  async control(projectId: string, runId: string, action: "pause" | "resume" | "abort"): Promise<Run> {
    const before = await this.getRun(projectId, runId);
    if (action === "resume") {
      // Data written before the createRun check counted needs_human may hold two open runs; never let both run.
      const other = (await this.listRuns(projectId)).find((r) => r.id !== runId && isInProgress(r));
      if (other) throw new Error(`项目还有进行中的运行「${other.title}」，请先完成或中止它，再继续这个运行`);
    }
    const run = await this.transition(projectId, runId, (p, r) => {
      const now = this.now();
      if (action === "pause") return engine.pauseRun(r, now);
      if (action === "abort") return engine.abortRun(r, now);
      if (r.mode === "lead") {
        // Lead mode has nothing to auto-dispatch; members pick up where they were (see resumeMembers).
        if (r.status !== "paused" && r.status !== "needs_human") throw new engine.EngineError(`Run is ${r.status}, expected paused or needs_human`);
        const resumed: Run = { ...r, status: "running", statusReason: undefined, endedAt: undefined, leadNudges: 0, updatedAt: now };
        return { run: resumed, effects: [], events: [{ at: now, runId: r.id, level: "info", type: "run.resumed", message: "运行继续" }] };
      }
      return engine.resumeRun(p, r, now);
    });
    if (action === "pause" || action === "abort") {
      // B6: pausing or aborting also stops what members are doing for this run.
      const { project } = await this.requireProject(projectId);
      await this.stopTurns(project, before ?? run);
    } else if (run.mode === "lead") {
      await this.resumeMembers(projectId, run);
    }
    return run;
  }

  /** Interrupts the running turns of the members working on a run; records how many were stopped. */
  private async stopTurns(project: ProjectConfig, run: Run): Promise<number> {
    let stopped = 0;
    const failures: string[] = [];
    for (const role of watch.workingRoles(project, run)) {
      const agentId = project.roles[role]?.agentId;
      if (!agentId) continue;
      try {
        const state = await this.port.inspect(agentId);
        if (!state.exists || state.archived || !state.busy) continue;
        await this.port.interrupt(agentId);
        stopped += 1;
      } catch (error) {
        failures.push(`${project.roles[role]?.name ?? role}：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (stopped || failures.length) {
      await this.appendEvent(project.id, run.id, {
        level: failures.length ? "warn" : "info",
        type: "turns.stopped",
        message: [stopped ? `已停止 ${stopped} 个成员的当前回合` : "", failures.length ? `未能停止：${failures.join("；")}` : ""].filter(Boolean).join("；"),
      });
    }
    return stopped;
  }

  /** After a lead-mode run resumes: assignees continue their open tasks; with none open, the lead looks again. */
  private async resumeMembers(projectId: string, run: Run): Promise<void> {
    const { project } = await this.requireProject(projectId);
    const open = run.tasks.filter((t) => t.status === "assigned");
    const lead = leadRole(project);
    const targets: { role: string; task: Run["tasks"][number] | null }[] = open.length ? open.map((t) => ({ role: t.toRole, task: t })) : lead ? [{ role: lead, task: null }] : [];
    for (const { role, task } of targets) {
      try {
        await this.dispatcher.resume({ project, run, role, task });
      } catch (error) {
        await this.appendEvent(projectId, run.id, { level: "error", type: "effect.failed", role, message: `通知 ${project.roles[role]?.name ?? role} 继续失败：${error instanceof Error ? error.message : String(error)}` });
      }
    }
  }

  // ---- managed mode (stage driven) ----

  async completeStage(projectId: string, runId: string, input: { stageId: string; summary?: string; artifacts?: string[]; by?: string }): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.completeStage(p, r, { ...input, now: this.now() }));
  }

  async approveStage(projectId: string, runId: string, stageId: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.approveStage(p, r, { stageId, now: this.now() }));
  }

  async rejectStage(projectId: string, runId: string, stageId: string, feedback: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.rejectStage(p, r, { stageId, feedback, now: this.now() }));
  }

  async retryStage(projectId: string, runId: string, stageId: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.retryStage(p, r, { stageId, now: this.now() }));
  }

  async blockStage(projectId: string, runId: string, stageId: string, reason: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.blockStage(p, r, { stageId, reason, now: this.now() }));
  }

  async failStage(projectId: string, runId: string, stageId: string, error: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => engine.failStage(p, r, { stageId, error, now: this.now() }));
  }

  async reportBugs(projectId: string, runId: string, input: { stageId: string; bugs: ReportedBug[]; by: string }): Promise<Run> {
    const run = await this.transition(projectId, runId, (p, r) => engine.reportBugs(p, r, { ...input, now: this.now() }));
    await this.writeBugList(projectId, run);
    return run;
  }

  /** The running test stage of a run, if any. Used by the bug-report RPC in managed mode. */
  runningStageForRole(project: ProjectConfig, run: Run, role: string, kind?: StageDef["kind"]): StageDef | null {
    for (const def of [...project.pipeline.stages, ...run.dynamicStages]) {
      if (def.role !== role) continue;
      if (kind && def.kind !== kind) continue;
      if (run.stages[def.id]?.status === "running") return def;
    }
    return null;
  }

  // ---- lead mode (task driven) ----

  async assignTasks(projectId: string, runId: string, input: { fromRole: string; tasks: ledger.AssignInput[] }): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.assignTasks(p, r, { ...input, now: this.now() }));
  }

  async reportTask(projectId: string, runId: string, input: { role: string; taskId?: string; summary: string; artifacts?: string[]; status?: "done" | "partial" }): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.reportTask(p, r, { ...input, now: this.now() }));
  }

  async approveTask(projectId: string, runId: string, taskId: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.approveTask(p, r, { taskId, now: this.now() }));
  }

  async rejectTask(projectId: string, runId: string, taskId: string, feedback: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.rejectTask(p, r, { taskId, feedback, now: this.now() }));
  }

  async blockTask(projectId: string, runId: string, role: string, reason: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.blockTask(p, r, { role, reason, now: this.now() }));
  }

  async ask(projectId: string, runId: string, role: string, question: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.askUpstream(p, r, { role, question, now: this.now() }));
  }

  /** `by` is the answering role key or "user". */
  async answer(projectId: string, runId: string, input: { by: string; questionId?: string; answer: string; fromRole?: string }): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.answerQuestion(p, r, { ...input, now: this.now() }));
  }

  async redispatchTask(projectId: string, runId: string, taskId: string): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => ledger.redispatchTask(p, r, { taskId, now: this.now() }));
  }

  /** Managed mode: the role reports its running stage through workflow_report. */
  async reportStage(projectId: string, runId: string, input: { role: string; summary: string; artifacts?: string[] }): Promise<Run> {
    const { project } = await this.requireProject(projectId);
    const run = await this.getRun(projectId, runId);
    if (!run) throw new Error(`Unknown run: ${runId}`);
    const stage = this.runningStageForRole(project, run, input.role);
    if (!stage) throw new Error("你当前没有运行中的阶段");
    return this.completeStage(projectId, runId, { stageId: stage.id, summary: input.summary, artifacts: input.artifacts, by: input.role });
  }

  // ---- M2: turns, watchdog, recovery ----

  /**
   * A Paseo workspace was archived (M5): warn active runs whose working members lived in it. Their
   * sessions are usually archived with it, which the archive hook unbinds separately.
   */
  async workspaceArchived(workspaceId: string, name: string | null): Promise<void> {
    for (const entry of await this.listProjects()) {
      try {
        const run = await this.activeRun(entry.id);
        if (!run) continue;
        const { project } = await this.requireProject(entry.id);
        const hit: string[] = [];
        for (const role of watch.workingRoles(project, run)) {
          const agentId = project.roles[role]?.agentId;
          if (!agentId) continue;
          const placement = await this.port.workspaceOf?.(agentId).catch(() => null);
          if (placement === workspaceId) hit.push(project.roles[role]!.name);
        }
        if (hit.length) await this.appendEvent(entry.id, run.id, { level: "warn", type: "workspace.archived", message: `工作区「${name ?? workspaceId}」已归档，正在干活的 ${hit.join("、")} 在里面。它们的会话若已失效，请在团队视图重建并重新发送任务。` });
      } catch (error) {
        console.error(`[team-workflow] workspace archived ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  turnStarted(agentId: string): void {
    this.turnStarts.set(agentId, this.now());
  }

  /**
   * A member's turn ended (B1, B4): add its usage to the active run, then check whether it still owes
   * a report or an answer. Agents that are not bound team members are ignored.
   */
  async turnEnded(agentId: string, outcome: watch.TurnOutcome): Promise<void> {
    const startedAt = this.turnStarts.get(agentId);
    this.turnStarts.delete(agentId);
    const ctx = await this.resolveAgent(agentId);
    if (!ctx?.run || (ctx.run.status !== "running" && ctx.run.status !== "paused")) return;
    const { project, roleKey } = ctx;
    const runId = ctx.run.id;

    let state: Awaited<ReturnType<AgentPort["inspect"]>> | null = null;
    try {
      state = await this.port.inspect(agentId);
    } catch (error) {
      console.error(`[team-workflow] inspect ${agentId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (state && !isTeamMember(project, state.labels)) return;
    if (state?.usage && outcome.kind !== "canceled") {
      const limits = await this.budgetLimits();
      const usage = state.usage;
      await this.transition(project.id, runId, (p, r) => watch.accrueUsage(p, r, { role: roleKey, usage, limits, now: this.now() }));
    }
    await this.transition(project.id, runId, (p, r) => watch.turnEnded(p, r, { role: roleKey, outcome, turnStartedAt: startedAt, now: this.now() }));
  }

  /** Watchdog tick (B2): flags quiet tasks and stages in every project's running run. */
  async checkTimeouts(): Promise<number> {
    const minutes = await this.timeoutMinutes();
    let flagged = 0;
    for (const entry of await this.listProjects()) {
      try {
        const run = await this.activeRun(entry.id);
        if (!run || run.status !== "running") continue;
        await this.enqueue(entry.id, async () => {
          const { store, project } = await this.requireProject(entry.id);
          const current = await store.readRun(run.id);
          if (!current) return;
          const result = watch.checkTimeouts(project, current, { now: this.now(), defaultMinutes: minutes });
          if (!result) return;
          flagged += result.events.length;
          await this.apply(store, project, current, () => result);
        });
      } catch (error) {
        console.error(`[team-workflow] watchdog ${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return flagged;
  }

  /**
   * Startup check (B3), run once after the first live connection: every active run's open work must
   * still have a live team-member session. Problems become warnings with what to do next.
   */
  async recover(): Promise<number> {
    if (this.recovered) return 0;
    this.recovered = true;
    let problems = 0;
    for (const entry of await this.listProjects()) {
      try {
        const run = await this.activeRun(entry.id);
        if (!run) continue;
        const { project } = await this.requireProject(entry.id);
        const lines: string[] = [];
        for (const role of watch.workingRoles(project, run)) {
          const def = project.roles[role]!;
          const work = run.tasks.filter((t) => t.toRole === role && t.status === "assigned").map((t) => t.id).join("、") || (run.mode === "lead" && !def.reportsTo ? "统筹" : "进行中的阶段");
          if (!def.agentId) {
            lines.push(`${def.name}（${work}）没有成员`);
            continue;
          }
          const state = await this.port.inspect(def.agentId);
          if (!state.exists) lines.push(`${def.name}（${work}）的会话已不存在`);
          else if (state.archived) lines.push(`${def.name}（${work}）的会话已归档`);
          else if (!isTeamMember(project, state.labels)) lines.push(`${def.name}（${work}）绑定的不是团队成员`);
        }
        if (!lines.length) continue;
        problems += lines.length;
        await this.appendEvent(project.id, run.id, {
          level: "warn",
          type: "recovery.problems",
          message: `启动检查：${lines.join("；")}。请在团队视图为这些角色重建会话，然后在需求视图对它们的任务点「重新发送」。`,
        });
      } catch (error) {
        console.error(`[team-workflow] recovery ${entry.id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return problems;
  }

  async reportBugsLead(projectId: string, runId: string, input: { role: string; bugs: ReportedBug[] }): Promise<Run> {
    const run = await this.transition(projectId, runId, (p, r) => ledger.reportBugs(p, r, { ...input, now: this.now() }));
    await this.writeBugList(projectId, run);
    return run;
  }

  /** The user (or an upstream role) answers a question; the text goes straight to the role's agent. */
  async sendToRole(projectId: string, runId: string | null, input: { role: string; text: string; from: string }): Promise<void> {
    const { project } = await this.requireProject(projectId);
    const text = input.from === "user" ? prompts.userAnswerPrompt(input.text) : prompts.answerPrompt(project, input.role, input.from, input.text);
    await this.dispatcher.message({ project, role: input.role, text });
    if (runId) await this.appendEvent(projectId, runId, { level: "info", type: "message", role: input.from === "user" ? undefined : input.from, message: `${input.from === "user" ? "用户" : project.roles[input.from]?.name ?? input.from} → ${project.roles[input.role]?.name ?? input.role}：${input.text}` });
  }

  /** Whether a role may assign work, i.e. has downstream roles. */
  canAssign(project: ProjectConfig, role: string): boolean {
    return downstreamRoles(project, role).length > 0;
  }

  async updateBug(projectId: string, runId: string, input: { bugId: string; status: BugStatus; by: string; note?: string }): Promise<Run> {
    const run = await this.transition(projectId, runId, (_p, r) => engine.updateBug(r, { ...input, now: this.now() }));
    await this.writeBugList(projectId, run);
    return run;
  }

  async appendEvent(projectId: string, runId: string, event: Omit<NewEvent, "at" | "runId">): Promise<void> {
    const store = await this.storeFor(projectId);
    await store.appendEvents(runId, [{ ...event, at: this.now(), runId }]);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private enqueue<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(projectId) ?? Promise.resolve();
    const next = previous.then(task, task);
    this.queues.set(projectId, next.catch(() => undefined));
    return next;
  }

  private async transition(projectId: string, runId: string, step: (project: ProjectConfig, run: Run) => AnyTransition): Promise<Run> {
    return this.enqueue(projectId, async () => {
      const { store, project } = await this.requireProject(projectId);
      const run = await store.readRun(runId);
      if (!run) throw new Error(`Unknown run: ${runId}`);
      return this.apply(store, project, run, step);
    });
  }

  /** Runs one transition, persists, then executes effects. Effects failing never lose state. */
  private async apply(store: ProjectStore, project: ProjectConfig, run: Run, step: (project: ProjectConfig, run: Run) => AnyTransition): Promise<Run> {
    const result = step(project, run);
    await store.writeRun(result.run);
    await store.appendEvents(result.run.id, result.events);

    for (const effect of result.effects) {
      try {
        await this.execute(project, result.run, effect);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[team-workflow] effect ${effect.kind} failed for ${result.run.id}: ${message}`);
        // Delivery failures usually mean the member session is gone or its provider is down.
        const hint =
          effect.kind === "task_dispatch"
            ? `。检查该成员的会话和模型是否可用（团队视图可重建会话），然后在需求视图对 ${effect.taskId} 点「重新发送」`
            : effect.kind === "dispatch"
              ? "。检查该成员的会话和模型是否可用，然后在需求视图对该阶段点「从此阶段重跑」"
              : effect.kind === "kickoff" || effect.kind === "forward_report" || effect.kind === "forward_answer" || effect.kind === "nudge"
                ? "。检查该成员的会话和模型是否可用；恢复后可在需求视图给它发消息继续"
                : "";
        await store.appendEvents(result.run.id, [
          { at: this.now(), runId: result.run.id, level: "error", type: "effect.failed", message: `执行 ${effect.kind} 失败：${message}${hint}`, stageId: "stageId" in effect ? effect.stageId : undefined },
        ]);
      }
    }
    return result.run;
  }

  private async execute(project: ProjectConfig, run: Run, effect: AnyEffect): Promise<void> {
    const task = (id: string) => {
      const found = run.tasks.find((t) => t.id === id);
      if (!found) throw new Error(`任务 ${id} 不存在`);
      return found;
    };
    switch (effect.kind) {
      case "dispatch":
        return this.dispatcher.dispatchStage({ project, run, stage: engine.stageDef(project, run, effect.stageId), feedback: effect.feedback });
      case "kickoff":
        return this.dispatcher.kickoff({ project, run, role: effect.role });
      case "task_dispatch":
        return this.dispatcher.dispatchTask({ project, run, task: task(effect.taskId), feedback: effect.feedback });
      case "forward_report":
        return this.dispatcher.forwardReport({ project, run, task: task(effect.taskId) });
      case "forward_progress":
        return this.dispatcher.forwardProgress({ project, run, task: task(effect.taskId) });
      case "forward_question":
        return this.dispatcher.forwardQuestion({ project, run, fromRole: effect.fromRole, toRole: effect.toRole, question: effect.question, questionId: effect.questionId });
      case "forward_answer": {
        const question = run.questions.find((q) => q.id === effect.questionId);
        if (!question) throw new Error(`问题 ${effect.questionId} 不存在`);
        return this.dispatcher.forwardAnswer({ project, run, question });
      }
      case "nudge":
        return this.dispatcher.nudge({ project, run, effect });
      case "stop_turns":
        await this.stopTurns(project, run);
        return;
      default:
        return this.dispatcher.notify({ project, run, effect });
    }
  }

  private async writeBugList(projectId: string, run: Run): Promise<void> {
    const { store, project } = await this.requireProject(projectId);
    const dir = featureDir(project, run.featureSlug);
    await store.writeProjectFile(`${dir}/bug-list.json`, JSON.stringify(run.bugs, null, 2) + "\n");
    const lines = [
      `# Bug 清单 · ${run.title}`,
      "",
      `更新时间：${this.now()} · 轮次 ${run.loop} · 未关闭 ${engine.openBugs(run).length} / ${run.bugs.length}`,
      "",
      "| ID | 级别 | 端 | 状态 | 标题 |",
      "| --- | --- | --- | --- | --- |",
      ...run.bugs.map((b) => `| ${b.id} | ${b.severity} | ${b.platform} | ${b.status} | ${b.title.replace(/\|/g, "\\|")} |`),
      "",
      ...run.bugs.flatMap((b) => [
        `## ${b.id} · ${b.severity} · ${b.platform} · ${b.status}`,
        "",
        `**${b.title}**`,
        "",
        `复现步骤：${b.steps || "—"}`,
        "",
        `预期：${b.expected || "—"}`,
        "",
        `实际：${b.actual || "—"}`,
        ...(b.evidence ? ["", `证据：${b.evidence}`] : []),
        "",
      ]),
    ];
    await store.writeProjectFile(`${dir}/bug-list.md`, lines.join("\n"));
  }
}
