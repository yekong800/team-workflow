import { z } from "zod";

/**
 * M3.5 · skills (PRD 4.2a). A skill is a directory with a SKILL.md whose YAML front matter names and
 * describes it. Sources (PRD 9-6, decided 2026-12-03): user-level ~/.claude/skills, ~/.codex/skills and
 * ~/.agents/skills are listed read-only, because this OS account is shared by several people's agents;
 * the project's .claude/skills and each module's .claude/skills are editable. Members' live sessions add
 * what they actually loaded (agent.commands()).
 */

export const SKILL_SOURCES = ["user-claude", "user-codex", "user-agents", "project", "module", "session"] as const;
export const SkillSourceSchema = z.enum(SKILL_SOURCES);
export type SkillSource = z.infer<typeof SkillSourceSchema>;

export const SKILL_SOURCE_LABEL: Record<SkillSource, string> = {
  "user-claude": "本机 · Claude",
  "user-codex": "本机 · Codex",
  "user-agents": "本机 · 通用",
  project: "项目",
  module: "模块",
  session: "会话加载",
};

export const SkillSchema = z.object({
  /** Stable id: "<source>[:<module>]:<name>" for files, "session:<name>" for session-only entries. */
  id: z.string(),
  name: z.string(),
  description: z.string().default(""),
  source: SkillSourceSchema,
  /** Module key for module skills. */
  module: z.string().optional(),
  /** Absolute skill directory; absent for session-only entries. */
  dir: z.string().optional(),
  version: z.string().optional(),
  argumentHint: z.string().optional(),
  allowedTools: z.array(z.string()).default([]),
  /** Executables the skill says it needs (front matter `requires` / `dependencies` / `metadata.requires`). */
  requires: z.array(z.string()).default([]),
  /** Required executables not found on PATH. */
  missing: z.array(z.string()).default([]),
  /** Project and module skills can be edited, disabled and deleted here. */
  editable: z.boolean(),
  enabled: z.boolean().default(true),
  /** Role keys that list this skill. */
  assignedTo: z.array(z.string()).default([]),
  /** Role keys whose member session reported loading a skill or command with this name. */
  loadedBy: z.array(z.string()).default([]),
});
export type Skill = z.infer<typeof SkillSchema>;

export const SkillDirSchema = z.object({
  source: SkillSourceSchema,
  module: z.string().optional(),
  label: z.string(),
  dir: z.string(),
  exists: z.boolean(),
  editable: z.boolean(),
});
export type SkillDir = z.infer<typeof SkillDirSchema>;

// ---------------------------------------------------------------------------
// SKILL.md front matter (a small YAML subset: scalars, quoted strings, inline and block lists, one nested map)
// ---------------------------------------------------------------------------

export interface FrontMatter {
  [key: string]: string | string[] | FrontMatter;
}

function unquote(value: string): string {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1).replace(/\\"/g, '"');
  return v;
}

function scalarOrList(value: string): string | string[] {
  const v = value.trim();
  if (v.startsWith("[") && v.endsWith("]")) return v.slice(1, -1).split(",").map(unquote).filter(Boolean);
  return unquote(v);
}

/** Splits SKILL.md into front matter and body. Text without front matter has an empty map. */
export function parseSkillFile(text: string): { meta: FrontMatter; body: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: text };
  const meta: FrontMatter = {};
  let parent: FrontMatter | null = null;
  let listKey: { target: FrontMatter; key: string } | null = null;
  for (const raw of match[1]!.split(/\r?\n/)) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const line = raw.trim();
    if (line.startsWith("- ") && listKey) {
      const current = listKey.target[listKey.key];
      listKey.target[listKey.key] = [...(Array.isArray(current) ? current : []), unquote(line.slice(2))];
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!kv) continue;
    const [, key, value] = kv as unknown as [string, string, string];
    const target = indent > 0 && parent ? parent : meta;
    if (indent === 0) parent = null;
    if (value === "" || value === "|" || value === ">") {
      if (indent === 0) {
        const nested: FrontMatter = {};
        target[key] = nested;
        parent = nested;
      }
      listKey = { target, key };
      continue;
    }
    target[key] = scalarOrList(value);
    listKey = null;
  }
  // A key that only collected list items was created as a map; keep whichever it turned into.
  return { meta, body: match[2] ?? "" };
}

