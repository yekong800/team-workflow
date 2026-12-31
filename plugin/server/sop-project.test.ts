import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { selectOptionalNodes } from "../shared/sop";
import { currentSection, mergeRules, nodeForPath, planProject, RULES_BEGIN, rulesSection, rulesText, SCOPE_GUARD_SKILL } from "../shared/sop-project";
import { parseSopText } from "./sop-file";
import { checkSopProject, createSopProject, repairSopProject, sopCopyName, type WorkspaceInfo, type WorkspacePort } from "./sop-project";
import { ProjectStore, RegistryStore } from "./store";

const parsed = parseSopText(require("node:fs").readFileSync(path.join(__dirname, "..", "sops", "software-multiplatform.sop.yaml"), "utf8"), "yaml");
if (!parsed.ok) throw new Error("built-in SOP must parse");
const SOP = parsed.sop;

class FakeWorkspaces implements WorkspacePort {
  items: WorkspaceInfo[] = [];
  private n = 0;
  async list() {
    return this.items;
  }
  async create(dir: string, _title: string, projectId?: string) {
    const w = { workspaceId: `wks_${++this.n}`, projectId: projectId ?? `prj_${this.n}`, dir, archived: false };
    this.items.push(w);
    return { workspaceId: w.workspaceId, projectId: w.projectId };
  }
  async projectIdFor(dir: string) {
    return this.items.find((w) => w.dir === dir)?.projectId ?? null;
  }
}

let parent: string;
let data: string;

beforeEach(async () => {
  parent = await mkdtemp(path.join(os.tmpdir(), "tw-new-"));
  data = await mkdtemp(path.join(os.tmpdir(), "tw-reg-"));
});
afterEach(async () => {
  await rm(parent, { recursive: true, force: true });
  await rm(data, { recursive: true, force: true });
});

describe("planProject", () => {
  it("plans the selected nodes and checks the name", () => {
    const plan = planProject({ parentDir: parent, name: "demo-shop", sop: SOP, selected: ["ios"] });
    expect(plan.problems).toEqual([]);
    expect(plan.nodes.map((n) => n.dir)).toEqual(["requirements", "design", "api", "code/backend", "code/ios", "test"]);
    expect(planProject({ parentDir: parent, name: "演示商城", sop: SOP, selected: [] }).problems.join()).toMatch(/必须是英文/);
    expect(planProject({ parentDir: parent, name: "x", sop: SOP, selected: ["backend"] }).problems.join()).toMatch(/不是可选节点：backend/);
    expect(planProject({ parentDir: "rel", name: "x", sop: SOP, selected: [] }).problems.join()).toMatch(/绝对路径/);
  });

  it("applies directory overrides and validates them", () => {
    const plan = planProject({ parentDir: parent, name: "x", sop: SOP, selected: [], dirs: { prd: "docs/requirements" } });
    expect(plan.nodes[0]!.dir).toBe("docs/requirements");
    expect(planProject({ parentDir: parent, name: "x", sop: SOP, selected: [], dirs: { prd: "需求" } }).problems.join()).toMatch(/必须是英文/);
  });
});

