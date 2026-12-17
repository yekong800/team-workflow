import { describe, expect, it } from "vitest";
import { checkBindings, describeBindingProblems, requiredRoles, staticBindingProblems } from "./bindings";
import { buildProjectConfig, DEFAULT_MODULES, STAGE_IDS } from "./pipeline-template";

const NOW = "2026-11-14T10:00:00.000Z";

function project() {
  return buildProjectConfig({
    id: "prj",
    name: "demo",
    rootPath: "/tmp/demo",
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    now: NOW,
  });
}

function bindAll(p: ReturnType<typeof project>) {
  return { ...p, roles: Object.fromEntries(Object.entries(p.roles).map(([k, r]) => [k, { ...r, agentId: `agent_${k}` }])) };
}

describe("requiredRoles", () => {
  it("lists roles of enabled stages once, in pipeline order, with the lead first", () => {
    expect(requiredRoles(project())).toEqual(["lead", "pm", "design", "qa", "backend", "ios", "android"]);
  });

  it("drops roles whose only stages are disabled", () => {
    const p = project();
    p.pipeline.stages = p.pipeline.stages.map((s) => (s.id === STAGE_IDS.devAndroid ? { ...s, enabled: false } : s));
    expect(requiredRoles(p)).not.toContain("android");
  });
});

describe("staticBindingProblems", () => {
  it("reports every unbound required role", () => {
    const problems = staticBindingProblems(project());
    expect(problems.map((p) => p.roleKey)).toEqual(["lead", "pm", "design", "qa", "backend", "ios", "android"]);
    expect(problems.every((p) => p.reason === "unbound")).toBe(true);
  });

  it("is empty when every required role is bound", () => {
    expect(staticBindingProblems(bindAll(project()))).toEqual([]);
  });

  it("flags a stage that points at a role missing from the config", () => {
    const p = bindAll(project());
    delete (p.roles as Record<string, unknown>).design;
    expect(staticBindingProblems(p)).toEqual([{ roleKey: "design", name: "design", reason: "unknown_role" }]);
  });
});

describe("checkBindings", () => {
  it("classifies missing, archived and unreachable agents", async () => {
    const p = bindAll(project());
    const problems = await checkBindings(p, async (id) => {
      if (id === "agent_ios") return "missing";
      if (id === "agent_qa") return "archived";
      if (id === "agent_pm") throw new Error("socket closed");
      return "ok";
    });
    const byRole = Object.fromEntries(problems.map((x) => [x.roleKey, x]));
    expect(Object.keys(byRole).sort()).toEqual(["ios", "pm", "qa"]);
    expect(problems.some((x) => x.roleKey === "lead")).toBe(false);
    expect(byRole.ios!.reason).toBe("agent_missing");
    expect(byRole.qa!.reason).toBe("agent_archived");
    expect(byRole.pm!.reason).toBe("lookup_failed");
    expect(byRole.pm!.detail).toBe("socket closed");
  });

  it("reports bindings to non-members so a run cannot start", async () => {
    const p = bindAll(project());
    const problems = await checkBindings(p, async (id) => (id === "agent_backend" ? "out_of_scope" : "ok"));
    expect(problems).toEqual([{ roleKey: "backend", name: p.roles.backend!.name, agentId: "agent_backend", reason: "out_of_scope" }]);
    expect(describeBindingProblems(problems)).toContain("不是本项目的团队成员");
  });

  it("does not look up roles that are already unbound", async () => {
    const p = project();
    const looked: string[] = [];
    await checkBindings(p, async (id) => {
      looked.push(id);
      return "ok";
    });
    expect(looked).toEqual([]);
  });

  it("describes problems in one line", () => {
    expect(describeBindingProblems([{ roleKey: "ios", name: "iOS 开发", reason: "unbound" }])).toBe("「iOS 开发」未绑定 Agent");
  });
});
