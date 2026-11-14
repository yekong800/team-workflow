import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STAGE_IDS } from "../shared/pipeline-template";
import { scanProjectRoot } from "./scan";
import { WorkflowService, type Dispatcher } from "./service";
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
    async dispatch({ stage, feedback }) {
      dispatched.push(feedback ? `${stage.id}!${feedback}` : stage.id);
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
  async function init() {
    const scan = await scanProjectRoot(root);
    return service.initProject({ rootPath: root, modules: scan.suggestions });
  }

  it("initialises a project, registers it, and reuses the id on re-init", async () => {
    const project = await init();
    expect(project.name).toBe("my-app");
    expect(Object.keys(project.roles).sort()).toEqual(["android", "backend", "design", "ios", "pm", "qa"]);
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
      async dispatch() {
        throw new Error("agent offline");
      },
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
