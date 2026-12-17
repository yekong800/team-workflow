import { describe, expect, it } from "vitest";
import * as orch from "./orchestration";
import { buildProjectConfig, DEFAULT_MODULES, STAGE_IDS } from "./pipeline-template";
import { builtinTemplates, draftToTemplate, templateIdFor, templateToDraft } from "./templates";

const NOW = "2026-12-03T10:00:00.000Z";
const project = buildProjectConfig({
  id: "prj",
  name: "demo",
  rootPath: "/tmp/demo",
  modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
  lead: true,
  now: NOW,
});
const modules = project.modules;

describe("draft from project", () => {
  it("copies roles and stages and lays out nodes as a tree", () => {
    const draft = orch.draftFromProject(project);
    expect(Object.keys(draft.layout).sort()).toEqual(Object.keys(project.roles).sort());
    // The lead sits above everyone reporting to it.
    const lead = draft.layout.lead!;
    for (const k of orch.childrenOf(draft, "lead")) expect(draft.layout[k]!.y).toBeGreaterThan(lead.y);
    expect(orch.draftStats(draft)).toMatchObject({ nodes: 7, edges: 6, maxDepth: 2, hasCycle: false, mode: "lead" });
    expect(orch.validateDraft(draft, { modules })).toEqual([]);
  });

  it("deploys back into the project config", () => {
    const draft = orch.updateRole(orch.draftFromProject(project), "ios", { name: "iOS 工程师" });
    const next = orch.applyDraft(project, draft, "later");
    expect(next.roles.ios!.name).toBe("iOS 工程师");
    expect(next.layout.ios).toBeDefined();
    expect(next.updatedAt).toBe("later");
  });

  it("keeps today's bindings, not the draft's", () => {
    const draft = orch.draftFromProject({ ...project, roles: { ...project.roles, ios: { ...project.roles.ios!, agentId: "old" } } });
    const now = { ...project, roles: { ...project.roles, ios: { ...project.roles.ios!, agentId: "new" } } };
    expect(orch.applyDraft(now, draft, "t").roles.ios!.agentId).toBe("new");
    expect(orch.applyDraft(project, draft, "t").roles.ios!.agentId).toBeUndefined();
  });
});

describe("edits", () => {
  it("adds a node under a parent with a unique key", () => {
    const base = orch.draftFromProject(project);
    const { draft, key } = orch.addNode(base, { name: "HarmonyOS 开发", module: "android", provider: "claude/x", reportsTo: "lead" });
    expect(key).toBe("harmonyos");
    expect(draft.roles.harmonyos).toMatchObject({ reportsTo: "lead", module: "android", platform: "harmonyos" });
    expect(orch.addNode(draft, { name: "HarmonyOS", module: "android", provider: "p" }).key).toBe("harmonyos_1");
    expect(orch.addNode(draft, { name: "鸿蒙", module: "android", provider: "p" }).key).toBe("role_1");
  });

  it("refuses loops and depth over five", () => {
    let draft = orch.draftFromProject(project);
    expect(orch.setReportsTo(draft, "lead", "ios")).toEqual({ error: expect.stringContaining("成环") });
    expect(orch.setReportsTo(draft, "ios", "ios")).toEqual({ error: "节点不能汇报给自己" });
    // Build a chain lead → pm → design → qa → backend (depth 5), then one more is too deep.
    for (const [child, parent] of [["design", "pm"], ["qa", "design"], ["backend", "qa"]] as const) {
      const r = orch.setReportsTo(draft, child, parent);
      if ("error" in r) throw new Error(r.error);
      draft = r.draft;
    }
    expect(orch.draftStats(draft).maxDepth).toBe(5);
    expect(orch.setReportsTo(draft, "ios", "backend")).toEqual({ error: expect.stringContaining("超过上限") });
  });

  it("removes a node: its reports move up, its stages are disabled", () => {
    let draft = orch.draftFromProject(project);
    const r = orch.setReportsTo(draft, "ios", "backend");
    if ("error" in r) throw new Error(r.error);
    draft = orch.removeNode(r.draft, "backend");
    expect(draft.roles.backend).toBeUndefined();
    expect(draft.roles.ios!.reportsTo).toBe("lead");
    expect(draft.stages.filter((s) => s.role === "backend").every((s) => !s.enabled)).toBe(true);
    expect(draft.layout.backend).toBeUndefined();
    expect(orch.hasErrors(orch.validateDraft(draft, { modules }))).toBe(false);
  });

  it("moves a stage to another node and adds custom stages", () => {
    let draft = orch.assignStage(orch.draftFromProject(project), STAGE_IDS.apiContract, "pm");
    expect(draft.stages.find((s) => s.id === STAGE_IDS.apiContract)!.role).toBe("pm");
    const added = orch.addStage(draft, { name: "Code Review", role: "lead", dependsOn: [STAGE_IDS.devIos] });
    draft = added.draft;
    expect(added.id).toBe("code_review");
    draft = orch.removeStage(draft, STAGE_IDS.devIos);
    expect(draft.stages.find((s) => s.id === "code_review")!.dependsOn).toEqual([]);
  });
});

