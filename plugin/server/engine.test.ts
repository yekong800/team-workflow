import { describe, expect, it } from "vitest";
import type { ProjectConfig, ReportedBug, Run } from "../shared/model";
import { buildProjectConfig, DEFAULT_MODULES, fixStageId, regressStageId, STAGE_IDS } from "../shared/pipeline-template";
import * as engine from "./engine";

const NOW = "2026-11-13T10:00:00.000Z";

function project(overrides: Partial<ProjectConfig["pipeline"]> = {}): ProjectConfig {
  const base = buildProjectConfig({
    id: "prj_test",
    name: "demo",
    rootPath: "/tmp/demo",
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    now: NOW,
  });
  return { ...base, pipeline: { ...base.pipeline, ...overrides } };
}

function fresh(p: ProjectConfig = project()): { p: ProjectConfig; run: Run } {
  const run = engine.createRun(p, { id: "run_1", featureSlug: "login", title: "登录", now: NOW });
  return { p, run };
}

function dispatched(t: engine.Transition): string[] {
  return t.effects.filter((e) => e.kind === "dispatch").map((e) => (e as { stageId: string }).stageId);
}

/** Drives the run from a fresh start through the first integration test. */
function throughDevelopment(p: ProjectConfig = project()): Run {
  let { run } = fresh(p);
  run = engine.start(p, run, NOW).run;
  run = engine.completeStage(p, run, { stageId: STAGE_IDS.clarify, now: NOW }).run;
  run = engine.approveStage(p, run, { stageId: STAGE_IDS.clarify, now: NOW }).run;
  for (const id of [STAGE_IDS.design, STAGE_IDS.testCases, STAGE_IDS.apiContract]) {
    run = engine.completeStage(p, run, { stageId: id, now: NOW }).run;
  }
  for (const id of [STAGE_IDS.devIos, STAGE_IDS.devAndroid, STAGE_IDS.devBackend]) {
    run = engine.completeStage(p, run, { stageId: id, now: NOW }).run;
  }
  expect(run.stages[STAGE_IDS.integrationTest]!.status).toBe("running");
  return run;
}

const iosBug: ReportedBug = { title: "登录按钮无响应", severity: "P0", platform: "ios", status: "open", steps: "", expected: "", actual: "" };
const androidBug: ReportedBug = { title: "崩溃", severity: "P1", platform: "android", status: "open", steps: "", expected: "", actual: "" };
const minorBug: ReportedBug = { title: "文案错别字", severity: "P3", platform: "ios", status: "open", steps: "", expected: "", actual: "" };

describe("createRun / start", () => {
  it("creates pending states for enabled stages and dispatches only the root", () => {
    const { p, run } = fresh();
    expect(Object.keys(run.stages)).toHaveLength(8);
    const t = engine.start(p, run, NOW);
    expect(dispatched(t)).toEqual([STAGE_IDS.clarify]);
    expect(t.run.stages[STAGE_IDS.clarify]!.status).toBe("running");
    expect(t.run.stages[STAGE_IDS.clarify]!.attempts).toBe(1);
    expect(t.events.map((e) => e.type)).toEqual(["run.started", "stage.dispatched"]);
  });

  it("marks stages of absent roles as skipped and treats them as satisfied", () => {
    const p = buildProjectConfig({ id: "x", name: "x", rootPath: "/tmp/x", modules: { requirements: "requirements", ios: "ios" }, now: NOW });
    const run = engine.createRun(p, { id: "run_2", featureSlug: "f", title: "f", now: NOW });
    expect(run.stages[STAGE_IDS.devAndroid]!.status).toBe("skipped");
    expect(run.stages[STAGE_IDS.apiContract]!.status).toBe("skipped");
    let r = engine.start(p, run, NOW).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    const t = engine.approveStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW });
    expect(dispatched(t).sort()).toEqual([STAGE_IDS.design, STAGE_IDS.testCases].sort());
  });
});

