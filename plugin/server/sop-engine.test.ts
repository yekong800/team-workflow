import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectOptionalNodes, type SopFile } from "../shared/sop";
import type { Executor, SopRun } from "../shared/sop-run";
import { parseSopText } from "./sop-file";
import {
  abortSopRun,
  answerQuestion,
  applyRuntimeChange,
  askQuestion,
  blockNode,
  approveNode,
  createSopRun,
  intervene,
  markNeedsHuman,
  pauseSopRun,
  pickStartable,
  rejectNode,
  reportBugs,
  reportNode,
  resumeSopRun,
  runtimeChangeProblems,
  startNode,
  turnEnded,
  type NodeReport,
  type SopTransition,
} from "./sop-engine";

const parsed = parseSopText(readFileSync(join(__dirname, "..", "sops/software-multiplatform.sop.yaml"), "utf8"), "yaml");
if (!parsed.ok) throw new Error("built-in SOP must parse");
/** Backend + iOS only (Android, HarmonyOS, admin web not selected). */
const SOP: SopFile = selectOptionalNodes(parsed.sop, ["ios"]);

const session = (agentId: string): Executor => ({ type: "session", agentId, title: agentId });
const ASSIGN: Record<string, Executor> = {
  prd: session("req-1"),
  design: session("des-1"),
  api: session("api-1"),
  backend: session("be-1"),
  ios: session("ios-1"),
  test: session("qa-1"),
  release: { type: "human" },
};
const PARAMS = { title: "登录", detail: "手机号验证码登录" };
const everything = { exists: () => true };
let clock = 0;
const now = () => `2026-12-26T10:${String(clock++).padStart(2, "0")}:00.000Z`;

function create(overrides: Partial<{ id: string; assignments: Record<string, Executor>; params: Record<string, string> }> = {}): SopTransition {
  return createSopRun({ id: overrides.id ?? "run_1", title: "登录", featureSlug: "login", sop: SOP, params: overrides.params ?? PARAMS, assignments: overrides.assignments ?? ASSIGN, now: now() });
}

/** Report done with every checklist item answered. */
function done(run: SopRun, nodeId: string, extra: Partial<NodeReport> = {}): NodeReport {
  const node = run.sop.snapshot.nodes.find((n) => n.id === nodeId)!;
  const a = run.assignments[nodeId] as Extract<Executor, { type: "session" }>;
  return { nodeId, agentId: a.agentId, status: "done", summary: `${node.name} 完成`, artifacts: [], checklist: node.checklist.map((item) => ({ item, done: true })), ...extra };
}

/** Starts the node and reports it done. */
function finish(run: SopRun, nodeId: string): SopRun {
  const started = startNode(run, nodeId, now()).run;
  return reportNode(started, done(started, nodeId), everything, now()).run;
}

const statuses = (run: SopRun) => Object.fromEntries(Object.entries(run.nodes).map(([k, v]) => [k, v.status]));

describe("createSopRun", () => {
  it("refuses to start with missing executors or parameters", () => {
    expect(() => create({ assignments: { ...ASSIGN, design: { type: "human" } } })).toThrow(/「UI\/UX 设计」（design\/）还没有指派执行会话/);
    expect(() => create({ params: { title: "登录" } })).toThrow(/缺少参数「需求说明」/);
  });

  it("starts with the first node ready and keeps a snapshot of the SOP", () => {
    const t = create();
    expect(t.run.status).toBe("running");
    expect(t.run.sop.snapshot.nodes.map((n) => n.id)).toEqual(["prd", "design", "api", "backend", "ios", "test", "release"]);
    expect(statuses(t.run).prd).toBe("ready");
    expect(t.effects).toEqual([{ kind: "node_ready", nodeId: "prd" }]);
  });
});