describe("rules sections", () => {
  it("scopes the root rules to the root session and gives each node its scope", () => {
    const sop = selectOptionalNodes(SOP, []);
    expect(rulesText("demo", sop, null)).toMatch(/只适用于在工程根目录打开的会话/);
    const backend = rulesText("demo", sop, sop.nodes.find((n) => n.id === "backend")!);
    expect(backend).toMatch(/只做：后台接口与服务代码、单元测试/);
    expect(backend).toMatch(/可只读参考：requirements\/、design\/、api\//);
    expect(backend).toMatch(/workflow_check_scope/);
  });

  it("replaces only the plugin section and keeps the user's text", () => {
    const section = rulesSection("demo", SOP, null);
    expect(mergeRules(null, section)).toBe(`${section}\n`);
    const mine = "# 我的说明\n不要动这里\n";
    const merged = mergeRules(mine, section);
    expect(merged.startsWith(RULES_BEGIN)).toBe(true);
    expect(merged).toContain("不要动这里");
    const updated = mergeRules(merged.replace("总控只建流程", "被改过"), section);
    expect(currentSection(updated)).toBe(section);
    expect(updated).toContain("不要动这里");
    expect(updated.split(RULES_BEGIN).length).toBe(2);
  });

  it("maps a path to the deepest node directory", () => {
    const nodes = [{ nodeId: "code", dir: "code" }, { nodeId: "ios", dir: "code/ios" }];
    expect(nodeForPath(nodes, "code/ios/App/main.swift")).toBe("ios");
    expect(nodeForPath(nodes, "code/x")).toBe("code");
    expect(nodeForPath(nodes, "README.md")).toBeNull();
  });
});

describe("createSopProject", () => {
  const create = (workspaces: WorkspacePort | null, extra: Partial<Parameters<typeof createSopProject>[0]> = {}) =>
    createSopProject({ parentDir: parent, name: "demo-shop", sop: SOP, fullSop: SOP, selected: ["ios"], git: false, ...extra }, { workspaces, registry: new RegistryStore(data), skillDirs: [] });

  it("writes directories, rules, skills, the SOP copy and the binding; workspaces share the root project", async () => {
    const ws = new FakeWorkspaces();
    const result = await create(ws);
    expect(result.steps.filter((s) => !s.ok)).toEqual([]);
    const root = path.join(parent, "demo-shop");
    expect(existsSync(path.join(root, "code/ios"))).toBe(true);
    expect(await readFile(path.join(root, "AGENTS.md"), "utf8")).toMatch(/只适用于在工程根目录打开的会话/);
    expect(await readFile(path.join(root, "test/CLAUDE.md"), "utf8")).toMatch(/只做：测试用例/);
    expect(existsSync(path.join(root, "requirements/.claude/skills", SCOPE_GUARD_SKILL, "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(root, ".team-workflow/sops", sopCopyName(SOP)))).toBe(true);

    const project = await new ProjectStore(root).readProject();
    expect(project?.sop).toMatchObject({ id: SOP.id, selected: ["ios"], paseoProjectId: "prj_1" });
    expect(project?.sop?.workspaces.ios).toEqual({ dir: "code/ios", workspaceId: expect.stringMatching(/^wks_/) });
    expect(new Set(ws.items.map((w) => w.projectId))).toEqual(new Set(["prj_1"]));
    expect(ws.items).toHaveLength(7);
    expect((await new RegistryStore(data).read()).projects.map((p) => p.rootPath)).toEqual([root]);
  });

  it("keeps existing files and workspaces, and refuses a second SOP", async () => {
    const root = path.join(parent, "demo-shop");
    await mkdir(path.join(root, "design"), { recursive: true });
    await writeFile(path.join(root, "design/CLAUDE.md"), "我写的设计规范\n");
    const ws = new FakeWorkspaces();
    await ws.create(root, "旧的根", "prj_old");
    const result = await create(ws);
    expect(result.steps.filter((s) => !s.ok)).toEqual([]);
    expect(await readFile(path.join(root, "design/CLAUDE.md"), "utf8")).toMatch(/我写的设计规范/);
    expect(new Set(ws.items.map((w) => w.projectId))).toEqual(new Set(["prj_old"]));
    await expect(create(ws)).rejects.toThrow(/已经是绑定了流程/);
  });

  it("still writes files without a Paseo connection and reports the workspace step", async () => {
    const result = await create(null);
    const failed = result.steps.filter((s) => !s.ok);
    expect(failed.map((s) => s.label)).toEqual(["在 Paseo 创建工作区（根目录 + 各节点，挂在同一个项目下）"]);
    expect(failed[0]!.detail).toMatch(/一致性检查/);
    expect(existsSync(path.join(parent, "demo-shop/.team-workflow/project.json"))).toBe(true);
  });

  it("refuses an invalid plan before touching the disk", async () => {
    await expect(create(null, { name: "演示" })).rejects.toThrow(/必须是英文/);
    expect(existsSync(path.join(parent, "演示"))).toBe(false);
  });
});

describe("consistency check and repair", () => {
  it("finds missing directories, edited rules, missing skills and archived workspaces, then repairs them", async () => {
    const ws = new FakeWorkspaces();
    await createSopProject({ parentDir: parent, name: "demo-shop", sop: SOP, fullSop: SOP, selected: ["ios"], git: false }, { workspaces: ws, registry: new RegistryStore(data), skillDirs: [] });
    const root = path.join(parent, "demo-shop");
    const project = (await new ProjectStore(root).readProject())!;
    const sop = selectOptionalNodes(SOP, ["ios"]);
    expect(await checkSopProject(project, sop, ws)).toEqual([]);

    await rm(path.join(root, "api"), { recursive: true });
    const claude = path.join(root, "design/CLAUDE.md");
    await writeFile(claude, (await readFile(claude, "utf8")).replace("只做", "随便做"));
    await rm(path.join(root, "test/.claude"), { recursive: true });
    ws.items.find((w) => w.dir.endsWith("code/ios"))!.archived = true;

    const problems = await checkSopProject(project, sop, ws);
    expect(problems.map((p) => `${p.kind}:${p.nodeId}`).sort()).toEqual(["dir:api", "rules:design", "skill:test", "workspace:ios"]);

    const steps = await repairSopProject(project, sop, ws);
    expect(steps.filter((s) => !s.ok)).toEqual([]);
    expect(await checkSopProject(project, sop, ws)).toEqual([]);
  });
});
