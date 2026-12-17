import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BindingProblemSchema } from "./bindings";
import { OrchDraftSchema } from "./orchestration";
import { SkillDirSchema, SkillSchema } from "./skills";
import { RoleSummarySchema } from "./native";
import { TemplateSchema } from "./templates";
import {
  BugStatusSchema,
  ProjectConfigSchema,
  RegistryEntrySchema,
  ReportedBugSchema,
  RunSchema,
  WorkflowEventSchema,
} from "./model";

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

export const projectList = defineRpc({
  name: "project.list",
  input: z.object({}),
  output: z.object({ projects: z.array(RegistryEntrySchema) }),
});

export const projectGet = defineRpc({
  name: "project.get",
  input: z.object({ projectId: z.string() }),
  /** `error` explains why `project` is null when the file exists but cannot be read. */
  output: z.object({ project: ProjectConfigSchema.nullable(), error: z.string().optional() }),
});

/** Scans a root directory and suggests module → directory mappings. */
export const projectScan = defineRpc({
  name: "project.scan",
  input: z.object({ rootPath: z.string() }),
  output: z.object({
    rootPath: z.string(),
    exists: z.boolean(),
    directories: z.array(z.string()),
    suggestions: z.record(z.string(), z.string()),
    alreadyInitialized: z.boolean(),
  }),
});

/** Writes project.json and registers the project. Does not create agents. */
export const projectInit = defineRpc({
  name: "project.init",
  input: z.object({
    rootPath: z.string(),
    name: z.string().optional(),
    modules: z.record(z.string(), z.string()),
    providers: z.record(z.string(), z.string()).optional(),
    /** false builds a flat team without a lead (plugin-managed dispatch). */
    lead: z.boolean().optional(),
  }),
  output: z.object({ project: ProjectConfigSchema }),
});

export const projectRemove = defineRpc({
  name: "project.remove",
  input: z.object({ projectId: z.string(), deleteFiles: z.boolean().default(false) }),
  output: z.object({ removed: z.boolean() }),
});

export const projectUpdateRole = defineRpc({
  name: "project.update_role",
  input: z.object({
    projectId: z.string(),
    roleKey: z.string(),
    patch: z.object({
      name: z.string().optional(),
      provider: z.string().optional(),
      modeId: z.string().optional(),
      soul: z.string().optional(),
      skills: z.array(z.string()).optional(),
    }),
  }),
  output: z.object({ project: ProjectConfigSchema }),
});

/** Binds (or unbinds with null) an existing local agent to a project role. */
export const projectBindRole = defineRpc({
  name: "project.bind_role",
  input: z.object({ projectId: z.string(), roleKey: z.string(), agentId: z.string().nullable() }),
  output: z.object({ project: ProjectConfigSchema }),
});

/** Lists roles needed by enabled stages that have no live bound agent. */
export const projectCheckBindings = defineRpc({
  name: "project.check_bindings",
  input: z.object({ projectId: z.string() }),
  output: z.object({ problems: z.array(BindingProblemSchema) }),
});

export const projectUpdatePipeline = defineRpc({
  name: "project.update_pipeline",
  input: z.object({
    projectId: z.string(),
    patch: z.object({
      maxLoops: z.number().int().positive().optional(),
      stages: z
        .array(z.object({ id: z.string(), enabled: z.boolean().optional(), approval: z.enum(["auto", "human"]).optional() }))
        .optional(),
    }),
  }),
  output: z.object({ project: ProjectConfigSchema }),
});

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export const runList = defineRpc({
  name: "run.list",
  input: z.object({ projectId: z.string() }),
  output: z.object({ runs: z.array(RunSchema) }),
});

export const runGet = defineRpc({
  name: "run.get",
  input: z.object({ projectId: z.string(), runId: z.string() }),
  output: z.object({ run: RunSchema.nullable() }),
});

export const runCreate = defineRpc({
  name: "run.create",
  input: z.object({ projectId: z.string(), title: z.string().min(1), description: z.string().default("") }),
  output: z.object({ run: RunSchema }),
});

export const runControl = defineRpc({
  name: "run.control",
  input: z.object({
    projectId: z.string(),
    runId: z.string(),
    action: z.enum(["pause", "resume", "abort"]),
  }),
  output: z.object({ run: RunSchema }),
});

export const stageApprove = defineRpc({
  name: "stage.approve",
  input: z.object({ projectId: z.string(), runId: z.string(), stageId: z.string() }),
  output: z.object({ run: RunSchema }),
});

