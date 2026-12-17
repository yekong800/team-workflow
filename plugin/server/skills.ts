import { access, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectConfig } from "../shared/model";
import { SKILL_SOURCE_LABEL, skillDirName, skillInfo, skillTemplate, type Skill, type SkillDir, type SkillSource } from "../shared/skills";

/**
 * M3.5 · skill directories on disk. User-level directories are read-only by design (this OS account is
 * shared); every write is confined to the project root.
 */

const DISABLED_DIR = "skills-disabled";

/** Where skills are looked for, in display order. */
export function skillDirs(project: Pick<ProjectConfig, "rootPath" | "modules">, home = os.homedir()): Omit<SkillDir, "exists">[] {
  const root = path.resolve(project.rootPath);
  const dirs: Omit<SkillDir, "exists">[] = [
    { source: "project", label: `${SKILL_SOURCE_LABEL.project} · .claude/skills`, dir: path.join(root, ".claude", "skills"), editable: true },
  ];
  for (const [key, m] of Object.entries(project.modules)) {
    const dir = path.join(root, m.dir, ".claude", "skills");
    if (dirs.some((d) => d.dir === dir)) continue;
    dirs.push({ source: "module", module: key, label: `${SKILL_SOURCE_LABEL.module} · ${m.dir}/.claude/skills`, dir, editable: true });
  }
  const user: [SkillSource, string][] = [
    ["user-claude", path.join(home, ".claude", "skills")],
    ["user-codex", path.join(home, ".codex", "skills")],
    ["user-agents", path.join(home, ".agents", "skills")],
  ];
  for (const [source, dir] of user) dirs.push({ source, label: `${SKILL_SOURCE_LABEL[source]} · ${dir.replace(home, "~")}`, dir, editable: false });
  return dirs;
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Whether an executable is on PATH (F-SKILL-7). */
export async function onPath(bin: string, envPath = process.env.PATH ?? ""): Promise<boolean> {
  if (!/^[A-Za-z0-9._+-]+$/.test(bin)) return true; // Not a plain command name; do not guess.
  for (const dir of envPath.split(path.delimiter).filter(Boolean)) {
    try {
      await access(path.join(dir, bin), constants.X_OK);
      return true;
    } catch {
      // keep looking
    }
  }
  return false;
}

async function readSkillsIn(dir: Omit<SkillDir, "exists">, enabled: boolean, base: string): Promise<Skill[]> {
  let names: string[];
  try {
    names = await readdir(base);
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const entry of names.sort()) {
    if (entry.startsWith(".")) continue;
    const skillDir = path.join(base, entry);
    let text: string;
    try {
      text = await readFile(path.join(skillDir, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const info = skillInfo(text, entry);
    const missing: string[] = [];
    for (const bin of info.requires) if (!(await onPath(bin))) missing.push(bin);
    out.push({
      id: `${dir.source}${dir.module ? `:${dir.module}` : ""}:${entry}`,
      name: info.name,
      description: info.description,
      source: dir.source,
      ...(dir.module ? { module: dir.module } : {}),
      dir: skillDir,
      ...(info.version ? { version: info.version } : {}),
      ...(info.argumentHint ? { argumentHint: info.argumentHint } : {}),
      allowedTools: info.allowedTools,
      requires: info.requires,
      missing,
      editable: dir.editable,
      enabled,
      assignedTo: [],
      loadedBy: [],
    });
  }
  return out;
}

/** Every skill in every source directory, with role assignments filled in. */
export async function scanSkills(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, home?: string): Promise<{ dirs: SkillDir[]; skills: Skill[] }> {
  const dirs: SkillDir[] = [];
  const skills: Skill[] = [];
  for (const d of skillDirs(project, home)) {
    const exists = await isDir(d.dir);
    dirs.push({ ...d, exists });
    if (exists) skills.push(...(await readSkillsIn(d, true, d.dir)));
    if (d.editable) skills.push(...(await readSkillsIn(d, false, path.join(path.dirname(d.dir), DISABLED_DIR))));
  }
  for (const s of skills) s.assignedTo = Object.entries(project.roles).filter(([, r]) => r.skills.includes(s.name)).map(([k]) => k);
  return { dirs, skills };
}

/** Resolves a skill id to its directory, refusing anything outside the project when `write` is set. */
export async function findSkill(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, opts: { write?: boolean; home?: string } = {}): Promise<Skill> {
  const { skills } = await scanSkills(project, opts.home);
  const skill = skills.find((s) => s.id === id);
  if (!skill?.dir) throw new Error(`找不到技能 ${id}`);
  if (opts.write) {
    if (!skill.editable) throw new Error("本机级技能只读：这台机器的账号由多人共用，改动会影响所有人的会话。可以复制到项目里再改。");
    assertInside(project.rootPath, skill.dir);
  }
  return skill;
}

function assertInside(root: string, target: string): void {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("只能改项目目录里的技能");
}

export async function readSkillFile(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, home?: string): Promise<{ skill: Skill; content: string }> {
  const skill = await findSkill(project, id, { home });
  return { skill, content: await readFile(path.join(skill.dir!, "SKILL.md"), "utf8") };
}

export async function writeSkillFile(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, content: string, home?: string): Promise<void> {
  const skill = await findSkill(project, id, { write: true, home });
  await writeFile(path.join(skill.dir!, "SKILL.md"), content, "utf8");
}

/** Creates `<target>/.claude/skills/<name>/SKILL.md` from the template. Target is "project" or a module key. */
export async function createSkill(project: Pick<ProjectConfig, "rootPath" | "modules">, input: { target: string; name: string; description: string }): Promise<string> {
  const dirName = skillDirName(input.name);
  if (!dirName) throw new Error("技能名称需要包含字母或数字（会用作目录名）");
  const base = input.target === "project" ? path.join(project.rootPath, ".claude", "skills") : project.modules[input.target] ? path.join(project.rootPath, project.modules[input.target]!.dir, ".claude", "skills") : null;
  if (!base) throw new Error(`未知位置 ${input.target}`);
  const dir = path.join(base, dirName);
  assertInside(project.rootPath, dir);
  if (await isDir(dir)) throw new Error(`已经有同名技能：${dir}`);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "SKILL.md"), skillTemplate(input), "utf8");
  return `${input.target === "project" ? "project" : `module:${input.target}`}:${dirName}`;
}

export async function deleteSkill(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, home?: string): Promise<void> {
  const skill = await findSkill(project, id, { write: true, home });
  await rm(skill.dir!, { recursive: true, force: true });
}

/** Disabling moves a project skill to the sibling skills-disabled/ directory, where sessions do not load it (F-SKILL-6). */
export async function setSkillEnabled(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, enabled: boolean, home?: string): Promise<void> {
  const skill = await findSkill(project, id, { write: true, home });
  if (skill.enabled === enabled) return;
  const parent = path.dirname(path.dirname(skill.dir!)); // …/.claude
  const target = path.join(parent, enabled ? "skills" : DISABLED_DIR, path.basename(skill.dir!));
  if (await isDir(target)) throw new Error(`目标位置已有同名技能：${target}`);
  await mkdir(path.dirname(target), { recursive: true });
  await rename(skill.dir!, target);
}

/** Copies any skill (user-level included) into a module's .claude/skills so that role's sessions load it. */
export async function installSkill(project: Pick<ProjectConfig, "rootPath" | "modules" | "roles">, id: string, moduleKey: string, home?: string): Promise<string> {
  const skill = await findSkill(project, id, { home });
  const m = project.modules[moduleKey];
  if (!m) throw new Error(`未知模块 ${moduleKey}`);
  const target = path.join(project.rootPath, m.dir, ".claude", "skills", path.basename(skill.dir!));
  assertInside(project.rootPath, target);
  if (path.resolve(target) === path.resolve(skill.dir!)) return target;
  if (await isDir(target)) throw new Error(`${m.dir}/.claude/skills 里已经有「${path.basename(target)}」`);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(skill.dir!, target, { recursive: true });
  return target;
}
