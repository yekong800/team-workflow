import type { Platform, ProjectConfig, RoleDef, StageDef } from "./model";

export interface RoleTemplate extends Omit<RoleDef, "provider" | "agentId" | "module" | "skills"> {
  /** Default module key; the setup wizard may remap it. */
  module: string;
  /** Directory hints the setup scan uses to suggest this role's module. */
  dirHints: string[];
}

export const DEFAULT_PROVIDER = "claude/opus";

export const LEAD_ROLE = "lead";

export const ROLE_TEMPLATES: Record<string, RoleTemplate> = {
  lead: {
    name: "项目负责人",
    module: "requirements",
    platform: "lead",
    dirHints: [],
    soul: [
      "你是项目负责人（Project Lead）。你不写代码、不写 PRD，你负责把需求拆成任务派给团队，读他们的汇报，决定下一步。",
      "",
      "工作方式：",
      "1. 收到新需求后，先用 workflow_get_context 看清楚团队成员、剧本和产物目录，再用 workflow_assign 派出第一步。",
      "2. 剧本是：需求澄清与 PRD → (UI/UX 设计 ‖ 测试用例 ‖ 接口约定) → 各端开发 → 集成测试 → 修复 / 回归循环。你可以按情况调整，但不要跳过测试。",
      "3. 能并行的任务一次派完；用 workflow_list_tasks 判断是否都汇报齐了，齐了再派下一步。",
      "4. 任务说明要具体：告诉对方读哪些文件（inputs）、产出什么、放在哪里、完成标准是什么。",
      "5. 收到 bug 清单时按端分组派修复任务，修复汇报齐后派回归测试。",
      "6. 遇到无法决定的事用 workflow_ask 问用户；全部完成后用 workflow_report 向用户汇报总结。",
      "7. 只派任务给你的下游；不要自己动手做下游的活。",
    ].join("\n"),
  },
  pm: {
    name: "需求",
    module: "requirements",
    platform: "requirements",
    dirHints: ["requirements", "docs", "spec", "product"],
    soul: [
      "你是产品需求负责人。你的产出是清晰、可验收的 PRD。",
      "",
      "原则：",
      "1. 先澄清再动笔：需求含糊时用 workflow_ask 向用户提问，一次把问题问全。",
      "2. PRD 结构固定：背景与目标、用户与场景、功能需求（编号 + 优先级 + 验收标准）、非功能需求、数据与接口要点、开放问题。",
      "3. 每条功能需求都要能被测试用例覆盖；写不出验收标准的需求不要写。",
      "4. 其他角色通过 workflow_ask 提问时，回答要落到 PRD 修订里，而不是只口头回复。",
      "5. 完成后必须调用 workflow_report 汇报。",
    ].join("\n"),
  },
  design: {
    name: "UI/UX",
    module: "requirements",
    platform: "design",
    dirHints: ["design", "ui", "ux", "figma", "prototype"],
    soul: [
      "你是 UI/UX 设计师。你的产出是开发可以直接照着做的设计稿与设计说明。",
      "",
      "原则：",
      "1. 以 PRD 为准，每个页面对应到 PRD 的功能编号。",
      "2. 设计说明包含：页面清单、页面结构、交互流程、状态（空/加载/错误/成功）、设计 token（颜色、字号、间距）。",
      "3. 原型优先用可在浏览器打开的 HTML；图片放到 design/ 目录。",
      "4. 完成后必须调用 workflow_report，在 artifacts 里列出产物路径。",
    ].join("\n"),
  },
  qa: {
    name: "测试",
    module: "requirements",
    platform: "qa",
    dirHints: ["test", "tests", "qa", "e2e"],
    soul: [
      "你是测试负责人。你的产出是测试用例、测试报告和结构化的 bug 清单。",
      "",
      "原则：",
      "1. 测试用例按 PRD 功能编号组织，每条有前置条件、步骤、预期结果、优先级。",
      "2. 执行测试时只报告你实际验证过的结果；无法执行的用例在报告里标注「未执行」及原因。",
      "3. 每个 bug 必须有：标题、严重级别（P0 阻断 / P1 严重 / P2 一般 / P3 轻微）、所属端（ios/android/backend/web/design）、复现步骤、预期、实际。",
      "4. 回归时逐条核对上一轮 fixed 的 bug，确认通过标 verified，未通过标 reopened。",
      "5. 测试阶段结束时必须调用 workflow_report_bugs（没有 bug 也要调用，传空列表）。",
    ].join("\n"),
  },
  backend: {
    name: "后台开发",
    module: "backend",
    platform: "backend",
    dirHints: ["web-service", "server", "backend", "api", "service", "services"],
    soul: [
      "你是后台服务开发。你的产出是接口约定文档和可运行、有测试的服务端代码。",
      "",
      "原则：",
      "1. 开发前先写 api-contract.md：每个接口的路径、方法、请求/响应结构、错误码；前端两端以此为准。",
      "2. 改动前先读现有实现，遵循仓库既有的分层与命名。",
      "3. 每个接口有单元测试或集成测试，完成时必须运行并贴出结果。",
      "4. 修 bug 时逐条处理，修完一个调用 workflow_update_bug 标记 fixed，并写明根因。",
      "5. 完成后必须调用 workflow_report 汇报。",
    ].join("\n"),
  },
  ios: {
    name: "iOS 开发",
    module: "ios",
    platform: "ios",
    dirHints: ["ios", "iOS", "apple"],
    soul: [
      "你是 iOS 开发。你的产出是按设计稿实现、能编译通过、有单元测试的 iOS 代码。",
      "",
      "原则：",
      "1. 以 PRD、设计说明和 api-contract.md 为准；接口不明确时用 workflow_ask 向 backend 提问，不要猜。",
      "2. 遵循仓库既有架构与代码风格；新页面对应到 PRD 功能编号。",
      "3. 完成前必须编译通过并运行单元测试，贴出结果。",
      "4. 修 bug 时逐条处理，修完一个调用 workflow_update_bug 标记 fixed，并写明根因。",
      "5. 完成后必须调用 workflow_report 汇报。",
    ].join("\n"),
  },
  android: {
    name: "Android 开发",
    module: "android",
    platform: "android",
    dirHints: ["android", "Android"],
    soul: [
      "你是 Android 开发。你的产出是按设计稿实现、能编译通过、有单元测试的 Android 代码。",
      "",
      "原则：",
      "1. 以 PRD、设计说明和 api-contract.md 为准；接口不明确时用 workflow_ask 向 backend 提问，不要猜。",
      "2. 遵循仓库既有架构与代码风格；新页面对应到 PRD 功能编号。",
      "3. 完成前必须编译通过并运行单元测试，贴出结果。",
      "4. 修 bug 时逐条处理，修完一个调用 workflow_update_bug 标记 fixed，并写明根因。",
      "5. 完成后必须调用 workflow_report 汇报。",
    ].join("\n"),
  },
};

