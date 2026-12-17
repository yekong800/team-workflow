import { z } from "zod";
import { RoleDefSchema, StageDefSchema, SeveritySchema, type ProjectConfig, type RoleDef, type StageDef } from "./model";

/**
 * M3 · orchestration canvas (PRD 4.2). The canvas edits a draft of the project's team: roles are
 * nodes, `reportsTo` is the "汇报给" edge, a stage's `role` is the node that usually does it, and
 * `layout` holds node positions. Deploying writes the draft back into project.json. Pure logic only.
 */

export const MAX_DEPTH = 5;

export interface NodePos {
  x: number;
  y: number;
}

export const OrchDraftSchema = z.object({
  roles: z.record(z.string(), RoleDefSchema),
  stages: z.array(StageDefSchema),
  maxLoops: z.number().int().min(1).max(20),
  severities: z.array(SeveritySchema),
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })),
});
export type OrchDraft = z.infer<typeof OrchDraftSchema>;

/** Deep copy without structuredClone, which older mobile JS engines lack. Drafts are plain JSON. */
function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function draftFromProject(project: ProjectConfig): OrchDraft {
  const draft: OrchDraft = {
    roles: clone(project.roles),
    stages: clone(project.pipeline.stages),
    maxLoops: project.pipeline.maxLoops,
    severities: [...project.pipeline.gate.severities],
    layout: clone(project.layout ?? {}),
  };
  // Older projects have no positions yet.
  return Object.keys(draft.roles).every((k) => draft.layout[k]) ? draft : { ...draft, layout: { ...autoLayout(draft), ...draft.layout } };
}

/**
 * The project config a draft deploys to. Bindings are the team view's business: each role keeps the
 * member currently bound to the same role key, whatever the (possibly stale) draft says.
 */
