import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ProjectConfig } from "../shared/model";
import type { SopFile } from "../shared/sop";
import { currentSection, mergeRules, planProject, RULE_FILES, rulesSection, SCOPE_GUARD_SKILL, scopeGuardSkill, type PlanInput, type ProjectPlan } from "../shared/sop-project";
import { serializeSop } from "./sop-file";
import { newId, ProjectStore, RegistryStore } from "./store";

// Writes a planned SOP project to disk and creates its Paseo workspaces (PRD 4.11 F-WS-1/2/4/10, CR-004 ②).
// Subdirectory workspaces must be created with the root's projectId, otherwise Paseo makes each one its own project
// (tech-sop-evaluation 7.6).

export interface WorkspaceInfo {
  workspaceId: string;
  projectId: string | null;
  dir: string;
  archived: boolean;
}

export interface WorkspacePort {
  list(): Promise<WorkspaceInfo[]>;
  /** Creates a directory workspace; `projectId` attaches it to an existing project. */
  create(dir: string, title: string, projectId?: string): Promise<{ workspaceId: string; projectId: string | null }>;
  /** Paseo project id whose root is `dir`, if any. */
  projectIdFor(dir: string): Promise<string | null>;
}

export interface Step {
  label: string;
  ok: boolean;
  detail?: string;
}

export interface CreateResult {
  projectId: string | null;
  root: string;
  steps: Step[];
}

const exec = promisify(execFile);
const sameDir = async (a: string, b: string) => (await realpath(a).catch(() => path.resolve(a))) === (await realpath(b).catch(() => path.resolve(b)));
const exists = (p: string) => stat(p).then(() => true, () => false);
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export function sopCopyName(sop: SopFile): string {
  return `${sop.id.replace(/[^a-z0-9._-]+/g, "__")}.sop.yaml`;
}

export interface CreateOptions {
  registry?: RegistryStore;
  workspaces: WorkspacePort | null;
  /** Where role skills (`roles[].skills`) are looked up; defaults to the user-level skill directories. */
  skillDirs?: string[];
  now?: () => string;
}