export const stageReject = defineRpc({
  name: "stage.reject",
  input: z.object({ projectId: z.string(), runId: z.string(), stageId: z.string(), feedback: z.string().min(1) }),
  output: z.object({ run: RunSchema }),
});

export const stageRetry = defineRpc({
  name: "stage.retry",
  input: z.object({ projectId: z.string(), runId: z.string(), stageId: z.string() }),
  output: z.object({ run: RunSchema }),
});

/** Manual completion for a stage whose agent never called the tool. */
export const stageForceComplete = defineRpc({
  name: "stage.force_complete",
  input: z.object({ projectId: z.string(), runId: z.string(), stageId: z.string(), summary: z.string().default("") }),
  output: z.object({ run: RunSchema }),
});

// ---------------------------------------------------------------------------
// Tasks (lead mode)
// ---------------------------------------------------------------------------

export const taskApprove = defineRpc({
  name: "task.approve",
  input: z.object({ projectId: z.string(), runId: z.string(), taskId: z.string() }),
  output: z.object({ run: RunSchema }),
});

export const taskReject = defineRpc({
  name: "task.reject",
  input: z.object({ projectId: z.string(), runId: z.string(), taskId: z.string(), feedback: z.string().min(1) }),
  output: z.object({ run: RunSchema }),
});

/** Send an open task to its member again, e.g. after the member's session was rebuilt (M2 B3). */
export const taskRedispatch = defineRpc({
  name: "task.redispatch",
  input: z.object({ projectId: z.string(), runId: z.string(), taskId: z.string() }),
  output: z.object({ run: RunSchema }),
});

/** The user answers a member's question (one addressed to the user, or one its upstream left unanswered). */
export const questionAnswer = defineRpc({
  name: "question.answer",
  input: z.object({ projectId: z.string(), runId: z.string(), questionId: z.string(), answer: z.string().min(1) }),
  output: z.object({ run: RunSchema }),
});

/** The user sends a message to a role's agent, e.g. answering the lead's question. */
export const runMessage = defineRpc({
  name: "run.message",
  input: z.object({ projectId: z.string(), runId: z.string(), role: z.string(), text: z.string().min(1) }),
  output: z.object({ sent: z.boolean() }),
});

// ---------------------------------------------------------------------------
// Bugs
// ---------------------------------------------------------------------------

export const bugReport = defineRpc({
  name: "bug.report",
  input: z.object({ projectId: z.string(), runId: z.string(), bugs: z.array(ReportedBugSchema) }),
  output: z.object({ run: RunSchema }),
});

export const bugUpdate = defineRpc({
  name: "bug.update",
  input: z.object({
    projectId: z.string(),
    runId: z.string(),
    bugId: z.string(),
    status: BugStatusSchema,
    note: z.string().optional(),
  }),
  output: z.object({ run: RunSchema }),
});

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export const eventsList = defineRpc({
  name: "events.list",
  input: z.object({
    projectId: z.string(),
    runId: z.string(),
    afterSeq: z.number().int().default(-1),
    limit: z.number().int().positive().max(1000).default(200),
    /** Only events older than this seq (paging back). */
    beforeSeq: z.number().int().optional(),
    /** Newest `limit` events instead of the oldest. */
    tail: z.boolean().default(false),
  }),
  output: z.object({ events: z.array(WorkflowEventSchema) }),
});

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export const fileRead = defineRpc({
  name: "file.read",
  input: z.object({ projectId: z.string(), relativePath: z.string() }),
  output: z.object({ exists: z.boolean(), content: z.string(), truncated: z.boolean() }),
});

// ---------------------------------------------------------------------------
// Orchestration canvas (M3)
// ---------------------------------------------------------------------------

const DraftIssueSchema = z.object({
  level: z.enum(["error", "warning"]),
  code: z.string(),
  message: z.string(),
  role: z.string().optional(),
  stageId: z.string().optional(),
});

export const orchTemplates = defineRpc({
  name: "orch.templates",
  input: z.object({ projectId: z.string() }),
  output: z.object({ builtin: z.array(TemplateSchema), saved: z.array(TemplateSchema) }),
});

export const orchSaveTemplate = defineRpc({
  name: "orch.save_template",
  input: z.object({ projectId: z.string(), name: z.string().min(1), description: z.string().optional(), draft: OrchDraftSchema, replaceId: z.string().optional() }),
  output: z.object({ template: TemplateSchema }),
});

