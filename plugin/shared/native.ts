import { z } from "zod";
import { allStageDefs, BugSchema, QuestionSchema, TaskSchema, UsageTotalsSchema, type ProjectConfig, type Run } from "./model";

/**
 * M4 · Paseo native integration: the role summary shown in workspace / agent panels, header buttons and
 * `/wf status`, plus the three timeline cards the server appends to member sessions (F-UI-8..11).
 */

// ---------------------------------------------------------------------------
// Role summary
// ---------------------------------------------------------------------------

export const RoleSummarySchema = z.object({
  projectId: z.string(),
  projectName: z.string(),
  roleKey: z.string(),
  roleName: z.string(),
  platform: z.string(),
  agentId: z.string().optional(),
  /** Upstream role name, or null when the role reports to the user. */
  reportsTo: z.string().nullable(),
  run: z
    .object({
      id: z.string(),
      title: z.string(),
      status: z.string(),
      loop: z.number(),
      maxLoops: z.number(),
      featureDir: z.string(),
      usage: UsageTotalsSchema,
      roleUsage: UsageTotalsSchema.nullable(),
    })
    .nullable(),
  /** Open tasks assigned to this role (lead mode). */
  tasks: z.array(TaskSchema),
  /** Tasks this role handed out that are not reported yet. */
  waitingOn: z.array(TaskSchema),
  /** Running stage names owned by this role (managed mode, or mirrored from tasks). */
  stages: z.array(z.string()),
  /** Open bugs on this role's platform. */
  bugs: z.array(BugSchema),
  /** Questions addressed to this role that are still open. */
  questions: z.array(QuestionSchema),
});
export type RoleSummary = z.infer<typeof RoleSummarySchema>;

const OPEN_BUG = new Set(["open", "reopened"]);

export function roleSummary(project: ProjectConfig, roleKey: string, run: Run | null): RoleSummary {
  const role = project.roles[roleKey]!;
  const up = role.reportsTo && project.roles[role.reportsTo] ? project.roles[role.reportsTo]!.name : null;
  const dir = run ? `${project.featuresDir.replace(/\/+$/, "")}/${run.featureSlug}` : "";
  return {
    projectId: project.id,
    projectName: project.name,
    roleKey,
    roleName: role.name,
    platform: role.platform,
    ...(role.agentId ? { agentId: role.agentId } : {}),
    reportsTo: up,
    run: run
      ? { id: run.id, title: run.title, status: run.status, loop: run.loop, maxLoops: project.pipeline.maxLoops, featureDir: dir, usage: run.usage, roleUsage: run.roleUsage[roleKey] ?? null }
      : null,
    tasks: run ? run.tasks.filter((t) => t.toRole === roleKey && (t.status === "assigned" || t.status === "awaiting_approval")) : [],
    waitingOn: run ? run.tasks.filter((t) => t.fromRole === roleKey && (t.status === "assigned" || t.status === "awaiting_approval")) : [],
    stages: run ? allStageDefs(project, run).filter((d) => d.role === roleKey && run.stages[d.id]?.status === "running").map((d) => d.name) : [],
    bugs: run ? run.bugs.filter((b) => b.platform === role.platform && OPEN_BUG.has(b.status)) : [],
    questions: run ? run.questions.filter((q) => !q.answeredAt && q.toRole === roleKey) : [],
  };
}

/** Short text for a header button label / badge: what the role is doing right now. */
export function roleBadge(summary: RoleSummary): string {
  if (!summary.run || (summary.run.status !== "running" && summary.run.status !== "paused" && summary.run.status !== "needs_human")) return summary.roleName;
  if (summary.questions.length) return `${summary.roleName} · 待回答`;
  const task = summary.tasks[0];
  if (task) return `${summary.roleName} · ${task.status === "awaiting_approval" ? "待确认" : task.id}`;
  if (summary.stages[0]) return `${summary.roleName} · ${summary.stages[0]}`;
  if (summary.waitingOn.length) return `${summary.roleName} · 等 ${summary.waitingOn.length} 个汇报`;
  if (summary.bugs.length) return `${summary.roleName} · ${summary.bugs.length} bug`;
  return `${summary.roleName} · 空闲`;
}

// ---------------------------------------------------------------------------
// Timeline cards (rendered by addTimelineRenderer; appended by the server with agents.ref().timeline.append)
// ---------------------------------------------------------------------------

export const CARD_VERSION = 1;

