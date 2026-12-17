import { z } from "zod";
import { RoleDefSchema, SeveritySchema, StageDefSchema, type ProjectConfig, type StageDef } from "./model";
import { autoLayout, type OrchDraft } from "./orchestration";
import { buildProjectConfig, DEFAULT_PROVIDER } from "./pipeline-template";

/**
 * M3 C4 · team templates (F-ORCH-5). Built-ins are generated for the project's modules; saved ones live
 * in `.team-workflow/templates/<id>.json`. Templates never carry member bindings.
 */

export const TemplateSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  name: z.string().min(1),
  description: z.string().default(""),
  builtin: z.boolean().default(false),
  roles: z.record(z.string(), RoleDefSchema.omit({ agentId: true })),
  stages: z.array(StageDefSchema),
  maxLoops: z.number().int().min(1).max(20).default(5),
  severities: z.array(SeveritySchema).default(["P0", "P1"]),
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
  savedAt: z.string().optional(),
});
export type Template = z.infer<typeof TemplateSchema>;

/** The module a template role falls back to when the project lacks its own. */
function fallbackModule(project: Pick<ProjectConfig, "modules">): string {
  return project.modules.requirements ? "requirements" : Object.keys(project.modules)[0] ?? "requirements";
}

function rndTemplate(project: ProjectConfig, provider: string): Template {
  const built = buildProjectConfig({
    id: project.id,
    name: project.name,
    rootPath: project.rootPath,
    modules: Object.fromEntries(Object.entries(project.modules).map(([k, m]) => [k, m.dir])),
    defaultProvider: provider,
    lead: true,
    now: project.updatedAt,
  });
  return {
    id: "rnd",
    name: "研发团队",
    description: "项目负责人统筹，需求、UI/UX、测试、后台、iOS、Android 汇报给它；需求 → 设计 / 用例 / 接口 → 各端开发 → 集成测试 → 修复回归",
    builtin: true,
    roles: Object.fromEntries(Object.entries(built.roles).map(([k, { agentId: _a, ...r }]) => [k, r])),
    stages: built.pipeline.stages,
    maxLoops: 5,
    severities: ["P0", "P1"],
    layout: {},
  };
}

const CONTENT_SOULS = {
  director: "你是内容团队的导演。你不亲自写稿，负责把选题拆成调研、分析、成文、审校任务派给团队，读汇报、合并结论、决定下一步。审校提出的问题按负责人派回修改，直到审校通过；最后用 workflow_report 向用户汇报成果和产物路径。",
  researcher: "你是调研员。按任务说明检索资料，记录每条信息的来源链接与日期，区分事实与观点；产出 research.md，完成后用 workflow_report 汇报要点与产物路径。",
  analyst: "你是数据分析师。基于调研材料整理数据、做必要的计算和图表，写清口径与局限；产出 analysis.md（及数据文件），完成后用 workflow_report 汇报。",
  writer: "你是主笔。按大纲与分析结论成文，结构清晰、引用有出处；产出 draft.md，完成后用 workflow_report 汇报。收到审校意见时逐条修改并说明改了什么。",
  coder: "你是工具工程师。需要脚本、爬取或数据处理时负责实现并验证，代码放 tools/，完成后用 workflow_report 汇报用法与结果。",
  reviewer: "你是审校。逐条核对事实、数据、引用与合规风险。发现问题用 workflow_report_bugs 提交（platform 填负责修改的环节：writing、research 或 data；P0 事实错误、P1 数据或引用问题、P2 表达、P3 格式），没有问题也要提交空清单，然后用 workflow_report 汇报。",
};

function contentTemplate(project: ProjectConfig, provider: string): Template {
  const module = fallbackModule(project);
  const role = (name: string, platform: string, soul: string, reportsTo?: string) => ({ name, module, platform, provider, soul, skills: [] as string[], ...(reportsTo ? { reportsTo } : {}) });
  const stage = (id: string, name: string, roleKey: string, dependsOn: string[], extra: Partial<StageDef> = {}): StageDef => ({
    id, name, role: roleKey, kind: "task", dependsOn, approval: "auto", enabled: true, expectedArtifacts: [], ...extra,
  });
  return {
    id: "content",
    name: "内容团队",
    description: "导演统筹，调研、数据、主笔、工具、审校汇报给它；调研 → 分析 → 成文（人工确认）→ 审校，审校问题按环节派回修改",
    builtin: true,
    roles: {
      director: role("导演", "lead", CONTENT_SOULS.director),
      researcher: role("调研", "research", CONTENT_SOULS.researcher, "director"),
      analyst: role("数据", "data", CONTENT_SOULS.analyst, "director"),
      writer: role("主笔", "writing", CONTENT_SOULS.writer, "director"),
      coder: role("工具", "code", CONTENT_SOULS.coder, "director"),
      reviewer: role("审校", "review", CONTENT_SOULS.reviewer, "director"),
    },
    stages: [
      stage("research", "调研", "researcher", [], { expectedArtifacts: ["research.md"] }),
      stage("analysis", "数据分析", "analyst", ["research"], { expectedArtifacts: ["analysis.md"] }),
      stage("tooling", "工具与脚本", "coder", ["research"], { enabled: false }),
      stage("draft", "成文", "writer", ["analysis"], { approval: "human", expectedArtifacts: ["draft.md"] }),
      stage("review", "审校", "reviewer", ["draft"], { kind: "test", expectedArtifacts: ["bug-list.md"] }),
    ],
    maxLoops: 3,
    severities: ["P0", "P1"],
    layout: {},
  };
}

export function builtinTemplates(project: ProjectConfig, provider = DEFAULT_PROVIDER): Template[] {
  return [rndTemplate(project, provider), contentTemplate(project, provider)];
}

/**
 * A draft from a template. Roles whose module the project lacks fall back to the requirements module;
 * a role keeps its member when the project already has a bound role with the same key.
 */
export function templateToDraft(template: Template, project: ProjectConfig): OrchDraft {
  const fallback = fallbackModule(project);
  const roles: OrchDraft["roles"] = {};
  for (const [key, role] of Object.entries(template.roles)) {
    const agentId = project.roles[key]?.agentId;
    roles[key] = { ...role, module: project.modules[role.module] ? role.module : fallback, ...(agentId ? { agentId } : {}) };
  }
  const draft: OrchDraft = { roles, stages: JSON.parse(JSON.stringify(template.stages)) as StageDef[], maxLoops: template.maxLoops, severities: [...template.severities], layout: { ...template.layout } };
  return Object.keys(roles).every((k) => draft.layout[k]) ? draft : { ...draft, layout: { ...autoLayout(draft), ...draft.layout } };
}

/** Saves the current draft as a template: no bindings, positions kept. */
export function draftToTemplate(draft: OrchDraft, input: { id: string; name: string; description?: string; now: string }): Template {
  return TemplateSchema.parse({
    id: input.id,
    name: input.name.trim(),
    description: input.description?.trim() ?? "",
    builtin: false,
    roles: Object.fromEntries(Object.entries(draft.roles).map(([k, { agentId: _a, ...r }]) => [k, r])),
    stages: draft.stages,
    maxLoops: draft.maxLoops,
    severities: draft.severities,
    layout: draft.layout,
    savedAt: input.now,
  });
}

/** File-safe template id from a display name. */
export function templateIdFor(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken, "rnd", "content"]);
  const base = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "team";
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i += 1) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
  return `team-${Date.now()}`;
}