/** Plans, then writes; every step is recorded and a failed step does not stop the ones after it. */
export async function createSopProject(input: PlanInput & { git: boolean; fullSop: SopFile }, options: CreateOptions): Promise<CreateResult> {
  const plan = planProject(input);
  if (plan.problems.length) throw new Error(`不能新建工程：${plan.problems.join("；")}`);
  const steps: Step[] = [];
  const step = async (label: string, run: () => Promise<string | void>) => {
    try {
      const detail = await run();
      steps.push({ label, ok: true, ...(detail ? { detail } : {}) });
    } catch (error) {
      steps.push({ label, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };
  const store = new ProjectStore(plan.root);
  const existing = await store.readProject().catch(() => null);
  if (existing?.sop) throw new Error(`${plan.root} 已经是绑定了流程「${existing.sop.id}」的工程。一个工程只绑定一条流程，要换流程请用「升级工程的流程」`);

  await step(`创建工程根目录 ${plan.root}`, async () => {
    await mkdir(plan.root, { recursive: true });
  });
  await step(`创建 ${plan.nodes.length} 个工作区目录`, async () => {
    for (const n of plan.nodes) await mkdir(path.join(plan.root, n.dir), { recursive: true });
  });
  await step(`写规则文件（${RULE_FILES.join("、")}，根目录 + ${plan.nodes.length} 个工作区）`, async () => writeRules(plan));
  await step(`放入范围守卫技能和岗位技能`, async () => writeSkills(plan, options.skillDirs ?? defaultSkillDirs()));

  // Without a Paseo connection the files are still written; workspaces can be created later by the repair.
  const workspaceIds: Record<string, string | null> = {};
  let paseoProjectId: string | null = null;
  await step("在 Paseo 创建工作区（根目录 + 各节点，挂在同一个项目下）", async () => {
    if (!options.workspaces) throw new Error("还没有 Paseo 连接，稍后在工作区页「一致性检查」里修复");
    const r = await ensureWorkspaces(plan, options.workspaces);
    paseoProjectId = r.projectId;
    Object.assign(workspaceIds, r.ids);
    return r.note;
  });

  let projectId: string | null = null;
  await step("复制流程到 .team-workflow/sops/ 并写工程配置", async () => {
    const now = options.now?.() ?? new Date().toISOString();
    const file = sopCopyName(input.fullSop);
    const text = serializeSop(input.fullSop, "yaml");
    await mkdir(path.join(store.dir, "sops"), { recursive: true });
    await writeFile(path.join(store.dir, "sops", file), text, "utf8");
    await store.ensureLayout(true);
    projectId = existing?.id ?? newId("prj");
    const config: ProjectConfig = {
      version: 1,
      id: projectId,
      name: plan.name,
      rootPath: plan.root,
      featuresDir: "requirements/features",
      modules: {},
      roles: {},
      pipeline: { stages: [], maxLoops: 5, gate: { severities: ["P0", "P1"] } },
      layout: {},
      sop: {
        file,
        id: input.fullSop.id,
        version: input.fullSop.version,
        selected: plan.selected,
        basedOn: { id: input.fullSop.id, version: input.fullSop.version, hash: hash(text) },
        workspaces: Object.fromEntries(plan.nodes.map((n) => [n.nodeId, { dir: n.dir, workspaceId: workspaceIds[n.nodeId] ?? null }])),
        ...(paseoProjectId ? { paseoProjectId } : {}),
      },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    await store.writeProject(config);
    await (options.registry ?? new RegistryStore()).upsert({ id: projectId, rootPath: plan.root, name: plan.name, addedAt: now });
  });
  if (input.git) await step("git init 并写 .gitignore", async () => gitInit(plan.root));
  return { projectId, root: plan.root, steps };
}

async function writeRules(plan: ProjectPlan): Promise<string | void> {
  let kept = 0;
  const places: [string, ProjectPlan["sop"]["nodes"][number] | null][] = [["", null], ...plan.nodes.map((n) => [n.dir, plan.sop.nodes.find((x) => x.id === n.nodeId)!] as [string, ProjectPlan["sop"]["nodes"][number]])];
  for (const [dir, node] of places) {
    const section = rulesSection(plan.name, plan.sop, node);
    for (const name of RULE_FILES) {
      const file = path.join(plan.root, dir, name);
      const before = await readFile(file, "utf8").catch(() => null);
      if (before && !currentSection(before)) kept += 1;
      await writeFile(file, mergeRules(before, section), "utf8");
    }
  }
  if (kept) return `${kept} 个已有规则文件保留了原内容，插件段加在最前面`;
}

function defaultSkillDirs(): string[] {
  const home = os.homedir();
  return [path.join(home, ".claude", "skills"), path.join(home, ".codex", "skills"), path.join(home, ".agents", "skills")];
}

async function writeSkills(plan: ProjectPlan, skillDirs: string[]): Promise<string | void> {
  const missing = new Set<string>();
  for (const n of plan.nodes) {
    const base = path.join(plan.root, n.dir, ".claude", "skills");
    await mkdir(path.join(base, SCOPE_GUARD_SKILL), { recursive: true });
    await writeFile(path.join(base, SCOPE_GUARD_SKILL, "SKILL.md"), scopeGuardSkill(), "utf8");
    // Role skills (review-closure-2 Y7): copied, never linked, so the project is self-contained.
    const node = plan.sop.nodes.find((x) => x.id === n.nodeId)!;
    const role = plan.sop.roles.find((r) => r.id === node.role);
    for (const skill of role?.skills ?? []) {
      if (await exists(path.join(base, skill))) continue;
      let found = false;
      for (const dir of skillDirs) {
        if (await exists(path.join(dir, skill, "SKILL.md"))) {
          await cp(path.join(dir, skill), path.join(base, skill), { recursive: true });
          found = true;
          break;
        }
      }
      if (!found) missing.add(skill);
    }
  }
  if (missing.size) return `这些岗位技能在本机没找到，没有复制：${[...missing].join("、")}`;
}

async function ensureWorkspaces(plan: ProjectPlan, port: WorkspacePort): Promise<{ projectId: string | null; ids: Record<string, string>; note?: string }> {
  const all = await port.list();
  const findDir = async (dir: string) => {
    for (const w of all) if (!w.archived && (await sameDir(w.dir, dir))) return w;
    return null;
  };
  const root = await findDir(plan.root);
  let projectId = root?.projectId ?? (await port.projectIdFor(plan.root));
  if (!root) {
    const made = await port.create(plan.root, plan.name, projectId ?? undefined);
    projectId = made.projectId ?? (await port.projectIdFor(plan.root));
  }
  if (!projectId) throw new Error("建了根工作区，但没拿到它的 Paseo 项目 id，节点工作区没有创建");
  const ids: Record<string, string> = {};
  const elsewhere: string[] = [];
  for (const n of plan.nodes) {
    const dir = path.join(plan.root, n.dir);
    const found = await findDir(dir);
    if (found) {
      ids[n.nodeId] = found.workspaceId;
      if (found.projectId !== projectId) elsewhere.push(n.dir);
      continue;
    }
    ids[n.nodeId] = (await port.create(dir, n.title, projectId)).workspaceId;
  }
  return { projectId, ids, ...(elsewhere.length ? { note: `这些目录已有工作区但属于别的 Paseo 项目，沿用了：${elsewhere.join("、")}` } : {}) };
}

async function gitInit(root: string): Promise<string | void> {
  const ignore = path.join(root, ".gitignore");
  const lines = [".team-workflow/runs/", ".team-workflow/events/", ".team-workflow/sop-runs/", "node_modules/", ".DS_Store"];
  const before = await readFile(ignore, "utf8").catch(() => "");
  const add = lines.filter((l) => !before.split("\n").includes(l));
  if (add.length) await writeFile(ignore, `${before}${before && !before.endsWith("\n") ? "\n" : ""}${add.join("\n")}\n`, "utf8");
  if (await exists(path.join(root, ".git"))) return "已经是 git 仓库，只补了 .gitignore";
  await exec("git", ["init", "-q"], { cwd: root });
}

// ---------------------------------------------------------------------------
// Consistency check and repair (F-WS-10)
// ---------------------------------------------------------------------------

export interface Problem {
  kind: "dir" | "rules" | "skill" | "workspace";
  /** Node id; "" = project root. */
  nodeId: string;
  message: string;
}

export async function checkSopProject(project: ProjectConfig, sop: SopFile, port: WorkspacePort | null): Promise<Problem[]> {
  const problems: Problem[] = [];
  const nodes = sop.nodes.filter((n) => n.workspace);
  const places: [string, string, SopFile["nodes"][number] | null][] = [["", project.rootPath, null], ...nodes.map((n) => [n.id, path.join(project.rootPath, project.sop?.workspaces[n.id]?.dir ?? n.workspace!.path), n] as [string, string, SopFile["nodes"][number]])];
  for (const [nodeId, dir, node] of places) {
    const label = node ? `「${node.workspace!.title}」${path.relative(project.rootPath, dir)}/` : "工程根目录";
    if (!(await exists(dir))) {
      problems.push({ kind: "dir", nodeId, message: `${label} 目录不存在` });
      continue;
    }
    const want = rulesSection(project.name, sop, node);
    for (const name of RULE_FILES) {
      const got = currentSection(await readFile(path.join(dir, name), "utf8").catch(() => null));
      if (got !== want) problems.push({ kind: "rules", nodeId, message: `${label}${name} ${got ? "里插件维护的段落被改动过" : "缺少插件维护的段落"}` });
    }
    if (node) {
      const skill = await readFile(path.join(dir, ".claude", "skills", SCOPE_GUARD_SKILL, "SKILL.md"), "utf8").catch(() => null);
      if (skill !== scopeGuardSkill()) problems.push({ kind: "skill", nodeId, message: `${label}范围守卫技能${skill ? "被改动过" : "缺失"}` });
    }
  }
  if (port) {
    const all = await port.list();
    const rootWs = await firstMatch(all, project.rootPath);
    const pid = rootWs?.projectId ?? null;
    if (!rootWs) problems.push({ kind: "workspace", nodeId: "", message: "工程根目录没有 Paseo 工作区" });
    for (const n of nodes) {
      const dir = path.join(project.rootPath, project.sop?.workspaces[n.id]?.dir ?? n.workspace!.path);
      const w = await firstMatch(all, dir);
      if (!w) problems.push({ kind: "workspace", nodeId: n.id, message: `「${n.workspace!.title}」没有 Paseo 工作区（可能被归档了）` });
      else if (pid && w.projectId !== pid) problems.push({ kind: "workspace", nodeId: n.id, message: `「${n.workspace!.title}」的工作区不在本工程的 Paseo 项目下` });
    }
  }
  return problems;
}

async function firstMatch(all: WorkspaceInfo[], dir: string): Promise<WorkspaceInfo | null> {
  for (const w of all) if (!w.archived && (await sameDir(w.dir, dir))) return w;
  return null;
}

/** Fixes what the check found: recreates directories, rewrites rules sections and skills, recreates workspaces. */
export async function repairSopProject(project: ProjectConfig, sop: SopFile, port: WorkspacePort | null): Promise<Step[]> {
  const plan: ProjectPlan = {
    root: project.rootPath,
    name: project.name,
    sop,
    selected: project.sop?.selected ?? [],
    nodes: sop.nodes.filter((n) => n.workspace).map((n) => ({ nodeId: n.id, name: n.name, dir: project.sop?.workspaces[n.id]?.dir ?? n.workspace!.path, title: n.workspace!.title })),
    problems: [],
  };
  const steps: Step[] = [];
  const run = async (label: string, f: () => Promise<string | void>) => {
    try {
      const detail = await f();
      steps.push({ label, ok: true, ...(detail ? { detail } : {}) });
    } catch (error) {
      steps.push({ label, ok: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };
  await run("补齐目录", async () => {
    for (const n of plan.nodes) await mkdir(path.join(plan.root, n.dir), { recursive: true });
  });
  await run("重写规则段", async () => writeRules(plan));
  await run("重写范围守卫技能", async () => writeSkills(plan, []));
  if (port) await run("补建 Paseo 工作区", async () => (await ensureWorkspaces(plan, port)).note);
  return steps;
}
