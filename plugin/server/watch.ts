import { allStageDefs, rootRoles, type NewEvent, type ProjectConfig, type Run, type StageDef, type Task, type UsageTotals } from "../shared/model";
import { turnTokens, type TurnUsage } from "../shared/usage";
import { openQuestions, openTasksFor, unreportedTasks } from "./ledger";

export { turnTokens, type TurnUsage } from "../shared/usage";

/**
 * M2 flow robustness, as pure transitions: what to do when a member's turn ends without the report
 * it owes (B1), when work goes quiet for too long (B2), and how member turns add up against budgets
 * (B4). The service wires these to hooks and timers; nothing here does I/O.
 */

export type WatchEffect =
  /** Remind a role of what it owes. Sent once per item; a second miss escalates instead. */
  | { kind: "nudge"; role: string; reason: "task"; taskId: string }
  | { kind: "nudge"; role: string; reason: "stage"; stageId: string }
  | { kind: "nudge"; role: string; reason: "question"; questionId: string }
  | { kind: "nudge"; role: string; reason: "lead_idle" }
  /** Interrupt the running turns of the members working on this run (B6). */
  | { kind: "stop_turns" };

export interface WatchTransition {
  run: Run;
  effects: WatchEffect[];
  events: NewEvent[];
}

export type TurnOutcome = { kind: "completed" } | { kind: "failed"; error: string } | { kind: "canceled" };

function event(run: Run, now: string, partial: Omit<NewEvent, "at" | "runId">): NewEvent {
  return { at: now, runId: run.id, ...partial };
}

function roleName(project: ProjectConfig, key: string): string {
  return project.roles[key]?.name ?? key;
}

const NO_CHANGE = (run: Run): WatchTransition => ({ run, effects: [], events: [] });

/** Something the role did during this turn that shows it is communicating, not stalled. */
function activeSince(run: Run, role: string, since: string | undefined): boolean {
  if (!since) return false;
  const asked = run.questions.some((q) => q.fromRole === role && q.askedAt >= since);
  const progressed = run.tasks.some((t) => t.toRole === role && (t.lastActivityAt ?? "") >= since);
  return asked || progressed;
}

/** The role is waiting on someone else: its downstream tasks, or an unanswered question it asked. */
function waitingOnOthers(run: Run, role: string): boolean {
  return unreportedTasks(run, role).length > 0 || run.questions.some((q) => q.fromRole === role && !q.answeredAt);
}

// ---------------------------------------------------------------------------
// B1 · turn ended
// ---------------------------------------------------------------------------

/**
 * A bound member's turn ended. If it still owes a report or an answer, remind it once; on the second
 * miss, hand the item to the user (task or stage → awaiting approval with a note; question → warning).
 * `turnStartedAt` lets work reported during this very turn count as activity.
 */
