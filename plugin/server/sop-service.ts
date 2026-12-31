import { existsSync } from "node:fs";
import { writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { NewEvent, ProjectConfig, ReportedBug } from "../shared/model";
import { slugify } from "../shared/model";
import { selectOptionalNodes, validateSop, type SopFile, type SopNode } from "../shared/sop";
import type { Executor, SopEvent, SopRun } from "../shared/sop-run";
import { authorises, matchesName, type Reply } from "../shared/sop-replies";
import * as engine from "./sop-engine";
import { parseSopText, sopFormatOf } from "./sop-file";
import * as prompts from "./sop-prompts";
import { newId, ProjectStore, RegistryStore } from "./store";

// Runs SOPs against Paseo sessions (CR-004 ①b). The engine decides; this layer loads and saves runs one project at
// a time, starts ready nodes, and turns effects into messages. Sessions are reached only through SopPort so tests
// can stand in for Paseo.

export interface SessionInfo {
  exists: boolean;
  archived: boolean;
  cwd: string | null;
  title: string | null;
}

export interface SopPort {
  send(agentId: string, text: string): Promise<void>;
  inspect(agentId: string): Promise<SessionInfo>;
  /** Stops a session's current turn. */
  interrupt(agentId: string): Promise<void>;
  /** The session's most recent user messages, oldest first. */
  userMessages(agentId: string, limit: number): Promise<string[]>;
}

export interface SopServiceOptions {
  registry?: RegistryStore;
  port: () => SopPort | null;
  now?: () => string;
}

/** Where a session sits in an SOP project. */
export interface SopPlace {
  project: ProjectConfig;
  store: ProjectStore;
  /** The node whose workspace contains the session's directory; null for the project root (总控). */
  node: SopNode | null;
}

const OPEN: SopRun["status"][] = ["running", "paused", "needs_human"];
const isOpen = (r: SopRun) => OPEN.includes(r.status);

function inside(dir: string, cwd: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(cwd));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export class SopService {
  private readonly registry: RegistryStore;
  private readonly portOf: () => SopPort | null;
  private readonly now: () => string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(options: SopServiceOptions) {
    this.registry = options.registry ?? new RegistryStore();
    this.portOf = options.port;
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private get port(): SopPort {
    const port = this.portOf();
    if (!port) throw new Error("还没有可用的 Paseo 连接（插件刚启动，等任一界面或会话操作后重试）");
    return port;
  }

  // ---------------------------------------------------------------------------
  // Projects and SOPs
  // ---------------------------------------------------------------------------

  async sopProjects(): Promise<{ project: ProjectConfig; store: ProjectStore }[]> {
    const out: { project: ProjectConfig; store: ProjectStore }[] = [];
    for (const entry of (await this.registry.read()).projects) {
      const store = new ProjectStore(entry.rootPath);
      try {
        const project = await store.readProject();
        if (project?.sop) out.push({ project, store });
      } catch (error) {
        console.error(`[team-workflow] skip project ${entry.rootPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return out;
  }

  private async requireProject(projectId: string): Promise<{ project: ProjectConfig; store: ProjectStore }> {
    const found = (await this.sopProjects()).find((p) => p.project.id === projectId);
    if (!found) throw new Error(`没有绑定流程的工程：${projectId}`);
    return found;
  }

  /** A session's place: which SOP project, and which node workspace (or the root). Null outside SOP projects. */
  async placeOf(cwd: string): Promise<SopPlace | null> {
    const candidates = (await this.sopProjects()).filter((p) => inside(p.project.rootPath, cwd));
    // The deepest root wins if projects were ever nested.
    const hit = candidates.sort((a, b) => b.project.rootPath.length - a.project.rootPath.length)[0];
    if (!hit) return null;
    const sop = await this.loadSop(hit.store, hit.project).catch(() => null);
    const node = sop?.nodes.find((n) => n.workspace && inside(path.join(hit.project.rootPath, this.dirOf(hit.project, n)), cwd)) ?? null;
    return { ...hit, node };
  }

  private dirOf(project: ProjectConfig, node: SopNode): string {
    return project.sop?.workspaces[node.id]?.dir ?? node.workspace!.path;
  }

  /** The project's SOP copy with its optional-node selection applied. */
  async loadSop(store: ProjectStore, project: ProjectConfig): Promise<SopFile> {
    const binding = project.sop;
    if (!binding) throw new Error("这个工程没有绑定流程");
    const format = sopFormatOf(binding.file);
    if (!format) throw new Error(`流程副本文件类型不对：${binding.file}`);
    const parsed = parseSopText(await store.readSopCopy(binding.file), format);
    if (!parsed.ok) throw new Error(`工程的流程副本有错误：${parsed.errors.map((e) => `${e.path} ${e.message}`).join("；")}`);
    const sop = selectOptionalNodes(parsed.sop, binding.selected);
    const issues = validateSop(sop);
    if (issues.length) throw new Error(`工程的流程副本校验不通过：${issues.map((e) => `${e.path} ${e.message}`).join("；")}`);
    return sop;
  }

  async listRuns(projectId: string): Promise<SopRun[]> {
    return (await this.requireProject(projectId)).store.listSopRuns();
  }

  async getRun(projectId: string, runId: string): Promise<SopRun | null> {
    return (await this.requireProject(projectId)).store.readSopRun(runId);
  }

  // ---------------------------------------------------------------------------
  // Starting a run (F-CHAT-6)
  // ---------------------------------------------------------------------------

  /** Problems with the executors: every AI node needs a live session inside its own workspace (F-WS-8, X6). */
  async assignmentProblems(project: ProjectConfig, sop: SopFile, assignments: Record<string, Executor>): Promise<string[]> {
    const problems = engine.startProblems(sop, {}, assignments).filter((p) => !p.startsWith("缺少参数"));
    for (const node of sop.nodes) {
      const a = assignments[node.id];
      if (!node.workspace || a?.type !== "session") continue;
      const info = await this.port.inspect(a.agentId);
      const dir = this.dirOf(project, node);
      if (!info.exists || info.archived) problems.push(`「${node.name}」指派的会话不存在或已归档`);
      else if (!info.cwd || !inside(path.join(project.rootPath, dir), info.cwd)) problems.push(`「${node.name}」只能交给 ${dir}/ 里的会话（${info.title ?? a.agentId} 不在这个工作区）`);
    }
    return problems;
  }

  async startRun(projectId: string, input: { title: string; params: Record<string, string>; assignments: Record<string, Executor>; startedBy?: string }): Promise<SopRun> {
    const run = await this.enqueue(projectId, async () => {
      const { project, store } = await this.requireProject(projectId);
      const sop = await this.loadSop(store, project);
      input = { ...input, params: normalizeParams(sop, input.params) };
      const problems = await this.assignmentProblems(project, sop, input.assignments);
      if (problems.length) throw new Error(`无法启动：${problems.join("；")}`);
      const now = this.now();
      const taken = new Set((await store.listSopRuns()).map((r) => r.featureSlug));
      const base = slugify(input.title, new Date(now));
      let slug = base;
      for (let i = 2; taken.has(slug); i += 1) slug = `${base}-${i}`;
      const t = engine.createSopRun({ id: newId("sop"), title: input.title.trim(), featureSlug: slug, sop, params: input.params, assignments: input.assignments, now, startedBy: input.startedBy });
      await this.persist(store, t);
      await this.execute(project, t);
      return t.run;
    });
    await this.schedule(projectId);
    return (await this.getRun(projectId, run.id)) ?? run;
  }

  // ---------------------------------------------------------------------------
  // Scheduling (F-FLOW-9: one node per workspace across runs, first come first served)
  // ---------------------------------------------------------------------------

  async schedule(projectId: string): Promise<number> {
    return this.enqueue(projectId, async () => {
      const { project, store } = await this.requireProject(projectId);
      let started = 0;
      for (const pick of engine.pickStartable(await store.listSopRuns())) {
        const run = await store.readSopRun(pick.runId);
        if (!run) continue;
        const t = engine.startNode(run, pick.nodeId, this.now());
        await this.persist(store, t);
        await this.execute(project, t);
        started += 1;
      }
      return started;
    });
  }

  // ---------------------------------------------------------------------------
  // Session tools (workflow_report / _report_bugs / _ask / _block)
  // ---------------------------------------------------------------------------

  /** The run and node a session is working on, optionally narrowed to `nodeId`. */
  async workOf(agentId: string, nodeId?: string): Promise<{ project: ProjectConfig; store: ProjectStore; run: SopRun; node: SopNode } | null> {
    for (const { project, store } of await this.sopProjects()) {
      for (const run of (await store.listSopRuns()).filter(isOpen)) {
        const node = nodeId ? engine.reportableNodeOf(run, agentId, nodeId) : engine.runningNodeOf(run, agentId);
        if (node) return { project, store, run, node };
      }
    }
    return null;
  }

  async report(agentId: string, input: Omit<engine.NodeReport, "agentId">): Promise<SopRun> {
    const work = await this.workOf(agentId, input.nodeId);
    if (!work) throw new Error(`你现在没有在做节点「${input.nodeId}」。先用 workflow_get_context 看看当前任务`);
    return this.apply(work.project.id, work.run.id, async (run, store, project) => {
      if (input.status === "done") await this.writeBugList(project, run, input.nodeId);
      const root = project.rootPath;
      return engine.reportNode(run, { ...input, agentId }, { exists: (rel) => existsSync(path.join(root, rel)) }, this.now());
    });
  }

  async reportBugs(agentId: string, input: { nodeId?: string; bugs: ReportedBug[] }): Promise<SopRun> {
    const work = await this.workOf(agentId, input.nodeId);
    if (!work) throw new Error("你现在没有在做任何节点，不能提交 bug");
    return this.apply(work.project.id, work.run.id, async (run, _store, project) => {
      const next = engine.reportBugs(run, work.node.id, input.bugs, this.now());
      await this.writeBugList(project, next, work.node.id);
      return { run: next, effects: [], events: [{ at: this.now(), runId: run.id, level: "info", type: "node.bugs", nodeId: work.node.id, message: `「${work.node.name}」提交了 ${input.bugs.length} 个 bug` }] };
    });
  }

  async ask(agentId: string, input: { nodeId?: string; text: string }): Promise<SopRun> {
    const work = await this.workOf(agentId, input.nodeId);
    if (!work) throw new Error("你现在没有在做任何节点。工程以外的问题直接问用户");
    return this.apply(work.project.id, work.run.id, async (run) => engine.askQuestion(run, work.node.id, agentId, input.text, this.now()));
  }

  async block(agentId: string, input: { nodeId?: string; reason: string }): Promise<SopRun> {
    const work = await this.workOf(agentId, input.nodeId);
    if (!work) throw new Error("你现在没有在做任何节点");
    return this.apply(work.project.id, work.run.id, async (run) => engine.blockNode(run, work.node.id, agentId, input.reason, this.now()));
  }

  /** Text for workflow_get_context (F-CHAT-9). */
  async context(agentId: string, cwd: string | null): Promise<string> {
    const place = cwd ? await this.placeOf(cwd) : null;
    if (!place) return "当前会话不在绑定了流程的工程里。";
    const runs = (await place.store.listSopRuns()).filter(isOpen);
    const where = place.node ? `你在「${place.node.workspace!.title}」工作区（${this.dirOf(place.project, place.node)}/），节点「${place.node.name}」。只做：${place.node.workspace!.does.join("、")}；不做：${place.node.workspace!.doesNot.join("、")}。` : `你在工程「${place.project.name}」的根目录，是总控会话：建流程、启动和跟踪运行，不改节点目录。`;
    const mine = await this.workOf(agentId);
    const lines = [where, mine ? `你正在做：运行 ${mine.run.id}「${mine.run.title}」的节点「${mine.node.name}」。` : "你现在没有在做的节点。"];
    for (const r of runs) {
      const st = r.sop.snapshot.nodes.map((n) => `${n.name}:${STATUS[r.nodes[n.id]!.status]}`).join("，");
      lines.push(`运行 ${r.id}「${r.title}」${RUN_STATUS[r.status]}：${st}${r.attention.length ? `；待介入：${r.attention.map((a) => a.reason).join("；")}` : ""}`);
    }
    if (!runs.length) lines.push("没有进行中的运行。");
    return lines.join("\n");
  }

  // ---------------------------------------------------------------------------
  // The user's decisions (F-CHAT-8 / F-CHAT-13): checked against the user's own reply
  // ---------------------------------------------------------------------------

  /** Throws unless the calling session's latest user message is the phrase for `kind`. */
  async requireReply(agentId: string, kind: Reply["kind"]): Promise<Reply> {
    const messages = await this.port.userMessages(agentId, 3);
    const reply = authorises(messages, kind);
    if (!reply) throw new Error(`需要用户先在会话里明确回复（${PHRASES[kind]}），插件只按用户的原话执行。请先问清楚用户。`);
    return reply;
  }

  async decide(agentId: string | null, projectId: string, runId: string, input: { nodeId: string; decision: "approve" | "reject"; to?: string; feedback?: string }): Promise<SopRun> {
    if (agentId) {
      const reply = await this.requireReply(agentId, input.decision);
      const run = await this.getRun(projectId, runId);
      const node = run?.sop.snapshot.nodes.find((n) => n.id === input.nodeId);
      const waiting = run ? run.sop.snapshot.nodes.filter((n) => run.nodes[n.id]?.status === "awaiting_approval") : [];
      if (!node) throw new Error(`运行里没有节点 ${input.nodeId}`);
      const named = "node" in reply ? reply.node : undefined;
      if (named ? !matchesName(named, node.name, node.id) : waiting.length > 1) throw new Error(`现在有 ${waiting.length} 个节点在等确认，请让用户说出节点名（例如「通过 ${node.name}」）`);
      if (reply.kind === "reject" && input.to) {
        const target = run!.sop.snapshot.nodes.find((n) => n.id === input.to);
        if (!target || !matchesName(reply.to, target.name, target.id)) throw new Error(`用户说的是打回到「${reply.to}」，和 ${input.to} 对不上`);
        input = { ...input, feedback: reply.feedback };
      }
    }
    return this.apply(projectId, runId, async (run) =>
      input.decision === "approve" ? engine.approveNode(run, input.nodeId, this.now()) : engine.rejectNode(run, input.nodeId, input.to ?? "", input.feedback ?? "", this.now()),
    );
  }

  async intervene(agentId: string | null, projectId: string, runId: string, input: engine.Intervention): Promise<SopRun> {
    if (agentId) {
      const kind: Reply["kind"] = input.action === "reassign" ? "reassign" : input.action === "complete" ? "complete" : input.action;
      const reply = await this.requireReply(agentId, kind);
      if (reply.kind === "complete" && input.action === "complete") input = { ...input, note: reply.note };
      if (reply.kind === "reassign" && input.action === "reassign" && input.executor.type === "session") {
        const info = await this.port.inspect(input.executor.agentId);
        if (!matchesName(reply.to, info.title ?? undefined, input.executor.agentId)) throw new Error(`用户说的是「交给 ${reply.to}」，和所选会话对不上`);
      }
    }
    if (input.action === "reassign") {
      const { project, store } = await this.requireProject(projectId);
      const sop = await this.loadSop(store, project);
      const node = sop.nodes.find((n) => n.id === input.nodeId);
      if (node) {
        const problems = await this.assignmentProblems(project, { ...sop, nodes: [node] }, { [node.id]: input.executor });
        if (problems.length) throw new Error(problems.join("；"));
      }
    }
    return this.apply(projectId, runId, async (run) => engine.intervene(run, input, this.now()));
  }

  async answer(projectId: string, runId: string, questionId: string, answer: string): Promise<SopRun> {
    return this.apply(projectId, runId, async (run) => engine.answerQuestion(run, questionId, answer, this.now()));
  }

  async control(agentId: string | null, projectId: string, runId: string, action: "pause" | "resume" | "abort"): Promise<SopRun> {
    if (agentId && action === "abort") await this.requireReply(agentId, "abort");
    return this.apply(projectId, runId, async (run) => (action === "pause" ? engine.pauseSopRun(run, this.now()) : action === "resume" ? engine.resumeSopRun(run, this.now()) : engine.abortSopRun(run, this.now())));
  }

  // ---------------------------------------------------------------------------
  // Hooks: turn ended, startup recovery
  // ---------------------------------------------------------------------------

  async turnEnded(agentId: string): Promise<void> {
    const work = await this.workOf(agentId);
    if (!work) return;
    await this.apply(work.project.id, work.run.id, async (run) => engine.turnEnded(run, agentId, this.now()) ?? { run, effects: [], events: [] });
  }

  /** After a plugin restart: nodes whose session is gone need a human; then start whatever can start. */
  async recover(): Promise<void> {
    for (const { project, store } of await this.sopProjects()) {
      for (const run of (await store.listSopRuns()).filter(isOpen)) {
        for (const node of run.sop.snapshot.nodes) {
          const a = run.assignments[node.id];
          if (run.nodes[node.id]?.status !== "running" || a?.type !== "session") continue;
          const info = await this.port.inspect(a.agentId).catch(() => null);
          if (info && info.exists && !info.archived) continue;
          await this.apply(project.id, run.id, async (r) => engine.markNeedsHuman(r, node.id, `「${node.name}」的执行会话已不在（归档或删除）`, this.now())).catch((error) => console.error(`[team-workflow] recover ${run.id}: ${String(error)}`));
        }
      }
      await this.schedule(project.id).catch((error) => console.error(`[team-workflow] schedule ${project.id}: ${String(error)}`));
    }
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private enqueue<T>(projectId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.then(task, task);
    this.queues.set(projectId, next.catch(() => undefined));
    return next;
  }

  /** Loads a run, applies one engine step, saves it, runs its effects; then starts whatever became ready. */
  private async apply(projectId: string, runId: string, step: (run: SopRun, store: ProjectStore, project: ProjectConfig) => Promise<engine.SopTransition>): Promise<SopRun> {
    const out = await this.enqueue(projectId, async () => {
      const { project, store } = await this.requireProject(projectId);
      const run = await store.readSopRun(runId);
      if (!run) throw new Error(`没有运行 ${runId}`);
      const t = await step(run, store, project);
      await this.persist(store, t);
      await this.execute(project, t);
      return t;
    });
    // Any change can free a workspace (a node reported, was approved, stopped…): always look for work to start.
    await this.schedule(projectId);
    return (await this.getRun(projectId, runId)) ?? out.run;
  }

  private async persist(store: ProjectStore, t: engine.SopTransition): Promise<void> {
    await store.writeSopRun(t.run);
    await store.appendEvents(t.run.id, t.events.map(toEvent));
  }

  private async execute(project: ProjectConfig, t: engine.SopTransition): Promise<void> {
    const { run } = t;
    const nodeOf = (id: string) => run.sop.snapshot.nodes.find((n) => n.id === id)!;
    const sessionOf = (id: string) => {
      const a = run.assignments[id];
      return a?.type === "session" ? a.agentId : null;
    };
    for (const effect of t.effects) {
      try {
        switch (effect.kind) {
          case "dispatch":
            await this.port.send(effect.agentId, prompts.sopTaskPrompt(run, nodeOf(effect.nodeId), effect.feedback));
            break;
          case "nudge":
            await this.port.send(effect.agentId, prompts.sopNudgePrompt(run, nodeOf(effect.nodeId)));
            break;
          case "await_human": {
            const waiting = run.sop.snapshot.nodes.filter((n) => run.nodes[n.id]?.status === "awaiting_approval").length;
            if (run.startedBy) await this.port.send(run.startedBy, prompts.sopAwaitHumanPrompt(run, nodeOf(effect.nodeId), waiting <= 1, effect.updated));
            break;
          }
          case "needs_human": {
            const item = [...run.attention].reverse().find((a) => a.nodeId === effect.nodeId) ?? run.attention.at(-1);
            if (!item) break;
            // The card goes to the node's session; if that is gone, to the session that started the run.
            const own = effect.nodeId ? sessionOf(effect.nodeId) : null;
            const alive = own ? await this.port.inspect(own).then((i) => i.exists && !i.archived, () => false) : false;
            const target = alive ? own : run.startedBy;
            if (target) await this.port.send(target, prompts.sopNeedsHumanPrompt(run, item));
            break;
          }
          case "completed":
            if (run.startedBy) await this.port.send(run.startedBy, prompts.sopCompletedPrompt(run));
            break;
          case "question": {
            const q = run.questions.find((x) => x.id === effect.questionId);
            if (q && run.startedBy) await this.port.send(run.startedBy, prompts.sopQuestionPrompt(run, q));
            break;
          }
          case "answer": {
            const q = run.questions.find((x) => x.id === effect.questionId);
            if (q) await this.port.send(effect.agentId, prompts.sopAnswerPrompt(run, q));
            break;
          }
          case "stop":
            for (const id of effect.agentIds) await this.port.interrupt(id);
            break;
          case "node_ready":
            break;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`[team-workflow] SOP effect ${effect.kind} failed for ${run.id}: ${message}`);
        await new ProjectStore(project.rootPath).appendEvents(run.id, [{ at: this.now(), runId: run.id, level: "error", type: "effect.failed", message: `${effect.kind} 失败：${message}` }]);
      }
    }
  }

  /** Nodes that output bugs.md get it generated from the run's bug list, so a clean run still has the file (Y8). */
  private async writeBugList(project: ProjectConfig, run: SopRun, nodeId: string): Promise<void> {
    const node = run.sop.snapshot.nodes.find((n) => n.id === nodeId);
    if (!node?.workspace || !node.outputs.some((o) => o.path === "bugs.md")) return;
    const lines = [`# Bug 清单 · 运行 ${run.id}「${run.title}」`, "", "由 Team Workflow 根据 workflow_report_bugs 生成，请不要手改。", ""];
    if (!run.bugs.length) lines.push("无");
    else {
      lines.push("| id | 级别 | 所属节点 | 状态 | 标题 |", "| --- | --- | --- | --- | --- |");
      for (const b of run.bugs) lines.push(`| ${b.id} | ${b.severity} | ${b.platform} | ${b.status} | ${b.title.replace(/\|/g, "\\|")} |`);
    }
    const file = path.join(project.rootPath, this.dirOf(project, node), "bugs.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");
  }
}

const STATUS: Record<string, string> = { pending: "未开始", ready: "排队", running: "进行中", awaiting_approval: "等确认", done: "完成", skipped: "跳过" };
const RUN_STATUS: Record<SopRun["status"], string> = { running: "进行中", paused: "已暂停", needs_human: "需人工介入", completed: "已完成", aborted: "已中止" };
const PHRASES: Record<Reply["kind"], string> = {
  confirm: "「确认」或「开始」",
  approve: "「通过 <节点名>」",
  reject: "「打回 <节点名> 到 <节点名>：意见」",
  retry: "「重试」",
  reassign: "「交给 <会话名>」",
  complete: "「标记完成：<说明>」",
  skip: "「跳过」",
  continue: "「继续」",
  abort: "「中止运行」，然后「确定」",
  abort_confirm: "「确定」",
};

/** Parameters may be keyed by id or by label (an AI often uses the label it was shown); unknown keys are kept. */
export function normalizeParams(sop: SopFile, params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    const p = sop.params.find((x) => x.id === key) ?? sop.params.find((x) => matchesName(key, x.label));
    out[p?.id ?? key] = value;
  }
  return out;
}

function toEvent(e: SopEvent): NewEvent {
  return { at: e.at, runId: e.runId, level: e.level, type: e.type, message: e.message, ...(e.nodeId ? { stageId: e.nodeId } : {}) };
}
