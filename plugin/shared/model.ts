import { z } from "zod";
import { SopBindingSchema } from "./sop";

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export const SeveritySchema = z.enum(["P0", "P1", "P2", "P3"]);
export type Severity = z.infer<typeof SeveritySchema>;

/** Which part of the product a role or bug belongs to. Free-form so projects can add harmony, realtime, admin… */
export const PlatformSchema = z.string().min(1);
export type Platform = z.infer<typeof PlatformSchema>;

export const StageStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_approval",
  "done",
  "failed",
  "blocked",
  "skipped",
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const RunStatusSchema = z.enum(["running", "paused", "completed", "needs_human", "aborted"]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const BugStatusSchema = z.enum(["open", "fixed", "verified", "reopened", "wontfix"]);
export type BugStatus = z.infer<typeof BugStatusSchema>;

export const StageKindSchema = z.enum(["task", "test"]);
export type StageKind = z.infer<typeof StageKindSchema>;

export const ApprovalSchema = z.enum(["auto", "human"]);
export type Approval = z.infer<typeof ApprovalSchema>;

// ---------------------------------------------------------------------------
// Project configuration (.team-workflow/project.json)
// ---------------------------------------------------------------------------

export const ModuleDefSchema = z.object({
  /** Directory relative to the project root, e.g. "ios". */
  dir: z.string().min(1),
  /** Paseo workspace bound to this module, once provisioned. */
  workspaceId: z.string().optional(),
});
export type ModuleDef = z.infer<typeof ModuleDefSchema>;

export const RoleDefSchema = z.object({
  name: z.string().min(1),
  /** Module key in ProjectConfig.modules. */
  module: z.string().min(1),
  platform: PlatformSchema,
  /** "provider/model" as accepted by the Paseo SDK. */
  provider: z.string().min(1),
  modeId: z.string().optional(),
  thinkingOptionId: z.string().optional(),
  /** Identity and behaviour principles, injected as the agent's system prompt. */
  soul: z.string().default(""),
  /** Paseo agent id, once provisioned. */
  agentId: z.string().optional(),
  /** Role key this role reports to. Absent = reports to the user (a root node). */
  reportsTo: z.string().optional(),
  /** Skill names this role should prefer (M3.5, F-SKILL-5); declared in new members' system prompt. */
  skills: z.array(z.string()).default([]),
  budget: z
    .object({
      tokens: z.number().int().nonnegative().optional(),
      costUsd: z.number().nonnegative().optional(),
    })
    .optional(),
});
export type RoleDef = z.infer<typeof RoleDefSchema>;

export const StageDefSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Role key in ProjectConfig.roles. */
  role: z.string().min(1),
  kind: StageKindSchema.default("task"),
  dependsOn: z.array(z.string()).default([]),
  approval: ApprovalSchema.default("auto"),
  enabled: z.boolean().default(true),
  /** Overrides the built-in prompt for this stage. */
  promptTemplate: z.string().optional(),
  timeoutMin: z.number().int().positive().optional(),
  /** Artifacts (relative to the feature directory) the stage is expected to produce. */
  expectedArtifacts: z.array(z.string()).default([]),
});
export type StageDef = z.infer<typeof StageDefSchema>;

export const PipelineDefSchema = z.object({
  stages: z.array(StageDefSchema),
  maxLoops: z.number().int().positive().default(5),
  gate: z
    .object({
      /** Bug severities that must be clear before a run completes. */
      severities: z.array(SeveritySchema).default(["P0", "P1"]),
    })
    .default({ severities: ["P0", "P1"] }),
});
export type PipelineDef = z.infer<typeof PipelineDefSchema>;

export const ProjectConfigSchema = z.object({
  version: z.literal(1).default(1),
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  /** Directory, relative to rootPath, that holds feature folders. */
  featuresDir: z.string().default("requirements/features"),
  modules: z.record(z.string(), ModuleDefSchema),
  roles: z.record(z.string(), RoleDefSchema),
  pipeline: PipelineDefSchema,
  /** Node positions on the orchestration canvas, by role key (M3). */
  layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })).default({}),
  /** Set for SOP projects (CR-004); absent for v0.1 projects run by a lead. */
  sop: SopBindingSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

// ---------------------------------------------------------------------------
// Runs (.team-workflow/runs/<runId>.json)
// ---------------------------------------------------------------------------

export const BugHistorySchema = z.object({
  at: z.string(),
  status: BugStatusSchema,
  by: z.string(),
  note: z.string().optional(),
});

export const BugSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: SeveritySchema,
  platform: PlatformSchema,
  status: BugStatusSchema,
  steps: z.string().default(""),
  expected: z.string().default(""),
  actual: z.string().default(""),
  evidence: z.string().optional(),
  /** Loop in which the bug was first reported. */
  loop: z.number().int().nonnegative(),
  history: z.array(BugHistorySchema).default([]),
});
export type Bug = z.infer<typeof BugSchema>;