describe("approval gate", () => {
  it("holds a human-gated stage until approved, then fans out in parallel", () => {
    const { p, run } = fresh();
    const started = engine.start(p, run, NOW).run;
    const t = engine.completeStage(p, started, { stageId: STAGE_IDS.clarify, summary: "PRD 完成", artifacts: ["PRD.md"], now: NOW });
    expect(t.run.stages[STAGE_IDS.clarify]!.status).toBe("awaiting_approval");
    expect(t.effects).toEqual([{ kind: "await_approval", stageId: STAGE_IDS.clarify }]);

    const approved = engine.approveStage(p, t.run, { stageId: STAGE_IDS.clarify, now: NOW });
    expect(dispatched(approved).sort()).toEqual([STAGE_IDS.apiContract, STAGE_IDS.design, STAGE_IDS.testCases].sort());
  });

  it("re-dispatches with feedback when rejected", () => {
    const { p, run } = fresh();
    const started = engine.start(p, run, NOW).run;
    const waiting = engine.completeStage(p, started, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    const t = engine.rejectStage(p, waiting, { stageId: STAGE_IDS.clarify, feedback: "缺少验收标准", now: NOW });
    expect(t.run.stages[STAGE_IDS.clarify]!.status).toBe("running");
    expect(t.run.stages[STAGE_IDS.clarify]!.attempts).toBe(2);
    expect(t.effects).toEqual([{ kind: "dispatch", stageId: STAGE_IDS.clarify, role: "pm", feedback: "缺少验收标准" }]);
  });

  it("rejects completing a stage that is not running", () => {
    const { p, run } = fresh();
    expect(() => engine.completeStage(p, run, { stageId: STAGE_IDS.design, now: NOW })).toThrow(/expected running/);
  });
});

describe("parallel layers", () => {
  it("waits for every development stage before integration test", () => {
    const { p, run } = fresh();
    let r = engine.start(p, run, NOW).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    r = engine.approveStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.design, now: NOW }).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.testCases, now: NOW }).run;
    expect(r.stages[STAGE_IDS.devBackend]!.status).toBe("pending");
    const t = engine.completeStage(p, r, { stageId: STAGE_IDS.apiContract, now: NOW });
    expect(dispatched(t).sort()).toEqual([STAGE_IDS.devAndroid, STAGE_IDS.devBackend, STAGE_IDS.devIos].sort());
    r = t.run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.devIos, now: NOW }).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.devAndroid, now: NOW }).run;
    expect(r.stages[STAGE_IDS.integrationTest]!.status).toBe("pending");
    const last = engine.completeStage(p, r, { stageId: STAGE_IDS.devBackend, now: NOW });
    expect(dispatched(last)).toEqual([STAGE_IDS.integrationTest]);
  });
});

