import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STAGE_IDS } from "../shared/pipeline-template";
import { scanProjectRoot } from "./scan";
import { loggingDispatcher, WorkflowService, type Dispatcher } from "./service";
import { RegistryStore } from "./store";

let tmp: string;
let root: string;
let dispatched: string[];
let service: WorkflowService;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), "tw-service-"));
  root = path.join(tmp, "my-app");
  for (const dir of ["ios", "Android", "web-service", "node_modules"]) await mkdir(path.join(root, dir), { recursive: true });
  dispatched = [];
  const dispatcher: Dispatcher = {
    async dispatchStage({ stage, feedback }) {
      dispatched.push(feedback ? `${stage.id}!${feedback}` : stage.id);
    },
    async kickoff({ role }) {
      dispatched.push(`kickoff:${role}`);
    },
    async dispatchTask({ task, feedback }) {
      dispatched.push(feedback ? `task:${task.id}→${task.toRole}!${feedback}` : `task:${task.id}→${task.toRole}`);
    },
    async forwardReport({ task }) {
      dispatched.push(`report:${task.id}→${task.fromRole}`);
    },
    async forwardProgress({ task }) {
      dispatched.push(`progress:${task.id}→${task.fromRole}`);
    },
    async forwardQuestion({ fromRole, toRole, questionId }) {
      dispatched.push(`ask:${questionId}:${fromRole}→${toRole ?? "user"}`);
    },
    async forwardAnswer({ question }) {
      dispatched.push(`answer:${question.id}→${question.fromRole}`);
    },
    async nudge({ effect }) {
      dispatched.push(`nudge:${effect.role}:${effect.reason}`);
    },
    async resume({ role, task }) {
      dispatched.push(`resume:${role}:${task?.id ?? "-"}`);
    },
    async message({ role }) {
      dispatched.push(`msg→${role}`);
    },
    async notify() {},
  };
  service = new WorkflowService({ registry: new RegistryStore(path.join(tmp, "data")), dispatcher });
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("scanProjectRoot", () => {
  it("suggests module directories case-insensitively and ignores node_modules", async () => {
    const result = await scanProjectRoot(root);
    expect(result.exists).toBe(true);
    expect(result.directories).toEqual(["Android", "ios", "web-service"]);
    expect(result.suggestions).toEqual({ requirements: "requirements", ios: "ios", android: "Android", backend: "web-service" });
    expect(result.alreadyInitialized).toBe(false);
    expect((await scanProjectRoot(path.join(tmp, "nope"))).exists).toBe(false);
  });
});

