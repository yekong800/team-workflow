import {
  allStageDefs,
  type Bug,
  type BugStatus,
  type NewEvent,
  type Platform,
  type ProjectConfig,
  type ReportedBug,
  type Run,
  type StageDef,
  type StageState,
} from "../shared/model";
import { fixStageId, regressStageId, STAGE_IDS } from "../shared/pipeline-template";

/**
 * Pure state machine. Every transition takes a project and a run, returns a new run plus the
 * side effects the orchestrator must perform. Nothing here touches the filesystem or Paseo.
 */

export type Effect =
  | { kind: "dispatch"; stageId: string; role: string; feedback?: string }
  | { kind: "await_approval"; stageId: string }
  | { kind: "run_completed" }
  | { kind: "needs_human"; reason: string }
  | { kind: "run_paused" }
  | { kind: "run_resumed" }
  | { kind: "run_aborted" };

export interface Transition {
  run: Run;
  effects: Effect[];
  events: NewEvent[];
}

export class EngineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineError";
  }
}

const OPEN_BUG: ReadonlySet<BugStatus> = new Set(["open", "reopened"]);

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function createRun(
  project: ProjectConfig,
  input: { id: string; featureSlug: string; title: string; description?: string; now: string },
): Run {
  const stages: Run["stages"] = {};
  for (const stage of project.pipeline.stages) {
    stages[stage.id] = { status: stage.enabled ? "pending" : "skipped", artifacts: [], attempts: 0, nudges: 0 };
  }
  return {
    version: 1,
    id: input.id,
    projectId: project.id,
    featureSlug: input.featureSlug,
    title: input.title,
    description: input.description ?? "",
    status: "running",
    loop: 0,
    dynamicStages: [],
    stages,
    mode: "managed",
    tasks: [],
    taskSeq: 0,
    bugs: [],
    bugSeq: 0,
    usage: { tokens: 0, costUsd: 0, turns: 0 },
    roleUsage: {},
    budgetWarnings: [],
    questions: [],
    questionSeq: 0,
    leadNudges: 0,
    createdAt: input.now,
    updatedAt: input.now,
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function stageDef(project: ProjectConfig, run: Run, stageId: string): StageDef {
  const def = allStageDefs(project, run).find((stage) => stage.id === stageId);
  if (!def) throw new EngineError(`Unknown stage: ${stageId}`);
  return def;
}

function stageState(run: Run, stageId: string): StageState {
  const state = run.stages[stageId];
  if (!state) throw new EngineError(`Stage has no state: ${stageId}`);
  return state;
}

function satisfied(run: Run, stageId: string): boolean {
  const state = run.stages[stageId];
  return state !== undefined && (state.status === "done" || state.status === "skipped");
}

/** Stages whose dependencies are all satisfied and that have not started. */
export function readyStages(project: ProjectConfig, run: Run): StageDef[] {
  return allStageDefs(project, run).filter((def) => {
    const state = run.stages[def.id];
    if (!state || state.status !== "pending") return false;
    return def.dependsOn.every((dep) => satisfied(run, dep));
  });
}

export function openBugs(run: Run): Bug[] {
  return run.bugs.filter((bug) => OPEN_BUG.has(bug.status));
}

/** Bugs that block completion under the project gate. */
export function gateBlockingBugs(project: ProjectConfig, run: Run): Bug[] {
  const severities = new Set(project.pipeline.gate.severities);
  return openBugs(run).filter((bug) => severities.has(bug.severity));
}

export function roleForPlatform(project: ProjectConfig, platform: Platform): string | null {
  const entry = Object.entries(project.roles).find(([, role]) => role.platform === platform);
  return entry ? entry[0] : null;
}

/** Stage ids that transitively depend on `stageId`. */
export function downstreamStages(project: ProjectConfig, run: Run, stageId: string): string[] {
  const defs = allStageDefs(project, run);
  const result = new Set<string>();
  let frontier = [stageId];
  while (frontier.length) {
    const next: string[] = [];
    for (const def of defs) {
      if (result.has(def.id) || def.id === stageId) continue;
      if (def.dependsOn.some((dep) => frontier.includes(dep))) {
        result.add(def.id);
        next.push(def.id);
      }
    }
    frontier = next;
  }
  return [...result];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function touch(run: Run, now: string): Run {
  return { ...run, updatedAt: now };
}

function withStage(run: Run, stageId: string, patch: Partial<StageState>): Run {
  return { ...run, stages: { ...run.stages, [stageId]: { ...stageState(run, stageId), ...patch } } };
}

function event(run: Run, now: string, partial: Omit<NewEvent, "at" | "runId">): NewEvent {
  return { at: now, runId: run.id, ...partial };
}

function endRun(run: Run, now: string, status: Run["status"], reason?: string): Run {
  return { ...run, status, statusReason: reason, endedAt: now, updatedAt: now };
}

/** Dispatches every ready stage. No-op unless the run is running. */
export function advance(project: ProjectConfig, run: Run, now: string): Transition {
  if (run.status !== "running") return { run, effects: [], events: [] };

  const effects: Effect[] = [];
  const events: NewEvent[] = [];
  let next = run;

  for (const def of readyStages(project, run)) {
    const state = stageState(next, def.id);
    next = withStage(next, def.id, {
      status: "running",
      startedAt: now,
      endedAt: undefined,
      attempts: state.attempts + 1,
      nudges: 0,
      timeoutWarnedAt: undefined,
      error: undefined,
    });
    effects.push({ kind: "dispatch", stageId: def.id, role: def.role, feedback: state.feedback });
    events.push(event(next, now, { level: "info", type: "stage.dispatched", role: def.role, stageId: def.id, message: `派发阶段「${def.name}」给 ${project.roles[def.role]?.name ?? def.role}` }));
  }

  const anyActive = Object.values(next.stages).some((s) => s.status === "running" || s.status === "awaiting_approval" || s.status === "pending");
  if (!anyActive && effects.length === 0) {
    next = endRun(next, now, "completed");
    effects.push({ kind: "run_completed" });
    events.push(event(next, now, { level: "ok", type: "run.completed", message: "所有阶段完成，运行结束" }));
  }

  return { run: touch(next, now), effects, events };
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

export function start(project: ProjectConfig, run: Run, now: string): Transition {
  const started = advance(project, run, now);
  return {
    ...started,
    events: [event(run, now, { level: "info", type: "run.started", message: `开始运行「${run.title}」` }), ...started.events],
  };
}

export function completeStage(
  project: ProjectConfig,
  run: Run,
  input: { stageId: string; summary?: string; artifacts?: string[]; by?: string; now: string },
): Transition {
  const def = stageDef(project, run, input.stageId);
  const state = stageState(run, input.stageId);
  if (state.status !== "running") {
    throw new EngineError(`Stage ${input.stageId} is ${state.status}, expected running`);
  }

  if (def.kind === "test") {
    // A test stage completes through its bug report; completing without one means "no new bugs".
    return reportBugs(project, run, { stageId: input.stageId, bugs: [], by: input.by ?? def.role, now: input.now });
  }

  const artifacts = input.artifacts ?? state.artifacts;
  const base = withStage(run, input.stageId, { artifacts, summary: input.summary, feedback: undefined });

  if (def.approval === "human") {
    const next = touch(withStage(base, input.stageId, { status: "awaiting_approval" }), input.now);
    return {
      run: next,
      effects: [{ kind: "await_approval", stageId: input.stageId }],
      events: [event(next, input.now, { level: "warn", type: "stage.awaiting_approval", role: def.role, stageId: def.id, message: `「${def.name}」完成，等待人工确认` })],
    };
  }

  const done = withStage(base, input.stageId, { status: "done", endedAt: input.now });
  const after = advance(project, done, input.now);
  return {
    ...after,
    events: [event(done, input.now, { level: "ok", type: "stage.done", role: def.role, stageId: def.id, message: `「${def.name}」完成${input.summary ? `：${input.summary}` : ""}` }), ...after.events],
  };
}

export function approveStage(project: ProjectConfig, run: Run, input: { stageId: string; now: string }): Transition {
  const def = stageDef(project, run, input.stageId);
  const state = stageState(run, input.stageId);
  if (state.status !== "awaiting_approval") {
    throw new EngineError(`Stage ${input.stageId} is ${state.status}, expected awaiting_approval`);
  }
  const done = withStage(run, input.stageId, { status: "done", endedAt: input.now, feedback: undefined });
  const after = advance(project, done, input.now);
  return {
    ...after,
    events: [event(done, input.now, { level: "ok", type: "stage.approved", role: def.role, stageId: def.id, message: `「${def.name}」已人工确认` }), ...after.events],
  };
}

export function rejectStage(project: ProjectConfig, run: Run, input: { stageId: string; feedback: string; now: string }): Transition {
  const def = stageDef(project, run, input.stageId);
  const state = stageState(run, input.stageId);
  if (state.status !== "awaiting_approval") {
    throw new EngineError(`Stage ${input.stageId} is ${state.status}, expected awaiting_approval`);
  }
  const next = touch(
    withStage(run, input.stageId, { status: "running", startedAt: input.now, endedAt: undefined, feedback: input.feedback, attempts: state.attempts + 1, nudges: 0, timeoutWarnedAt: undefined }),
    input.now,
  );
  return {
    run: next,
    effects: [{ kind: "dispatch", stageId: def.id, role: def.role, feedback: input.feedback }],
    events: [event(next, input.now, { level: "warn", type: "stage.rejected", role: def.role, stageId: def.id, message: `「${def.name}」被打回：${input.feedback}` })],
  };
}

export function blockStage(project: ProjectConfig, run: Run, input: { stageId: string; reason: string; now: string }): Transition {
  const def = stageDef(project, run, input.stageId);
  const blocked = withStage(run, input.stageId, { status: "blocked", error: input.reason, endedAt: input.now });
  const next = endRun(blocked, input.now, "needs_human", input.reason);
  return {
    run: next,
    effects: [{ kind: "needs_human", reason: input.reason }],
    events: [event(next, input.now, { level: "error", type: "stage.blocked", role: def.role, stageId: def.id, message: `「${def.name}」阻塞：${input.reason}` })],
  };
}

export function failStage(project: ProjectConfig, run: Run, input: { stageId: string; error: string; now: string }): Transition {
  const def = stageDef(project, run, input.stageId);
  const failed = withStage(run, input.stageId, { status: "failed", error: input.error, endedAt: input.now });
  const next = endRun(failed, input.now, "needs_human", input.error);
  return {
    run: next,
    effects: [{ kind: "needs_human", reason: input.error }],
    events: [event(next, input.now, { level: "error", type: "stage.failed", role: def.role, stageId: def.id, message: `「${def.name}」失败：${input.error}` })],
  };
}

/** Resets a stage and everything downstream of it, then dispatches again. */
export function retryStage(project: ProjectConfig, run: Run, input: { stageId: string; now: string }): Transition {
  const def = stageDef(project, run, input.stageId);
  const targets = [input.stageId, ...downstreamStages(project, run, input.stageId)];
  let next: Run = { ...run, status: "running", statusReason: undefined, endedAt: undefined };
  for (const id of targets) {
    const current = next.stages[id];
    if (!current || current.status === "skipped") continue;
    next = withStage(next, id, { status: "pending", startedAt: undefined, endedAt: undefined, error: undefined, summary: undefined, feedback: undefined });
  }
  const after = advance(project, next, input.now);
  return {
    ...after,
    events: [event(next, input.now, { level: "info", type: "stage.retried", role: def.role, stageId: def.id, message: `重跑「${def.name}」及其下游 ${targets.length - 1} 个阶段` }), ...after.events],
  };
}

export function pauseRun(run: Run, now: string): Transition {
  if (run.status !== "running") throw new EngineError(`Run is ${run.status}, expected running`);
  const next = touch({ ...run, status: "paused" }, now);
  return { run: next, effects: [{ kind: "run_paused" }], events: [event(next, now, { level: "warn", type: "run.paused", message: "运行已暂停，不再派发新阶段" })] };
}

export function resumeRun(project: ProjectConfig, run: Run, now: string): Transition {
  if (run.status !== "paused" && run.status !== "needs_human") throw new EngineError(`Run is ${run.status}, expected paused or needs_human`);
  const resumed: Run = { ...run, status: "running", statusReason: undefined, endedAt: undefined };
  const after = advance(project, resumed, now);
  return { ...after, effects: [{ kind: "run_resumed" }, ...after.effects], events: [event(resumed, now, { level: "info", type: "run.resumed", message: "运行继续" }), ...after.events] };
}

export function abortRun(run: Run, now: string): Transition {
  if (run.status === "completed" || run.status === "aborted") throw new EngineError(`Run is already ${run.status}`);
  const next = endRun(run, now, "aborted", "用户中止");
  return { run: next, effects: [{ kind: "run_aborted" }], events: [event(next, now, { level: "warn", type: "run.aborted", message: "运行已中止" })] };
}

// ---------------------------------------------------------------------------
// Bugs
// ---------------------------------------------------------------------------

export function mergeBugs<T extends Pick<Run, "bugs" | "bugSeq" | "loop">>(run: T, reported: ReportedBug[], by: string, now: string): T {
  let seq = run.bugSeq;
  const byId = new Map(run.bugs.map((bug) => [bug.id, bug] as const));
  for (const item of reported) {
    const existing = item.id ? byId.get(item.id) : undefined;
    if (existing) {
      const changed = existing.status !== item.status;
      byId.set(existing.id, {
        ...existing,
        title: item.title || existing.title,
        severity: item.severity,
        platform: item.platform,
        status: item.status,
        steps: item.steps || existing.steps,
        expected: item.expected || existing.expected,
        actual: item.actual || existing.actual,
        evidence: item.evidence ?? existing.evidence,
        history: changed ? [...existing.history, { at: now, status: item.status, by }] : existing.history,
      });
      continue;
    }
    seq += 1;
    const id = item.id && !byId.has(item.id) ? item.id : `BUG-${String(seq).padStart(3, "0")}`;
    byId.set(id, {
      id,
      title: item.title,
      severity: item.severity,
      platform: item.platform,
      status: item.status,
      steps: item.steps,
      expected: item.expected,
      actual: item.actual,
      evidence: item.evidence,
      loop: run.loop,
      history: [{ at: now, status: item.status, by }],
    });
  }
  return { ...run, bugs: [...byId.values()], bugSeq: seq };
}

export function updateBug(run: Run, input: { bugId: string; status: BugStatus; by: string; note?: string; now: string }): Transition {
  const index = run.bugs.findIndex((bug) => bug.id === input.bugId);
  if (index < 0) throw new EngineError(`Unknown bug: ${input.bugId}`);
  const bug = run.bugs[index]!;
  const updated: Bug = { ...bug, status: input.status, history: [...bug.history, { at: input.now, status: input.status, by: input.by, note: input.note }] };
  const bugs = [...run.bugs];
  bugs[index] = updated;
  const next = touch({ ...run, bugs }, input.now);
  return {
    run: next,
    effects: [],
    events: [event(next, input.now, { level: input.status === "fixed" || input.status === "verified" ? "ok" : "info", type: "bug.updated", role: input.by, message: `${bug.id} → ${input.status}${input.note ? `：${input.note}` : ""}` })],
  };
}

/**
 * A test stage reports its bug list. Merges bugs, closes the stage, then either completes the run,
 * escalates when the loop limit is hit, or creates fix stages per platform plus a regression stage.
 */
export function reportBugs(
  project: ProjectConfig,
  run: Run,
  input: { stageId: string; bugs: ReportedBug[]; by: string; now: string },
): Transition {
  const def = stageDef(project, run, input.stageId);
  const state = stageState(run, input.stageId);
  if (state.status !== "running") throw new EngineError(`Stage ${input.stageId} is ${state.status}, expected running`);
  if (def.kind !== "test") throw new EngineError(`Stage ${input.stageId} is not a test stage`);

  const merged = mergeBugs(run, input.bugs, input.by, input.now);
  const closed = withStage(merged, input.stageId, { status: "done", endedAt: input.now, summary: `报告 ${input.bugs.length} 条 bug` });
  const events: NewEvent[] = [
    event(closed, input.now, { level: "info", type: "bugs.reported", role: def.role, stageId: def.id, message: `「${def.name}」提交 ${input.bugs.length} 条 bug，当前未关闭 ${openBugs(closed).length} 条` }),
  ];

  const blocking = gateBlockingBugs(project, closed);
  const toFix = openBugs(closed);

  if (blocking.length === 0) {
    // Gate passed. Remaining low-severity bugs stay in the list for a later run.
    const after = advance(project, closed, input.now);
    if (after.run.status === "completed") return { ...after, events: [...events, ...after.events] };
    const done = endRun(after.run, input.now, "completed");
    return {
      run: done,
      effects: [...after.effects, { kind: "run_completed" }],
      events: [...events, ...after.events, event(done, input.now, { level: "ok", type: "run.completed", message: `门禁通过（${project.pipeline.gate.severities.join("/")} 清零），运行完成` })],
    };
  }

  if (closed.loop >= project.pipeline.maxLoops) {
    const reason = `已达到最大循环次数 ${project.pipeline.maxLoops}，仍有 ${blocking.length} 条 ${project.pipeline.gate.severities.join("/")} bug`;
    const next = endRun(closed, input.now, "needs_human", reason);
    return { run: next, effects: [{ kind: "needs_human", reason }], events: [...events, event(next, input.now, { level: "error", type: "run.needs_human", message: reason })] };
  }

  const loop = closed.loop + 1;
  const fixStages: StageDef[] = [];
  const platforms = [...new Set(toFix.map((bug) => bug.platform))];
  const unassigned: Platform[] = [];
  for (const platform of platforms) {
    const role = roleForPlatform(project, platform);
    if (!role) {
      unassigned.push(platform);
      continue;
    }
    fixStages.push({
      id: fixStageId(platform, loop),
      name: `修复 bug · ${project.roles[role]?.name ?? role} · 第 ${loop} 轮`,
      role,
      kind: "task",
      dependsOn: [input.stageId],
      approval: "auto",
      enabled: true,
      expectedArtifacts: [],
    });
  }
  if (fixStages.length === 0) {
    const reason = `没有角色负责这些 bug 所属端：${unassigned.join(", ")}`;
    const next = endRun(closed, input.now, "needs_human", reason);
    return { run: next, effects: [{ kind: "needs_human", reason }], events: [...events, event(next, input.now, { level: "error", type: "run.needs_human", message: reason })] };
  }
  const regress: StageDef = {
    id: regressStageId(loop),
    name: `回归测试 · 第 ${loop} 轮`,
    role: project.pipeline.stages.find((stage) => stage.id === STAGE_IDS.integrationTest)?.role ?? def.role,
    kind: "test",
    dependsOn: fixStages.map((stage) => stage.id),
    approval: "auto",
    enabled: true,
    expectedArtifacts: ["bug-list.md"],
  };

  const stages: Run["stages"] = { ...closed.stages };
  for (const stage of [...fixStages, regress]) stages[stage.id] = { status: "pending", artifacts: [], attempts: 0, nudges: 0 };
  const looped: Run = { ...closed, loop, dynamicStages: [...closed.dynamicStages, ...fixStages, regress], stages };
  events.push(event(looped, input.now, { level: "warn", type: "loop.started", message: `进入第 ${loop} 轮修复：${platforms.join(", ")}（${toFix.length} 条待修，${blocking.length} 条阻塞）${unassigned.length ? `；无人负责：${unassigned.join(", ")}` : ""}` }));

  const after = advance(project, looped, input.now);
  return { ...after, events: [...events, ...after.events] };
}
