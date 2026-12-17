import { describe, expect, it } from "vitest";
import type { ProjectConfig, Run } from "../shared/model";
import { buildProjectConfig, DEFAULT_MODULES, STAGE_IDS } from "../shared/pipeline-template";
import { createRun, start } from "./engine";
import * as ledger from "./ledger";
import * as watch from "./watch";

const T0 = "2026-12-03T10:00:00.000Z";
const T1 = "2026-12-03T10:05:00.000Z";
const T2 = "2026-12-03T10:10:00.000Z";
const T3 = "2026-12-03T10:15:00.000Z";
const LATER = "2026-12-03T11:00:00.000Z";

function project(lead = true): ProjectConfig {
  const base = buildProjectConfig({
    id: "prj",
    name: "demo",
    rootPath: "/tmp/demo",
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    lead,
    now: T0,
  });
  return { ...base, roles: Object.fromEntries(Object.entries(base.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])) };
}

/** Lead run with T-001 assigned to pm at T0. */
function withTask(p = project()): Run {
  const run = ledger.kickoff(p, createRun(p, { id: "run_1", featureSlug: "f", title: "F", now: T0 }), T0).run;
  return ledger.assignTasks(p, run, { fromRole: "lead", tasks: [{ toRole: "pm", title: "写 PRD", stageId: STAGE_IDS.clarify }], now: T0 }).run;
}

const done = { kind: "completed" } as const;