describe("WorkflowService", () => {
  async function init(lead = false) {
    const scan = await scanProjectRoot(root);
    const project = await service.initProject({ rootPath: root, modules: scan.suggestions, lead });
    // Runs need every required role bound to an agent.
    return service.updateProject(project.id, (p) => ({
      ...p,
      roles: Object.fromEntries(Object.entries(p.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])),
    }));
  }

  it("initialises a project, registers it, and reuses the id on re-init", async () => {
    const project = await init();
    expect(project.name).toBe("my-app");
    expect(Object.keys(project.roles).sort()).toEqual(["android", "backend", "design", "ios", "pm", "qa"]);
    expect(project.roles.pm?.reportsTo).toBeUndefined();
    expect((await service.listProjects()).map((p) => p.id)).toEqual([project.id]);
    const again = await service.initProject({ rootPath: root, modules: { requirements: "requirements", ios: "ios" } });
    expect(again.id).toBe(project.id);
    expect(again.modules.ios?.dir).toBe("ios");
    expect(await readFile(path.join(root, ".team-workflow", ".gitignore"), "utf8")).toContain("runs/");
  });

  it("creates a run, dispatches the first stage, and writes the feature README", async () => {
    const project = await init();
    const run = await service.createRun(project.id, { title: "手机号登录", description: "支持验证码" });
    expect(run.status).toBe("running");
    expect(run.featureSlug).toMatch(/^feature-\d+$/);
    expect(dispatched).toEqual([STAGE_IDS.clarify]);
    const readme = await readFile(path.join(root, "requirements/features", run.featureSlug, "README.md"), "utf8");
    expect(readme).toContain("手机号登录");
    expect((await service.listRuns(project.id)).map((r) => r.id)).toEqual([run.id]);
    await expect(service.createRun(project.id, { title: "second" })).rejects.toThrow(/进行中/);
  });

  it("refuses to start a run while a required role is unbound", async () => {
    const scan = await scanProjectRoot(root);
    const project = await service.initProject({ rootPath: root, modules: scan.suggestions });
    await expect(service.createRun(project.id, { title: "x" })).rejects.toThrow(/未绑定 Agent/);
    expect(dispatched).toEqual([]);
    expect(await service.listRuns(project.id)).toEqual([]);
  });

  it("persists every transition and the bug list files", async () => {
    const project = await init();
    const run = await service.createRun(project.id, { title: "login" });
    await service.completeStage(project.id, run.id, { stageId: STAGE_IDS.clarify, summary: "PRD ok", artifacts: ["PRD.md"] });
    await service.rejectStage(project.id, run.id, STAGE_IDS.clarify, "补充验收标准");
    expect(dispatched).toEqual([STAGE_IDS.clarify, `${STAGE_IDS.clarify}!补充验收标准`]);
    await service.completeStage(project.id, run.id, { stageId: STAGE_IDS.clarify });
    await service.approveStage(project.id, run.id, STAGE_IDS.clarify);
    for (const id of [STAGE_IDS.design, STAGE_IDS.testCases, STAGE_IDS.apiContract, STAGE_IDS.devIos, STAGE_IDS.devAndroid, STAGE_IDS.devBackend]) {
      await service.completeStage(project.id, run.id, { stageId: id });
    }
    const afterBugs = await service.reportBugs(project.id, run.id, {
      stageId: STAGE_IDS.integrationTest,
      by: "qa",
      bugs: [{ title: "崩溃", severity: "P0", platform: "ios", status: "open", steps: "打开", expected: "不崩", actual: "崩" }],
    });
    expect(afterBugs.loop).toBe(1);
    expect(dispatched.at(-1)).toBe("fix:ios#1");
    const md = await readFile(path.join(root, "requirements/features", run.featureSlug, "bug-list.md"), "utf8");
    expect(md).toContain("BUG-001");
    expect(md).toContain("P0");
    const json = JSON.parse(await readFile(path.join(root, "requirements/features", run.featureSlug, "bug-list.json"), "utf8")) as unknown[];
    expect(json).toHaveLength(1);

    const reloaded = await service.getRun(project.id, run.id);
    expect(reloaded?.stages["fix:ios#1"]?.status).toBe("running");
    const store = await service.storeFor(project.id);
    const events = await store.readEvents(run.id, { afterSeq: -1, limit: 100 });
    expect(events.map((e) => e.type)).toContain("loop.started");
    expect(events.every((e, i) => e.seq === i)).toBe(true);
  });

  it("lead mode: kicks off the lead, routes assignments, reports, gates and bugs", async () => {
    const project = await init(true);
    expect(project.roles.lead).toBeDefined();
    expect(project.roles.pm?.reportsTo).toBe("lead");
    const run = await service.createRun(project.id, { title: "lead flow" });
    expect(run.mode).toBe("lead");
    expect(dispatched).toEqual(["kickoff:lead"]);

    // Only downstream roles may be assigned to.
    await expect(service.assignTasks(project.id, run.id, { fromRole: "pm", tasks: [{ toRole: "ios", title: "x" }] })).rejects.toThrow(/不能派任务/);

    let r = await service.assignTasks(project.id, run.id, { fromRole: "lead", tasks: [{ toRole: "pm", title: "写 PRD", stageId: STAGE_IDS.clarify }] });
    expect(r.tasks[0]).toMatchObject({ id: "T-001", toRole: "pm", gate: "human", status: "assigned" });
    expect(r.stages[STAGE_IDS.clarify]?.status).toBe("running");
    expect(dispatched.at(-1)).toBe("task:T-001→pm");

    r = await service.reportTask(project.id, run.id, { role: "pm", summary: "PRD 完成", artifacts: ["requirements/features/x/PRD.md"] });
    expect(r.tasks[0]?.status).toBe("awaiting_approval");
    expect(dispatched.filter((d) => d.startsWith("report:"))).toEqual([]);

    r = await service.rejectTask(project.id, run.id, "T-001", "补验收标准");
    expect(r.tasks[0]).toMatchObject({ status: "assigned", attempts: 2, feedback: "补验收标准" });
    expect(dispatched.at(-1)).toBe("task:T-001→pm!补验收标准");

    r = await service.reportTask(project.id, run.id, { role: "pm", summary: "PRD 完成 v2" });
    r = await service.approveTask(project.id, run.id, "T-001");
    expect(r.tasks[0]?.status).toBe("done");
    expect(r.stages[STAGE_IDS.clarify]?.status).toBe("done");
    expect(dispatched.at(-1)).toBe("report:T-001→lead");

    r = await service.assignTasks(project.id, run.id, {
      fromRole: "lead",
      tasks: [
        { toRole: "design", title: "设计", stageId: STAGE_IDS.design },
        { toRole: "qa", title: "用例", stageId: STAGE_IDS.testCases },
      ],
    });
    expect(r.tasks.map((t) => t.id)).toEqual(["T-001", "T-002", "T-003"]);
    await expect(service.assignTasks(project.id, run.id, { fromRole: "lead", tasks: [{ toRole: "qa", title: "again" }] })).rejects.toThrow(/未汇报/);

    r = await service.reportTask(project.id, run.id, { role: "design", summary: "设计稿", status: "partial" });
    expect(dispatched.at(-1)).toBe("progress:T-002→lead");
    expect(r.tasks[1]?.status).toBe("assigned");
    r = await service.reportTask(project.id, run.id, { role: "design", summary: "设计完成" });
    r = await service.reportTask(project.id, run.id, { role: "qa", summary: "用例完成" });
    expect(r.tasks.every((t) => t.status === "done")).toBe(true);

    // Test task: bugs merge, gate fails, loop starts; lead cannot close the run with open P0.
    r = await service.assignTasks(project.id, run.id, { fromRole: "lead", tasks: [{ toRole: "qa", title: "集成测试", stageId: STAGE_IDS.integrationTest }] });
    r = await service.reportBugsLead(project.id, run.id, { role: "qa", bugs: [{ title: "崩溃", severity: "P0", platform: "ios", status: "open", steps: "", expected: "", actual: "" }] });
    expect(r.bugs).toHaveLength(1);
    r = await service.reportTask(project.id, run.id, { role: "qa", summary: "1 条 P0" });
    expect(r.loop).toBe(1);
    expect(r.status).toBe("running");
    await expect(service.reportTask(project.id, run.id, { role: "lead", summary: "全部完成" })).rejects.toThrow(/bug 未关闭/);

    r = await service.updateBug(project.id, run.id, { bugId: "BUG-001", status: "verified", by: "qa" });
    r = await service.reportTask(project.id, run.id, { role: "lead", summary: "全部完成" });
    expect(r.status).toBe("completed");

    const store = await service.storeFor(project.id);
    const events = await store.readEvents(run.id, { afterSeq: -1, limit: 200 });
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(["run.started", "task.assigned", "task.awaiting_approval", "task.rejected", "task.approved", "task.progress", "bugs.reported", "loop.started", "run.completed"]));
  });

  it("lead mode: questions go upstream, blocks escalate, resolveAgent finds the role", async () => {
    const project = await init(true);
    const run = await service.createRun(project.id, { title: "ask" });
    await service.assignTasks(project.id, run.id, { fromRole: "lead", tasks: [{ toRole: "ios", title: "开发" }] });
    await service.ask(project.id, run.id, "ios", "接口字段？");
    expect(dispatched.at(-1)).toBe("ask:Q-001:ios→lead");
    await service.ask(project.id, run.id, "lead", "要不要支持横屏？");
    expect(dispatched.at(-1)).toBe("ask:Q-002:lead→user");
    const ctx = await service.resolveAgent("agent_ios");
    expect(ctx?.roleKey).toBe("ios");
    expect(ctx?.run?.id).toBe(run.id);
    expect(await service.resolveAgent("agent_nobody")).toBeNull();
    const blocked = await service.blockTask(project.id, run.id, "ios", "没有证书");
    expect(blocked.status).toBe("needs_human");
    expect(blocked.tasks[0]?.status).toBe("blocked");
    const resumed = await service.control(project.id, run.id, "resume");
    expect(resumed.status).toBe("running");
    expect(dispatched.filter((d) => d.startsWith("kickoff"))).toHaveLength(1);
  });

  it("a run waiting for a human still counts as in progress (review A4)", async () => {
    const project = await init(true);
    const run = await service.createRun(project.id, { title: "stuck" });
    await service.assignTasks(project.id, run.id, { fromRole: "lead", tasks: [{ toRole: "ios", title: "开发" }] });
    expect((await service.blockTask(project.id, run.id, "ios", "没有证书")).status).toBe("needs_human");
    await expect(service.createRun(project.id, { title: "second" })).rejects.toThrow(/进行中的运行「stuck」/);

    // Data written by older versions may already hold a second open run: resuming must not make both run.
    const { store } = await service.requireProject(project.id);
    await store.writeRun({ ...run, id: "run_legacy", title: "legacy", featureSlug: "legacy", status: "running" });
    await expect(service.control(project.id, run.id, "resume")).rejects.toThrow(/还有进行中的运行「legacy」/);
    await service.control(project.id, "run_legacy", "abort");
    expect((await service.control(project.id, run.id, "resume")).status).toBe("running");
  });

  it("usePaseo sends through the latest connection and keeps a custom dispatcher", async () => {
    const fresh = new WorkflowService({ registry: new RegistryStore(path.join(tmp, "data2")) });
    const sent: string[] = [];
    const fakePaseo = (name: string) => ({ agents: { ref: (id: string) => ({ send: async () => { sent.push(`${name}:${id}`); } }) } }) as never;
    fresh.usePaseo(fakePaseo("first"));
    fresh.usePaseo(fakePaseo("second"));
    const other = path.join(tmp, "other-app");
    await mkdir(path.join(other, "ios"), { recursive: true });
    const scan = await scanProjectRoot(other);
    const p = await fresh.initProject({ rootPath: other, modules: scan.suggestions, lead: true });
    await fresh.updateProject(p.id, (x) => ({ ...x, roles: Object.fromEntries(Object.entries(x.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])) }));
    await fresh.createRun(p.id, { title: "after reload" });
    expect(sent).toEqual(["second:agent_lead"]);
    // A service built with a custom dispatcher keeps it.
    service.usePaseo(fakePaseo("ignored"));
    const project = await init();
    await service.createRun(project.id, { title: "custom stays" });
    expect(dispatched.length).toBeGreaterThan(0);
  });

  describe("M2 member turns", () => {
    function fakePort(states: Record<string, Partial<import("./dispatcher").AgentState>>) {
      const interrupted: string[] = [];
      const port: import("./dispatcher").AgentPort = {
        send: async () => {},
        inspect: async (id) => ({ exists: true, archived: false, busy: false, labels: {}, usage: null, ...states[id] }),
        interrupt: async (id) => {
          interrupted.push(id);
        },
      };
      return { port, interrupted };
    }

    async function leadRunWithTask(svc: WorkflowService, pid: string) {
      const run = await svc.createRun(pid, { title: "登录" });
      return svc.assignTasks(pid, run.id, { fromRole: "lead", tasks: [{ toRole: "pm", title: "写 PRD" }] });
    }

    function serviceWith(port: import("./dispatcher").AgentPort, clock: { now: string }) {
      return new WorkflowService({
        registry: new RegistryStore(path.join(tmp, "data")),
        dispatcher: { ...loggingDispatcher, nudge: async ({ effect }) => void dispatched.push(`nudge:${effect.role}:${effect.reason}`), resume: async ({ role, task }) => void dispatched.push(`resume:${role}:${task?.id ?? "-"}`) },
        port,
        now: () => clock.now,
        budgetLimits: async () => ({ runTokens: 0, runCostUsd: 0, pause: false }),
      });
    }

    it("adds a member's turn usage and reminds it of an unreported task", async () => {
      const project = await init(true);
      const clock = { now: "2026-12-03T10:00:00.000Z" };
      const labels = { "team-workflow/project": project.id };
      const { port } = fakePort({ agent_pm: { labels, usage: { inputTokens: 1200, outputTokens: 300, totalCostUsd: 0.01 } } });
      const svc = serviceWith(port, clock);
      const run = await leadRunWithTask(svc, project.id);
      clock.now = "2026-12-03T10:01:00.000Z";
      svc.turnStarted("agent_pm");
      clock.now = "2026-12-03T10:05:00.000Z";
      await svc.turnEnded("agent_pm", { kind: "completed" });
      const after = (await svc.getRun(project.id, run.id))!;
      expect(after.roleUsage.pm).toEqual({ tokens: 1500, costUsd: 0.01, turns: 1 });
      expect(after.tasks[0]?.nudges).toBe(1);
      expect(dispatched).toContain("nudge:pm:task");
    });

    it("ignores turns of sessions that are not team members", async () => {
      const project = await init(true);
      const clock = { now: "2026-12-03T10:00:00.000Z" };
      const { port } = fakePort({ agent_pm: { labels: {}, usage: { inputTokens: 999 } } });
      const svc = serviceWith(port, clock);
      const run = await leadRunWithTask(svc, project.id);
      svc.turnStarted("agent_pm");
      clock.now = "2026-12-03T10:05:00.000Z";
      await svc.turnEnded("agent_pm", { kind: "completed" });
      expect((await svc.getRun(project.id, run.id))!.usage.turns).toBe(0);
    });

    it("stops busy members on abort, and resumes assignees after a pause", async () => {
      const project = await init(true);
      const clock = { now: "2026-12-03T10:00:00.000Z" };
      const { port, interrupted } = fakePort({ agent_pm: { busy: true }, agent_lead: { busy: false } });
      const svc = serviceWith(port, clock);
      const run = await leadRunWithTask(svc, project.id);
      await svc.control(project.id, run.id, "pause");
      expect(interrupted).toEqual(["agent_pm"]);
      await svc.control(project.id, run.id, "resume");
      expect(dispatched).toContain("resume:pm:T-001");
      await svc.control(project.id, run.id, "abort");
      expect(interrupted).toEqual(["agent_pm", "agent_pm"]);
      const events = await (await svc.storeFor(project.id)).readEvents(run.id, { afterSeq: 0, limit: 500 });
      expect(events.filter((e) => e.type === "turns.stopped")).toHaveLength(2);
    });

    it("warns at startup when open work has no live member", async () => {
      const project = await init(true);
      const clock = { now: "2026-12-03T10:00:00.000Z" };
      const labels = { "team-workflow/project": project.id };
      const { port } = fakePort({ agent_pm: { exists: false }, agent_lead: { labels } });
      const svc = serviceWith(port, clock);
      const run = await leadRunWithTask(svc, project.id);
      expect(await svc.recover()).toBe(1);
      expect(await svc.recover()).toBe(0); // once per start
      const events = await (await svc.storeFor(project.id)).readEvents(run.id, { afterSeq: 0, limit: 500 });
      expect(events.at(-1)?.message).toMatch(/需求.*T-001.*会话已不存在/);
    });

    it("lets the user answer a question addressed to them", async () => {
      const project = await init(true);
      const run = await service.createRun(project.id, { title: "登录" });
      await service.ask(project.id, run.id, "lead", "要支持海外手机号吗？");
      const answered = await service.answer(project.id, run.id, { by: "user", fromRole: "lead", answer: "先不支持" });
      expect(answered.questions[0]).toMatchObject({ answeredBy: "user", answer: "先不支持" });
      expect(dispatched.at(-1)).toBe("answer:Q-001→lead");
    });
  });

  it("serialises concurrent transitions on one project", async () => {
    const project = await init();
    const run = await service.createRun(project.id, { title: "concurrent" });
    await service.completeStage(project.id, run.id, { stageId: STAGE_IDS.clarify });
    await service.approveStage(project.id, run.id, STAGE_IDS.clarify);
    await Promise.all([
      service.completeStage(project.id, run.id, { stageId: STAGE_IDS.design }),
      service.completeStage(project.id, run.id, { stageId: STAGE_IDS.testCases }),
      service.completeStage(project.id, run.id, { stageId: STAGE_IDS.apiContract }),
    ]);
    const after = await service.getRun(project.id, run.id);
    expect(after?.stages[STAGE_IDS.devIos]?.status).toBe("running");
    expect(dispatched.filter((d) => d === STAGE_IDS.devIos)).toHaveLength(1);
  });

  it("records a failed effect as an event without losing the transition", async () => {
    service.setDispatcher({
      ...loggingDispatcher,
      async dispatchStage() {
        throw new Error("agent offline");
      },
      async kickoff() {},
      async dispatchTask() {},
      async forwardReport() {},
      async forwardProgress() {},
      async forwardQuestion() {},
      async message() {},
      async notify() {},
    });
    const project = await init();
    const run = await service.createRun(project.id, { title: "broken" });
    expect(run.stages[STAGE_IDS.clarify]?.status).toBe("running");
    const store = await service.storeFor(project.id);
    const events = await store.readEvents(run.id, { afterSeq: -1, limit: 100 });
    expect(events.some((e) => e.type === "effect.failed" && e.message.includes("agent offline"))).toBe(true);
  });
});
