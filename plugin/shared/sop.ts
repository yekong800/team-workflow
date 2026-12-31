import { z } from "zod";

// SOP standard file (CR-004, PRD 4.9). One data model for `.sop.yaml` and `.sop.json`; parsing lives in
// server/sop-file.ts so the client never bundles a YAML parser. Unknown fields are kept (looseObject) so a
// newer file opened by an older plugin round-trips without losing data.

export const SOP_FORMAT_VERSION = 1;
export const SOP_MAX_BYTES = 256 * 1024;
/** Published with the plugin source (plugin/schema/); editors use it for completion and checks. */
export const SOP_SCHEMA_URL = "https://raw.githubusercontent.com/yekong800/team-workflow/main/plugin/schema/sop-v1.schema.json";

const ID = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)?$/;
const NODE_ID = /^[a-z0-9][a-z0-9_-]*$/;
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
/** Software projects: every path segment English (Xcode, Gradle and friends dislike other characters). */
const ASCII_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
/** Non-software projects may use Chinese names; only characters that break file systems are refused. */
const ANY_SEGMENT = /^[^\\/:*?"<>|\x00-\x1f.][^\\/:*?"<>|\x00-\x1f]*$/;

export const SopCategorySchema = z.enum(["software", "general"]);
export type SopCategory = z.infer<typeof SopCategorySchema>;

export const SopParamSchema = z.looseObject({
  id: z.string().regex(NODE_ID),
  label: z.string().min(1),
  type: z.enum(["string", "text"]).default("string"),
  required: z.boolean().default(false),
});
export type SopParam = z.infer<typeof SopParamSchema>;

export const SopRoleSchema = z.looseObject({
  id: z.string().regex(NODE_ID),
  name: z.string().min(1),
  description: z.string().optional(),
  kind: z.enum(["ai", "human", "any"]).default("ai"),
  skills: z.array(z.string()).default([]),
});
export type SopRole = z.infer<typeof SopRoleSchema>;

export const SopWorkspaceSchema = z.looseObject({
  /** Relative to the project root. */
  path: z.string().min(1),
  /** Display name of the Paseo workspace. */
  title: z.string().min(1),
  does: z.array(z.string()).default([]),
  doesNot: z.array(z.string()).default([]),
  /** Relative to the project root; the node may read but never write these. */
  readOnly: z.array(z.string()).default([]),
});
export type SopWorkspace = z.infer<typeof SopWorkspaceSchema>;

export const SopOutputSchema = z.looseObject({
  /** Relative to the node's workspace directory. */
  path: z.string().min(1),
  description: z.string().optional(),
});

export const SopNodeSchema = z.looseObject({
  id: z.string().regex(NODE_ID),
  name: z.string().min(1),
  role: z.string().min(1),
  optional: z.boolean().default(false),
  /** Required for AI nodes; human (approval) nodes take no workspace. */
  workspace: SopWorkspaceSchema.optional(),
  steps: z.array(z.string()).default([]),
  instructions: z.string().default(""),
  /** `param:<id>`, `node:<id>` or a project-relative path. */
  inputs: z.array(z.string()).default([]),
  outputs: z.array(SopOutputSchema).default([]),
  doneCriteria: z.string().default(""),
  checklist: z.array(z.string()).default([]),
  dependsOn: z.array(z.string()).default([]),
  approval: z.enum(["auto", "human"]).default("auto"),
  rejectTo: z.array(z.string()).default([]),
  timeoutMin: z.number().int().positive().optional(),
});
export type SopNode = z.infer<typeof SopNodeSchema>;

export const SopFileSchema = z.looseObject({
  $schema: z.string().optional(),
  sop: z.literal(SOP_FORMAT_VERSION),
  id: z.string().regex(ID, "id 只能用小写字母、数字、. _ -，可带一级「作者/」前缀"),
  name: z.string().min(1),
  version: z.string().regex(SEMVER, "版本号要写成 1.0.0 这样的格式（YAML 里请加引号）"),
  category: SopCategorySchema,
  description: z.string().default(""),
  industry: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  author: z.looseObject({ name: z.string().min(1), url: z.string().optional() }).optional(),
  license: z.string().optional(),
  derivedFrom: z.string().nullable().default(null),
  params: z.array(SopParamSchema).default([]),
  roles: z.array(SopRoleSchema).min(1),
  nodes: z.array(SopNodeSchema).min(1),
  maxRejects: z.number().int().min(1).max(20).default(3),
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).optional(),
});
export type SopFile = z.infer<typeof SopFileSchema>;

export interface SopIssue {
  /** Where the problem is, e.g. `nodes[2].workspace.path`. */
  path: string;
  message: string;
}

