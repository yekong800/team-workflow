/**
 * PRD 0.8 §4.1b · design spec §4. Pure helpers that turn raw Paseo agent data into what the team
 * view shows: a readable model label grouped by channel, and a member status that includes
 * "session invalid" when the member's session is gone.
 */

export type ModelChannel = "原生" | "公司" | "公司·团队池" | "公司·路由";

export interface ModelInfo {
  /** The id Paseo reports, unchanged. */
  raw: string;
  /** Human family name, e.g. "GPT-6.1 Sol", "Claude Opus 5.5". */
  family: string;
  channel: ModelChannel;
  /** What the UI prints: the family for native models, "channel · family" otherwise. */
  label: string;
  /** Pool name for "co:route:<pool>:" ids, e.g. "deepseek", "goldai", "team-pool". */
  route?: string;
}

const CHANNEL_ORDER: readonly ModelChannel[] = ["原生", "公司", "公司·团队池", "公司·路由"];

function capitalize(word: string): string {
  return word ? word[0]!.toUpperCase() + word.slice(1) : word;
}

/** "claude-opus-5-5" → "Claude Opus 5.5"; "gpt-6.1-sol" → "GPT-6.1 Sol"; unknown ids pass through. */
export function modelFamily(id: string): string {
  let rest = id.trim();
  let suffix = "";
  const context = rest.match(/\[(\w+)\]$/);
  if (context) {
    // e.g. claude-opus-5[1m]: a long-context variant.
    suffix = ` (${context[1]!.toUpperCase()})`;
    rest = rest.slice(0, context.index);
  }
  const claude = rest.match(/^claude-(opus|fable|sonnet|haiku|mythos)-(\d+)(?:-(\d+))?$/);
  if (claude) return `Claude ${capitalize(claude[1]!)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}${suffix}`;
  const gpt = rest.match(/^gpt-([\d.]+)(?:-([a-z]+))?$/);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${capitalize(gpt[2])}` : ""}${suffix}`;
  // deepseek-v4.1-flash-1017 and deepseek-v4-1-flash-261017: drop the build number; "4-1" means "4.1".
  const deepseek = rest.match(/^deepseek-v(\d+(?:[.-]\d+)*)-([a-z]+)(?:-\d+)?$/);
  if (deepseek) return `DeepSeek v${deepseek[1]!.replace(/-/g, ".")} ${capitalize(deepseek[2]!)}${suffix}`;
  // codex-auto-review → "Codex Auto Review"
  if (/^[a-z]+(?:-[a-z]+)+$/.test(rest)) return rest.split("-").map(capitalize).join(" ") + suffix;
  return id;
}

/** Parses Paseo model ids, including the company prefixes "co:" and "co:route:<pool>:". */
export function parseModel(raw: string | null | undefined): ModelInfo | null {
  if (!raw || !raw.trim()) return null;
  let id = raw.trim();
  let channel: ModelChannel = "原生";
  let pool: string | undefined;
  if (id.startsWith("co:")) {
    id = id.slice(3);
    channel = "公司";
    const route = id.match(/^route:([^:]+):(.+)$/);
    if (route) {
      pool = route[1]!;
      channel = pool === "team-pool" ? "公司·团队池" : "公司·路由";
      id = route[2]!;
    }
  }
  const family = modelFamily(id);
  const info: ModelInfo = { raw, family, channel, label: channel === "原生" ? family : `${channel} · ${family}` };
  if (pool) info.route = pool;
  return info;
}

/** Groups model ids by channel in a fixed order, for the model picker. Unknown/empty ids are dropped. */
export function groupModelsByChannel(ids: readonly string[]): { channel: ModelChannel; models: ModelInfo[] }[] {
  const seen = new Set<string>();
  const groups = new Map<ModelChannel, ModelInfo[]>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const info = parseModel(id);
    if (!info) continue;
    groups.set(info.channel, [...(groups.get(info.channel) ?? []), info]);
  }
  return CHANNEL_ORDER.filter((c) => groups.has(c)).map((channel) => ({ channel, models: disambiguate(groups.get(channel)!) }));
}

/**
 * Two ids in one channel can share a family, e.g. the same DeepSeek model behind the "deepseek" and
 * "goldai" routes. The picker shows families as button text, so tell those apart by route, else by id.
 */
function disambiguate(models: ModelInfo[]): ModelInfo[] {
  const count = new Map<string, number>();
  for (const m of models) count.set(m.family, (count.get(m.family) ?? 0) + 1);
  return models.map((m) => (count.get(m.family)! > 1 ? { ...m, family: `${m.family} · ${m.route ?? m.raw}` } : m));
}

// ---------------------------------------------------------------------------
// Member status
// ---------------------------------------------------------------------------

export type MemberStatus = "running" | "idle" | "error" | "closed" | "invalid";

export const MEMBER_STATUS_LABEL: Record<MemberStatus, string> = {
  running: "工作中",
  idle: "空闲",
  error: "出错",
  closed: "已关闭",
  invalid: "会话失效",
};

/** Display order: things that need attention first. */
export const MEMBER_STATUS_ORDER: readonly MemberStatus[] = ["running", "error", "invalid", "idle", "closed"];

export interface SessionSnapshotLike {
  status?: string | null;
  archivedAt?: string | null;
}

/**
 * A member's status from its session snapshot. No snapshot (deleted) or an archived snapshot means
 * the session is invalid: the member still exists and can rebuild its session. "closed" only means
 * the process stopped; Paseo resumes it on the next prompt, so it is not "offline".
 */
export function memberStatus(session: SessionSnapshotLike | null | undefined): MemberStatus {
  if (!session || session.archivedAt) return "invalid";
  switch (session.status) {
    case "running":
    case "initializing":
      return "running";
    case "idle":
      return "idle";
    case "error":
      return "error";
    case "closed":
      return "closed";
    default:
      // Unknown future states are shown as closed rather than guessed as healthy.
      return "closed";
  }
}

export function countByStatus(statuses: readonly MemberStatus[]): Record<MemberStatus, number> {
  const counts: Record<MemberStatus, number> = { running: 0, idle: 0, error: 0, closed: 0, invalid: 0 };
  for (const s of statuses) counts[s] += 1;
  return counts;
}

/** "Jinyun-app/iOS-开发" for paths inside the project root; the path unchanged otherwise. */
export function relativeToProject(cwd: string, rootPath: string, projectName: string): string {
  const root = rootPath.replace(/\/+$/, "");
  if (cwd === root) return projectName;
  if (cwd.startsWith(root + "/")) return projectName + cwd.slice(root.length);
  return cwd;
}
