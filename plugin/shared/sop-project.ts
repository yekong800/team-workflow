import { selectOptionalNodes, validateSop, type SopFile, type SopNode } from "./sop";

// Creating a project from an SOP (PRD 4.11, CR-004 ②). Pure: plans directories and renders the rules sections and
// the scope-guard skill; server/sop-project.ts writes them and creates the Paseo workspaces.

export const RULES_BEGIN = "<!-- team-workflow:begin（插件维护，请勿手改此段） -->";
export const RULES_END = "<!-- team-workflow:end -->";
export const RULE_FILES = ["CLAUDE.md", "AGENTS.md"] as const;
export const SCOPE_GUARD_SKILL = "sop-scope-guard";

const ASCII_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const ANY_NAME = /^[^\\/:*?"<>|\x00-\x1f.][^\\/:*?"<>|\x00-\x1f]*$/;

export interface PlannedNode {
  nodeId: string;
  name: string;
  /** Relative to the project root. */
  dir: string;
  title: string;
}

export interface ProjectPlan {
  /** Absolute project root. */
  root: string;
  name: string;
  /** The SOP with the chosen optional nodes applied. */
  sop: SopFile;
  selected: string[];
  nodes: PlannedNode[];
  problems: string[];
}

export interface PlanInput {
  parentDir: string;
  name: string;
  sop: SopFile;
  selected: string[];
  /** Optional per-node directory overrides chosen in the wizard. */
  dirs?: Record<string, string>;
}

export function planProject(input: PlanInput): ProjectPlan {
  const problems: string[] = [];
  const name = input.name.trim();
  const software = input.sop.category === "software";
  if (!name) problems.push("请填写工程名");
  else if (!(software ? ASCII_NAME : ANY_NAME).test(name))
    problems.push(software ? "软件开发类工程的目录必须是英文（小写字母、数字、- _ .）。显示名可以用中文" : "工程名含有不能用于文件名的字符");
  if (!input.parentDir.startsWith("/")) problems.push("位置必须是绝对路径");
  const optional = new Set(input.sop.nodes.filter((n) => n.optional).map((n) => n.id));
  const unknown = input.selected.filter((id) => !optional.has(id));
  if (unknown.length) problems.push(`这些不是可选节点：${unknown.join("、")}`);

  // Directory overrides go into the SOP copy so every later check uses the same paths.
  const overridden: SopFile = {
    ...input.sop,
    nodes: input.sop.nodes.map((n) => (n.workspace && input.dirs?.[n.id] ? { ...n, workspace: { ...n.workspace, path: input.dirs[n.id]!.replace(/\/+$/, "") } } : n)),
  };
  const sop = selectOptionalNodes(overridden, input.selected);
  for (const issue of validateSop(sop)) problems.push(`${issue.path} ${issue.message}`);
  const nodes = sop.nodes.filter((n) => n.workspace).map((n) => ({ nodeId: n.id, name: n.name, dir: n.workspace!.path, title: n.workspace!.title }));
  const root = `${input.parentDir.replace(/\/+$/, "")}/${name}`;
  return { root, name, sop, selected: input.selected.filter((id) => optional.has(id)), nodes, problems };
}

// ---------------------------------------------------------------------------
// Rules sections (F-WS-4) and system prompts (F-WS-5)
// ---------------------------------------------------------------------------

/**
 * The rules for one place in the project. Node sessions also load the root's CLAUDE.md (tech-sop-evaluation 7.6),
 * so the root text says it only applies to sessions opened in the project root.
 */
