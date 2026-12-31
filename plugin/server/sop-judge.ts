import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { SopFile } from "../shared/sop";
import { writeJsonAtomic } from "./store";

// Decides whether a request belongs to the session's workspace (PRD F-WS-11 / F-WS-12). One long-lived judge session
// per project, reused for every request, run from the plugin's data directory so it loads no project rules and is
// never treated as a project session (tech-sop-evaluation 7.6, review-closure-2 Z5). Timeouts and errors count as
// "unsure": the session goes ahead and says the scope could not be checked (review-closure B10).

export interface Verdict {
  verdict: "in" | "out" | "unsure";
  /** Node id of the workspace the request belongs to (verdict "out"). */
  targetNode?: string;
  reason: string;
  /** The judge failed (timeout, error, unreadable answer, daily limit). */
  failed?: boolean;
}

export interface JudgePort {
  /** Creates the judge session (no prompt) and returns its id. */
  create(input: { cwd: string; title: string; systemPrompt: string; labels: Record<string, string> }): Promise<string>;
  alive(agentId: string): Promise<boolean>;
  /** Sends a prompt and returns the final assistant message, or null on timeout. */
  ask(agentId: string, prompt: string, timeoutMs: number): Promise<string | null>;
}

export interface JudgeOptions {
  port: () => JudgePort | null;
  /** Plugin data directory; the judge runs in `<dataDir>/scope-judge/`. */
  dataDir: string;
  now?: () => Date;
  timeoutMs?: number;
  /** Judgments per project per day; past it every request is "unsure" (B10). */
  dailyLimit?: number;
}

export const JUDGE_LABEL = "team-workflow/role";
export const JUDGE_ROLE = "scope-judge";

const SYSTEM_PROMPT = [
  "你是 Team Workflow 的工作区范围判定员。每条消息给你一个工程的工作区职责表、当前会话所在的工作区和一条用户要求。",
  "只判断这条要求应该由哪个工作区来做，不要执行要求、不要读写文件、不要调用工具。",
  '只输出一行 JSON：{"verdict":"in"|"out"|"unsure","targetNode":"<节点 id，verdict 为 out 时必填>","reason":"<一句话理由>"}。',
  "in = 属于当前工作区；out = 属于另一个工作区；unsure = 拿不准、跨多个工作区、或与工作区无关（如问进度、闲聊）。",
].join("\n");

export function judgePrompt(sop: SopFile, dirs: Record<string, string>, nodeId: string, request: string): string {
  const rows = sop.nodes.filter((n) => n.workspace).map((n) => `- ${n.id}（${dirs[n.id] ?? n.workspace!.path}/，「${n.workspace!.title}」）：只做 ${n.workspace!.does.join("、") || n.name}${n.workspace!.doesNot.length ? `；不做 ${n.workspace!.doesNot.join("、")}` : ""}`);
  return [`工作区职责表：`, ...rows, ``, `当前会话所在工作区：${nodeId}`, `用户要求：${request}`].join("\n");
}

/** Reads the judge's answer; null when it is not a usable verdict. */
export function parseVerdict(text: string | null, nodeIds: string[]): Verdict | null {
  if (!text) return null;
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const v = raw as { verdict?: unknown; targetNode?: unknown; reason?: unknown };
  if (v.verdict !== "in" && v.verdict !== "out" && v.verdict !== "unsure") return null;
  const reason = typeof v.reason === "string" ? v.reason : "";
  if (v.verdict === "out") {
    const target = typeof v.targetNode === "string" ? nodeIds.find((id) => id === v.targetNode || v.targetNode === `${id}/`) : undefined;
    if (!target) return { verdict: "unsure", reason: reason || "判定结果没有指出目标工作区" };
    return { verdict: "out", targetNode: target, reason };
  }
  return { verdict: v.verdict, reason };
}

export class ScopeJudge {
  private readonly cache = new Map<string, Verdict>();
  private readonly counts = new Map<string, { day: string; n: number }>();
  private readonly failures = new Map<string, number>();
  private readonly creating = new Map<string, Promise<string>>();

  constructor(private readonly options: JudgeOptions) {}

  private get file(): string {
    return path.join(this.options.dataDir, "scope-judges.json");
  }

  /** Consecutive failures for a project (≥3 is shown as a warning in settings and the workspace page). */
  failureCount(projectId: string): number {
    return this.failures.get(projectId) ?? 0;
  }

  async judge(input: { projectId: string; projectName: string; sop: SopFile; dirs: Record<string, string>; nodeId: string; request: string }): Promise<Verdict> {
    const key = `${input.projectId}\n${input.nodeId}\n${input.request.trim()}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const day = (this.options.now?.() ?? new Date()).toISOString().slice(0, 10);
    const count = this.counts.get(input.projectId);
    const n = count?.day === day ? count.n : 0;
    if (n >= (this.options.dailyLimit ?? 200)) return { verdict: "unsure", reason: "今天的范围判定次数已用完", failed: true };
    this.counts.set(input.projectId, { day, n: n + 1 });

    const port = this.options.port();
    if (!port) return this.fail(input.projectId, "还没有 Paseo 连接");
    try {
      const agentId = await this.judgeFor(port, input.projectId, input.projectName);
      const answer = await port.ask(agentId, judgePrompt(input.sop, input.dirs, input.nodeId, input.request), this.options.timeoutMs ?? 20_000);
      if (answer === null) return this.fail(input.projectId, "判定超时");
      const verdict = parseVerdict(answer, input.sop.nodes.filter((n) => n.workspace).map((n) => n.id));
      if (!verdict) return this.fail(input.projectId, "判定结果看不懂");
      this.failures.set(input.projectId, 0);
      this.cache.set(key, verdict);
      return verdict;
    } catch (error) {
      return this.fail(input.projectId, error instanceof Error ? error.message : String(error));
    }
  }

  private fail(projectId: string, reason: string): Verdict {
    this.failures.set(projectId, (this.failures.get(projectId) ?? 0) + 1);
    return { verdict: "unsure", reason: `这次没能判断范围（${reason}）`, failed: true };
  }

  /** The project's judge session, created once and recreated if it was archived or deleted. */
  private async judgeFor(port: JudgePort, projectId: string, projectName: string): Promise<string> {
    const pending = this.creating.get(projectId);
    if (pending) return pending;
    const task = (async () => {
      const map = await this.readMap();
      const known = map[projectId];
      if (known && (await port.alive(known))) return known;
      const cwd = path.join(this.options.dataDir, "scope-judge");
      await mkdir(cwd, { recursive: true });
      const id = await port.create({ cwd, title: `越界判定 · ${projectName}`, systemPrompt: SYSTEM_PROMPT, labels: { [JUDGE_LABEL]: JUDGE_ROLE, "team-workflow/project": projectId } });
      await writeJsonAtomic(this.file, { ...map, [projectId]: id });
      return id;
    })();
    this.creating.set(projectId, task);
    try {
      return await task;
    } finally {
      this.creating.delete(projectId);
    }
  }

  private async readMap(): Promise<Record<string, string>> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }
}