describe("turnEnded (B1)", () => {
  it("reminds once, then hands an unreported task to the user", () => {
    const p = project();
    const first = watch.turnEnded(p, withTask(p), { role: "pm", outcome: done, turnStartedAt: T1, now: T2 });
    expect(first.effects).toEqual([{ kind: "nudge", role: "pm", reason: "task", taskId: "T-001" }]);
    expect(first.run.tasks[0]!.nudges).toBe(1);

    const second = watch.turnEnded(p, first.run, { role: "pm", outcome: done, turnStartedAt: T2, now: T3 });
    expect(second.effects).toEqual([]);
    const task = second.run.tasks[0]!;
    expect(task.status).toBe("awaiting_approval");
    expect(task.report?.summary).toContain("没有汇报");
    expect(second.run.stages[STAGE_IDS.clarify]?.status).toBe("awaiting_approval");
    expect(second.events[0]?.type).toBe("task.unreported");

    // The user can still approve it; the lead then gets the note.
    expect(ledger.approveTask(p, second.run, { taskId: "T-001", now: LATER }).effects).toEqual([{ kind: "forward_report", taskId: "T-001" }]);
  });

  it("leaves alone work that arrived mid-turn, turns with progress, and unknown turn starts", () => {
    const p = project();
    const run = withTask(p);
    // Task assigned after the turn began: the member may not have seen it.
    expect(watch.turnEnded(p, run, { role: "pm", outcome: done, turnStartedAt: T0, now: T1 }).effects).toEqual([]);
    // Partial progress during the turn counts as communicating.
    const progressed = ledger.reportTask(p, run, { role: "pm", summary: "大纲写好", status: "partial", now: T2 }).run;
    expect(watch.turnEnded(p, progressed, { role: "pm", outcome: done, turnStartedAt: T1, now: T3 }).effects).toEqual([]);
    // After a plugin reload the start is unknown: no reminder; the watchdog covers it.
    expect(watch.turnEnded(p, run, { role: "pm", outcome: done, now: T3 }).effects).toEqual([]);
  });

  it("does not remind a member waiting on its own question", () => {
    const p = project();
    const asked = ledger.askUpstream(p, withTask(p), { role: "pm", question: "目标用户是谁？", now: T0 }).run;
    expect(watch.turnEnded(p, asked, { role: "pm", outcome: done, turnStartedAt: T1, now: T2 }).effects).toEqual([]);
  });

  it("reminds an upstream that ends its turn without answering, then warns the user", () => {
    const p = project();
    const asked = ledger.askUpstream(p, withTask(p), { role: "pm", question: "目标用户是谁？", now: T0 }).run;
    const first = watch.turnEnded(p, asked, { role: "lead", outcome: done, turnStartedAt: T1, now: T2 });
    expect(first.effects).toContainEqual({ kind: "nudge", role: "lead", reason: "question", questionId: "Q-001" });
    const second = watch.turnEnded(p, first.run, { role: "lead", outcome: done, turnStartedAt: T2, now: T3 });
    expect(second.events.map((e) => e.type)).toContain("question.unanswered");
    // Answering closes it and forwards to the asker.
    const answered = ledger.answerQuestion(p, second.run, { by: "lead", answer: "上班族", now: LATER });
    expect(answered.effects).toEqual([{ kind: "forward_answer", questionId: "Q-001" }]);
    expect(answered.run.questions[0]).toMatchObject({ answer: "上班族", answeredBy: "lead" });
  });

  it("reminds a lead that stops without a next step, then asks the user", () => {
    const p = project();
    const run = ledger.kickoff(p, createRun(p, { id: "run_1", featureSlug: "f", title: "F", now: T0 }), T0).run;
    const first = watch.turnEnded(p, run, { role: "lead", outcome: done, turnStartedAt: T1, now: T2 });
    expect(first.effects).toEqual([{ kind: "nudge", role: "lead", reason: "lead_idle" }]);
    const second = watch.turnEnded(p, first.run, { role: "lead", outcome: done, turnStartedAt: T2, now: T3 });
    expect(second.run.status).toBe("needs_human");
    // Assigning resets the reminder.
    const assigned = ledger.assignTasks(p, first.run, { fromRole: "lead", tasks: [{ toRole: "pm", title: "x" }], now: T3 }).run;
    expect(assigned.leadNudges).toBe(0);
  });

  it("records failed turns and ignores canceled ones or paused runs", () => {
    const p = project();
    const run = withTask(p);
    expect(watch.turnEnded(p, run, { role: "pm", outcome: { kind: "failed", error: "quota" }, turnStartedAt: T1, now: T2 }).events[0]?.type).toBe("turn.failed");
    expect(watch.turnEnded(p, run, { role: "pm", outcome: { kind: "canceled" }, turnStartedAt: T1, now: T2 }).events).toEqual([]);
    expect(watch.turnEnded(p, { ...run, status: "paused" }, { role: "pm", outcome: done, turnStartedAt: T1, now: T2 }).effects).toEqual([]);
  });

  it("works on running stages in managed mode", () => {
    const p = project(false);
    const run = start(p, createRun(p, { id: "run_1", featureSlug: "f", title: "F", now: T0 }), T0).run;
    const role = p.pipeline.stages.find((s) => s.id === STAGE_IDS.clarify)!.role;
    const first = watch.turnEnded(p, run, { role, outcome: done, turnStartedAt: T1, now: T2 });
    expect(first.effects).toEqual([{ kind: "nudge", role, reason: "stage", stageId: STAGE_IDS.clarify }]);
    const second = watch.turnEnded(p, first.run, { role, outcome: done, turnStartedAt: T2, now: T3 });
    expect(second.run.stages[STAGE_IDS.clarify]?.status).toBe("awaiting_approval");
  });
});

describe("checkTimeouts (B2)", () => {
  it("warns once per quiet spell and resets on new activity", () => {
    const p = project();
    const run = withTask(p);
    expect(watch.checkTimeouts(p, run, { now: T2, defaultMinutes: 30 })).toBeNull();
    const flagged = watch.checkTimeouts(p, run, { now: LATER, defaultMinutes: 30 })!;
    expect(flagged.events[0]).toMatchObject({ type: "task.timeout", role: "pm" });
    expect(watch.checkTimeouts(p, flagged.run, { now: LATER, defaultMinutes: 30 })).toBeNull();
    const progressed = ledger.reportTask(p, flagged.run, { role: "pm", summary: "进展", status: "partial", now: LATER }).run;
    expect(watch.checkTimeouts(p, progressed, { now: "2026-12-03T11:40:00.000Z", defaultMinutes: 30 })?.events).toHaveLength(1);
  });

  it("uses the stage's own timeout and can be disabled", () => {
    const p = project();
    const custom: ProjectConfig = { ...p, pipeline: { ...p.pipeline, stages: p.pipeline.stages.map((s) => (s.id === STAGE_IDS.clarify ? { ...s, timeoutMin: 5 } : s)) } };
    expect(watch.checkTimeouts(custom, withTask(custom), { now: T2, defaultMinutes: 0 })?.events).toHaveLength(1);
    expect(watch.checkTimeouts(p, withTask(p), { now: LATER, defaultMinutes: 0 })).toBeNull();
  });
});

