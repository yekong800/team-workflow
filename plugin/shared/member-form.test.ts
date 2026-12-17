import { describe, expect, it } from "vitest";
import { blankDraft, draftFromMember, draftFromRole, engineOptions, modelChangePending, providerValue, resolveModel, splitProviderModel, validateDraft, type SnapshotModel } from "./member-form";
import { buildProjectConfig, DEFAULT_MODULES } from "./pipeline-template";

const NOW = "2026-11-28T10:00:00.000Z";
const project = buildProjectConfig({
  id: "prj_j",
  name: "Jinyun-app",
  rootPath: "/p/Jinyun-app",
  modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
  providers: { qa: "claude/claude-fable-5-1" },
  now: NOW,
});

// Shape and ids as reported by the live snapshot on 2026-11-28 (trimmed).
const snapshot: SnapshotModel[] = [
  { provider: "codex", id: "co:route:team-pool:codex-auto-review", isDefault: true, source: "builtin" },
  { provider: "codex", id: "gpt-5.6-sol", source: "builtin" },
  { provider: "claude", id: "co:route:team-pool:codex-auto-review", isDefault: true, source: "builtin" },
  { provider: "claude", id: "claude-opus-5-5", source: "builtin" },
  { provider: "claude", id: "claude-fable-5-1", source: "builtin" },
  { provider: "claude", id: "co:route:goldai:deepseek-v4-1-flash-261017", source: "builtin" },
  { provider: "team-work-dsh", id: '["team-team-pool","gpt-6.1-sol"]', source: "custom" },
];
const engines = engineOptions(snapshot);

describe("engineOptions", () => {
  it("offers built-in engines only, claude first, with grouped models and the snapshot default", () => {
    expect(engines.map((e) => e.provider)).toEqual(["claude", "codex"]);
    const claude = engines[0]!;
    expect(claude.defaultModel).toBe("co:route:team-pool:codex-auto-review");
    expect(claude.groups.map((g) => g.channel)).toEqual(["原生", "公司·团队池", "公司·路由"]);
    expect(claude.groups[0]!.models.map((m) => m.family)).toEqual(["Claude Opus 5.5", "Claude Fable 5.1"]);
  });

  it("returns nothing when no built-in engine has models", () => {
    expect(engineOptions([{ provider: "x", id: "y", source: "custom" }])).toEqual([]);
  });
});

describe("drafts", () => {
  it("fills from a role template and keeps the role's model when it is offered", () => {
    expect(draftFromRole(project, "qa", engines)).toEqual({
      title: "Jinyun-app · 测试",
      provider: "claude",
      model: "claude-fable-5-1",
      cwd: "/p/Jinyun-app/requirements",
      soul: project.roles.qa!.soul,
      roleKey: "qa",
    });
  });

  it("falls back to the engine default when the role's stored model is not offered", () => {
    // Template default "claude/opus" is an alias the snapshot does not list.
    const d = draftFromRole(project, "ios", engines);
    expect(d).toMatchObject({ provider: "claude", model: "co:route:team-pool:codex-auto-review", cwd: "/p/Jinyun-app/ios", roleKey: "ios" });
  });

  it("copies a member without its role, keeping a directory inside the project", () => {
    const copy = draftFromMember(project, { name: "Jinyun-app · iOS 开发", provider: "codex", model: "gpt-5.6-sol", roleKey: "ios", cwd: "/p/Jinyun-app/ios" }, engines);
    expect(copy).toEqual({ title: "Jinyun-app · iOS 开发 副本", provider: "codex", model: "gpt-5.6-sol", cwd: "/p/Jinyun-app/ios", soul: project.roles.ios!.soul, roleKey: null });
    const outside = draftFromMember(project, { name: "x", provider: "codex", model: null, roleKey: null, cwd: "/elsewhere" }, engines);
    expect(outside).toMatchObject({ cwd: "/p/Jinyun-app", model: "co:route:team-pool:codex-auto-review", soul: "" });
  });

  it("starts a blank draft on the first engine's default", () => {
    expect(blankDraft(project, engines)).toEqual({ title: "", provider: "claude", model: "co:route:team-pool:codex-auto-review", cwd: "/p/Jinyun-app", soul: "", roleKey: null });
    expect(blankDraft(project, [])).toMatchObject({ provider: "", model: "" });
  });
});

describe("validateDraft", () => {
  const ok = draftFromRole(project, "qa", engines);

  it("accepts a complete draft", () => {
    expect(validateDraft(ok, project, engines)).toEqual([]);
    expect(providerValue(ok)).toBe("claude/claude-fable-5-1");
  });

  it("lists every problem", () => {
    expect(validateDraft({ ...ok, title: " ", provider: "nope", cwd: "/elsewhere", roleKey: "ghost" }, project, engines)).toEqual([
      "请填写名称",
      "请选择引擎",
      "工作目录必须在项目目录内",
      "所选角色不存在",
    ]);
    expect(validateDraft({ ...ok, model: "not-offered" }, project, engines)).toEqual(["请选择模型"]);
    expect(validateDraft({ ...ok, cwd: "" }, project, engines)).toEqual(["请填写工作目录"]);
  });
});

describe("helpers", () => {
  it("splits provider/model and resolves fallbacks", () => {
    expect(splitProviderModel("claude/co:route:team-pool:gpt-6")).toEqual({ provider: "claude", model: "co:route:team-pool:gpt-6" });
    expect(splitProviderModel("claude")).toEqual({ provider: "claude", model: "" });
    expect(resolveModel(engines, "unknown", "x")).toEqual({ provider: "claude", model: "co:route:team-pool:codex-auto-review" });
    expect(resolveModel([], "claude", "x")).toEqual({ provider: "claude", model: "x" });
  });
});

describe("modelChangePending", () => {
  it("flags a saved model or engine the session is not running yet", () => {
    expect(modelChangePending("claude/claude-opus-5-5", { provider: "claude", model: "claude-opus-5-5" })).toBe(false);
    expect(modelChangePending("claude/claude-fable-5-1", { provider: "claude", model: "claude-opus-5-5" })).toBe(true);
    expect(modelChangePending("codex/gpt-5.6-sol", { provider: "claude", model: "gpt-5.6-sol" })).toBe(true);
    // A bare engine with no model never counts as a pending model change on its own.
    expect(modelChangePending("claude", { provider: "claude", model: "x" })).toBe(false);
    expect(modelChangePending("claude/x", null)).toBe(false);
  });
});