export function applyDraft(project: ProjectConfig, draft: OrchDraft, now: string): ProjectConfig {
  const layout = Object.fromEntries(Object.entries(draft.layout).filter(([k]) => draft.roles[k]));
  const roles = Object.fromEntries(
    Object.entries(draft.roles).map(([k, { agentId: _stale, ...role }]) => {
      const agentId = project.roles[k]?.agentId;
      return [k, agentId ? { ...role, agentId } : role];
    }),
  );
  return {
    ...project,
    roles,
    pipeline: { ...project.pipeline, stages: draft.stages, maxLoops: draft.maxLoops, gate: { severities: draft.severities } },
    layout,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Structure
// ---------------------------------------------------------------------------

export function parentOf(draft: Pick<OrchDraft, "roles">, key: string): string | null {
  const up = draft.roles[key]?.reportsTo;
  return up && draft.roles[up] ? up : null;
}

export function childrenOf(draft: Pick<OrchDraft, "roles">, key: string): string[] {
  return Object.keys(draft.roles).filter((k) => parentOf(draft, k) === key);
}

export function rootsOf(draft: Pick<OrchDraft, "roles">): string[] {
  return Object.keys(draft.roles).filter((k) => parentOf(draft, k) === null);
}

/** Depth of a node (roots are 1, matching "深度 n/5" in the prototype); -1 when the chain loops. */
export function depthOf(draft: Pick<OrchDraft, "roles">, key: string): number {
  let depth = 1;
  let current = parentOf(draft, key);
  const seen = new Set([key]);
  while (current) {
    if (seen.has(current)) return -1;
    seen.add(current);
    depth += 1;
    current = parentOf(draft, current);
  }
  return depth;
}

/** Would making `key` report to `parent` create a loop? */
export function wouldLoop(draft: Pick<OrchDraft, "roles">, key: string, parent: string): boolean {
  let current: string | null = parent;
  const seen = new Set<string>();
  while (current) {
    if (current === key) return true;
    if (seen.has(current)) return true;
    seen.add(current);
    current = parentOf(draft, current);
  }
  return false;
}

export interface DraftStats {
  nodes: number;
  edges: number;
  maxDepth: number;
  hasCycle: boolean;
  /** "lead": one root with reports under it; "managed": everyone reports to the user. */
  mode: "lead" | "managed";
}

export function draftStats(draft: Pick<OrchDraft, "roles">): DraftStats {
  const keys = Object.keys(draft.roles);
  const depths = keys.map((k) => depthOf(draft, k));
  const edges = keys.filter((k) => parentOf(draft, k)).length;
  return { nodes: keys.length, edges, maxDepth: Math.max(0, ...depths), hasCycle: depths.includes(-1), mode: edges > 0 ? "lead" : "managed" };
}

// ---------------------------------------------------------------------------
// Validation (F-ORCH-6)
// ---------------------------------------------------------------------------

export interface DraftIssue {
  level: "error" | "warning";
  code: string;
  message: string;
  role?: string;
  stageId?: string;
}

/**
 * Errors block deploying; warnings do not. `hasMember` says whether a role has a live team member;
 * a new node cannot have one until it is deployed, so a missing member is only a warning.
 */
export function validateDraft(draft: OrchDraft, ctx: { modules: ProjectConfig["modules"]; hasMember?: (roleKey: string) => boolean }): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const keys = Object.keys(draft.roles);
  const name = (k: string) => draft.roles[k]?.name ?? k;
  if (!keys.length) issues.push({ level: "error", code: "empty", message: "画布上还没有节点" });

  for (const k of keys) {
    const role = draft.roles[k]!;
    if (role.reportsTo && !draft.roles[role.reportsTo]) issues.push({ level: "error", code: "missing_parent", role: k, message: `「${name(k)}」汇报给的节点 ${role.reportsTo} 不存在` });
    if (!ctx.modules[role.module]) issues.push({ level: "error", code: "missing_module", role: k, message: `「${name(k)}」的工作目录模块 ${role.module} 不在项目里` });
    if (!role.name.trim()) issues.push({ level: "error", code: "no_name", role: k, message: `节点 ${k} 没有名称` });
  }
  const names = new Map<string, string[]>();
  for (const k of keys) names.set(name(k).trim(), [...(names.get(name(k).trim()) ?? []), k]);
  for (const [n, ks] of names) if (n && ks.length > 1) issues.push({ level: "warning", code: "duplicate_name", message: `${ks.length} 个节点都叫「${n}」，汇报和派发提示里会分不清` });

  const looping = keys.filter((k) => depthOf(draft, k) === -1);
  if (looping.length) issues.push({ level: "error", code: "cycle", message: `汇报关系有环：${looping.map(name).join(" → ")}` });
  for (const k of keys) {
    const d = depthOf(draft, k);
    if (d > MAX_DEPTH) issues.push({ level: "error", code: "too_deep", role: k, message: `「${name(k)}」在第 ${d} 层，超过上限 ${MAX_DEPTH} 层` });
  }
  const roots = rootsOf(draft);
  const stats = draftStats(draft);
  if (stats.mode === "lead" && roots.length > 1 && !looping.length) {
    issues.push({ level: "error", code: "many_roots", message: `有 ${roots.length} 个节点直接汇报给用户（${roots.map(name).join("、")}）。需要恰好一个根（项目负责人），或者所有节点都直接汇报给用户（托管模式）` });
  }

  const stageIds = new Set<string>();
  for (const st of draft.stages) {
    if (stageIds.has(st.id)) issues.push({ level: "error", code: "duplicate_stage", stageId: st.id, message: `阶段 id ${st.id} 重复` });
    stageIds.add(st.id);
    if (!st.enabled) continue;
    if (!draft.roles[st.role]) issues.push({ level: "error", code: "stage_unowned", stageId: st.id, message: `阶段「${st.name}」没有负责节点` });
    for (const dep of st.dependsOn) if (!draft.stages.some((x) => x.id === dep)) issues.push({ level: "error", code: "missing_dependency", stageId: st.id, message: `阶段「${st.name}」依赖的 ${dep} 不存在` });
  }
  if (!draft.stages.some((st) => st.enabled)) issues.push({ level: "warning", code: "no_stages", message: "没有启用的阶段，项目负责人没有剧本可参考" });
  if (stats.mode === "managed" && !draft.stages.some((st) => st.enabled && st.kind === "test")) issues.push({ level: "warning", code: "no_test", message: "托管模式下没有测试阶段，bug 循环不会发生" });

  for (const k of keys) {
    const owns = draft.stages.some((st) => st.enabled && st.role === k);
    if (!owns && parentOf(draft, k) && !childrenOf(draft, k).length) issues.push({ level: "warning", code: "idle_node", role: k, message: `「${name(k)}」没有负责的阶段，上游派发时不会被剧本推荐` });
    if (ctx.hasMember && !ctx.hasMember(k)) issues.push({ level: "warning", code: "no_member", role: k, message: `「${name(k)}」还没有成员，部署后在团队视图为它新建成员` });
  }
  return issues;
}

export function hasErrors(issues: readonly DraftIssue[]): boolean {
  return issues.some((i) => i.level === "error");
}

// ---------------------------------------------------------------------------
// Edits
// ---------------------------------------------------------------------------

/** A role key for a new node: ascii slug of the name, else `role_<n>`; never collides. */
export function roleKeyFor(name: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const base = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 24) || "role";
  if (!used.has(base) && base !== "role") return base;
  for (let i = 1; i < 1000; i += 1) if (!used.has(`${base}_${i}`)) return `${base}_${i}`;
  throw new Error("无法生成节点 key");
}

