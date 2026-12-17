import { describe, expect, it } from "vitest";
import { leadRole, projectMode, roleDepth, rootRoles, type ProjectConfig, type Run } from "../shared/model";
import { buildProjectConfig, DEFAULT_MODULES, STAGE_IDS } from "../shared/pipeline-template";
import { createRun } from "./engine";
import * as ledger from "./ledger";

const NOW = "2026-11-22T10:00:00.000Z";

function project(lead = true): ProjectConfig {
  const base = buildProjectConfig({
    id: "prj",
    name: "demo",
    rootPath: "/tmp/demo",
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    lead,
    now: NOW,
  });
  return { ...base, roles: Object.fromEntries(Object.entries(base.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])) };
}

function fresh(p = project()): Run {
  const run = createRun(p, { id: "run_1", featureSlug: "f", title: "F", now: NOW });
  return ledger.kickoff(p, run, NOW).run;
}

function assigned(t: ledger.LedgerTransition): string[] {
  return t.effects.filter((e) => e.kind === "task_dispatch").map((e) => (e as { taskId: string }).taskId);
}

describe("reporting tree helpers", () => {
  it("builds a one-level tree under the lead by default", () => {
    const p = project();
    expect(projectMode(p)).toBe("lead");
    expect(leadRole(p)).toBe("lead");
    expect(rootRoles(p)).toEqual(["lead"]);
    expect(roleDepth(p, "ios")).toBe(1);
    expect(roleDepth(p, "lead")).toBe(0);
  });

  it("is managed when nobody reports to anyone", () => {
    const p = project(false);
    expect(projectMode(p)).toBe("managed");
    expect(leadRole(p)).toBeNull();
    expect(p.roles.lead).toBeUndefined();
  });

  it("detects a cycle as depth -1 and no single lead", () => {
    const p = project();
    p.roles.lead = { ...p.roles.lead!, reportsTo: "pm" };
    expect(roleDepth(p, "pm")).toBe(-1);
    expect(leadRole(p)).toBeNull();
    expect(() => ledger.kickoff(p, createRun(p, { id: "r", featureSlug: "f", title: "F", now: NOW }), NOW)).toThrow(/根节点/);
  });
});

describe("assignTasks", () => {
  it("creates numbered tasks, inherits the stage gate, and marks the stage running", () => {
    const p = project();
    const t = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "pm", title: "PRD", stageId: STAGE_IDS.clarify }, { toRole: "design", title: "设计" }], now: NOW });
    expect(t.run.tasks.map((x) => [x.id, x.toRole, x.gate])).toEqual([["T-001", "pm", "human"], ["T-002", "design", "auto"]]);
    expect(t.run.stages[STAGE_IDS.clarify]?.status).toBe("running");
    expect(assigned(t)).toEqual(["T-001", "T-002"]);
    expect(t.events.map((e) => e.type)).toEqual(["task.assigned", "task.assigned"]);
  });

  it("rejects non-downstream targets, unknown stages, unbound roles, and busy assignees", () => {
    const p = project();
    const run = fresh(p);
    expect(() => ledger.assignTasks(p, run, { fromRole: "pm", tasks: [{ toRole: "ios", title: "x" }], now: NOW })).toThrow(/不能派任务给 ios/);
    expect(() => ledger.assignTasks(p, run, { fromRole: "lead", tasks: [{ toRole: "ios", title: "x", stageId: "nope" }], now: NOW })).toThrow(/未知阶段/);
    const unbound = { ...p, roles: { ...p.roles, ios: { ...p.roles.ios!, agentId: undefined } } };
    expect(() => ledger.assignTasks(unbound, run, { fromRole: "lead", tasks: [{ toRole: "ios", title: "x" }], now: NOW })).toThrow(/没有绑定/);
    const busy = ledger.assignTasks(p, run, { fromRole: "lead", tasks: [{ toRole: "ios", title: "x" }], now: NOW }).run;
    expect(() => ledger.assignTasks(p, busy, { fromRole: "lead", tasks: [{ toRole: "ios", title: "y" }], now: NOW })).toThrow(/未汇报/);
    expect(() => ledger.assignTasks(p, { ...run, status: "paused" }, { fromRole: "lead", tasks: [{ toRole: "ios", title: "x" }], now: NOW })).toThrow(/paused/);
  });
});