describe("a full run", () => {
  it("goes from PRD to release, with approvals and parallel nodes", () => {
    let run = create().run;
    const dispatch = startNode(run, "prd", now());
    expect(dispatch.effects).toEqual([{ kind: "dispatch", nodeId: "prd", agentId: "req-1" }]);
    run = reportNode(dispatch.run, done(dispatch.run, "prd"), everything, now()).run;
    expect(statuses(run).prd).toBe("awaiting_approval");

    run = approveNode(run, "prd", now()).run;
    expect(statuses(run)).toMatchObject({ prd: "done", design: "ready", api: "ready" });
    expect(pickStartable([run])).toEqual([
      { runId: "run_1", nodeId: "design" },
      { runId: "run_1", nodeId: "api" },
    ]);

    run = finish(run, "api");
    run = finish(run, "design");
    expect(statuses(run).design).toBe("awaiting_approval");
    expect(statuses(run).backend).toBe("pending");
    run = approveNode(run, "design", now()).run;
    expect(statuses(run)).toMatchObject({ backend: "ready", ios: "ready", test: "pending" });

    run = finish(finish(run, "backend"), "ios");
    expect(statuses(run).test).toBe("ready");
    run = finish(run, "test");
    expect(statuses(run).release).toBe("awaiting_approval");
    const end = approveNode(run, "release", now());
    expect(end.run.status).toBe("completed");
    expect(end.effects).toContainEqual({ kind: "completed" });
  });
});

describe("report checks", () => {
  const running = () => {
    const r = create().run;
    return startNode(r, "prd", now()).run;
  };

  it("refuses reports from another session, for another node, or with missing outputs", () => {
    const run = running();
    expect(() => reportNode(run, { ...done(run, "prd"), agentId: "be-1" }, everything, now())).toThrow(/不是派给这个会话的/);
    expect(() => reportNode(run, { ...done(run, "prd"), nodeId: "design" }, everything, now())).toThrow(/不在进行中/);
    const nothing = { exists: () => false };
    expect(() => reportNode(run, done(run, "prd"), nothing, now())).toThrow(/产出 PRD\.md 不存在/);
  });

  it("checks reported artifacts stay inside the workspace and every checklist item is answered", () => {
    const run = running();
    expect(() => reportNode(run, done(run, "prd", { artifacts: ["../design/x.md"] }), everything, now())).toThrow(/不在本工作区目录内/);
    expect(() => reportNode(run, done(run, "prd", { checklist: [] }), everything, now())).toThrow(/检查清单第 1 项「版本号加 0\.1」没有回答/);
  });

  it("looks for outputs under the node's workspace directory", () => {
    const run = running();
    const seen: string[] = [];
    reportNode(run, done(run, "prd", { artifacts: ["notes.md"] }), { exists: (p) => (seen.push(p), true) }, now());
    expect(seen).toEqual(["requirements/PRD.md", "requirements/notes.md"]);
  });
});

/** Runs up to the point where the test node is running. */
function atTest(): SopRun {
  let run = create().run;
  run = approveNode(finish(run, "prd"), "prd", now()).run;
  run = approveNode(finish(finish(run, "api"), "design"), "design", now()).run;
  run = finish(finish(run, "backend"), "ios");
  return startNode(run, "test", now()).run;
}