function str(v: FrontMatter[string] | undefined): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

function list(v: FrontMatter[string] | undefined): string[] {
  if (Array.isArray(v)) return v.filter(Boolean);
  if (typeof v === "string" && v) return v.split(/[,\s]+/).filter(Boolean);
  return [];
}

/** The fields the skills view shows, from front matter. `fallbackName` is the directory name. */
export function skillInfo(text: string, fallbackName: string): { name: string; description: string; version?: string; argumentHint?: string; allowedTools: string[]; requires: string[] } {
  const { meta } = parseSkillFile(text);
  const nested = typeof meta.metadata === "object" && !Array.isArray(meta.metadata) ? (meta.metadata as FrontMatter) : {};
  return {
    name: str(meta.name) ?? fallbackName,
    description: str(meta.description) ?? "",
    version: str(meta.version) ?? str(nested.version),
    argumentHint: str(meta["argument-hint"]),
    allowedTools: list(meta["allowed-tools"] ?? meta.allowed_tools ?? meta.tools),
    requires: [...new Set([...list(meta.requires), ...list(meta.dependencies), ...list(nested.requires)])],
  };
}

/** Skill directory names: lowercase letters, digits and dashes, like Claude Code expects. */
export function skillDirName(name: string): string {
  return name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

export function skillTemplate(input: { name: string; description: string }): string {
  return [
    "---",
    `name: ${skillDirName(input.name)}`,
    `description: ${JSON.stringify(input.description.trim() || "说明这个技能做什么、什么时候用。")}`,
    "---",
    "",
    `# ${input.name.trim()}`,
    "",
    "## 什么时候用",
    "",
    "- ",
    "",
    "## 步骤",
    "",
    "1. ",
    "",
    "## 产出与汇报",
    "",
    "- 产物放在需求目录下；完成后用 workflow_report 汇报。",
    "",
  ].join("\n");
}

/** A line for a member's system prompt naming the skills its role should prefer (F-SKILL-5). */
export function skillsPromptLine(skills: readonly string[]): string {
  return skills.length ? `\n\n建议使用的技能：${skills.map((s) => `/${s}`).join("、")}。任务适合时优先调用它们。` : "";
}

/**
 * Merges file skills with what members' sessions reported. A session entry with the same name as a
 * file skill marks that skill as loaded; others become session-only entries.
 */
export function mergeSessionSkills(files: Skill[], sessions: { role: string; commands: { name: string; description?: string; kind?: string }[] }[]): Skill[] {
  const byName = new Map<string, Skill>();
  const out = files.map((s) => ({ ...s, loadedBy: [...s.loadedBy] }));
  for (const s of out) if (!byName.has(s.name)) byName.set(s.name, s);
  for (const { role, commands } of sessions) {
    for (const c of commands) {
      if (c.kind && c.kind !== "skill") continue;
      const name = c.name.replace(/^\//, "");
      const found = byName.get(name);
      if (found) {
        if (!found.loadedBy.includes(role)) found.loadedBy.push(role);
        continue;
      }
      const entry: Skill = { id: `session:${name}`, name, description: c.description ?? "", source: "session", allowedTools: [], requires: [], missing: [], editable: false, enabled: true, assignedTo: [], loadedBy: [role] };
      byName.set(name, entry);
      out.push(entry);
    }
  }
  return out;
}

export interface SkillStats {
  total: number;
  enabled: number;
  unused: number;
  missingDeps: number;
}

export function skillStats(skills: readonly Skill[]): SkillStats {
  return {
    total: skills.length,
    enabled: skills.filter((s) => s.enabled).length,
    unused: skills.filter((s) => !s.assignedTo.length && !s.loadedBy.length).length,
    missingDeps: skills.filter((s) => s.missing.length).length,
  };
}
