import {
  allStageDefs,
  downstreamRoles,
  leadRole,
  rootRoles,
  type NewEvent,
  type ProjectConfig,
  type Question,
  type ReportedBug,
  type Run,
  type StageDef,
  type Task,
} from "../shared/model";
import { EngineError, gateBlockingBugs, mergeBugs, openBugs, readyStages } from "./engine";

/**
 * Lead-mode state machine. The lead agent decides what to assign; this module keeps the ledger of
 * tasks, enforces who may assign to whom, human gates, bug gates and loop limits, and tells the
 * orchestrator which prompts to send. Pure: no I/O.
 */

export type LedgerEffect =
  | { kind: "kickoff"; role: string }
  | { kind: "task_dispatch"; taskId: string; feedback?: string }
  | { kind: "forward_report"; taskId: string }
  | { kind: "forward_progress"; taskId: string }
  | { kind: "await_approval"; taskId: string }
  | { kind: "forward_question"; fromRole: string; toRole: string | null; question: string; questionId: string }
  | { kind: "forward_answer"; questionId: string }
  | { kind: "run_completed" }
  | { kind: "needs_human"; reason: string };

export interface LedgerTransition {
  run: Run;
  effects: LedgerEffect[];
  events: NewEvent[];
}

export interface AssignInput {
  toRole: string;
  title: string;
  instructions?: string;
  inputs?: string[];
  stageId?: string;
}

function event(run: Run, now: string, partial: Omit<NewEvent, "at" | "runId">): NewEvent {
  return { at: now, runId: run.id, ...partial };
}

function roleName(project: ProjectConfig, key: string): string {
  return project.roles[key]?.name ?? key;
}

function endRun(run: Run, now: string, status: Run["status"], reason?: string): Run {
  return { ...run, status, statusReason: reason, endedAt: now, updatedAt: now };
}

function replaceTask(run: Run, task: Task): Run {
  return { ...run, tasks: run.tasks.map((t) => (t.id === task.id ? task : t)) };
}

function stageFor(project: ProjectConfig, run: Run, stageId: string | undefined): StageDef | null {
  if (!stageId) return null;
  return allStageDefs(project, run).find((s) => s.id === stageId) ?? null;
}