export function turnEnded(
  project: ProjectConfig,
  run: Run,
  input: { role: string; outcome: TurnOutcome; turnStartedAt?: string; now: string },
): WatchTransition {
  if (run.status !== "running" || input.outcome.kind === "canceled") return NO_CHANGE(run);
  if (input.outcome.kind === "failed") {
    return { run, effects: [], events: [event(run, input.now, { level: "error", type: "turn.failed", role: input.role, message: `${roleName(project, input.role)} 的回合出错：${input.outcome.error}` })] };
  }
  const { role, now } = input;
  // Without the turn's start we cannot tell old work from work that arrived mid-turn; the watchdog covers it.
  const started = input.turnStartedAt;
  if (!started) return NO_CHANGE(run);
  const effects: WatchEffect[] = [];
  const events: NewEvent[] = [];
  let next = run;

  // Questions addressed to this role come first: someone downstream is blocked on them.
  for (const q of openQuestions(next, role)) {
    if (q.askedAt >= started) continue; // Arrived during this turn; it may not have seen it yet.
    if (q.nudges === 0) {
      effects.push({ kind: "nudge", role, reason: "question", questionId: q.id });
      events.push(event(next, now, { level: "info", type: "nudge.question", role, message: `提醒 ${roleName(project, role)} 回答 ${roleName(project, q.fromRole)} 的问题 ${q.id}` }));
    } else if (q.nudges === 1) {
      events.push(event(next, now, { level: "warn", type: "question.unanswered", role, message: `${roleName(project, role)} 两次结束回合都没有回答 ${q.id}，请在需求视图代为回答` }));
    } else continue;
    next = { ...next, questions: next.questions.map((x) => (x.id === q.id ? { ...x, nudges: x.nudges + 1 } : x)) };
  }

  const communicating = activeSince(next, role, started);

  if (next.mode === "lead") {
    const task = openTasksFor(next, role).at(-1);
    if (task && task.assignedAt < started && !communicating && !waitingOnOthers(next, role)) {
      const result = owedTask(project, next, task, now);
      next = result.run;
      effects.push(...result.effects);
      events.push(...result.events);
    }
    // The lead holds no task; it stalls when nothing is out and it neither assigned nor finished.
    if (!task && rootRoles(project).includes(role) && !waitingOnOthers(next, role) && openQuestions(next).length === 0 && next.status === "running") {
      if (next.leadNudges === 0) {
        effects.push({ kind: "nudge", role, reason: "lead_idle" });
        events.push(event(next, now, { level: "info", type: "nudge.lead", role, message: `${roleName(project, role)} 结束回合时没有派出下一步，已提醒` }));
        next = { ...next, leadNudges: 1 };
      } else if (next.leadNudges === 1) {
        const reason = `${roleName(project, role)} 两次结束回合都没有派任务或汇报，等待用户指示`;
        next = { ...next, leadNudges: 2, status: "needs_human", statusReason: reason, updatedAt: now };
        events.push(event(next, now, { level: "warn", type: "run.needs_human", role, message: reason }));
      }
    }
  } else {
    const def = runningStage(project, next, role);
    if (def && (next.stages[def.id]?.startedAt ?? "") < started && !communicating) {
      const result = owedStage(project, next, def, now);
      next = result.run;
      effects.push(...result.effects);
      events.push(...result.events);
    }
  }
  if (next !== run) next = { ...next, updatedAt: now };
  return { run: next, effects, events };
}

function owedTask(project: ProjectConfig, run: Run, task: Task, now: string): WatchTransition {
  const replace = (t: Task): Run => ({ ...run, tasks: run.tasks.map((x) => (x.id === t.id ? t : x)) });
  if (task.nudges === 0) {
    return {
      run: replace({ ...task, nudges: 1 }),
      effects: [{ kind: "nudge", role: task.toRole, reason: "task", taskId: task.id }],
      events: [event(run, now, { level: "info", type: "nudge.task", role: task.toRole, stageId: task.stageId, message: `${roleName(project, task.toRole)} 结束回合但没有汇报 ${task.id}，已提醒` })],
    };
  }
  if (task.nudges === 1) {
    // Hand over to the user: approving forwards the note upstream, rejecting re-sends the task.
    const report = { summary: "（成员两次结束回合都没有汇报，请查看它的会话后确认是否完成）", artifacts: [], status: "done" as const, at: now };
    const updated: Task = { ...task, nudges: 2, status: "awaiting_approval", reportedAt: now, report };
    const next = replace(updated);
    const stages = task.stageId && next.stages[task.stageId] ? { ...next.stages, [task.stageId]: { ...next.stages[task.stageId]!, status: "awaiting_approval" as const } } : next.stages;
    return {
      run: { ...next, stages },
      effects: [],
      events: [event(run, now, { level: "warn", type: "task.unreported", role: task.toRole, stageId: task.stageId, message: `${task.id}「${task.title}」：${roleName(project, task.toRole)} 两次结束回合都没有汇报，转为待确认` })],
    };
  }
  return NO_CHANGE(run);
}

function runningStage(project: ProjectConfig, run: Run, role: string): StageDef | null {
  return allStageDefs(project, run).find((d) => d.role === role && run.stages[d.id]?.status === "running") ?? null;
}