export const TaskCardSchema = z.object({
  runId: z.string(),
  runTitle: z.string(),
  taskId: z.string(),
  title: z.string(),
  from: z.string(),
  instructions: z.string().default(""),
  inputs: z.array(z.string()).default([]),
  stage: z.string().optional(),
  attempt: z.number().default(1),
  feedback: z.string().optional(),
});
export type TaskCard = z.infer<typeof TaskCardSchema>;

export const ReportCardSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  title: z.string(),
  from: z.string(),
  summary: z.string(),
  artifacts: z.array(z.string()).default([]),
  approved: z.boolean().default(false),
});
export type ReportCard = z.infer<typeof ReportCardSchema>;

export const BugsCardSchema = z.object({
  runId: z.string(),
  loop: z.number(),
  maxLoops: z.number(),
  gate: z.array(z.string()),
  bugs: z.array(z.object({ id: z.string(), severity: z.string(), platform: z.string(), title: z.string(), status: z.string() })),
});
export type BugsCard = z.infer<typeof BugsCardSchema>;

export const CARD_KINDS = { task: "task", report: "report", bugs: "bugs" } as const;
export type CardKind = keyof typeof CARD_KINDS;

export type Card = { kind: "task"; id: string; data: TaskCard } | { kind: "report"; id: string; data: ReportCard } | { kind: "bugs"; id: string; data: BugsCard };

export function taskCard(project: ProjectConfig, run: Run, task: Run["tasks"][number], feedback?: string): Card {
  const stage = task.stageId ? allStageDefs(project, run).find((d) => d.id === task.stageId)?.name : undefined;
  return {
    kind: "task",
    id: `tw:task:${run.id}:${task.id}:${task.attempts}`,
    data: { runId: run.id, runTitle: run.title, taskId: task.id, title: task.title, from: project.roles[task.fromRole]?.name ?? task.fromRole, instructions: task.instructions, inputs: task.inputs, ...(stage ? { stage } : {}), attempt: task.attempts, ...(feedback ? { feedback } : {}) },
  };
}

export function reportCard(project: ProjectConfig, run: Run, task: Run["tasks"][number]): Card {
  return {
    kind: "report",
    id: `tw:report:${run.id}:${task.id}:${task.attempts}`,
    data: { runId: run.id, taskId: task.id, title: task.title, from: project.roles[task.toRole]?.name ?? task.toRole, summary: task.report?.summary ?? "", artifacts: task.report?.artifacts ?? [], approved: task.gate === "human" },
  };
}

export function bugsCard(project: ProjectConfig, run: Run): Card | null {
  const open = run.bugs.filter((b) => OPEN_BUG.has(b.status) || b.status === "fixed");
  if (!open.length) return null;
  return {
    kind: "bugs",
    id: `tw:bugs:${run.id}:${run.loop}:${run.bugSeq}:${open.length}`,
    data: { runId: run.id, loop: run.loop, maxLoops: project.pipeline.maxLoops, gate: project.pipeline.gate.severities, bugs: open.map((b) => ({ id: b.id, severity: b.severity, platform: b.platform, title: b.title, status: b.status })) },
  };
}

// ---------------------------------------------------------------------------
// `/wf` slash command
// ---------------------------------------------------------------------------

export type WfCommand =
  | { kind: "status" }
  | { kind: "start"; title: string; description: string }
  | { kind: "approve"; taskId?: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "open" }
  | { kind: "help" };

/** `/wf start 手机号登录\n详细描述…`, `/wf approve T-003`, `/wf status`, … Unknown words show help. */
export function parseWf(args: string): WfCommand {
  const text = args.trim();
  const [head = "", ...rest] = text.split(/\s+/);
  const tail = text.slice(head.length).trim();
  switch (head.toLowerCase()) {
    case "":
    case "status":
    case "状态":
      return { kind: "status" };
    case "start":
    case "新需求":
    case "需求": {
      const [title = "", ...more] = tail.split("\n");
      return title.trim() ? { kind: "start", title: title.trim(), description: more.join("\n").trim() } : { kind: "help" };
    }
    case "approve":
    case "确认":
      return { kind: "approve", ...(rest[0] ? { taskId: rest[0].toUpperCase() } : {}) };
    case "pause":
    case "暂停":
      return { kind: "pause" };
    case "resume":
    case "继续":
      return { kind: "resume" };
    case "open":
    case "打开":
      return { kind: "open" };
    default:
      return { kind: "help" };
  }
}

export const WF_HELP = "/wf status · /wf start <需求标题>（换行写描述）· /wf approve [任务号] · /wf pause · /wf resume · /wf open";