describe("validateDraft", () => {
  it("blocks several roots in a lead team, missing owners and modules", () => {
    let draft = orch.draftFromProject(project);
    const r = orch.setReportsTo(draft, "qa", null);
    if ("error" in r) throw new Error(r.error);
    draft = orch.removeNode({ ...r.draft }, "pm");
    draft = { ...draft, stages: draft.stages.map((s) => (s.role === "pm" ? { ...s, enabled: true } : s)) };
    draft = orch.updateRole(draft, "ios", { module: "nope" });
    const codes = orch.validateDraft(draft, { modules }).filter((i) => i.level === "error").map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(["many_roots", "stage_unowned", "missing_module"]));
  });

  it("allows an all-roots (managed) team and warns about missing members", () => {
    const flat = buildProjectConfig({ id: "p", name: "flat", rootPath: "/r", modules: { requirements: "requirements", ios: "ios" }, lead: false, now: NOW });
    const draft = orch.draftFromProject(flat);
    const issues = orch.validateDraft(draft, { modules: flat.modules, hasMember: (k) => k === "pm" });
    expect(orch.hasErrors(issues)).toBe(false);
    expect(issues.filter((i) => i.code === "no_member").map((i) => i.role).sort()).toEqual(Object.keys(flat.roles).filter((k) => k !== "pm").sort());
  });

  it("reports a loop written by hand", () => {
    const draft = orch.draftFromProject(project);
    const looped = { ...draft, roles: { ...draft.roles, lead: { ...draft.roles.lead!, reportsTo: "ios" } } };
    expect(orch.validateDraft(looped, { modules }).map((i) => i.code)).toContain("cycle");
    expect(orch.draftStats(looped).hasCycle).toBe(true);
    // Layout still places every node.
    expect(Object.keys(orch.autoLayout(looped)).length).toBe(7);
  });
});

describe("geometry", () => {
  it("draws an edge from a node's top to its upstream's bottom", () => {
    const g = orch.edgeGeometry({ x: 0, y: 200 }, { x: 0, y: 0 });
    expect(g).toMatchObject({ x: orch.NODE_W / 2, y: 200, length: 200 - orch.NODE_H, angleDeg: -90 });
  });

  it("finds a free spot and sizes the canvas", () => {
    const at = orch.freeSpot({ layout: { a: { x: 16, y: 16 } } });
    expect(at.x).toBeGreaterThan(16);
    expect(orch.canvasSize({ a: { x: 1000, y: 500 } })).toEqual({ width: 1000 + orch.NODE_W + 40, height: 500 + orch.NODE_H + 40 });
  });

  it("summarises what a deploy changes", () => {
    const { draft } = orch.addNode(orch.removeNode(orch.draftFromProject(project), "android"), { name: "Web", module: "backend", provider: "p", reportsTo: "lead" });
    const bound = { ...project, roles: { ...project.roles, android: { ...project.roles.android!, agentId: "a1" } } };
    expect(orch.diffDraft(bound, draft)).toMatchObject({ added: ["web"], removed: ["android"], unbound: ["android"] });
  });
});

describe("templates", () => {
  it("offers the R&D and content teams; both validate on this project", () => {
    const [rnd, content] = builtinTemplates(project);
    expect(rnd!.name).toBe("研发团队");
    expect(content!.roles.director!.reportsTo).toBeUndefined();
    for (const t of [rnd!, content!]) expect(orch.hasErrors(orch.validateDraft(templateToDraft(t, project), { modules }))).toBe(false);
  });

  it("keeps members bound to the same role key and maps missing modules", () => {
    const bound = { ...project, roles: { ...project.roles, lead: { ...project.roles.lead!, agentId: "agent_lead" } } };
    const draft = templateToDraft(builtinTemplates(bound)[0]!, bound);
    expect(draft.roles.lead!.agentId).toBe("agent_lead");
    const content = templateToDraft(builtinTemplates(bound)[1]!, bound);
    expect(content.roles.writer!.module).toBe("requirements");
  });

  it("saves a draft without bindings and with a file-safe id", () => {
    const draft = orch.draftFromProject({ ...project, roles: { ...project.roles, ios: { ...project.roles.ios!, agentId: "x" } } });
    const t = draftToTemplate(draft, { id: templateIdFor("My Team!", ["my-team"]), name: "My Team", now: NOW });
    expect(t.id).toBe("my-team-2");
    expect("agentId" in t.roles.ios!).toBe(false);
    expect(templateIdFor("研发", [])).toBe("team");
  });
});