describe("reportTask / approve / reject", () => {
  it("forwards auto-gated reports and holds human-gated ones", () => {
    const p = project();
    let run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "pm", title: "PRD", stageId: STAGE_IDS.clarify }, { toRole: "design", title: "设计" }], now: NOW }).run;
    const held = ledger.reportTask(p, run, { role: "pm", summary: "ok", artifacts: ["PRD.md"], now: NOW });
    expect(held.run.tasks[0]?.status).toBe("awaiting_approval");
    expect(held.effects).toEqual([{ kind: "await_approval", taskId: "T-001" }]);
    expect(held.run.stages[STAGE_IDS.clarify]?.status).toBe("awaiting_approval");
    run = held.run;
    const forwarded = ledger.reportTask(p, run, { role: "design", summary: "done", now: NOW });
    expect(forwarded.run.tasks[1]?.status).toBe("done");
    expect(forwarded.effects).toEqual([{ kind: "forward_report", taskId: "T-002" }]);
  });

  it("uses taskId when given and refuses reports with nothing open", () => {
    const p = project();
    const run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "ios", title: "a" }], now: NOW }).run;
    expect(() => ledger.reportTask(p, run, { role: "ios", taskId: "T-999", summary: "x", now: NOW })).toThrow(/T-999/);
    expect(() => ledger.reportTask(p, run, { role: "android", summary: "x", now: NOW })).toThrow(/没有待汇报/);
    const t = ledger.reportTask(p, run, { role: "ios", taskId: "T-001", summary: "x", now: NOW });
    expect(t.run.tasks[0]?.report?.summary).toBe("x");
  });

  it("approve forwards; reject re-dispatches with feedback and bumps attempts", () => {
    const p = project();
    let run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "pm", title: "PRD", stageId: STAGE_IDS.clarify }], now: NOW }).run;
    run = ledger.reportTask(p, run, { role: "pm", summary: "v1", now: NOW }).run;
    const rejected = ledger.rejectTask(p, run, { taskId: "T-001", feedback: "缺验收标准", now: NOW });
    expect(rejected.run.tasks[0]).toMatchObject({ status: "assigned", attempts: 2, feedback: "缺验收标准", report: undefined });
    expect(rejected.effects).toEqual([{ kind: "task_dispatch", taskId: "T-001", feedback: "缺验收标准" }]);
    expect(rejected.run.stages[STAGE_IDS.clarify]?.status).toBe("running");
    run = ledger.reportTask(p, rejected.run, { role: "pm", summary: "v2", now: NOW }).run;
    const approved = ledger.approveTask(p, run, { taskId: "T-001", now: NOW });
    expect(approved.run.tasks[0]?.status).toBe("done");
    expect(approved.run.stages[STAGE_IDS.clarify]?.status).toBe("done");
    expect(approved.effects).toEqual([{ kind: "forward_report", taskId: "T-001" }]);
    expect(() => ledger.approveTask(p, approved.run, { taskId: "T-001", now: NOW })).toThrow(/done/);
  });

  it("partial reports keep the task open and forward progress", () => {
    const p = project();
    const run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "ios", title: "a" }], now: NOW }).run;
    const t = ledger.reportTask(p, run, { role: "ios", summary: "一半了", status: "partial", now: NOW });
    expect(t.run.tasks[0]?.status).toBe("assigned");
    expect(t.run.tasks[0]?.progress).toHaveLength(1);
    expect(t.effects).toEqual([{ kind: "forward_progress", taskId: "T-001" }]);
  });
});

