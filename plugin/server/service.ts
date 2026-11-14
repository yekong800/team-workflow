import path from "node:path";
import {
  featureDir,
  type BugStatus,
  type NewEvent,
  type ProjectConfig,
  type RegistryEntry,
  type ReportedBug,
  type Run,
  type StageDef,
  slugify,
} from "../shared/model";
import { buildProjectConfig } from "../shared/pipeline-template";
import * as engine from "./engine";
import { newId, ProjectStore, RegistryStore } from "./store";

/**
 * Executes engine effects against the outside world. M0 ships a logging dispatcher; M1 replaces it
 * with one that sends prompts to role agents through the Paseo SDK.
 */
export interface Dispatcher {
  dispatch(input: { project: ProjectConfig; run: Run; stage: StageDef; feedback?: string }): Promise<void>;
  notify(input: { project: ProjectConfig; run: Run; effect: engine.Effect }): Promise<void>;
}

export const loggingDispatcher: Dispatcher = {
  async dispatch({ run, stage }) {
    console.log(`[team-workflow] dispatch ${run.id} stage=${stage.id} role=${stage.role} (no agent dispatcher configured)`);
  },
  async notify({ run, effect }) {
    console.log(`[team-workflow] ${run.id} effect=${effect.kind}`);
  },
};

export interface ServiceOptions {
  registry?: RegistryStore;
  dispatcher?: Dispatcher;
  now?: () => string;
  gitignoreRuntimeState?: () => Promise<boolean>;
}

export class WorkflowService {
  private readonly registry: RegistryStore;
  private dispatcher: Dispatcher;
  private readonly now: () => string;
  private readonly gitignoreRuntimeState: () => Promise<boolean>;
  /** One queue per project keeps transitions serial even when hooks and RPCs overlap. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly storeCache = new Map<string, ProjectStore>();

  constructor(options: ServiceOptions = {}) {
    this.registry = options.registry ?? new RegistryStore();
    this.dispatcher = options.dispatcher ?? loggingDispatcher;
    this.now = options.now ?? (() => new Date().toISOString());
    this.gitignoreRuntimeState = options.gitignoreRuntimeState ?? (async () => true);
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
      const active = (await store.listRuns()).find((r) => r.status === "running" || r.status === "paused");
      if (active) throw new Error(`项目已有进行中的运行「${active.title}」，请先完成或中止它`);
      const now = this.now();
      const slug = await this.uniqueSlug(store, slugify(input.title, new Date(now)));
      const run = engine.createRun(project, { id: newId("run"), featureSlug: slug, title: input.title.trim(), description: input.description, now });
      await store.writeProjectFile(
        `${featureDir(project, slug)}/README.md`,
        `# ${run.title}\n\n运行 ID：${run.id}\n创建时间：${now}\n\n## 需求描述\n\n${run.description || "（无）"}\n`,
      );
      await store.writeRun(run);
      return this.apply(store, project, run, (p, r) => engine.start(p, r, this.now()));
    });
  }

  private async uniqueSlug(store: ProjectStore, base: string): Promise<string> {
    const taken = new Set((await store.listRuns()).map((r) => r.featureSlug));
    if (!taken.has(base)) return base;
    for (let i = 2; i < 1000; i += 1) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
    throw new Error("Could not allocate a feature slug");
  }

  async control(projectId: string, runId: string, action: "pause" | "resume" | "abort"): Promise<Run> {
    return this.transition(projectId, runId, (p, r) => {
      const now = this.now();
      if (action === "pause") return engine.pauseRun(r, now);
      if (action === "resume") return engine.resumeRun(p, r, now);
      return engine.abortRun(r, now);
    });
  }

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

  async updateBug(projectId: string, runId: string, input: { bugId: string; status: BugStatus; by: string; note?: string }): Promise<Run> {
    const run = await this.transition(projectId, runId, (_p, r) => engine.updateBug(r, { ...input, now: this.now() }));
    await this.writeBugList(projectId, run);
    return run;
  }

  /** The running test stage of a run, if any. Used by the bug-report tool to find its stage. */
  runningStageForRole(project: ProjectConfig, run: Run, role: string, kind?: StageDef["kind"]): StageDef | null {
    for (const def of [...project.pipeline.stages, ...run.dynamicStages]) {
      if (def.role !== role) continue;
      if (kind && def.kind !== kind) continue;
      if (run.stages[def.id]?.status === "running") return def;
    }
    return null;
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

  private async transition(
    projectId: string,
    runId: string,
    step: (project: ProjectConfig, run: Run) => engine.Transition,
  ): Promise<Run> {
    return this.enqueue(projectId, async () => {
      const { store, project } = await this.requireProject(projectId);
      const run = await store.readRun(runId);
      if (!run) throw new Error(`Unknown run: ${runId}`);
      return this.apply(store, project, run, step);
    });
  }

  /** Runs one transition, persists, then executes effects. Effects failing never lose state. */
  private async apply(
    store: ProjectStore,
    project: ProjectConfig,
    run: Run,
    step: (project: ProjectConfig, run: Run) => engine.Transition,
  ): Promise<Run> {
    const result = step(project, run);
    await store.writeRun(result.run);
    await store.appendEvents(result.run.id, result.events);

    for (const effect of result.effects) {
      try {
        if (effect.kind === "dispatch") {
          const stage = engine.stageDef(project, result.run, effect.stageId);
          await this.dispatcher.dispatch({ project, run: result.run, stage, feedback: effect.feedback });
        } else {
          await this.dispatcher.notify({ project, run: result.run, effect });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[team-workflow] effect ${effect.kind} failed for ${result.run.id}: ${message}`);
        await store.appendEvents(result.run.id, [
          { at: this.now(), runId: result.run.id, level: "error", type: "effect.failed", message: `执行 ${effect.kind} 失败：${message}`, stageId: "stageId" in effect ? effect.stageId : undefined },
        ]);
      }
    }
    return result.run;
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