describe("sending work back", () => {
  it("lets the user send an approval back to an allowed upstream node with feedback", () => {
    let run = create().run;
    run = approveNode(finish(run, "prd"), "prd", now()).run;
    run = finish(finish(run, "api"), "design");
    expect(() => rejectNode(run, "design", "api", "接口不对", now())).toThrow(/只能打回到/);
    const back = rejectNode(run, "design", "prd", "补充找回密码", now()).run;
    expect(statuses(back)).toMatchObject({ prd: "ready", design: "pending", api: "pending" }); // Y2: every started downstream node redoes
    expect(back.nodes.prd!.feedback).toBe("补充找回密码");
    expect(back.nodes.prd!.rejects).toBe(1);
    expect(startNode(back, "prd", now()).effects).toEqual([{ kind: "dispatch", nodeId: "prd", agentId: "req-1", feedback: "补充找回密码" }]);
  });

  it("sends test rework to the nodes owning open P0/P1 bugs", () => {
    let run = atTest();
    run = reportBugs(run, "test", [{ title: "验证码过期未校验", severity: "P1", platform: "backend", status: "open", steps: "", expected: "", actual: "" }, { title: "文案", severity: "P3", platform: "ios", status: "open", steps: "", expected: "", actual: "" }], now());
    expect(run.bugs.map((b) => b.id)).toEqual(["BUG-001", "BUG-002"]);
    const back = reportNode(run, { ...done(run, "test"), status: "rework", reason: "P1 未修复" }, everything, now()).run;
    expect(statuses(back)).toMatchObject({ backend: "ready", ios: "done", test: "pending" });
    expect(back.loop).toBe(1);
    // Backend fixed → test runs again.
    expect(statuses(finish(back, "backend")).test).toBe("ready");
  });

  it("refuses rework with nothing to send back to", () => {
    const run = atTest();
    expect(() => reportNode(run, { ...done(run, "test"), status: "rework" }, everything, now())).toThrow(/没有可以打回的节点/);
    expect(() => reportNode(run, { ...done(run, "test"), status: "rework", reworkTo: ["prd"] }, everything, now())).toThrow(/不在本节点可打回的范围/);
  });

  it("stops for a human after maxRejects, then 「交给 X」 carries the rework out with fresh counters", () => {
    let run = atTest();
    for (let i = 0; i < SOP.maxRejects; i++) {
      run = reportNode(run, { ...done(run, "test"), status: "rework", reworkTo: ["backend"], reason: `第 ${i + 1} 次` }, everything, now()).run;
      run = startNode(finish(run, "backend"), "test", now()).run;
    }
    const stuck = reportNode(run, { ...done(run, "test"), status: "rework", reworkTo: ["backend"], reason: "还是不行" }, everything, now());
    expect(stuck.run.status).toBe("needs_human");
    expect(stuck.run.attention).toHaveLength(1);
    expect(stuck.run.attention[0]).toMatchObject({ nodeId: "test", rework: { targets: ["backend"], feedback: "还是不行" } });
    expect(stuck.run.attention[0]!.reason).toMatch(/已达 5 次/);
    expect(stuck.effects[0]).toMatchObject({ kind: "needs_human", nodeId: "test" });
    // The stuck node is locked: its session cannot report until the user decides.
    expect(() => reportNode(stuck.run, done(stuck.run, "test"), everything, now())).toThrow(/在等用户介入/);

    const handed = intervene(stuck.run, { action: "reassign", nodeId: "backend", executor: session("be-2") }, now()).run;
    expect(handed.status).toBe("running");
    expect(handed.attention).toEqual([]);
    expect(handed.assignments.backend).toEqual(session("be-2"));
    expect(statuses(handed)).toMatchObject({ backend: "ready", test: "pending" });
    expect(handed.nodes.backend!.rejects).toBe(1);
    expect(startNode(handed, "backend", now()).effects[0]).toMatchObject({ agentId: "be-2", feedback: "还是不行" });
  });
});

describe("intervening in the session", () => {
  it("marks a node complete with a note, or skips only optional nodes", () => {
    const run = atTest();
    expect(() => intervene(run, { action: "skip", nodeId: "test" }, now())).toThrow(/不是可选节点/);
    expect(() => intervene(run, { action: "complete", nodeId: "test", note: " " }, now())).toThrow(/要写说明/);
    const completed = intervene(run, { action: "complete", nodeId: "test", note: "P2 以下可上线" }, now()).run;
    expect(completed.nodes.test).toMatchObject({ status: "done", manual: true });
    expect(statuses(completed).release).toBe("awaiting_approval");

    const withAndroid = createSopRun({ id: "r2", title: "x", featureSlug: "x", sop: selectOptionalNodes(parsed.ok ? parsed.sop : SOP, ["android"]), params: PARAMS, assignments: { ...ASSIGN, android: session("and-1") }, now: now() }).run;
    expect(intervene(withAndroid, { action: "skip", nodeId: "android" }, now()).run.nodes.android!.status).toBe("skipped");
  });

  it("aborts and stops the sessions that are working", () => {
    const t = abortSopRun(atTest(), now());
    expect(t.run.status).toBe("aborted");
    expect(t.effects).toEqual([{ kind: "stop", agentIds: ["qa-1"] }]);
    expect(() => approveNode(t.run, "release", now())).toThrow(/已中止/);
  });
});

describe("pause and resume", () => {
  it("stops running turns on pause and dispatches them again on resume", () => {
    const paused = pauseSopRun(atTest(), now());
    expect(paused.effects).toEqual([{ kind: "stop", agentIds: ["qa-1"] }]);
    expect(() => startNode(paused.run, "test", now())).toThrow(/已暂停/);
    const resumed = resumeSopRun(paused.run, now());
    expect(resumed.run.status).toBe("running");
    expect(statuses(resumed.run).test).toBe("ready");
    expect(resumed.effects).toContainEqual({ kind: "node_ready", nodeId: "test" });
  });
});

