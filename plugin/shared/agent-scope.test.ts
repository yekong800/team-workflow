import { describe, expect, it } from "vitest";
import { agentScope, isEditable, isInsideDir, isTeamMember, normalizeDir, readonlyReason } from "./agent-scope";

const project = { rootPath: "/Users/guest2/Projects/Jinyun-app" };

describe("agentScope (PRD F-AGT-17)", () => {
  it("treats anything this plugin created as editable, wherever it lives", () => {
    expect(agentScope(project, { cwd: "/Users/guest2/workspace/nola", labels: { "team-workflow/project": "prj_other" } })).toBe("self");
  });

  it("treats agents placed in the current Paseo project as editable", () => {
    expect(agentScope(project, { cwd: "/somewhere/else", labels: {}, projectRootPath: "/Users/guest2/Projects/Jinyun-app/" })).toBe("current");
  });

  it("falls back to the working directory when the project root is unknown", () => {
    expect(agentScope(project, { cwd: "/Users/guest2/Projects/Jinyun-app/iOS-开发", labels: {} })).toBe("current");
    expect(agentScope(project, { cwd: "/Users/guest2/Projects/Jinyun-app", labels: {} })).toBe("current");
  });

  it("makes everything else read-only, including other plugins' agents and sibling folders", () => {
    expect(agentScope(project, { cwd: "/Users/guest2/workspace/nola", labels: {} })).toBe("readonly");
    expect(agentScope(project, { cwd: "/Users/guest2/workspace/nola", labels: { "team-work.secretary": "true" } })).toBe("readonly");
    // A sibling whose name merely starts with the root must not count as inside it.
    expect(agentScope(project, { cwd: "/Users/guest2/Projects/Jinyun-app-old", labels: {} })).toBe("readonly");
    expect(agentScope(project, { cwd: null, labels: null })).toBe("readonly");
    expect(agentScope(project, { cwd: "/x", labels: {}, projectRootPath: "/Users/guest2/workspace/nola" })).toBe("readonly");
  });

  it("counts only agents created for this project as team members", () => {
    const p = { id: "prj_jinyun" };
    expect(isTeamMember(p, { "team-workflow/project": "prj_jinyun" })).toBe(true);
    expect(isTeamMember(p, { "team-workflow/project": "prj_demo" })).toBe(false);
    expect(isTeamMember(p, {})).toBe(false);
    expect(isTeamMember(p, null)).toBe(false);
  });

  it("exposes small helpers used by the UI", () => {
    expect(isEditable("current")).toBe(true);
    expect(isEditable("self")).toBe(true);
    expect(isEditable("readonly")).toBe(false);
    expect(normalizeDir("/a/b///")).toBe("/a/b");
    expect(normalizeDir("/")).toBe("/");
    expect(isInsideDir("/a/b/c", "/a/b")).toBe(true);
    expect(isInsideDir("/a/bc", "/a/b")).toBe(false);
    expect(readonlyReason("nola")).toContain("属于「nola」项目");
    expect(readonlyReason(null)).toContain("不在当前项目里");
  });
});
