import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProjectConfig } from "../shared/pipeline-template";
import { mergeSessionSkills, parseSkillFile, skillInfo, skillStats, skillsPromptLine } from "../shared/skills";
import * as skills from "./skills";

describe("SKILL.md front matter", () => {
  it("reads names, quoted descriptions, nested metadata and lists", () => {
    const text = [
      "---",
      "name: banner-design",
      'description: "Design banners: social, ads."',
      'argument-hint: "[platform] [style]"',
      "allowed-tools: Read, Write",
      "requires: [playwright, ffmpeg]",
      "metadata:",
      "  author: someone",
      '  version: "1.0.0"',
      "dependencies:",
      "  - node",
      "---",
      "# Body",
    ].join("\n");
    expect(skillInfo(text, "dir")).toEqual({
      name: "banner-design",
      description: "Design banners: social, ads.",
      version: "1.0.0",
      argumentHint: "[platform] [style]",
      allowedTools: ["Read", "Write"],
      requires: ["playwright", "ffmpeg", "node"],
    });
    expect(parseSkillFile(text).body).toBe("# Body");
    expect(skillInfo("no front matter", "fallback")).toMatchObject({ name: "fallback", description: "" });
  });

  it("merges what sessions loaded and counts unused skills", () => {
    const base = { description: "", source: "project" as const, allowedTools: [], requires: [], missing: [], editable: true, enabled: true, assignedTo: [], loadedBy: [] };
    const merged = mergeSessionSkills(
      [{ ...base, id: "project:a", name: "a" }, { ...base, id: "project:b", name: "b", assignedTo: ["ios"] }],
      [{ role: "ios", commands: [{ name: "a", kind: "skill" }, { name: "review", kind: "skill", description: "built-in" }, { name: "/clear", kind: "command" }] }],
    );
    expect(merged.map((s) => [s.name, s.source, s.loadedBy])).toEqual([["a", "project", ["ios"]], ["b", "project", []], ["review", "session", ["ios"]]]);
    expect(skillStats(merged)).toEqual({ total: 3, enabled: 3, unused: 0, missingDeps: 0 });
    expect(skillsPromptLine(["a", "b"])).toContain("/a、/b");
    expect(skillsPromptLine([])).toBe("");
  });
});

describe("skill directories", () => {
  let tmp: string;
  let home: string;
  let root: string;
  let project: ReturnType<typeof buildProjectConfig>;

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), "tw-skills-"));
    home = path.join(tmp, "home");
    root = path.join(tmp, "app");
    await mkdir(path.join(home, ".claude", "skills", "shared-one"), { recursive: true });
    await writeFile(path.join(home, ".claude", "skills", "shared-one", "SKILL.md"), "---\nname: shared-one\ndescription: user level\nrequires: definitely-not-a-real-binary-xyz\n---\n");
    project = buildProjectConfig({ id: "p", name: "app", rootPath: root, modules: { requirements: "requirements", ios: "ios" }, now: "2026-12-03T00:00:00.000Z" });
    project = { ...project, roles: { ...project.roles, ios: { ...project.roles.ios!, skills: ["shared-one"] } } };
  });

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("lists user skills read-only, with assignments and missing dependencies", async () => {
    const { dirs, skills: list } = await skills.scanSkills(project, home);
    expect(dirs.find((d) => d.source === "user-claude")).toMatchObject({ exists: true, editable: false });
    expect(dirs.find((d) => d.source === "module" && d.module === "ios")).toMatchObject({ exists: false, editable: true });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "user-claude:shared-one", editable: false, assignedTo: ["ios"], missing: ["definitely-not-a-real-binary-xyz"] });
    await expect(skills.writeSkillFile(project, "user-claude:shared-one", "x", home)).rejects.toThrow(/只读/);
  });

  it("creates, edits, disables, enables and deletes project skills", async () => {
    const id = await skills.createSkill(project, { target: "ios", name: "Xcode Build", description: "构建并跑单测" });
    expect(id).toBe("module:ios:xcode-build");
    const file = path.join(root, "ios", ".claude", "skills", "xcode-build", "SKILL.md");
    expect(await readFile(file, "utf8")).toContain("name: xcode-build");
    await expect(skills.createSkill(project, { target: "ios", name: "xcode build", description: "" })).rejects.toThrow(/同名/);

    await skills.writeSkillFile(project, id, "---\nname: xcode-build\ndescription: changed\n---\n", home);
    expect((await skills.readSkillFile(project, id, home)).skill.description).toBe("changed");

    await skills.setSkillEnabled(project, id, false, home);
    expect((await skills.scanSkills(project, home)).skills.find((s) => s.name === "xcode-build")!.enabled).toBe(false);
    await skills.setSkillEnabled(project, id, true, home);
    expect((await skills.scanSkills(project, home)).skills.find((s) => s.name === "xcode-build")!.enabled).toBe(true);

    await skills.deleteSkill(project, id, home);
    await expect(stat(path.dirname(file))).rejects.toThrow();
  });

  it("installs a user skill into a module so that role's sessions load it", async () => {
    const target = await skills.installSkill(project, "user-claude:shared-one", "ios", home);
    expect(target).toBe(path.join(root, "ios", ".claude", "skills", "shared-one"));
    expect(await readFile(path.join(target, "SKILL.md"), "utf8")).toContain("user level");
    await expect(skills.installSkill(project, "user-claude:shared-one", "ios", home)).rejects.toThrow(/已经有/);
  });

  it("finds executables on PATH", async () => {
    expect(await skills.onPath("sh")).toBe(true);
    expect(await skills.onPath("definitely-not-a-real-binary-xyz")).toBe(false);
  });
});
