import { mkdtemp, mkdir, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Executor, SopRun } from "../shared/sop-run";
import { SopService, type SessionInfo, type SopPort } from "./sop-service";
import { isPluginMessage } from "./sop-prompts";
import { ProjectStore, RegistryStore } from "./store";

const BUILTIN = path.join(__dirname, "..", "sops", "software-multiplatform.sop.yaml");

class FakePort implements SopPort {
  sessions = new Map<string, SessionInfo>();
  sent: { to: string; text: string }[] = [];
  interrupted: string[] = [];
  user = new Map<string, string[]>();
  async send(agentId: string, text: string) {
    this.sent.push({ to: agentId, text });
  }
  async inspect(agentId: string) {
    return this.sessions.get(agentId) ?? { exists: false, archived: false, cwd: null, title: null };
  }
  async interrupt(agentId: string) {
    this.interrupted.push(agentId);
  }
  async userMessages(agentId: string, limit: number) {
    return (this.user.get(agentId) ?? []).slice(-limit);
  }
  say(agentId: string, ...messages: string[]) {
    this.user.set(agentId, [...(this.user.get(agentId) ?? []), ...messages]);
  }
  lastTo(agentId: string) {
    return [...this.sent].reverse().find((m) => m.to === agentId)?.text ?? "";
  }
}

let root: string;
let data: string;
let port: FakePort;
let service: SopService;
let clock = 0;
const PID = "prj_demo";

const SESSIONS: [string, string, string][] = [
  ["root", "总控-1", ""],
  ["req-1", "需求-1", "requirements"],
  ["req-2", "需求-2", "requirements"],
  ["des-1", "设计-1", "design"],
  ["api-1", "接口-1", "api"],
  ["be-1", "后台-1", "code/backend"],
  ["ios-1", "iOS-1", "code/ios"],
  ["qa-1", "测试-1", "test"],
];
const ASSIGN: Record<string, Executor> = {
  prd: { type: "session", agentId: "req-1" },
  design: { type: "session", agentId: "des-1" },
  api: { type: "session", agentId: "api-1" },
  backend: { type: "session", agentId: "be-1" },
  ios: { type: "session", agentId: "ios-1" },
  test: { type: "session", agentId: "qa-1" },
  release: { type: "human" },
};
const PARAMS = { title: "登录", detail: "手机号验证码登录" };

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "tw-sop-"));
  data = await mkdtemp(path.join(os.tmpdir(), "tw-data-"));
  const store = new ProjectStore(root);
  await mkdir(path.join(store.dir, "sops"), { recursive: true });
  await copyFile(BUILTIN, path.join(store.dir, "sops", "software-multiplatform.sop.yaml"));
  const now = new Date().toISOString();
  await store.writeProject({
    version: 1, id: PID, name: "demo-shop", rootPath: root, featuresDir: "requirements/features", modules: {}, roles: {},
    pipeline: { stages: [], maxLoops: 5, gate: { severities: ["P0", "P1"] } }, layout: {}, createdAt: now, updatedAt: now,
    sop: { file: "software-multiplatform.sop.yaml", id: "kinyo/software-multiplatform", version: "1.0.0", selected: ["ios"], workspaces: {} },
  });
  const registry = new RegistryStore(data);
  await registry.upsert({ id: PID, rootPath: root, name: "demo-shop", addedAt: now } as never);
  port = new FakePort();
  for (const [id, title, dir] of SESSIONS) port.sessions.set(id, { exists: true, archived: false, cwd: path.join(root, dir), title });
  clock = 0;
  service = new SopService({ registry, port: () => port, now: () => new Date(Date.UTC(2026, 11, 30, 10, clock++)).toISOString() });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(data, { recursive: true, force: true });
});

const touch = async (rel: string) => {
  await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
  await writeFile(path.join(root, rel), "x");
};
const status = (run: SopRun) => Object.fromEntries(Object.entries(run.nodes).map(([k, v]) => [k, v.status]));
const answers = (items: string[]) => items.map((item) => ({ item, done: true }));
const start = () => service.startRun(PID, { title: "登录", params: PARAMS, assignments: ASSIGN, startedBy: "root" });