/** What an agent sends through workflow_report_bugs. Ids are optional for new bugs. */
export const ReportedBugSchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1),
  severity: SeveritySchema,
  platform: PlatformSchema,
  status: BugStatusSchema.default("open"),
  steps: z.string().default(""),
  expected: z.string().default(""),
  actual: z.string().default(""),
  evidence: z.string().optional(),
});
export type ReportedBug = z.infer<typeof ReportedBugSchema>;

export const StageStateSchema = z.object({
  status: StageStatusSchema,
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
  summary: z.string().optional(),
  /** Feedback from a rejected approval, sent back with the re-dispatch. */
  feedback: z.string().optional(),
  error: z.string().optional(),
  agentId: z.string().optional(),
  /** Number of times the stage has been dispatched (re-dispatch, retry). */
  attempts: z.number().int().nonnegative().default(0),
  /** Turn-end reminders sent since the last dispatch (M2 B1). */
  nudges: z.number().int().nonnegative().default(0),
  /** When the timeout watchdog last flagged this stage (M2 B2). */
  timeoutWarnedAt: z.string().optional(),
});
export type StageState = z.infer<typeof StageStateSchema>;

export const TaskStatusSchema = z.enum(["assigned", "reported", "awaiting_approval", "done", "blocked"]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const TaskReportSchema = z.object({
  summary: z.string(),
  artifacts: z.array(z.string()).default([]),
  status: z.enum(["done", "partial"]).default("done"),
  at: z.string(),
});

/** One unit of work an upstream role handed to a downstream role. */
export const TaskSchema = z.object({
  id: z.string().min(1),
  fromRole: z.string().min(1),
  toRole: z.string().min(1),
  title: z.string().min(1),
  instructions: z.string().default(""),
  /** Project-relative input paths the assignee should read. */
  inputs: z.array(z.string()).default([]),
  /** Playbook stage this task fulfils, if the assigner named one. */
  stageId: z.string().optional(),
  gate: ApprovalSchema.default("auto"),
  status: TaskStatusSchema,
  assignedAt: z.string(),
  reportedAt: z.string().optional(),
  endedAt: z.string().optional(),
  report: TaskReportSchema.optional(),
  /** Progress notes from partial reports, newest last. */
  progress: z.array(TaskReportSchema).default([]),
  feedback: z.string().optional(),
  error: z.string().optional(),
  attempts: z.number().int().nonnegative().default(1),
  /** Turn-end reminders sent since the last dispatch (M2 B1). */
  nudges: z.number().int().nonnegative().default(0),
  /** Last progress report or question from the assignee; the watchdog measures silence from here. */
  lastActivityAt: z.string().optional(),
  /** When the timeout watchdog last flagged this task (M2 B2). */
  timeoutWarnedAt: z.string().optional(),
});
export type Task = z.infer<typeof TaskSchema>;

/** A question a role asked its upstream, or the user when it has none. */
export const QuestionSchema = z.object({
  id: z.string().min(1),
  fromRole: z.string().min(1),
  /** Null: asked of the user. */
  toRole: z.string().nullable(),
  question: z.string().min(1),
  askedAt: z.string(),
  answer: z.string().optional(),
  answeredBy: z.string().optional(),
  answeredAt: z.string().optional(),
  nudges: z.number().int().nonnegative().default(0),
});
export type Question = z.infer<typeof QuestionSchema>;

export const UsageTotalsSchema = z.object({
  tokens: z.number().default(0),
  costUsd: z.number().default(0),
  turns: z.number().int().nonnegative().default(0),
});
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

export const RunModeSchema = z.enum(["lead", "managed"]);
export type RunMode = z.infer<typeof RunModeSchema>;

export const RunSchema = z.object({
  version: z.literal(1).default(1),
  id: z.string().min(1),
  projectId: z.string().min(1),
  featureSlug: z.string().min(1),
  title: z.string().min(1),
  description: z.string().default(""),
  status: RunStatusSchema,
  /** Current fix/regression loop. 0 until the first bug list. */
  loop: z.number().int().nonnegative().default(0),
  /** Stages created at runtime for fix/regression loops. */
  dynamicStages: z.array(StageDefSchema).default([]),
  stages: z.record(z.string(), StageStateSchema),
  /** "lead": a root role receives reports and assigns work. "managed": the plugin dispatches by stage dependencies. */
  mode: RunModeSchema.default("managed"),
  tasks: z.array(TaskSchema).default([]),
  taskSeq: z.number().int().nonnegative().default(0),
  bugs: z.array(BugSchema).default([]),
  bugSeq: z.number().int().nonnegative().default(0),
  usage: UsageTotalsSchema.default({ tokens: 0, costUsd: 0, turns: 0 }),
  /** Usage per role key, accumulated from member turns while the run is active (M2 B4). */
  roleUsage: z.record(z.string(), UsageTotalsSchema).default({}),
  /** Budget lines already warned about, e.g. "run.tokens", "role:ios.costUsd", so each warns once. */
  budgetWarnings: z.array(z.string()).default([]),
  questions: z.array(QuestionSchema).default([]),
  questionSeq: z.number().int().nonnegative().default(0),
  /** Reminders sent to the lead for stopping without a next step (M2 B1); reset when it assigns. */
  leadNudges: z.number().int().nonnegative().default(0),
  statusReason: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().optional(),
});
export type Run = z.infer<typeof RunSchema>;

// ---------------------------------------------------------------------------
// Events (.team-workflow/events/<runId>.jsonl)
// ---------------------------------------------------------------------------

export const EventLevelSchema = z.enum(["info", "ok", "warn", "error"]);
export type EventLevel = z.infer<typeof EventLevelSchema>;

export const WorkflowEventSchema = z.object({
  /** Sequence within the run, assigned by the store. */
  seq: z.number().int().nonnegative(),
  at: z.string(),
  runId: z.string(),
  level: EventLevelSchema,
  type: z.string(),
  /** Role key when the event is about one role. */
  role: z.string().optional(),
  stageId: z.string().optional(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type WorkflowEvent = z.infer<typeof WorkflowEventSchema>;

/** An event before the store assigns `seq`. */
export type NewEvent = Omit<WorkflowEvent, "seq">;

// ---------------------------------------------------------------------------
// Registry of projects known to this daemon (plugin data dir)
// ---------------------------------------------------------------------------

export const RegistryEntrySchema = z.object({
  id: z.string(),
  rootPath: z.string(),
  name: z.string(),
  addedAt: z.string(),
});
export type RegistryEntry = z.infer<typeof RegistryEntrySchema>;

export const RegistrySchema = z.object({
  version: z.literal(1).default(1),
  projects: z.array(RegistryEntrySchema).default([]),
});
export type Registry = z.infer<typeof RegistrySchema>;

// ---------------------------------------------------------------------------
// Helpers shared by both runtimes
// ---------------------------------------------------------------------------

export const LABEL_PROJECT = "team-workflow/project";
export const LABEL_ROLE = "team-workflow/role";

/** Roles with no upstream. In lead mode there is exactly one; in managed mode every role is a root. */
export function rootRoles(project: Pick<ProjectConfig, "roles">): string[] {
  return Object.entries(project.roles)
    .filter(([, role]) => !role.reportsTo || !project.roles[role.reportsTo])
    .map(([key]) => key);
}

export function downstreamRoles(project: Pick<ProjectConfig, "roles">, roleKey: string): string[] {
  return Object.entries(project.roles)
    .filter(([, role]) => role.reportsTo === roleKey)
    .map(([key]) => key);
}

/** Lead mode when at least one role reports to another; the single root is the lead. */
export function projectMode(project: Pick<ProjectConfig, "roles">): RunMode {
  return Object.values(project.roles).some((role) => role.reportsTo && project.roles[role.reportsTo]) ? "lead" : "managed";
}

export function leadRole(project: Pick<ProjectConfig, "roles">): string | null {
  if (projectMode(project) !== "lead") return null;
  const roots = rootRoles(project);
  return roots.length === 1 ? roots[0]! : null;
}

/** Depth of a role in the reporting tree; roots are 0. Cycles return -1. */
export function roleDepth(project: Pick<ProjectConfig, "roles">, roleKey: string): number {
  let depth = 0;
  let current = project.roles[roleKey]?.reportsTo;
  const seen = new Set([roleKey]);
  while (current && project.roles[current]) {
    if (seen.has(current)) return -1;
    seen.add(current);
    depth += 1;
    current = project.roles[current]?.reportsTo;
  }
  return depth;
}

export function allStageDefs(project: Pick<ProjectConfig, "pipeline">, run: Pick<Run, "dynamicStages">): StageDef[] {
  return [...project.pipeline.stages, ...run.dynamicStages];
}

export function featureDir(project: Pick<ProjectConfig, "featuresDir">, slug: string): string {
  return `${project.featuresDir.replace(/\/+$/, "")}/${slug}`;
}

/** Lowercase ASCII slug; falls back to a timestamp-based slug for non-Latin titles. */
export function slugify(title: string, now: Date = new Date()): string {
  const ascii = title
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii.length >= 3) return ascii;
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
  return `feature-${stamp}`;
}