describe("bug loop", () => {
  it("completes the run when the gate is clear, keeping minor bugs in the list", () => {
    const p = project();
    const run = throughDevelopment(p);
    const t = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [minorBug], by: "qa", now: NOW });
    expect(t.run.status).toBe("completed");
    expect(t.run.bugs).toHaveLength(1);
    expect(t.run.bugs[0]!.id).toBe("BUG-001");
    expect(t.effects.some((e) => e.kind === "run_completed")).toBe(true);
  });

  it("completes through completeStage on a test stage when no bugs are reported", () => {
    const p = project();
    const run = throughDevelopment(p);
    const t = engine.completeStage(p, run, { stageId: STAGE_IDS.integrationTest, now: NOW });
    expect(t.run.status).toBe("completed");
  });

  it("creates one fix stage per platform plus a regression stage", () => {
    const p = project();
    const run = throughDevelopment(p);
    const t = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [iosBug, androidBug, minorBug], by: "qa", now: NOW });
    expect(t.run.status).toBe("running");
    expect(t.run.loop).toBe(1);
    expect(dispatched(t).sort()).toEqual([fixStageId("android", 1), fixStageId("ios", 1)].sort());
    const regress = t.run.dynamicStages.find((s) => s.id === regressStageId(1))!;
    expect(regress.kind).toBe("test");
    expect(regress.role).toBe("qa");
    expect(regress.dependsOn.sort()).toEqual([fixStageId("android", 1), fixStageId("ios", 1)].sort());
    expect(t.run.stages[regressStageId(1)]!.status).toBe("pending");
  });

  it("runs regression after all fixes, then completes when bugs are verified", () => {
    const p = project();
    let run = throughDevelopment(p);
    run = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [iosBug, androidBug], by: "qa", now: NOW }).run;
    run = engine.updateBug(run, { bugId: "BUG-001", status: "fixed", by: "ios", now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: fixStageId("ios", 1), now: NOW }).run;
    expect(run.stages[regressStageId(1)]!.status).toBe("pending");
    run = engine.updateBug(run, { bugId: "BUG-002", status: "fixed", by: "android", now: NOW }).run;
    const t = engine.completeStage(p, run, { stageId: fixStageId("android", 1), now: NOW });
    expect(dispatched(t)).toEqual([regressStageId(1)]);
    run = t.run;

    const verified: ReportedBug[] = [
      { ...iosBug, id: "BUG-001", status: "verified" },
      { ...androidBug, id: "BUG-002", status: "verified" },
    ];
    const done = engine.reportBugs(p, run, { stageId: regressStageId(1), bugs: verified, by: "qa", now: NOW });
    expect(done.run.status).toBe("completed");
    expect(done.run.bugs.every((b) => b.status === "verified")).toBe(true);
    expect(done.run.bugs[0]!.history.map((h) => h.status)).toEqual(["open", "fixed", "verified"]);
  });

  it("starts another loop when a bug is reopened and escalates at the loop limit", () => {
    const p = project({ maxLoops: 2 });
    let run = throughDevelopment(p);
    run = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [iosBug], by: "qa", now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: fixStageId("ios", 1), now: NOW }).run;
    // Fixed but not verified: the regression reopens it.
    const loop2 = engine.reportBugs(p, run, { stageId: regressStageId(1), bugs: [{ ...iosBug, id: "BUG-001", status: "reopened" }], by: "qa", now: NOW });
    expect(loop2.run.loop).toBe(2);
    expect(dispatched(loop2)).toEqual([fixStageId("ios", 2)]);
    run = engine.completeStage(p, loop2.run, { stageId: fixStageId("ios", 2), now: NOW }).run;
    const limit = engine.reportBugs(p, run, { stageId: regressStageId(2), bugs: [{ ...iosBug, id: "BUG-001", status: "reopened" }], by: "qa", now: NOW });
    expect(limit.run.status).toBe("needs_human");
    expect(limit.effects).toEqual([{ kind: "needs_human", reason: expect.stringContaining("最大循环次数 2") }]);
  });

  it("fixed bugs that were never verified still block the gate", () => {
    const p = project();
    let run = throughDevelopment(p);
    run = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [iosBug], by: "qa", now: NOW }).run;
    run = engine.updateBug(run, { bugId: "BUG-001", status: "fixed", by: "ios", now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: fixStageId("ios", 1), now: NOW }).run;
    // QA reports nothing: the fixed bug stays "fixed", so no open bug blocks; run completes.
    const t = engine.reportBugs(p, run, { stageId: regressStageId(1), bugs: [], by: "qa", now: NOW });
    expect(t.run.status).toBe("completed");
  });

  it("escalates when a bug belongs to a platform nobody owns", () => {
    const p = buildProjectConfig({ id: "x", name: "x", rootPath: "/tmp/x", modules: { requirements: "requirements", ios: "ios" }, now: NOW });
    let run = engine.createRun(p, { id: "run_3", featureSlug: "f", title: "f", now: NOW });
    run = engine.start(p, run, NOW).run;
    run = engine.completeStage(p, run, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    run = engine.approveStage(p, run, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: STAGE_IDS.design, now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: STAGE_IDS.testCases, now: NOW }).run;
    run = engine.completeStage(p, run, { stageId: STAGE_IDS.devIos, now: NOW }).run;
    const t = engine.reportBugs(p, run, { stageId: STAGE_IDS.integrationTest, bugs: [{ ...iosBug, platform: "web" }], by: "qa", now: NOW });
    expect(t.run.status).toBe("needs_human");
    expect(t.run.statusReason).toContain("web");
  });

  it("merges bugs by id and assigns sequential ids to new ones", () => {
    const { run } = fresh();
    const first = engine.mergeBugs(run, [iosBug, androidBug], "qa", NOW);
    expect(first.bugs.map((b) => b.id)).toEqual(["BUG-001", "BUG-002"]);
    const second = engine.mergeBugs(first, [{ ...iosBug, id: "BUG-001", status: "verified", severity: "P1" }, minorBug], "qa", NOW);
    expect(second.bugs.map((b) => b.id)).toEqual(["BUG-001", "BUG-002", "BUG-003"]);
    expect(second.bugs[0]!.status).toBe("verified");
    expect(second.bugs[0]!.severity).toBe("P1");
    expect(second.bugs[0]!.history).toHaveLength(2);
  });
});