function owedStage(project: ProjectConfig, run: Run, def: StageDef, now: string): WatchTransition {
  const state = run.stages[def.id]!;
  const withState = (patch: Partial<typeof state>): Run => ({ ...run, stages: { ...run.stages, [def.id]: { ...state, ...patch } } });
  if (state.nudges === 0) {
    return {
      run: withState({ nudges: 1 }),
      effects: [{ kind: "nudge", role: def.role, reason: "stage", stageId: def.id }],
      events: [event(run, now, { level: "info", type: "nudge.stage", role: def.role, stageId: def.id, message: `${roleName(project, def.role)} 结束回合但没有汇报阶段「${def.name}」，已提醒` })],
    };
  }
  if (state.nudges === 1) {
    return {
      run: withState({ nudges: 2, status: "awaiting_approval", summary: "（成员两次结束回合都没有汇报，请查看它的会话后确认是否完成）" }),
      effects: [],
      events: [event(run, now, { level: "warn", type: "stage.unreported", role: def.role, stageId: def.id, message: `阶段「${def.name}」：${roleName(project, def.role)} 两次结束回合都没有汇报，转为待确认` })],
    };
  }
  return NO_CHANGE(run);
}

// ---------------------------------------------------------------------------
// B2 · timeout watchdog
// ---------------------------------------------------------------------------

function minutesBetween(from: string, to: string): number {
  return (Date.parse(to) - Date.parse(from)) / 60_000;
}

/**
 * Flags work that has gone quiet longer than its stage's timeout (or `defaultMinutes`; 0 disables).
 * Warns once per quiet spell: any new activity resets the clock. Returns null when nothing changed,
 * so the caller can skip the write.
 */
export function checkTimeouts(project: ProjectConfig, run: Run, input: { now: string; defaultMinutes: number }): WatchTransition | null {
  if (run.status !== "running") return null;
  const defs = new Map(allStageDefs(project, run).map((d) => [d.id, d] as const));
  const limit = (stageId: string | undefined) => (stageId ? defs.get(stageId)?.timeoutMin : undefined) ?? input.defaultMinutes;
  const events: NewEvent[] = [];
  let next = run;

  for (const task of run.tasks) {
    if (task.status !== "assigned") continue;
    const minutes = limit(task.stageId);
    if (!minutes) continue;
    const since = task.lastActivityAt ?? task.assignedAt;
    if (task.timeoutWarnedAt && task.timeoutWarnedAt > since) continue;
    const quiet = minutesBetween(since, input.now);
    if (quiet < minutes) continue;
    next = { ...next, tasks: next.tasks.map((t) => (t.id === task.id ? { ...t, timeoutWarnedAt: input.now } : t)) };
    events.push(event(run, input.now, { level: "warn", type: "task.timeout", role: task.toRole, stageId: task.stageId, message: `${task.id}「${task.title}」已 ${Math.floor(quiet)} 分钟没有汇报或进展（上限 ${minutes} 分钟）。可在需求视图重新发送，或打开 ${roleName(project, task.toRole)} 的会话查看` }));
  }

  if (run.mode === "managed") {
    for (const [stageId, state] of Object.entries(run.stages)) {
      if (state.status !== "running" || !state.startedAt) continue;
      const minutes = limit(stageId);
      if (!minutes) continue;
      if (state.timeoutWarnedAt && state.timeoutWarnedAt > state.startedAt) continue;
      const quiet = minutesBetween(state.startedAt, input.now);
      if (quiet < minutes) continue;
      const def = defs.get(stageId);
      next = { ...next, stages: { ...next.stages, [stageId]: { ...state, timeoutWarnedAt: input.now } } };
      events.push(event(run, input.now, { level: "warn", type: "stage.timeout", role: def?.role, stageId, message: `阶段「${def?.name ?? stageId}」已运行 ${Math.floor(quiet)} 分钟（上限 ${minutes} 分钟）` }));
    }
  }
  return events.length ? { run: next, effects: [], events } : null;
}

