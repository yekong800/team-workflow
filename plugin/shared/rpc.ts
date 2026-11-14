import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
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
  output: z.object({ project: ProjectConfigSchema.nullable() }),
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
  input: z.object({ projectId: z.string(), runId: z.string(), afterSeq: z.number().int().default(-1), limit: z.number().int().positive().default(200) }),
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