describe("lead reports to the user", () => {
  it("completes the run only when nothing is pending and the bug gate is clear", () => {
    const p = project();
    let run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "ios", title: "a" }], now: NOW }).run;
    expect(() => ledger.reportTask(p, run, { role: "lead", summary: "done", now: NOW })).toThrow(/未汇报/);
    run = ledger.reportTask(p, run, { role: "ios", summary: "ok", now: NOW }).run;
    run = ledger.reportBugs(p, run, { role: "qa", bugs: [{ title: "b", severity: "P1", platform: "ios", status: "open", steps: "", expected: "", actual: "" }], now: NOW }).run;
    expect(() => ledger.reportTask(p, run, { role: "lead", summary: "done", now: NOW })).toThrow(/bug 未关闭/);
    run = ledger.reportBugs(p, run, { role: "qa", bugs: [{ id: "BUG-001", title: "b", severity: "P1", platform: "ios", status: "verified", steps: "", expected: "", actual: "" }], now: NOW }).run;
    const done = ledger.reportTask(p, run, { role: "lead", summary: "all done", now: NOW });
    expect(done.run.status).toBe("completed");
    expect(done.effects).toEqual([{ kind: "run_completed" }]);
    const progress = ledger.reportTask(p, fresh(p), { role: "lead", summary: "进展", status: "partial", now: NOW });
    expect(progress.run.status).toBe("running");
    expect(progress.events[0]?.type).toBe("lead.progress");
  });
});

describe("bug gate on test tasks", () => {
  function throughTest(p: ProjectConfig, bugs: Parameters<typeof ledger.reportBugs>[2]["bugs"], loop = 0): ledger.LedgerTransition {
    let run = { ...fresh(p), loop };
    run = ledger.assignTasks(p, run, { fromRole: "lead", tasks: [{ toRole: "qa", title: "test", stageId: STAGE_IDS.integrationTest }], now: NOW }).run;
    run = ledger.reportBugs(p, run, { role: "qa", bugs, now: NOW }).run;
    return ledger.reportTask(p, run, { role: "qa", summary: "tested", now: NOW });
  }
  const p0 = { title: "crash", severity: "P0" as const, platform: "ios", status: "open" as const, steps: "", expected: "", actual: "" };
  const p3 = { ...p0, severity: "P3" as const };

  it("completes when only low-severity bugs remain", () => {
    const t = throughTest(project(), [p3]);
    expect(t.run.status).toBe("completed");
    expect(t.run.bugs).toHaveLength(1);
    expect(t.effects.map((e) => e.kind)).toEqual(["forward_report", "run_completed"]);
  });

  it("starts a loop when blocking bugs remain and reports them grouped by platform", () => {
    const p = project();
    const t = throughTest(p, [p0, { ...p0, platform: "android", title: "anr" }]);
    expect(t.run.status).toBe("running");
    expect(t.run.loop).toBe(1);
    expect(t.effects).toEqual([{ kind: "forward_report", taskId: "T-001" }]);
    expect(t.events.map((e) => e.type)).toContain("loop.started");
    const groups = ledger.bugsByPlatform(p, t.run);
    expect(groups.map((g) => [g.platform, g.role, g.bugs.length])).toEqual([["ios", "ios", 1], ["android", "android", 1]]);
  });

  it("escalates at the loop limit", () => {
    const p = project();
    const t = throughTest(p, [p0], p.pipeline.maxLoops);
    expect(t.run.status).toBe("needs_human");
    expect(t.effects.map((e) => e.kind)).toEqual(["forward_report", "needs_human"]);
  });
});

describe("ask / block", () => {
  it("routes questions to the upstream role or the user", () => {
    const p = project();
    const run = fresh(p);
    expect(ledger.askUpstream(p, run, { role: "ios", question: "q", now: NOW }).effects).toEqual([{ kind: "forward_question", fromRole: "ios", toRole: "lead", question: "q", questionId: "Q-001" }]);
    expect(ledger.askUpstream(p, run, { role: "lead", question: "q", now: NOW }).effects).toEqual([{ kind: "forward_question", fromRole: "lead", toRole: null, question: "q", questionId: "Q-001" }]);
  });

  it("blocks the open task and hands the run to a human", () => {
    const p = project();
    const run = ledger.assignTasks(p, fresh(p), { fromRole: "lead", tasks: [{ toRole: "ios", title: "a", stageId: STAGE_IDS.devIos }], now: NOW }).run;
    const t = ledger.blockTask(p, run, { role: "ios", reason: "无证书", now: NOW });
    expect(t.run.status).toBe("needs_human");
    expect(t.run.tasks[0]?.status).toBe("blocked");
    expect(t.run.stages[STAGE_IDS.devIos]?.status).toBe("blocked");
  });
});