describe("pickStartable", () => {
  it("runs one node per workspace across runs, older runs first", () => {
    const a = startNode(create({ id: "run_a" }).run, "prd", now()).run;
    const b = create({ id: "run_b" }).run;
    expect(pickStartable([b, a])).toEqual([]);
    const aDone = reportNode(a, done(a, "prd"), everything, now()).run;
    // Waiting for approval does not hold the workspace.
    expect(pickStartable([b, aDone])).toEqual([{ runId: "run_b", nodeId: "prd" }]);
  });

  it("does not start nodes of paused or stuck runs", () => {
    const paused = pauseSopRun(create().run, now()).run;
    expect(pickStartable([paused])).toEqual([]);
  });
});

describe("review-closure-2 fixes", () => {
  it("X1: an intervention on another node does not clear the stuck one", () => {
    const withAndroid = createSopRun({ id: "r_x1", title: "x", featureSlug: "x", sop: selectOptionalNodes(parsed.ok ? parsed.sop : SOP, ["ios", "android"]), params: PARAMS, assignments: { ...ASSIGN, android: session("and-1") }, now: now() }).run;
    const stuck = markNeedsHuman(withAndroid, "prd", "需求-1 会话已归档", now()).run;
    expect(stuck.status).toBe("needs_human");
    const skipped = intervene(stuck, { action: "skip", nodeId: "android" }, now()).run;
    expect(skipped.status).toBe("needs_human");
    expect(skipped.attention.map((a) => a.nodeId)).toEqual(["prd"]);
    expect(intervene(skipped, { action: "reassign", nodeId: "prd", executor: session("req-2") }, now()).run.status).toBe("running");
  });

  it("X2: handing a node that has not been reached yet only changes who will do it", () => {
    const run = create().run;
    const t = intervene(run, { action: "reassign", nodeId: "backend", executor: session("be-2") }, now());
    expect(statuses(t.run).backend).toBe("pending");
    expect(t.run.assignments.backend).toEqual(session("be-2"));
    expect(t.effects).toEqual([]);
    expect(() => intervene(run, { action: "retry", nodeId: "backend" }, now())).toThrow(/还没轮到/);
  });

  it("X4: while one node waits for a human, other branches keep going", () => {
    let run = create().run;
    run = approveNode(finish(run, "prd"), "prd", now()).run;
    run = startNode(run, "api", now()).run;
    run = markNeedsHuman(run, "design", "设计会话不可执行", now()).run;
    expect(run.status).toBe("needs_human");
    expect(pickStartable([run])).toEqual([]);
    run = reportNode(run, done(run, "api"), everything, now()).run;
    expect(statuses(run).api).toBe("done");
    expect(() => startNode(run, "design", now())).toThrow(/在等你介入/);
  });

  it("Y2: sending work back resets every started node downstream of the target", () => {
    let run = create().run;
    run = approveNode(finish(run, "prd"), "prd", now()).run;
    run = finish(run, "api");
    run = finish(run, "design");
    const back = rejectNode(run, "design", "prd", "补充找回密码", now());
    expect(statuses(back.run)).toMatchObject({ prd: "ready", design: "pending", api: "pending", backend: "pending" });
  });

  it("Y2: nodes still running downstream are stopped", () => {
    let run = create().run;
    run = approveNode(finish(run, "prd"), "prd", now()).run;
    run = startNode(run, "api", now()).run;
    run = finish(run, "design");
    const back = rejectNode(run, "design", "prd", "改需求", now());
    expect(back.effects[0]).toEqual({ kind: "stop", agentIds: ["api-1"] });
    expect(statuses(back.run).api).toBe("pending");
  });

  it("Y4: run-level attention items are cleared with 「继续」", () => {
    const stuck = markNeedsHuman(create().run, undefined, "派发失败：daemon 重启中", now()).run;
    expect(stuck.status).toBe("needs_human");
    expect(intervene(stuck, { action: "continue" }, now()).run.status).toBe("running");
    expect(() => intervene(create().run, { action: "continue" }, now())).toThrow(/没有需要/);
  });

  it("Y8: a gatekeeper cannot pass while P0/P1 bugs it is responsible for are open", () => {
    let run = atTest();
    run = reportBugs(run, "test", [{ title: "崩溃", severity: "P0", platform: "ios", status: "open", steps: "", expected: "", actual: "" }], now());
    expect(() => reportNode(run, done(run, "test"), everything, now())).toThrow(/未关闭的 P0\/P1 bug：BUG-001 崩溃/);
    run = reportBugs(run, "test", [{ id: "BUG-001", title: "崩溃", severity: "P0", platform: "ios", status: "wontfix", steps: "", expected: "", actual: "" }], now());
    expect(statuses(reportNode(run, done(run, "test"), everything, now()).run).release).toBe("awaiting_approval");
  });

  it("X8: a running run may change existing nodes but not add, remove or move them", () => {
    const run = create().run;
    const edited = { ...run.sop.snapshot, nodes: run.sop.snapshot.nodes.map((n) => (n.id === "api" ? { ...n, instructions: "加上错误码表" } : n)) };
    expect(runtimeChangeProblems(run, edited)).toEqual([]);
    expect(applyRuntimeChange(run, edited, now()).run.sop.snapshot.nodes.find((n) => n.id === "api")!.instructions).toBe("加上错误码表");
    const added = { ...run.sop.snapshot, nodes: [...run.sop.snapshot.nodes, { ...run.sop.snapshot.nodes[2]!, id: "perf", name: "性能测试", workspace: { path: "test-perf", title: "性能", does: [], doesNot: [], readOnly: [] } }] };
    expect(runtimeChangeProblems(run, added).join()).toMatch(/不能新增节点「性能测试」/);
    const moved = { ...run.sop.snapshot, nodes: run.sop.snapshot.nodes.map((n) => (n.id === "api" ? { ...n, workspace: { ...n.workspace!, path: "contract" } } : n)) };
    expect(() => applyRuntimeChange(run, moved, now())).toThrow(/不能改「接口约定」的工作区目录/);
  });
});