// ---------------------------------------------------------------------------
// B4 · usage and budgets
// ---------------------------------------------------------------------------

export interface BudgetLimits {
  /** 0 disables. */
  runTokens: number;
  /** 0 disables. */
  runCostUsd: number;
  pause: boolean;
}

function add(totals: UsageTotals | undefined, tokens: number, costUsd: number): UsageTotals {
  return { tokens: (totals?.tokens ?? 0) + tokens, costUsd: (totals?.costUsd ?? 0) + costUsd, turns: (totals?.turns ?? 0) + 1 };
}

/**
 * Adds one member turn to the run and its role, then checks the run budget (settings) and the role's
 * own budget (role.budget). Each limit warns once; with `pause`, crossing one pauses the run and
 * stops the members' current turns.
 */
export function accrueUsage(project: ProjectConfig, run: Run, input: { role: string; usage: TurnUsage; limits: BudgetLimits; now: string }): WatchTransition {
  const tokens = turnTokens(input.usage);
  const cost = input.usage.totalCostUsd ?? 0;
  let next: Run = {
    ...run,
    usage: add(run.usage, tokens, cost),
    roleUsage: { ...run.roleUsage, [input.role]: add(run.roleUsage[input.role], tokens, cost) },
    updatedAt: input.now,
  };

  const crossed: { key: string; text: string }[] = [];
  const check = (key: string, used: number, limit: number | undefined, text: (used: number, limit: number) => string) => {
    if (!limit || used < limit || next.budgetWarnings.includes(key)) return;
    crossed.push({ key, text: text(used, limit) });
  };
  const tok = (n: number) => `${Math.round(n / 1000)}k token`;
  const usd = (n: number) => `$${n.toFixed(2)}`;
  check("run.tokens", next.usage.tokens, input.limits.runTokens, (u, l) => `本次运行已用 ${tok(u)}，超过预算 ${tok(l)}`);
  check("run.costUsd", next.usage.costUsd, input.limits.runCostUsd, (u, l) => `本次运行已花 ${usd(u)}，超过预算 ${usd(l)}`);
  const budget = project.roles[input.role]?.budget;
  const mine = next.roleUsage[input.role]!;
  check(`role:${input.role}.tokens`, mine.tokens, budget?.tokens, (u, l) => `${roleName(project, input.role)} 已用 ${tok(u)}，超过角色预算 ${tok(l)}`);
  check(`role:${input.role}.costUsd`, mine.costUsd, budget?.costUsd, (u, l) => `${roleName(project, input.role)} 已花 ${usd(u)}，超过角色预算 ${usd(l)}`);
  if (!crossed.length) return { run: next, effects: [], events: [] };

  next = { ...next, budgetWarnings: [...next.budgetWarnings, ...crossed.map((c) => c.key)] };
  const events = crossed.map((c) => event(next, input.now, { level: "warn" as const, type: "budget.exceeded", role: c.key.startsWith("role:") ? input.role : undefined, message: c.text }));
  if (input.limits.pause && next.status === "running") {
    next = { ...next, status: "paused", statusReason: "超出预算" };
    events.push(event(next, input.now, { level: "warn", type: "run.paused", message: "超出预算，运行已暂停并停止成员的当前回合；调整预算后可在需求视图继续" }));
    return { run: next, effects: [{ kind: "stop_turns" }], events };
  }
  return { run: next, effects: [], events };
}

// ---------------------------------------------------------------------------
// B6 · who is working on a run
// ---------------------------------------------------------------------------

/** Roles whose turns belong to this run right now: assignees of open tasks or running stages, plus the lead. */
export function workingRoles(project: ProjectConfig, run: Run): string[] {
  const roles = new Set<string>();
  for (const t of run.tasks) if (t.status === "assigned") roles.add(t.toRole);
  for (const def of allStageDefs(project, run)) if (run.stages[def.id]?.status === "running") roles.add(def.role);
  if (run.mode === "lead") for (const r of rootRoles(project)) roles.add(r);
  return [...roles].filter((r) => project.roles[r]);
}
