import { describe, expect, it } from "vitest";
import { buildProjectConfig, DEFAULT_MODULES } from "./pipeline-template";
import { activeFilterCount, buildTeam, EMPTY_FILTERS, filterTeam, memberMatches, type AgentLike } from "./team-members";

const NOW = "2026-11-28T10:00:00.000Z";

function project(lead = true) {
  return buildProjectConfig({
    id: "prj_j",
    name: "Jinyun-app",
    rootPath: "/p/Jinyun-app",
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    lead,
    now: NOW,
  });
}

const MEMBER = { "team-workflow/project": "prj_j" };
function agent(id: string, extra: Partial<AgentLike> = {}): AgentLike {
  return { id, title: `title ${id}`, provider: "codex", model: "co:route:team-pool:gpt-6.1-sol", status: "idle", cwd: "/p/Jinyun-app/ios", labels: MEMBER, ...extra };
}

describe("buildTeam", () => {
  it("lists bound members by reporting tree, reports gaps, and ignores temporary sessions", () => {
    const p = project();
    p.roles.lead!.agentId = "a_lead";
    p.roles.ios!.agentId = "a_ios";
    p.roles.qa!.agentId = "a_qa";
    const team = buildTeam(p, [
      agent("a_lead", { status: "running", provider: "claude", model: "claude-opus-5-5" }),
      agent("a_ios"),
      agent("a_qa", { status: "closed" }),
      agent("a_temp", { labels: {} }), // temporary session: never listed
      agent("a_other", { labels: { "team-workflow/project": "prj_other" } }), // another project's member
    ]);
    expect(team.sections.map((s) => s.title)).toEqual(["项目负责人", "汇报给项目负责人 · 2"]);
    expect(team.sections[1]!.members.map((m) => m.roleKey)).toEqual(["qa", "ios"]);
    expect(team.members.map((m) => m.agentId)).toEqual(["a_lead", "a_qa", "a_ios"]);
    expect(team.gaps).toEqual(["pm", "design", "backend", "android"]);
    expect(team.counts).toEqual({ running: 1, idle: 1, error: 0, closed: 1, invalid: 0 });
  });

  it("marks a member invalid when its session is gone, archived, or not labelled for this project", () => {
    const p = project();
    p.roles.lead!.agentId = "a_gone";
    p.roles.ios!.agentId = "a_archived";
    p.roles.qa!.agentId = "a_temp";
    p.roles.pm!.agentId = "a_ok";
    const team = buildTeam(p, [agent("a_archived", { archived: true }), agent("a_temp", { labels: {} }), agent("a_ok")]);
    const byRole = Object.fromEntries(team.members.map((m) => [m.roleKey, m]));
    expect(byRole.lead).toMatchObject({ status: "invalid", agent: null, agentId: "a_gone", name: "Jinyun-app · 项目负责人" });
    expect(byRole.ios!.status).toBe("invalid");
    expect(byRole.qa).toMatchObject({ status: "invalid", agent: null, name: "title a_temp" });
    expect(byRole.pm!.status).toBe("idle");
    // Invalid members fall back to the role's provider for display and filtering.
    expect(byRole.lead!.provider).toBe("claude");
    expect(team.counts.invalid).toBe(3);
  });

  it("shows members created without a role in their own section", () => {
    const p = project();
    const team = buildTeam(p, [agent("a_free", { labels: { ...MEMBER, "team-workflow/role": "" } })]);
    expect(team.sections.map((s) => s.id)).toEqual(["unassigned"]);
    expect(team.members[0]).toMatchObject({ roleKey: null, key: "agent:a_free" });
  });

  it("uses one flat section when nobody reports to anyone", () => {
    const p = project(false);
    p.roles.ios!.agentId = "a_ios";
    const team = buildTeam(p, [agent("a_ios")]);
    expect(team.sections.map((s) => s.title)).toEqual(["成员 · 1"]);
  });

  it("returns no sections and every required role as a gap for an empty team", () => {
    const team = buildTeam(project(), []);
    expect(team.sections).toEqual([]);
    expect(team.gaps).toEqual(["lead", "pm", "design", "qa", "backend", "ios", "android"]);
  });
});

describe("filters and search", () => {
  const p = project();
  p.roles.lead!.agentId = "a_lead";
  p.roles.ios!.agentId = "a_ios";
  p.roles.android!.agentId = "a_and";
  const team = buildTeam(p, [
    agent("a_lead", { status: "running", provider: "claude", model: "claude-opus-5-5", cwd: "/p/Jinyun-app/requirements" }),
    agent("a_ios"),
    agent("a_and", { status: "running", model: "co:gpt-6.1-sol", cwd: "/p/Jinyun-app/android" }),
  ]);

  it("filters by facet and drops empty sections while keeping totals", () => {
    const f = { ...EMPTY_FILTERS, provider: new Set(["codex"]) };
    const out = filterTeam(team, f, "");
    expect(out.sections.map((s) => s.id)).toEqual(["under:lead"]);
    expect(out.members.map((m) => m.roleKey)).toEqual(["ios", "android"]);
    expect(out.counts).toEqual(team.counts);
    expect(activeFilterCount(f)).toBe(1);
  });

  it("filters by model family and status together", () => {
    const f = { ...EMPTY_FILTERS, status: new Set(["running"]), model: new Set(["GPT-6.1 Sol"]) };
    expect(filterTeam(team, f, "").members.map((m) => m.roleKey)).toEqual(["android"]);
  });

  it("searches name, role, directory and model label", () => {
    expect(filterTeam(team, EMPTY_FILTERS, "android").members.map((m) => m.roleKey)).toEqual(["android"]);
    expect(filterTeam(team, EMPTY_FILTERS, "项目负责人").members.map((m) => m.roleKey)).toEqual(["lead"]);
    expect(filterTeam(team, EMPTY_FILTERS, "团队池").members.map((m) => m.roleKey)).toEqual(["ios"]);
    expect(filterTeam(team, EMPTY_FILTERS, "nothing").sections).toEqual([]);
  });

  it("can ignore one facet when counting options", () => {
    const f = { ...EMPTY_FILTERS, provider: new Set(["claude"]) };
    const ios = team.members.find((m) => m.roleKey === "ios")!;
    expect(memberMatches(ios, f, "")).toBe(false);
    expect(memberMatches(ios, f, "", "provider")).toBe(true);
  });
});