/** Structure checks beyond the schema (PRD F-SOP-2). Empty result = the SOP can be started. */
export function validateSop(sop: SopFile): SopIssue[] {
  const issues: SopIssue[] = [];
  const add = (path: string, message: string) => issues.push({ path, message });

  const roles = new Map<string, SopRole>();
  sop.roles.forEach((r, i) => {
    if (roles.has(r.id)) add(`roles[${i}].id`, `岗位 id「${r.id}」重复`);
    roles.set(r.id, r);
  });
  const params = new Set(sop.params.map((p) => p.id));
  const nodes = new Map<string, SopNode>();
  sop.nodes.forEach((n, i) => {
    if (nodes.has(n.id)) add(`nodes[${i}].id`, `节点 id「${n.id}」重复`);
    nodes.set(n.id, n);
  });

  const segmentOk = (seg: string) => (sop.category === "software" ? ASCII_SEGMENT : ANY_SEGMENT).test(seg);
  const relPathProblem = (p: string): string | null => {
    if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) return "必须是相对路径";
    const segs = p.replace(/\/+$/, "").split("/");
    if (segs.some((s) => s === "" || s === "." || s === "..")) return "不能包含空段、. 或 ..";
    return null;
  };

  const workspaces: { node: SopNode; index: number; path: string }[] = [];
  sop.nodes.forEach((n, i) => {
    const at = `nodes[${i}]`;
    const role = roles.get(n.role);
    if (!role) add(`${at}.role`, `岗位「${n.role}」没有在 roles 里定义`);

    if (n.workspace) {
      if (role?.kind === "human") add(`${at}.workspace`, `「${n.name}」由人工岗位处理，不能占工作区`);
      const p = n.workspace.path.replace(/\/+$/, "");
      const bad = relPathProblem(p);
      if (bad) add(`${at}.workspace.path`, `目录「${n.workspace.path}」${bad}`);
      else if (p.split("/")[0] === ".team-workflow") add(`${at}.workspace.path`, "目录不能放在 .team-workflow 里");
      else if (!p.split("/").every(segmentOk))
        add(
          `${at}.workspace.path`,
          sop.category === "software"
            ? `软件开发类流程的目录必须是英文（小写字母、数字、- _ .）：「${n.workspace.path}」`
            : `目录「${n.workspace.path}」含有不能用于文件名的字符`,
        );
      else workspaces.push({ node: n, index: i, path: p });
      n.workspace.readOnly.forEach((r, j) => {
        const rb = relPathProblem(r);
        if (rb) add(`${at}.workspace.readOnly[${j}]`, `只读参考目录「${r}」${rb}`);
      });
      n.outputs.forEach((o, j) => {
        const ob = relPathProblem(o.path);
        if (ob) add(`${at}.outputs[${j}].path`, `产出「${o.path}」${ob}（相对本工作区目录）`);
      });
    } else if (role && role.kind !== "human") {
      add(`${at}.workspace`, `AI 节点「${n.name}」必须指定工作区目录`);
    }

    n.dependsOn.forEach((d, j) => {
      if (!nodes.has(d)) add(`${at}.dependsOn[${j}]`, `依赖的节点「${d}」不存在`);
      if (d === n.id) add(`${at}.dependsOn[${j}]`, "节点不能依赖自己");
    });
    n.inputs.forEach((ref, j) => {
      if (ref.startsWith("param:")) {
        if (!params.has(ref.slice(6))) add(`${at}.inputs[${j}]`, `参数「${ref.slice(6)}」没有在 params 里定义`);
      } else if (ref.startsWith("node:")) {
        if (!nodes.has(ref.slice(5))) add(`${at}.inputs[${j}]`, `输入引用的节点「${ref.slice(5)}」不存在`);
      } else {
        const ib = relPathProblem(ref);
        if (ib) add(`${at}.inputs[${j}]`, `输入「${ref}」${ib}`);
      }
    });
    for (const m of n.instructions.matchAll(/\{\{\s*params\.([a-zA-Z0-9_-]+)\s*\}\}/g)) {
      if (!params.has(m[1])) add(`${at}.instructions`, `说明里引用的参数「${m[1]}」没有在 params 里定义`);
    }
  });

  // Workspace directories: unique and never nested (sessions in a parent would cover the child).
  for (let a = 0; a < workspaces.length; a++) {
    for (let b = a + 1; b < workspaces.length; b++) {
      const x = workspaces[a];
      const y = workspaces[b];
      if (x.path === y.path) add(`nodes[${y.index}].workspace.path`, `目录「${y.path}」和「${x.node.name}」重复（一个节点 = 一个工作区 = 一个目录）`);
      else if (y.path.startsWith(`${x.path}/`) || x.path.startsWith(`${y.path}/`))
        add(`nodes[${y.index}].workspace.path`, `目录「${y.path}」和「${x.path}」互相嵌套`);
    }
  }

  // Graph: acyclic, at least one start node, rejectTo / node inputs point upstream (or at itself).
  const cycle = findCycle(sop.nodes);
  if (cycle) add("nodes", `依赖关系有环：${cycle.join(" → ")}`);
  if (!sop.nodes.some((n) => n.dependsOn.length === 0)) add("nodes", "至少要有一个没有依赖的起始节点");
  if (!cycle) {
    const up = upstreamMap(sop.nodes);
    sop.nodes.forEach((n, i) => {
      n.rejectTo.forEach((r, j) => {
        if (!nodes.has(r)) add(`nodes[${i}].rejectTo[${j}]`, `打回目标「${r}」不存在`);
        else if (r !== n.id && !up.get(n.id)?.has(r)) add(`nodes[${i}].rejectTo[${j}]`, `打回目标「${r}」必须是「${n.name}」的上游节点`);
        else if (!nodes.get(r)!.workspace) add(`nodes[${i}].rejectTo[${j}]`, `打回目标「${nodes.get(r)!.name}」是人工节点，不能被打回（只能打回到 AI 节点）`);
      });
      n.inputs.forEach((ref, j) => {
        const target = ref.startsWith("node:") ? ref.slice(5) : null;
        if (target && nodes.has(target) && !up.get(n.id)?.has(target))
          add(`nodes[${i}].inputs[${j}]`, `输入引用的节点「${target}」必须是上游节点`);
      });
    });
  }
  return issues;
}