describe("accrueUsage (B4)", () => {
  const limits = { runTokens: 10_000, runCostUsd: 0, pause: false };

  it("adds turns to the run and the role", () => {
    const p = project();
    const once = watch.accrueUsage(p, withTask(p), { role: "pm", usage: { inputTokens: 3000, outputTokens: 1000, totalCostUsd: 0.02 }, limits, now: T1 }).run;
    const twice = watch.accrueUsage(p, once, { role: "pm", usage: { inputTokens: 1000, outputTokens: 500 }, limits, now: T2 }).run;
    expect(twice.usage).toEqual({ tokens: 5500, costUsd: 0.02, turns: 2 });
    expect(twice.roleUsage.pm).toEqual({ tokens: 5500, costUsd: 0.02, turns: 2 });
  });

  it("warns once per budget line and pauses when configured", () => {
    const p = project();
    const over = { inputTokens: 9000, outputTokens: 2000 };
    const warned = watch.accrueUsage(p, withTask(p), { role: "pm", usage: over, limits, now: T1 });
    expect(warned.events.map((e) => e.type)).toEqual(["budget.exceeded"]);
    expect(warned.run.status).toBe("running");
    expect(watch.accrueUsage(p, warned.run, { role: "pm", usage: over, limits, now: T2 }).events).toEqual([]);

    const paused = watch.accrueUsage(p, withTask(p), { role: "pm", usage: over, limits: { ...limits, pause: true }, now: T1 });
    expect(paused.run.status).toBe("paused");
    expect(paused.effects).toEqual([{ kind: "stop_turns" }]);
  });

  it("checks a role's own budget", () => {
    const p = project();
    const capped: ProjectConfig = { ...p, roles: { ...p.roles, pm: { ...p.roles.pm!, budget: { costUsd: 0.5 } } } };
    const result = watch.accrueUsage(capped, withTask(capped), { role: "pm", usage: { totalCostUsd: 0.6 }, limits: { runTokens: 0, runCostUsd: 0, pause: false }, now: T1 });
    expect(result.run.budgetWarnings).toEqual(["role:pm.costUsd"]);
  });

  it("counts input plus output tokens", () => {
    expect(watch.turnTokens({ inputTokens: 10, cachedInputTokens: 8, outputTokens: 5 })).toBe(15);
    expect(watch.turnTokens(null)).toBe(0);
  });
});

describe("workingRoles (B6) and redispatch (B3)", () => {
  it("lists the assignees of open work plus the lead", () => {
    const p = project();
    expect(watch.workingRoles(p, withTask(p)).sort()).toEqual(["lead", "pm"]);
  });

  it("re-sends an open task and resets its reminders", () => {
    const p = project();
    const nudged = watch.turnEnded(p, withTask(p), { role: "pm", outcome: done, turnStartedAt: T1, now: T2 }).run;
    const again = ledger.redispatchTask(p, nudged, { taskId: "T-001", now: T3 });
    expect(again.effects).toEqual([{ kind: "task_dispatch", taskId: "T-001" }]);
    expect(again.run.tasks[0]).toMatchObject({ attempts: 2, nudges: 0, lastActivityAt: T3 });
    expect(() => ledger.redispatchTask(p, { ...nudged, status: "paused" }, { taskId: "T-001", now: T3 })).toThrow(/继续运行/);
  });
});