describe("SopService", () => {
  it("knows where a session sits in the project", async () => {
    expect((await service.placeOf(path.join(root, "code/backend/src")))?.node?.id).toBe("backend");
    expect((await service.placeOf(root))?.node).toBeNull();
    expect(await service.placeOf(os.tmpdir())).toBeNull();
  });

  it("refuses executors outside the node's workspace", async () => {
    await expect(service.startRun(PID, { title: "x", params: PARAMS, assignments: { ...ASSIGN, prd: { type: "session", agentId: "be-1" } } })).rejects.toThrow(/「需求与 PRD」只能交给 requirements\/ 里的会话/);
    port.sessions.set("des-1", { exists: true, archived: true, cwd: path.join(root, "design"), title: "设计-1" });
    await expect(start()).rejects.toThrow(/「UI\/UX 设计」指派的会话不存在或已归档/);
  });

  it("runs the SOP end to end through sessions and the user's replies", async () => {
    let run = await start();
    expect(status(run).prd).toBe("running");
    expect(port.lastTo("req-1")).toMatch(/【SOP 任务】软件开发（多端） v1\.0\.0 · 运行 \S+「登录」· 节点 1\/7「需求与 PRD」[\s\S]*手机号验证码登录/);

    // Report checks run against the real file system.
    await expect(service.report("req-1", { nodeId: "prd", status: "done", summary: "PRD 写好了", artifacts: [], checklist: answers(["版本号加 0.1", "变更记录已写明本次改动"]) })).rejects.toThrow(/产出 PRD\.md 不存在/);
    await touch("requirements/PRD.md");
    run = await service.report("req-1", { nodeId: "prd", status: "done", summary: "PRD 写好了", artifacts: [], checklist: answers(["版本号加 0.1", "变更记录已写明本次改动"]) });
    expect(status(run).prd).toBe("awaiting_approval");
    expect(port.lastTo("root")).toMatch(/【等你确认】.*「需求与 PRD」已完成[\s\S]*回复「通过」/);

    // The AI cannot approve for the user; the user's own words do.
    await expect(service.decide("root", PID, run.id, { nodeId: "prd", decision: "approve" })).rejects.toThrow(/需要用户先在会话里明确回复/);
    port.say("root", "通过");
    run = await service.decide("root", PID, run.id, { nodeId: "prd", decision: "approve" });
    expect(status(run)).toMatchObject({ prd: "done", design: "running", api: "running" });

    await touch("api/openapi.yaml");
    run = await service.report("api-1", { nodeId: "api", status: "done", summary: "接口好了", artifacts: [], checklist: [] });
    await touch("design/ui-spec.md");
    await touch("design/prototype.html");
    run = await service.report("des-1", { nodeId: "design", status: "done", summary: "设计好了", artifacts: [], checklist: [] });
    port.say("root", "通过 UI/UX 设计");
    run = await service.decide("root", PID, run.id, { nodeId: "design", decision: "approve" });
    expect(status(run)).toMatchObject({ backend: "running", ios: "running" });

    run = await service.report("be-1", { nodeId: "backend", status: "done", summary: "后台好了", artifacts: [], checklist: answers(["单元测试通过", "没有修改本目录以外的文件"]) });
    run = await service.report("ios-1", { nodeId: "ios", status: "done", summary: "iOS 好了", artifacts: [], checklist: answers(["编译通过", "单元测试通过"]) });
    expect(status(run).test).toBe("running");

    // Bugs: the plugin writes bugs.md, the test node sends work back to the owner.
    await service.reportBugs("qa-1", { bugs: [{ title: "验证码过期未校验", severity: "P1", platform: "backend", status: "open", steps: "", expected: "", actual: "" }] });
    expect(await readFile(path.join(root, "test/bugs.md"), "utf8")).toMatch(/BUG-001 \| P1 \| backend \| open/);
    run = await service.report("qa-1", { nodeId: "test", status: "rework", summary: "P1 未修复", artifacts: [], checklist: [], reason: "P1 未修复" });
    expect(status(run)).toMatchObject({ backend: "running", test: "pending" });
    expect(port.lastTo("be-1")).toMatch(/⚠ 这是返工，意见：P1 未修复/);
    run = await service.report("be-1", { nodeId: "backend", status: "done", summary: "修了", artifacts: [], checklist: answers(["单元测试通过", "没有修改本目录以外的文件"]) });
    await service.reportBugs("qa-1", { bugs: [{ id: "BUG-001", title: "验证码过期未校验", severity: "P1", platform: "backend", status: "verified", steps: "", expected: "", actual: "" }] });
    await touch("test/cases.md");
    await touch("test/report.md");
    run = await service.report("qa-1", { nodeId: "test", status: "done", summary: "全部通过", artifacts: [], checklist: answers(["每条验收标准都有用例", "P0 / P1 已清零"]) });
    expect(status(run).release).toBe("awaiting_approval");

    port.say("root", "通过 上线确认");
    run = await service.decide("root", PID, run.id, { nodeId: "release", decision: "approve" });
    expect(run.status).toBe("completed");
    expect(port.lastTo("root")).toMatch(/【运行完成】/);
  });

  it("asks for the node name when several approvals wait, and checks reject targets against the reply", async () => {
    let run = await start();
    await touch("requirements/PRD.md");
    run = await service.report("req-1", { nodeId: "prd", status: "done", summary: "ok", artifacts: [], checklist: answers(["版本号加 0.1", "变更记录已写明本次改动"]) });
    port.say("root", "打回 需求与 PRD 到 需求与 PRD：补充找回密码");
    await expect(service.decide("root", PID, run.id, { nodeId: "prd", decision: "reject", to: "design" })).rejects.toThrow(/和 design 对不上/);
    run = await service.decide("root", PID, run.id, { nodeId: "prd", decision: "reject", to: "prd" });
    expect(status(run).prd).toBe("running");
    expect(port.lastTo("req-1")).toMatch(/返工，意见：补充找回密码/);
  });

  it("reminds a silent session once, then asks the user in that session; 「交给」 must match the reply", async () => {
    const run = await start();
    await service.turnEnded("req-1");
    expect(port.lastTo("req-1")).toMatch(/【SOP 提醒】/);
    await service.turnEnded("req-1");
    const stuck = (await service.getRun(PID, run.id))!;
    expect(stuck.status).toBe("needs_human");
    expect(port.lastTo("req-1")).toMatch(/【需要你介入】[\s\S]*连续 2 次回合结束都没有汇报[\s\S]*「交给 <会话名>」/);

    port.say("req-1", "交给 需求-2");
    await expect(service.intervene("req-1", PID, run.id, { action: "reassign", nodeId: "prd", executor: { type: "session", agentId: "be-1" } })).rejects.toThrow(/对不上/);
    const handed = await service.intervene("req-1", PID, run.id, { action: "reassign", nodeId: "prd", executor: { type: "session", agentId: "req-2", title: "需求-2" } });
    expect(handed.status).toBe("running");
    expect(status(handed).prd).toBe("running");
    expect(port.lastTo("req-2")).toMatch(/【SOP 任务】/);
  });

  it("aborts only after 中止运行 then 确定", async () => {
    const run = await start();
    port.say("root", "中止运行");
    await expect(service.control("root", PID, run.id, "abort")).rejects.toThrow(/「中止运行」，然后「确定」/);
    port.say("root", "确定");
    const aborted = await service.control("root", PID, run.id, "abort");
    expect(aborted.status).toBe("aborted");
    expect(port.interrupted).toEqual(["req-1"]);
  });

  it("routes questions to the starter and answers back to the asker", async () => {
    const run = await start();
    await service.ask("req-1", { text: "要支持邮箱登录吗？" });
    expect(port.lastTo("root")).toMatch(/【提问 Q-001】.*「需求与 PRD」问：要支持邮箱登录吗？/);
    await service.answer(PID, run.id, "Q-001", "不要");
    expect(port.lastTo("req-1")).toMatch(/【回答 Q-001】[\s\S]*用户回答：不要/);
    await service.block("req-1", { reason: "没有需求原文" });
    expect((await service.getRun(PID, run.id))!.attention[0]!.reason).toMatch(/做不下去：没有需求原文/);
  });

  it("queues a second run behind the first in the same workspace and starts it when free", async () => {
    const a = await start();
    const b = await service.startRun(PID, { title: "找回密码", params: { title: "找回密码", detail: "x" }, assignments: { ...ASSIGN, prd: { type: "session", agentId: "req-2" } }, startedBy: "root" });
    expect(status(b).prd).toBe("ready");
    await touch("requirements/PRD.md");
    await service.report("req-1", { nodeId: "prd", status: "done", summary: "ok", artifacts: [], checklist: answers(["版本号加 0.1", "变更记录已写明本次改动"]) });
    expect(status((await service.getRun(PID, b.id))!).prd).toBe("running");
    expect(status((await service.getRun(PID, a.id))!).prd).toBe("awaiting_approval");
  });

  it("after a restart, nodes whose session is gone need a human", async () => {
    const run = await start();
    port.sessions.delete("req-1");
    await service.recover();
    const after = (await service.getRun(PID, run.id))!;
    expect(after.status).toBe("needs_human");
    expect(after.attention[0]!.reason).toMatch(/执行会话已不在/);
    expect(port.lastTo("root")).toMatch(/【需要你介入】/);
  });

  it("accepts parameters keyed by their label (what the AI was shown)", async () => {
    const run = await service.startRun(PID, { title: "登录", params: { 需求标题: "登录", 需求说明: "验证码登录" }, assignments: ASSIGN, startedBy: "root" });
    expect(run.params).toEqual({ title: "登录", detail: "验证码登录" });
    await expect(service.startRun(PID, { title: "x", params: { title: "x" }, assignments: ASSIGN })).rejects.toThrow(/缺少参数「需求说明」（键名 detail）/);
  });

  it("recognises every message the plugin sends, so reply checks can skip them", async () => {
    await start();
    expect(port.sent.length).toBeGreaterThan(0);
    for (const m of port.sent) expect(isPluginMessage(m.text), m.text.slice(0, 20)).toBe(true);
    expect(isPluginMessage("通过")).toBe(false);
  });

  it("describes progress for workflow_get_context", async () => {
    await start();
    const text = await service.context("req-1", path.join(root, "requirements"));
    expect(text).toMatch(/你在「需求」工作区（requirements\/）[\s\S]*你正在做：运行 .*「登录」的节点「需求与 PRD」/);
    expect(await service.context("x", os.tmpdir())).toMatch(/不在绑定了流程的工程里/);
  });
});