function findCycle(nodes: SopNode[]): string[] | null {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d) || d === id) continue;
      const found = visit(d);
      if (found) return found;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const n of nodes) {
    const found = visit(n.id);
    if (found) return found.reverse();
  }
  return null;
}

/** node id → every node it (transitively) depends on. Assumes no cycle. */
export function upstreamMap(nodes: SopNode[]): Map<string, Set<string>> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const memo = new Map<string, Set<string>>();
  const of = (id: string): Set<string> => {
    const hit = memo.get(id);
    if (hit) return hit;
    const out = new Set<string>();
    memo.set(id, out);
    for (const d of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(d)) continue;
      out.add(d);
      for (const x of of(d)) out.add(x);
    }
    return out;
  };
  for (const n of nodes) of(n.id);
  return memo;
}

/**
 * Applies the user's choice of optional nodes (new-project wizard, PRD 4.9 `optional`). Unselected optional
 * nodes disappear together with every dependsOn / rejectTo / `node:` input pointing at them.
 */
export function selectOptionalNodes(sop: SopFile, selected: Iterable<string>): SopFile {
  const keep = new Set(selected);
  const dropped = new Set(sop.nodes.filter((n) => n.optional && !keep.has(n.id)).map((n) => n.id));
  if (dropped.size === 0) return sop;
  const nodes = sop.nodes
    .filter((n) => !dropped.has(n.id))
    .map((n) => ({
      ...n,
      dependsOn: n.dependsOn.filter((d) => !dropped.has(d)),
      rejectTo: n.rejectTo.filter((d) => !dropped.has(d)),
      inputs: n.inputs.filter((ref) => !(ref.startsWith("node:") && dropped.has(ref.slice(5)))),
    }));
  return { ...sop, nodes };
}

/** JSON Schema published with the plugin (`sop-v1.schema.json`); generated from the zod model above. */
export function sopJsonSchema(): unknown {
  return z.toJSONSchema(SopFileSchema, { io: "input" });
}

/**
 * A project's binding to its one SOP (PRD 4.11, F-WS-13), stored in project.json. The full SOP copy lives in
 * `.team-workflow/sops/<file>`; `selected` lists the optional nodes the project uses.
 */
export const SopBindingSchema = z.object({
  file: z.string().min(1),
  id: z.string().min(1),
  version: z.string().min(1),
  selected: z.array(z.string()).default([]),
  /** Library version the copy started from; a different hash means the copy was edited locally (X9). */
  basedOn: z.object({ id: z.string(), version: z.string(), hash: z.string() }).optional(),
  /** node id → its directory (relative to the project root) and Paseo workspace. */
  workspaces: z.record(z.string(), z.object({ dir: z.string(), workspaceId: z.string().nullable().default(null) })).default({}),
  /** The Paseo project every workspace of this project belongs to. */
  paseoProjectId: z.string().optional(),
});
export type SopBinding = z.infer<typeof SopBindingSchema>;