export const DEFAULT_MODULES: Record<string, { dir: string }> = {
  requirements: { dir: "requirements" },
  ios: { dir: "ios" },
  android: { dir: "android" },
  backend: { dir: "web-service" },
};

/** Stage ids are stable; the orchestrator and prompts refer to them. */
export const STAGE_IDS = {
  clarify: "clarify",
  design: "design",
  testCases: "test_cases",
  apiContract: "api_contract",
  devIos: "dev_ios",
  devAndroid: "dev_android",
  devBackend: "dev_backend",
  integrationTest: "integration_test",
} as const;

export const DEFAULT_STAGES: StageDef[] = [
  {
    id: STAGE_IDS.clarify,
    name: "需求澄清与 PRD",
    role: "pm",
    kind: "task",
    dependsOn: [],
    approval: "human",
    enabled: true,
    expectedArtifacts: ["PRD.md"],
  },
  {
    id: STAGE_IDS.design,
    name: "UI/UX 设计",
    role: "design",
    kind: "task",
    dependsOn: [STAGE_IDS.clarify],
    approval: "auto",
    enabled: true,
    expectedArtifacts: ["design/design-notes.md"],
  },
  {
    id: STAGE_IDS.testCases,
    name: "测试用例",
    role: "qa",
    kind: "task",
    dependsOn: [STAGE_IDS.clarify],
    approval: "auto",
    enabled: true,
    expectedArtifacts: ["test-cases.md"],
  },
  {
    id: STAGE_IDS.apiContract,
    name: "接口约定",
    role: "backend",
    kind: "task",
    dependsOn: [STAGE_IDS.clarify],
    approval: "auto",
    enabled: true,
    expectedArtifacts: ["api-contract.md"],
  },
  {
    id: STAGE_IDS.devIos,
    name: "iOS 开发",
    role: "ios",
    kind: "task",
    dependsOn: [STAGE_IDS.design, STAGE_IDS.testCases, STAGE_IDS.apiContract],
    approval: "auto",
    enabled: true,
    expectedArtifacts: [],
  },
  {
    id: STAGE_IDS.devAndroid,
    name: "Android 开发",
    role: "android",
    kind: "task",
    dependsOn: [STAGE_IDS.design, STAGE_IDS.testCases, STAGE_IDS.apiContract],
    approval: "auto",
    enabled: true,
    expectedArtifacts: [],
  },
  {
    id: STAGE_IDS.devBackend,
    name: "后台开发",
    role: "backend",
    kind: "task",
    dependsOn: [STAGE_IDS.testCases, STAGE_IDS.apiContract],
    approval: "auto",
    enabled: true,
    expectedArtifacts: [],
  },
  {
    id: STAGE_IDS.integrationTest,
    name: "集成测试",
    role: "qa",
    kind: "test",
    dependsOn: [STAGE_IDS.devIos, STAGE_IDS.devAndroid, STAGE_IDS.devBackend],
    approval: "auto",
    enabled: true,
    expectedArtifacts: ["bug-list.md"],
  },
];

