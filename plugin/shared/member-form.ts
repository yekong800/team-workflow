import { groupModelsByChannel, type ModelChannel, type ModelInfo } from "./agent-classify";
import { isInsideDir } from "./agent-scope";
import type { ProjectConfig } from "./model";

/**
 * PRD 0.8 F-TM-3 / F-TM-7 · design spec §6.1. Pure logic behind the new-member and copy-member form:
 * which engines and models to offer, how a template fills the form, and what makes a draft valid.
 */

/** One selectable model as reported by the provider snapshot. */
export interface SnapshotModel {
  provider: string;
  id: string;
  isDefault?: boolean;
  /** "builtin" for Paseo's own providers; other plugins' providers report "custom". */
  source?: string;
}

export interface Engine {
  provider: string;
  defaultModel: string;
  modelIds: string[];
  groups: { channel: ModelChannel; models: ModelInfo[] }[];
}

const ENGINE_ORDER = ["claude", "codex"];

/**
 * Engines offered when creating a member. Only Paseo's built-in providers: a provider contributed by
 * another plugin (e.g. Team Work's) may disappear with that plugin and uses its own id format.
 */
export function engineOptions(models: readonly SnapshotModel[]): Engine[] {
  const byProvider = new Map<string, SnapshotModel[]>();
  for (const m of models) {
    if (m.source && m.source !== "builtin") continue;
    byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
  }
  const rank = (p: string) => (ENGINE_ORDER.includes(p) ? ENGINE_ORDER.indexOf(p) : ENGINE_ORDER.length);
  return [...byProvider.entries()]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([provider, list]) => {
      const modelIds = list.map((m) => m.id);
      return { provider, defaultModel: list.find((m) => m.isDefault)?.id ?? modelIds[0]!, modelIds, groups: groupModelsByChannel(modelIds) };
    })
    .filter((e) => e.modelIds.length > 0);
}

export interface MemberDraft {
  title: string;
  provider: string;
  model: string;
  cwd: string;
  soul: string;
  /** Role the new member takes; null = no role yet. */
  roleKey: string | null;
}

/** "claude/claude-opus-5-5" → { provider, model }. Model ids may contain ":" but not "/". */
export function splitProviderModel(value: string): { provider: string; model: string } {
  const i = value.indexOf("/");
  return i < 0 ? { provider: value, model: "" } : { provider: value.slice(0, i), model: value.slice(i + 1) };
}

/** Keeps a requested engine/model when offered; otherwise falls back to that engine's default, then the first engine. */
export function resolveModel(engines: readonly Engine[], provider: string, model: string): { provider: string; model: string } {
  const engine = engines.find((e) => e.provider === provider) ?? engines[0];
  if (!engine) return { provider, model };
  return { provider: engine.provider, model: engine.modelIds.includes(model) ? model : engine.defaultModel };
}

function moduleDir(project: Pick<ProjectConfig, "rootPath" | "modules">, moduleKey: string | undefined): string {
  const dir = moduleKey ? project.modules[moduleKey]?.dir : undefined;
  return dir ? `${project.rootPath.replace(/\/+$/, "")}/${dir}` : project.rootPath;
}

export function draftFromRole(project: Pick<ProjectConfig, "name" | "rootPath" | "modules" | "roles">, roleKey: string, engines: readonly Engine[]): MemberDraft {
  const role = project.roles[roleKey];
  if (!role) return blankDraft(project, engines);
  const wanted = splitProviderModel(role.provider);
  return { title: `${project.name} · ${role.name}`, ...resolveModel(engines, wanted.provider, wanted.model), cwd: moduleDir(project, role.module), soul: role.soul, roleKey };
}

export function blankDraft(project: Pick<ProjectConfig, "rootPath">, engines: readonly Engine[]): MemberDraft {
  const first = engines[0];
  return { title: "", provider: first?.provider ?? "", model: first?.defaultModel ?? "", cwd: project.rootPath, soul: "", roleKey: null };
}

/** Copy a member: same engine, model, directory and SOUL; no role, so it does not replace the original. */
export function draftFromMember(
  project: Pick<ProjectConfig, "rootPath" | "roles">,
  member: { name: string; provider: string; model: string | null; roleKey: string | null; cwd: string | null },
  engines: readonly Engine[],
): MemberDraft {
  const soul = member.roleKey ? project.roles[member.roleKey]?.soul ?? "" : "";
  const cwd = member.cwd && isInsideDir(member.cwd, project.rootPath) ? member.cwd : project.rootPath;
  return { title: `${member.name} 副本`, ...resolveModel(engines, member.provider, member.model ?? ""), cwd, soul, roleKey: null };
}

/** Problems that block creation, in display order. Empty when the draft can be submitted. */
export function validateDraft(draft: MemberDraft, project: Pick<ProjectConfig, "rootPath" | "roles">, engines: readonly Engine[]): string[] {
  const problems: string[] = [];
  if (!draft.title.trim()) problems.push("请填写名称");
  const engine = engines.find((e) => e.provider === draft.provider);
  if (!engine) problems.push("请选择引擎");
  else if (!engine.modelIds.includes(draft.model)) problems.push("请选择模型");
  if (!draft.cwd.trim()) problems.push("请填写工作目录");
  else if (!isInsideDir(draft.cwd.trim(), project.rootPath)) problems.push("工作目录必须在项目目录内");
  if (draft.roleKey && !project.roles[draft.roleKey]) problems.push("所选角色不存在");
  return problems;
}

/** The "provider/model" string Paseo's agent creation expects. */
export function providerValue(draft: Pick<MemberDraft, "provider" | "model">): string {
  return `${draft.provider}/${draft.model}`;
}

/**
 * True when a member's saved settings ("provider/model" in its role) no longer match what its
 * session runs, i.e. a model change is waiting for a session rebuild.
 */
export function modelChangePending(settings: string, session: { provider: string; model: string | null } | null): boolean {
  if (!session) return false;
  const want = splitProviderModel(settings);
  return want.provider !== session.provider || (want.model !== "" && want.model !== (session.model ?? ""));
}