export function addNode(
  draft: OrchDraft,
  input: { name: string; module: string; platform?: string; provider: string; soul?: string; reportsTo?: string | null; at?: NodePos; key?: string },
): { draft: OrchDraft; key: string } {
  const key = input.key && !draft.roles[input.key] ? input.key : roleKeyFor(input.name, Object.keys(draft.roles));
  const role: RoleDef = {
    name: input.name.trim() || key,
    module: input.module,
    platform: input.platform?.trim() || key,
    provider: input.provider,
    soul: input.soul ?? "",
    skills: [],
    ...(input.reportsTo && draft.roles[input.reportsTo] ? { reportsTo: input.reportsTo } : {}),
  };
  const at = input.at ?? freeSpot(draft);
  return { draft: { ...draft, roles: { ...draft.roles, [key]: role }, layout: { ...draft.layout, [key]: at } }, key };
}

/** Removes a node. Its reports move up to its own upstream; the stages it owned are disabled. */
export function removeNode(draft: OrchDraft, key: string): OrchDraft {
  if (!draft.roles[key]) return draft;
  const parent = parentOf(draft, key);
  const roles: OrchDraft["roles"] = {};
  for (const [k, role] of Object.entries(draft.roles)) {
    if (k === key) continue;
    if (role.reportsTo === key) {
      const { reportsTo: _drop, ...rest } = role;
      roles[k] = parent ? { ...rest, reportsTo: parent } : rest;
    } else roles[k] = role;
  }
  const { [key]: _gone, ...layout } = draft.layout;
  const stages = draft.stages.map((st) => (st.role === key ? { ...st, enabled: false } : st));
  return { ...draft, roles, layout, stages };
}

/** Sets who `key` reports to (null = the user). Refuses loops and depth over the limit. */
export function setReportsTo(draft: OrchDraft, key: string, parent: string | null): { draft: OrchDraft } | { error: string } {
  const role = draft.roles[key];
  if (!role) return { error: `节点 ${key} 不存在` };
  if (parent === key) return { error: "节点不能汇报给自己" };
  if (parent && !draft.roles[parent]) return { error: `节点 ${parent} 不存在` };
  if (parent && wouldLoop(draft, key, parent)) return { error: `「${draft.roles[parent]!.name}」在「${role.name}」的下游，这样连会成环` };
  const { reportsTo: _old, ...rest } = role;
  const next: OrchDraft = { ...draft, roles: { ...draft.roles, [key]: parent ? { ...rest, reportsTo: parent } : rest } };
  const deepest = Math.max(...subtree(next, key).map((k) => depthOf(next, k)));
  if (deepest > MAX_DEPTH) return { error: `这样连会有节点在第 ${deepest} 层，超过上限 ${MAX_DEPTH} 层` };
  return { draft: next };
}

function subtree(draft: Pick<OrchDraft, "roles">, key: string): string[] {
  const out = [key];
  for (let i = 0; i < out.length; i += 1) out.push(...childrenOf(draft, out[i]!));
  return out;
}

export function updateRole(draft: OrchDraft, key: string, patch: Partial<Omit<RoleDef, "reportsTo">>): OrchDraft {
  const role = draft.roles[key];
  if (!role) return draft;
  return { ...draft, roles: { ...draft.roles, [key]: { ...role, ...patch } } };
}

/** Gives a stage to a node (and enables it). */
export function assignStage(draft: OrchDraft, stageId: string, roleKey: string): OrchDraft {
  return { ...draft, stages: draft.stages.map((st) => (st.id === stageId ? { ...st, role: roleKey, enabled: true } : st)) };
}

export function updateStage(draft: OrchDraft, stageId: string, patch: Partial<Pick<StageDef, "name" | "approval" | "enabled" | "kind" | "timeoutMin" | "dependsOn">>): OrchDraft {
  return { ...draft, stages: draft.stages.map((st) => (st.id === stageId ? { ...st, ...patch } : st)) };
}

export function addStage(draft: OrchDraft, input: { name: string; role: string; kind?: StageDef["kind"]; dependsOn?: string[] }): { draft: OrchDraft; id: string } {
  const id = roleKeyFor(input.name, draft.stages.map((s) => s.id)).replace(/^role/, "stage");
  const stage: StageDef = { id, name: input.name.trim() || id, role: input.role, kind: input.kind ?? "task", dependsOn: input.dependsOn ?? [], approval: "auto", enabled: true, expectedArtifacts: [] };
  return { draft: { ...draft, stages: [...draft.stages, stage] }, id };
}