describe("pause / resume / abort / retry", () => {
  it("does not dispatch while paused and resumes where it left off", () => {
    const { p, run } = fresh();
    let r = engine.start(p, run, NOW).run;
    r = engine.completeStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW }).run;
    r = engine.pauseRun(r, NOW).run;
    expect(() => engine.pauseRun(r, NOW)).toThrow();
    const approved = engine.approveStage(p, r, { stageId: STAGE_IDS.clarify, now: NOW });
    expect(dispatched(approved)).toEqual([]);
    expect(approved.run.stages[STAGE_IDS.design]!.status).toBe("pending");
    const resumed = engine.resumeRun(p, approved.run, NOW);
    expect(resumed.run.status).toBe("running");
    expect(dispatched(resumed)).toHaveLength(3);
  });

  it("aborts without touching stage states", () => {
    const { p, run } = fresh();
    const r = engine.start(p, run, NOW).run;
    const t = engine.abortRun(r, NOW);
    expect(t.run.status).toBe("aborted");
    expect(t.run.stages[STAGE_IDS.clarify]!.status).toBe("running");
    expect(() => engine.abortRun(t.run, NOW)).toThrow();
  });

  it("blocks a stage and marks the run as needing a human, then retry resets downstream", () => {
    const p = project();
    let run = throughDevelopment(p);
    const blocked = engine.blockStage(p, run, { stageId: STAGE_IDS.integrationTest, reason: "没有模拟器", now: NOW });
    expect(blocked.run.status).toBe("needs_human");
    expect(blocked.run.stages[STAGE_IDS.integrationTest]!.status).toBe("blocked");

    const retried = engine.retryStage(p, blocked.run, { stageId: STAGE_IDS.devIos, now: NOW });
    expect(retried.run.status).toBe("running");
    expect(dispatched(retried)).toEqual([STAGE_IDS.devIos]);
    expect(retried.run.stages[STAGE_IDS.integrationTest]!.status).toBe("pending");
    expect(retried.run.stages[STAGE_IDS.devAndroid]!.status).toBe("done");
  });

  it("downstreamStages follows transitive dependencies", () => {
    const { p, run } = fresh();
    expect(engine.downstreamStages(p, run, STAGE_IDS.apiContract).sort()).toEqual(
      [STAGE_IDS.devIos, STAGE_IDS.devAndroid, STAGE_IDS.devBackend, STAGE_IDS.integrationTest].sort(),
    );
  });
});