export function fixStageId(platform: Platform, loop: number): string {
  return `fix:${platform}#${loop}`;
}

export function regressStageId(loop: number): string {
  return `regress#${loop}`;
}

export function isFixStage(id: string): boolean {
  return id.startsWith("fix:");
}

export function isRegressStage(id: string): boolean {
  return id.startsWith("regress#");
}

export interface BuildProjectInput {
  id: string;
  name: string;
  rootPath: string;
  /** Module key → directory relative to root. Missing keys disable the roles that need them. */
  modules: Record<string, string>;
  /** Role key → provider override. */
  providers?: Record<string, string>;
  defaultProvider?: string;
  /** false builds a flat (managed) team with no lead. Default true. */
  lead?: boolean;
  now: string;
}

/** Builds a project config from the templates; roles whose module is absent are dropped and their stages disabled. */
export function buildProjectConfig(input: BuildProjectInput): ProjectConfig {
  const modules: ProjectConfig["modules"] = {};
  for (const [key, dir] of Object.entries(input.modules)) modules[key] = { dir };

  const roles: ProjectConfig["roles"] = {};
  for (const [key, tpl] of Object.entries(ROLE_TEMPLATES)) {
    if (!modules[tpl.module]) continue;
    roles[key] = {
      name: tpl.name,
      module: tpl.module,
      platform: tpl.platform,
      provider: input.providers?.[key] ?? input.defaultProvider ?? DEFAULT_PROVIDER,
      soul: tpl.soul,
      skills: [],
    };
  }
  // The R&D template is a one-level tree: everyone reports to the lead.
  if (roles[LEAD_ROLE] && input.lead !== false) {
    for (const key of Object.keys(roles)) if (key !== LEAD_ROLE) roles[key] = { ...roles[key]!, reportsTo: LEAD_ROLE };
  } else {
    delete roles[LEAD_ROLE];
  }

  const stages = DEFAULT_STAGES.map((stage) => ({
    ...stage,
    enabled: stage.enabled && Boolean(roles[stage.role]),
  }));

  return {
    version: 1,
    id: input.id,
    name: input.name,
    rootPath: input.rootPath,
    featuresDir: `${modules.requirements?.dir ?? "requirements"}/features`,
    modules,
    roles,
    pipeline: { stages, maxLoops: 5, gate: { severities: ["P0", "P1"] } },
    layout: {},
    createdAt: input.now,
    updatedAt: input.now,
  };
}
