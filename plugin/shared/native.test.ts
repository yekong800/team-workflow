import { describe, expect, it } from "vitest";
import { createRun } from "../server/engine";
import * as ledger from "../server/ledger";
import { bugsCard, parseWf, reportCard, roleBadge, roleSummary, taskCard } from "./native";
import { buildProjectConfig, DEFAULT_MODULES, STAGE_IDS } from "./pipeline-template";

const NOW = "2026-12-03T10:00:00.000Z";
const base = buildProjectConfig({ id: "prj", name: "demo", rootPath: "/tmp/demo", modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])), lead: true, now: NOW });
const project = { ...base, roles: Object.fromEntries(Object.entries(base.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])) };

function runWithTask() {
  const run = ledger.kickoff(project, createRun(project, { id: "run_1", featureSlug: "login", title: "登录", now: NOW }), NOW).run;
  return ledger.assignTasks(project, run, { fromRole: "lead", tasks: [{ toRole: "ios", title: "做登录页", instructions: "照设计稿", inputs: ["requirements/features/login/PRD.md"], stageId: STAGE_IDS.devIos }], now: NOW }).run;
}

describe("role summary", () => {
  it("shows a member's open task, what it waits on and its badge", () => {
    const run = runWithTask();
    const ios = roleSummary(project, "ios", run);
    expect(ios).toMatchObject({ roleName: "iOS 开发", reportsTo: "项目负责人", run: { title: "登录", featureDir: "requirements/features/login" } });
    expect(ios.tasks.map((t) => t.id)).toEqual(["T-001"]);
    expect(roleBadge(ios)).toBe("iOS 开发 · T-001");
    const lead = roleSummary(project, "lead", run);
    expect(lead.waitingOn.map((t) => t.id)).toEqual(["T-001"]);
    expect(roleBadge(lead)).toBe("项目负责人 · 等 1 个汇报");
    expect(roleBadge(roleSummary(project, "ios", null))).toBe("iOS 开发");
  });

  it("puts open questions first", () => {
    const run = ledger.askUpstream(project, runWithTask(), { role: "ios", question: "支持暗色吗？", now: NOW }).run;
    expect(roleBadge(roleSummary(project, "lead", run))).toBe("项目负责人 · 待回答");
  });
});

describe("timeline cards", () => {
  it("builds task, report and bug cards with stable ids", () => {
    const run = runWithTask();
    const task = run.tasks[0]!;
    expect(taskCard(project, run, task)).toMatchObject({ kind: "task", id: "tw:task:run_1:T-001:1", data: { from: "项目负责人", stage: "iOS 开发", inputs: ["requirements/features/login/PRD.md"] } });
    const reported = ledger.reportTask(project, run, { role: "ios", summary: "完成，单测 12/12", artifacts: ["ios/Login.swift"], now: NOW }).run;
    expect(reportCard(project, reported, reported.tasks[0]!)).toMatchObject({ kind: "report", data: { from: "iOS 开发", summary: "完成，单测 12/12", artifacts: ["ios/Login.swift"] } });
    expect(bugsCard(project, reported)).toBeNull();
    const buggy = ledger.reportBugs(project, reported, { role: "qa", bugs: [{ title: "崩溃", severity: "P0", platform: "ios", status: "open", steps: "", expected: "", actual: "" }], now: NOW }).run;
    expect(bugsCard(project, buggy)).toMatchObject({ kind: "bugs", data: { gate: ["P0", "P1"], bugs: [{ severity: "P0", platform: "ios" }] } });
  });
});

describe("/wf", () => {
  it("parses commands in English and Chinese", () => {
    expect(parseWf("")).toEqual({ kind: "status" });
    expect(parseWf("start 手机号登录\n6 位验证码")).toEqual({ kind: "start", title: "手机号登录", description: "6 位验证码" });
    expect(parseWf("需求")).toEqual({ kind: "help" });
    expect(parseWf("approve t-003")).toEqual({ kind: "approve", taskId: "T-003" });
    expect(parseWf("确认")).toEqual({ kind: "approve" });
    expect(parseWf("暂停")).toEqual({ kind: "pause" });
    expect(parseWf("resume")).toEqual({ kind: "resume" });
    expect(parseWf("what")).toEqual({ kind: "help" });
  });
});