/** Mirrors a task's progress onto its playbook stage so the pipeline view stays meaningful. */
function syncStage(run: Run, task: Task, now: string): Run {
  if (!task.stageId || !run.stages[task.stageId]) return run;
  const current = run.stages[task.stageId]!;
  const status =
    task.status === "done" ? "done" : task.status === "awaiting_approval" ? "awaiting_approval" : task.status === "blocked" ? "blocked" : "running";
  return {
    ...run,
    stages: {
      ...run.stages,
      [task.stageId]: {
        ...current,
        status,
        startedAt: current.startedAt ?? task.assignedAt,
        endedAt: status === "done" ? now : undefined,
        artifacts: task.report?.artifacts ?? current.artifacts,
        summary: task.report?.summary ?? current.summary,
        feedback: task.feedback,
        attempts: Math.max(current.attempts, task.attempts),
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export function tasksAssignedBy(run: Run, role: string): Task[] {
  return run.tasks.filter((t) => t.fromRole === role);
}

export function openTasksFor(run: Run, role: string): Task[] {
  return run.tasks.filter((t) => t.toRole === role && t.status === "assigned");
}

export function unreportedTasks(run: Run, fromRole: string): Task[] {
  return run.tasks.filter((t) => t.fromRole === fromRole && (t.status === "assigned" || t.status === "awaiting_approval"));
}

/** Playbook stages that could start now, as a hint for the lead. */
export function suggestNext(project: ProjectConfig, run: Run): StageDef[] {
  return readyStages(project, run);
}

// ---------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------

/** Starts a lead-mode run by handing the requirement to the lead. */
export function kickoff(project: ProjectConfig, run: Run, now: string): LedgerTransition {
  const lead = leadRole(project);
  if (!lead) throw new EngineError("项目没有唯一的根节点（项目负责人），无法以 lead 模式启动");
  const next: Run = { ...run, mode: "lead", status: "running", updatedAt: now };
  return {
    run: next,
    effects: [{ kind: "kickoff", role: lead }],
    events: [event(next, now, { level: "info", type: "run.started", role: lead, message: `需求「${run.title}」已交给 ${roleName(project, lead)}` })],
  };
}

export function assignTasks(
  project: ProjectConfig,
  run: Run,
  input: { fromRole: string; tasks: AssignInput[]; now: string },
): LedgerTransition {
  if (run.status !== "running") throw new EngineError(`运行当前是 ${run.status}，不能派任务`);
  if (input.tasks.length === 0) throw new EngineError("至少派一个任务");
  const allowed = new Set(downstreamRoles(project, input.fromRole));
  const effects: LedgerEffect[] = [];
  const events: NewEvent[] = [];
  let seq = run.taskSeq;
  const created: Task[] = [];
  for (const item of input.tasks) {
    if (!allowed.has(item.toRole)) {
      const list = [...allowed].map((k) => `${k}（${roleName(project, k)}）`).join("、") || "无";
      throw new EngineError(`${roleName(project, input.fromRole)} 不能派任务给 ${item.toRole}；可派发的下游：${list}`);
    }
    if (!project.roles[item.toRole]?.agentId) throw new EngineError(`角色 ${item.toRole} 没有绑定 Agent`);
    if (openTasksFor(run, item.toRole).length) {
      throw new EngineError(`${roleName(project, item.toRole)} 还有未汇报的任务；等它汇报后再派，或先让它用 workflow_report 汇报`);
    }
    const stage = stageFor(project, run, item.stageId);
    if (item.stageId && !stage) throw new EngineError(`未知阶段 ${item.stageId}`);
    seq += 1;
    const task: Task = {
      id: `T-${String(seq).padStart(3, "0")}`,
      fromRole: input.fromRole,
      toRole: item.toRole,
      title: item.title.trim(),
      instructions: item.instructions?.trim() ?? "",
      inputs: item.inputs ?? [],
      stageId: stage?.id,
      gate: stage?.approval ?? "auto",
      status: "assigned",
      assignedAt: input.now,
      progress: [],
      attempts: 1,
      nudges: 0,
    };
    created.push(task);
    effects.push({ kind: "task_dispatch", taskId: task.id });
    events.push(event(run, input.now, { level: "info", type: "task.assigned", role: input.fromRole, stageId: stage?.id, message: `${roleName(project, input.fromRole)} 派给 ${roleName(project, item.toRole)}：${task.title}（${task.id}）` }));
  }
  // Assigning is the lead making progress, so any pending "you stopped" reminder no longer applies.
  let next: Run = { ...run, tasks: [...run.tasks, ...created], taskSeq: seq, leadNudges: 0, updatedAt: input.now };
  for (const task of created) next = syncStage(next, task, input.now);
  return { run: next, effects, events };
}

/** A role reports on its current task. Roots report to the user, which ends the run. */
export function reportTask(
  project: ProjectConfig,
  run: Run,
  input: { role: string; taskId?: string; summary: string; artifacts?: string[]; status?: "done" | "partial"; now: string },
): LedgerTransition {
  const status = input.status ?? "done";
  const report = { summary: input.summary.trim(), artifacts: input.artifacts ?? [], status, at: input.now };
  const open = openTasksFor(run, input.role);
  const task = input.taskId ? run.tasks.find((t) => t.id === input.taskId && t.toRole === input.role) : open[open.length - 1];

  if (!task) {
    if (rootRoles(project).includes(input.role)) {
      // The lead reports to the user.
      if (status === "partial") {
        const next: Run = { ...run, updatedAt: input.now };
        return { run: next, effects: [], events: [event(next, input.now, { level: "info", type: "lead.progress", role: input.role, message: report.summary })] };
      }
      if (run.status !== "running" && run.status !== "needs_human") throw new EngineError(`运行当前是 ${run.status}`);
      const pending = unreportedTasks(run, input.role);
      if (pending.length) throw new EngineError(`还有 ${pending.length} 个任务未汇报（${pending.map((t) => t.id).join("、")}），不能结束运行`);
      const blocking = gateBlockingBugs(project, run);
      if (blocking.length) throw new EngineError(`仍有 ${blocking.length} 条 ${project.pipeline.gate.severities.join("/")} bug 未关闭，不能结束运行`);
      const next = endRun(run, input.now, "completed");
      return { run: next, effects: [{ kind: "run_completed" }], events: [event(next, input.now, { level: "ok", type: "run.completed", role: input.role, message: `${roleName(project, input.role)} 向用户汇报完成：${report.summary}` })] };
    }
    throw new EngineError(input.taskId ? `没有派给你的任务 ${input.taskId}` : "你当前没有待汇报的任务");
  }
  if (task.status !== "assigned") throw new EngineError(`任务 ${task.id} 当前是 ${task.status}`);

  if (status === "partial") {
    const updated: Task = { ...task, progress: [...task.progress, report], lastActivityAt: input.now, nudges: 0 };
    const next: Run = { ...replaceTask(run, updated), updatedAt: input.now };
    return { run: next, effects: [{ kind: "forward_progress", taskId: task.id }], events: [event(next, input.now, { level: "info", type: "task.progress", role: input.role, stageId: task.stageId, message: `${task.id} 进展：${report.summary}` })] };
  }

  const stage = stageFor(project, run, task.stageId);
  const events: NewEvent[] = [];
  let updated: Task;
  let effects: LedgerEffect[];
  if (task.gate === "human") {
    updated = { ...task, status: "awaiting_approval", reportedAt: input.now, report };
    effects = [{ kind: "await_approval", taskId: task.id }];
    events.push(event(run, input.now, { level: "warn", type: "task.awaiting_approval", role: input.role, stageId: task.stageId, message: `${task.id}「${task.title}」已汇报，等待人工确认` }));
  } else {
    updated = { ...task, status: "done", reportedAt: input.now, endedAt: input.now, report };
    effects = [{ kind: "forward_report", taskId: task.id }];
    events.push(event(run, input.now, { level: "ok", type: "task.reported", role: input.role, stageId: task.stageId, message: `${task.id}「${task.title}」完成：${report.summary}` }));
  }
  let next: Run = { ...replaceTask(run, updated), updatedAt: input.now };
  next = syncStage(next, updated, input.now);
  if (stage?.kind === "test" && updated.status === "done") {
    // A test task closing without a bug report counts as "no new bugs"; apply the gate.
    const judged = judgeBugs(project, next, { role: input.role, now: input.now });
    return { run: judged.run, effects: [...effects, ...judged.effects], events: [...events, ...judged.events] };
  }
  return { run: next, effects, events };
}

export function approveTask(project: ProjectConfig, run: Run, input: { taskId: string; now: string }): LedgerTransition {
  const task = run.tasks.find((t) => t.id === input.taskId);
  if (!task) throw new EngineError(`未知任务 ${input.taskId}`);
  if (task.status !== "awaiting_approval") throw new EngineError(`任务 ${task.id} 当前是 ${task.status}`);
  const updated: Task = { ...task, status: "done", endedAt: input.now, feedback: undefined };
  let next: Run = { ...replaceTask(run, updated), updatedAt: input.now };
  next = syncStage(next, updated, input.now);
  return { run: next, effects: [{ kind: "forward_report", taskId: task.id }], events: [event(next, input.now, { level: "ok", type: "task.approved", role: task.toRole, stageId: task.stageId, message: `${task.id}「${task.title}」已人工确认` })] };
}

export function rejectTask(project: ProjectConfig, run: Run, input: { taskId: string; feedback: string; now: string }): LedgerTransition {
  const task = run.tasks.find((t) => t.id === input.taskId);
  if (!task) throw new EngineError(`未知任务 ${input.taskId}`);
  if (task.status !== "awaiting_approval") throw new EngineError(`任务 ${task.id} 当前是 ${task.status}`);
  const updated: Task = { ...task, status: "assigned", reportedAt: undefined, report: undefined, feedback: input.feedback, attempts: task.attempts + 1, nudges: 0, timeoutWarnedAt: undefined, lastActivityAt: input.now };
  let next: Run = { ...replaceTask(run, updated), updatedAt: input.now };
  next = syncStage(next, updated, input.now);
  return { run: next, effects: [{ kind: "task_dispatch", taskId: task.id, feedback: input.feedback }], events: [event(next, input.now, { level: "warn", type: "task.rejected", role: task.toRole, stageId: task.stageId, message: `${task.id}「${task.title}」被打回：${input.feedback}` })] };
}

export function blockTask(project: ProjectConfig, run: Run, input: { role: string; reason: string; now: string }): LedgerTransition {
  const open = openTasksFor(run, input.role);
  const task = open[open.length - 1];
  let next = run;
  if (task) {
    const updated: Task = { ...task, status: "blocked", error: input.reason, endedAt: input.now };
    next = syncStage(replaceTask(run, updated), updated, input.now);
  }
  next = endRun(next, input.now, "needs_human", input.reason);
  return { run: next, effects: [{ kind: "needs_human", reason: input.reason }], events: [event(next, input.now, { level: "error", type: "task.blocked", role: input.role, stageId: task?.stageId, message: `${roleName(project, input.role)} 阻塞：${input.reason}` })] };
}

export function askUpstream(project: ProjectConfig, run: Run, input: { role: string; question: string; now: string }): LedgerTransition {
  const upstream = project.roles[input.role]?.reportsTo ?? null;
  const toRole = upstream && project.roles[upstream] ? upstream : null;
  const seq = run.questionSeq + 1;
  const question: Question = { id: `Q-${String(seq).padStart(3, "0")}`, fromRole: input.role, toRole, question: input.question.trim(), askedAt: input.now, nudges: 0 };
  // Asking counts as activity on the asker's open task, so the watchdog and turn-end check leave it alone.
  const tasks = run.tasks.map((t) => (t.toRole === input.role && t.status === "assigned" ? { ...t, lastActivityAt: input.now } : t));
  const next: Run = { ...run, tasks, questions: [...run.questions, question], questionSeq: seq, updatedAt: input.now };
  return {
    run: next,
    effects: [{ kind: "forward_question", fromRole: input.role, toRole, question: question.question, questionId: question.id }],
    events: [event(next, input.now, { level: toRole ? "info" : "warn", type: "question", role: input.role, message: `${roleName(project, input.role)} 向${toRole ? roleName(project, toRole) : "用户"}提问（${question.id}）：${question.question}` })],
  };
}

/** Questions still waiting for an answer, optionally only those addressed to `toRole` (null = the user). */
export function openQuestions(run: Run, toRole?: string | null): Question[] {
  return run.questions.filter((q) => !q.answeredAt && (toRole === undefined || q.toRole === toRole));
}

/**
 * Answers a question. `by` is the answering role key, or "user". An upstream may only answer questions
 * addressed to it; the user may answer any. Without an id, the oldest open question the answerer may
 * answer is taken (for the user: oldest addressed to the user, else from `fromRole` when given).
 */
export function answerQuestion(
  project: ProjectConfig,
  run: Run,
  input: { by: string; questionId?: string; answer: string; fromRole?: string; now: string },
): LedgerTransition {
  const mayAnswer = (q: Question) => !q.answeredAt && (input.by === "user" || q.toRole === input.by);
  let question: Question | undefined;
  if (input.questionId) {
    question = run.questions.find((q) => q.id === input.questionId);
    if (!question) throw new EngineError(`未知问题 ${input.questionId}`);
    if (question.answeredAt) throw new EngineError(`${question.id} 已经回答过了`);
    if (!mayAnswer(question)) throw new EngineError(`${question.id} 不是问你的`);
  } else {
    const open = run.questions.filter(mayAnswer);
    question = (input.by === "user" ? open.find((q) => q.toRole === null && (!input.fromRole || q.fromRole === input.fromRole)) ?? open.find((q) => q.fromRole === input.fromRole) : open[0]);
    if (!question) throw new EngineError(input.by === "user" ? "没有待回答的问题" : "没有问你的待回答问题");
  }
  const answered: Question = { ...question, answer: input.answer.trim(), answeredBy: input.by, answeredAt: input.now };
  const next: Run = { ...run, questions: run.questions.map((q) => (q.id === answered.id ? answered : q)), updatedAt: input.now };
  const who = input.by === "user" ? "用户" : roleName(project, input.by);
  return {
    run: next,
    effects: [{ kind: "forward_answer", questionId: answered.id }],
    events: [event(next, input.now, { level: "info", type: "question.answered", role: question.fromRole, message: `${who} 回答了 ${roleName(project, question.fromRole)} 的 ${answered.id}：${answered.answer}` })],
  };
}

/** Sends an open task again, e.g. after its member's session was rebuilt (M2 B3). */
export function redispatchTask(project: ProjectConfig, run: Run, input: { taskId: string; now: string }): LedgerTransition {
  if (run.status !== "running") throw new EngineError(`运行当前是 ${run.status}，先继续运行再重新发送`);
  const task = run.tasks.find((t) => t.id === input.taskId);
  if (!task) throw new EngineError(`未知任务 ${input.taskId}`);
  if (task.status !== "assigned") throw new EngineError(`任务 ${task.id} 当前是 ${task.status}，只能重新发送进行中的任务`);
  if (!project.roles[task.toRole]?.agentId) throw new EngineError(`角色 ${roleName(project, task.toRole)} 没有成员，先在团队视图新建或重建会话`);
  const updated: Task = { ...task, attempts: task.attempts + 1, nudges: 0, timeoutWarnedAt: undefined, lastActivityAt: input.now };
  const next: Run = { ...replaceTask(run, updated), updatedAt: input.now };
  return {
    run: next,
    effects: [{ kind: "task_dispatch", taskId: task.id }],
    events: [event(next, input.now, { level: "info", type: "task.redispatched", role: task.toRole, stageId: task.stageId, message: `${task.id}「${task.title}」重新发给 ${roleName(project, task.toRole)}（第 ${updated.attempts} 次）` })],
  };
}

/** Merges a bug report and applies the gate. Does not close the reporter's task; `reportTask` does. */
export function reportBugs(project: ProjectConfig, run: Run, input: { role: string; bugs: ReportedBug[]; now: string }): LedgerTransition {
  const merged: Run = { ...mergeBugs(run, input.bugs, input.role, input.now), updatedAt: input.now };
  const events = [event(merged, input.now, { level: "info", type: "bugs.reported", role: input.role, message: `${roleName(project, input.role)} 提交 ${input.bugs.length} 条 bug，当前未关闭 ${openBugs(merged).length} 条` })];
  return { run: merged, effects: [], events };
}

/** Applies the completion gate after a test task closes: finish, escalate, or start another loop. */
export function judgeBugs(project: ProjectConfig, run: Run, input: { role: string; now: string }): LedgerTransition {
  const blocking = gateBlockingBugs(project, run);
  if (blocking.length === 0) {
    const next = endRun(run, input.now, "completed");
    return { run: next, effects: [{ kind: "run_completed" }], events: [event(next, input.now, { level: "ok", type: "run.completed", message: `门禁通过（${project.pipeline.gate.severities.join("/")} 清零），运行完成` })] };
  }
  if (run.loop >= project.pipeline.maxLoops) {
    const reason = `已达到最大循环次数 ${project.pipeline.maxLoops}，仍有 ${blocking.length} 条 ${project.pipeline.gate.severities.join("/")} bug`;
    const next = endRun(run, input.now, "needs_human", reason);
    return { run: next, effects: [{ kind: "needs_human", reason }], events: [event(next, input.now, { level: "error", type: "run.needs_human", message: reason })] };
  }
  const loop = run.loop + 1;
  const next: Run = { ...run, loop, updatedAt: input.now };
  const platforms = [...new Set(openBugs(next).map((b) => b.platform))];
  return { run: next, effects: [], events: [event(next, input.now, { level: "warn", type: "loop.started", message: `进入第 ${loop} 轮修复：${platforms.join(", ")}（${openBugs(next).length} 条待修，${blocking.length} 条阻塞）` })] };
}

/** Open bugs grouped by platform, with the role that owns each platform. */
export function bugsByPlatform(project: ProjectConfig, run: Run): { platform: string; role: string | null; bugs: Run["bugs"] }[] {
  const groups = new Map<string, Run["bugs"]>();
  for (const bug of openBugs(run)) groups.set(bug.platform, [...(groups.get(bug.platform) ?? []), bug]);
  return [...groups.entries()].map(([platform, bugs]) => ({
    platform,
    role: Object.entries(project.roles).find(([, r]) => r.platform === platform)?.[0] ?? null,
    bugs,
  }));
}