export function removeStage(draft: OrchDraft, stageId: string): OrchDraft {
  return { ...draft, stages: draft.stages.filter((s) => s.id !== stageId).map((s) => ({ ...s, dependsOn: s.dependsOn.filter((d) => d !== stageId) })) };
}

export function moveNode(draft: OrchDraft, key: string, at: NodePos): OrchDraft {
  return { ...draft, layout: { ...draft.layout, [key]: { x: Math.round(at.x), y: Math.round(at.y) } } };
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export const NODE_W = 196;
export const NODE_H = 84;
const GAP_X = 28;
const GAP_Y = 64;

/** Tree layout: roots on top, each subtree centred over its leaves. Loops fall back to a grid row. */
export function autoLayout(draft: Pick<OrchDraft, "roles">): Record<string, NodePos> {
  const out: Record<string, NodePos> = {};
  let column = 0;
  const place = (key: string, depth: number, seen: Set<string>): number => {
    seen.add(key);
    const kids = childrenOf(draft, key).filter((k) => !seen.has(k));
    let x: number;
    if (!kids.length) {
      x = column * (NODE_W + GAP_X);
      column += 1;
    } else {
      const xs = kids.map((k) => place(k, depth + 1, seen));
      x = (Math.min(...xs) + Math.max(...xs)) / 2;
    }
    out[key] = { x: Math.round(x) + 16, y: depth * (NODE_H + GAP_Y) + 16 };
    return x;
  };
  const seen = new Set<string>();
  for (const root of rootsOf(draft)) place(root, 0, seen);
  // Nodes caught in a loop have no root; park them in a row below.
  const maxY = Math.max(16, ...Object.values(out).map((p) => p.y));
  let i = 0;
  for (const key of Object.keys(draft.roles)) {
    if (out[key]) continue;
    out[key] = { x: 16 + i * (NODE_W + GAP_X), y: maxY + NODE_H + GAP_Y };
    i += 1;
  }
  return out;
}

/** A position for a new node that does not overlap existing ones. */
export function freeSpot(draft: Pick<OrchDraft, "layout">): NodePos {
  const taken = Object.values(draft.layout);
  for (let row = 0; row < 50; row += 1) {
    for (let col = 0; col < 6; col += 1) {
      const at = { x: 16 + col * (NODE_W + GAP_X), y: 16 + row * (NODE_H + GAP_Y) };
      if (!taken.some((p) => Math.abs(p.x - at.x) < NODE_W && Math.abs(p.y - at.y) < NODE_H)) return at;
    }
  }
  return { x: 16, y: 16 };
}

/** Bounding size of the laid-out canvas, with a margin. */
export function canvasSize(layout: Record<string, NodePos>): { width: number; height: number } {
  const ps = Object.values(layout);
  return {
    width: Math.max(640, ...ps.map((p) => p.x + NODE_W + 40)),
    height: Math.max(360, ...ps.map((p) => p.y + NODE_H + 40)),
  };
}

/** A straight connector from a node's top centre to its upstream's bottom centre, for drawing with a rotated bar. */
export function edgeGeometry(from: NodePos, to: NodePos): { x: number; y: number; length: number; angleDeg: number } {
  const x1 = from.x + NODE_W / 2;
  const y1 = from.y;
  const x2 = to.x + NODE_W / 2;
  const y2 = to.y + NODE_H;
  const dx = x2 - x1;
  const dy = y2 - y1;
  return { x: x1, y: y1, length: Math.hypot(dx, dy), angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI };
}

/** What changes when a draft is deployed over the current config, for the confirmation dialog. */
export function diffDraft(project: ProjectConfig, draft: OrchDraft): { added: string[]; removed: string[]; rewired: string[]; unbound: string[]; stagesChanged: number } {
  const before = project.roles;
  const after = draft.roles;
  const added = Object.keys(after).filter((k) => !before[k]);
  const removed = Object.keys(before).filter((k) => !after[k]);
  const rewired = Object.keys(after).filter((k) => before[k] && (before[k]!.reportsTo ?? null) !== (after[k]!.reportsTo ?? null));
  const unbound = removed.filter((k) => before[k]!.agentId);
  const key = (s: StageDef) => JSON.stringify([s.id, s.role, s.enabled, s.approval, s.kind, s.name, s.dependsOn]);
  const prev = new Set(project.pipeline.stages.map(key));
  const stagesChanged = draft.stages.filter((s) => !prev.has(key(s))).length + Math.max(0, project.pipeline.stages.length - draft.stages.length);
  return { added, removed, rewired, unbound, stagesChanged };
}