export function rulesText(projectName: string, sop: SopFile, node: SopNode | null): string {
  if (!node) {
    const map = sop.nodes.filter((n) => n.workspace).map((n) => `- ${n.workspace!.path}/：「${n.workspace!.title}」——${n.workspace!.does.join("、") || n.name}`);
    return [
      `# 工程「${projectName}」· 流程「${sop.name}」v${sop.version}`,
      "",
      "本工程按 SOP 流程工作，每个子目录是一个工作区节点，只做自己的事：",
      ...map,
      "",
      "**以下规则只适用于在工程根目录打开的会话（总控）**；在子目录里打开的会话以子目录自己的规则为准：",
      "- 总控只建流程、启动和跟踪运行、转达用户的确认和回答，不改各节点目录里的文件。",
      "- 用户要做某个节点的事时，告诉用户到对应目录的会话里去做。",
      "- 用 workflow_get_context 查看进度；用户的确认和决定只按用户原话执行。",
    ].join("\n");
  }
  const ws = node.workspace!;
  return [
    `# 工作区：${ws.title}（流程「${sop.name}」· 节点「${node.name}」）`,
    "",
    `只做：${ws.does.join("、") || node.name}。`,
    ws.doesNot.length ? `不做：${ws.doesNot.join("、")}。` : "",
    ws.readOnly.length ? `可只读参考：${ws.readOnly.map((d) => `${d}/`).join("、")}（只能读，不能改）。` : "",
    "产出只写在本目录内。",
    "处理每个新的用户要求前，先调用 workflow_check_scope 判断它是否属于本工作区；不属于时不要动手，告诉用户应到哪个工作区的会话里去做。用户明确说「就在这里做」时照做。",
    "SOP 任务做完用 workflow_report 汇报；有疑问用 workflow_ask，做不下去用 workflow_block。",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

export function rulesSection(projectName: string, sop: SopFile, node: SopNode | null): string {
  return `${RULES_BEGIN}\n${rulesText(projectName, sop, node)}\n${RULES_END}`;
}

/** Replaces the plugin-maintained section, keeping whatever the user wrote around it. */
export function mergeRules(existing: string | null, section: string): string {
  if (!existing || !existing.trim()) return `${section}\n`;
  const a = existing.indexOf(RULES_BEGIN);
  const b = existing.indexOf(RULES_END);
  if (a >= 0 && b > a) return `${existing.slice(0, a)}${section}${existing.slice(b + RULES_END.length)}`;
  return `${section}\n\n${existing.replace(/^\n+/, "")}`;
}

/** The plugin-maintained section currently in a file, or null. */
export function currentSection(existing: string | null): string | null {
  if (!existing) return null;
  const a = existing.indexOf(RULES_BEGIN);
  const b = existing.indexOf(RULES_END);
  return a >= 0 && b > a ? existing.slice(a, b + RULES_END.length) : null;
}

export function scopeGuardSkill(): string {
  return [
    "---",
    `name: ${SCOPE_GUARD_SKILL}`,
    "description: 工作区范围守卫（Team Workflow 插件维护）。在 SOP 工程的节点工作区里，处理每个新的用户要求前使用，判断要求是否属于本工作区。",
    "---",
    "",
    "# 工作区范围守卫",
    "",
    "1. 收到新的用户要求时，先调用 `workflow_check_scope`，把要求原文填进 `request`。",
    "2. 结果是「属于本工作区」：照常做。",
    "3. 结果是「属于其它工作区」：不要动手，也不要改其它目录的文件。回复：这件事属于「<工作区>」工作区（<目录>/），请到那里的会话里输入。",
    "4. 结果是「拿不准」或判断失败：照常做，并在回复里说明「这次没能判断范围」。",
    "5. 用户明确回复「就在这里做」：照做，不再提示这一条。",
    "",
    "插件派来的【SOP 任务】本身就属于本工作区，不需要再判断。",
  ].join("\n") + "\n";
}

/** Which planned node a directory (relative to the root) belongs to; null = root or outside every node. */
export function nodeForPath(nodes: { nodeId: string; dir: string }[], rel: string): string | null {
  const clean = rel.replace(/^\.\/+/, "").replace(/\/+$/, "");
  const hit = nodes.filter((n) => clean === n.dir || clean.startsWith(`${n.dir}/`)).sort((a, b) => b.dir.length - a.dir.length)[0];
  return hit?.nodeId ?? null;
}