export const orchDeleteTemplate = defineRpc({
  name: "orch.delete_template",
  input: z.object({ projectId: z.string(), id: z.string() }),
  output: z.object({ deleted: z.boolean() }),
});

/** Server-side check, including whether each node has a live team member. */
export const orchValidate = defineRpc({
  name: "orch.validate",
  input: z.object({ projectId: z.string(), draft: OrchDraftSchema }),
  output: z.object({ issues: z.array(DraftIssueSchema) }),
});

/** Writes the draft into project.json. Refused while a run is in progress or when the draft has errors. */
export const orchDeploy = defineRpc({
  name: "orch.deploy",
  input: z.object({ projectId: z.string(), draft: OrchDraftSchema }),
  output: z.object({ project: ProjectConfigSchema, issues: z.array(DraftIssueSchema) }),
});

/** Saves node positions only (dragging), without a full deploy. */
export const orchSaveLayout = defineRpc({
  name: "orch.save_layout",
  input: z.object({ projectId: z.string(), layout: z.record(z.string(), z.object({ x: z.number(), y: z.number() })) }),
  output: z.object({ project: ProjectConfigSchema }),
});

// ---------------------------------------------------------------------------
// Skills (M3.5)
// ---------------------------------------------------------------------------

export const skillsList = defineRpc({
  name: "skills.list",
  input: z.object({ projectId: z.string() }),
  output: z.object({ dirs: z.array(SkillDirSchema), skills: z.array(SkillSchema) }),
});

/** Asks each live team member's session which skills and commands it loaded (wakes closed sessions; no tokens). */
export const skillsSessions = defineRpc({
  name: "skills.sessions",
  input: z.object({ projectId: z.string() }),
  output: z.object({
    sessions: z.array(z.object({ role: z.string(), commands: z.array(z.object({ name: z.string(), description: z.string().optional(), kind: z.string().optional() })), error: z.string().optional() })),
  }),
});

export const skillsRead = defineRpc({
  name: "skills.read",
  input: z.object({ projectId: z.string(), id: z.string() }),
  output: z.object({ skill: SkillSchema, content: z.string() }),
});

export const skillsWrite = defineRpc({
  name: "skills.write",
  input: z.object({ projectId: z.string(), id: z.string(), content: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const skillsCreate = defineRpc({
  name: "skills.create",
  input: z.object({ projectId: z.string(), target: z.string(), name: z.string().min(1), description: z.string().default("") }),
  output: z.object({ id: z.string() }),
});

export const skillsDelete = defineRpc({
  name: "skills.delete",
  input: z.object({ projectId: z.string(), id: z.string() }),
  output: z.object({ ok: z.boolean() }),
});

export const skillsSetEnabled = defineRpc({
  name: "skills.set_enabled",
  input: z.object({ projectId: z.string(), id: z.string(), enabled: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

/** Copies a skill into a role's module .claude/skills so its sessions load it. */
export const skillsInstall = defineRpc({
  name: "skills.install",
  input: z.object({ projectId: z.string(), id: z.string(), roleKey: z.string() }),
  output: z.object({ path: z.string() }),
});

// ---------------------------------------------------------------------------
// Native integration (M4)
// ---------------------------------------------------------------------------

/** Roles of a member session (normally one). */
export const ctxAgent = defineRpc({
  name: "ctx.agent",
  input: z.object({ agentId: z.string() }),
  output: z.object({ roles: z.array(RoleSummarySchema) }),
});

/** Roles whose member works in this workspace, or whose module directory contains it. */
export const ctxWorkspace = defineRpc({
  name: "ctx.workspace",
  input: z.object({ workspaceId: z.string(), directory: z.string().optional() }),
  output: z.object({ roles: z.array(RoleSummarySchema) }),
});

/** Workspaces that host a team member, for header buttons. */
export const ctxMemberWorkspaces = defineRpc({
  name: "ctx.member_workspaces",
  input: z.object({}),
  output: z.object({ workspaces: z.array(z.object({ workspaceId: z.string(), label: z.string(), roles: z.array(RoleSummarySchema) })) }),
});

/** Active runs across every project, for Command Center items and /wf without a project. */
export const runActiveAll = defineRpc({
  name: "run.active_all",
  input: z.object({}),
  output: z.object({ runs: z.array(z.object({ projectId: z.string(), projectName: z.string(), run: RunSchema })) }),
});