describe("session signals", () => {
  it("reminds once when a turn ends without a report, then needs a human", () => {
    const run = startNode(create().run, "prd", now()).run;
    const first = turnEnded(run, "req-1", now())!;
    expect(first.effects).toEqual([{ kind: "nudge", nodeId: "prd", agentId: "req-1" }]);
    const second = turnEnded(first.run, "req-1", now())!;
    expect(second.run.status).toBe("needs_human");
    expect(second.run.attention[0]).toMatchObject({ nodeId: "prd" });
    // Locked now: further turns do nothing; a reassign clears it and the counter restarts on dispatch.
    expect(turnEnded(second.run, "req-1", now())).toBeNull();
    const handed = intervene(second.run, { action: "reassign", nodeId: "prd", executor: session("req-2") }, now()).run;
    expect(startNode(handed, "prd", now()).run.nodes.prd!.nudges).toBe(0);
    expect(turnEnded(create().run, "req-1", now())).toBeNull();
  });

  it("blocks a node and asks questions only from the session working on it", () => {
    const run = startNode(create().run, "prd", now()).run;
    expect(() => blockNode(run, "prd", "be-1", "x", now())).toThrow(/不是这个会话正在做的/);
    expect(blockNode(run, "prd", "req-1", "没有需求原文", now()).run.attention[0]!.reason).toMatch(/做不下去：没有需求原文/);
    const asked = askQuestion(run, "prd", "req-1", "要支持邮箱登录吗？", now());
    expect(asked.run.questions[0]).toMatchObject({ id: "Q-001", nodeId: "prd", agentId: "req-1" });
    expect(asked.run.status).toBe("running");
    const answered = answerQuestion(asked.run, "Q-001", "不要", now());
    expect(answered.effects).toEqual([{ kind: "answer", questionId: "Q-001", agentId: "req-1" }]);
    expect(() => answerQuestion(answered.run, "Q-001", "再答", now())).toThrow(/已经回答过了/);
  });
});

describe("re-delivering while the user has not approved yet", () => {
  it("replaces the delivery and asks the user to look again", () => {
    let run = create().run;
    run = finish(run, "prd");
    expect(statuses(run).prd).toBe("awaiting_approval");
    const again = reportNode(run, { ...done(run, "prd"), summary: "按 Q-001 补齐" }, everything, now());
    expect(again.run.nodes.prd).toMatchObject({ status: "awaiting_approval", summary: "按 Q-001 补齐" });
    expect(again.effects).toEqual([{ kind: "await_human", nodeId: "prd", updated: true }]);
    expect(() => reportNode(run, { ...done(run, "prd"), agentId: "be-1" }, everything, now())).toThrow(/不是派给这个会话的/);
    expect(() => reportNode(run, { ...done(run, "prd"), status: "rework", reworkTo: ["prd"] }, everything, now())).toThrow(/不在进行中/);
  });
});
