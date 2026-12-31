import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// RPCs for creating and maintaining SOP projects (CR-004 ②); the wizard and workspace page (④) call these.

const StepSchema = z.object({ label: z.string(), ok: z.boolean(), detail: z.string().optional() });

export const sopBuiltins = defineRpc({
  name: "sop.builtins",
  input: z.object({}),
  output: z.object({ sops: z.array(z.object({ file: z.string(), id: z.string(), name: z.string(), version: z.string(), category: z.string(), optional: z.array(z.object({ id: z.string(), name: z.string() })) })) }),
});

const ProjectInput = z.object({
  /** Built-in SOP file name, e.g. software-multiplatform.sop.yaml. */
  builtin: z.string(),
  parentDir: z.string(),
  name: z.string(),
  selected: z.array(z.string()).default([]),
  dirs: z.record(z.string(), z.string()).optional(),
});

export const sopProjectPlan = defineRpc({
  name: "sop.project.plan",
  input: ProjectInput,
  output: z.object({ root: z.string(), nodes: z.array(z.object({ nodeId: z.string(), name: z.string(), dir: z.string(), title: z.string() })), problems: z.array(z.string()) }),
});

export const sopProjectCreate = defineRpc({
  name: "sop.project.create",
  input: ProjectInput.extend({ git: z.boolean().default(true) }),
  output: z.object({ projectId: z.string().nullable(), root: z.string(), steps: z.array(StepSchema) }),
});

export const sopProjectCheck = defineRpc({
  name: "sop.project.check",
  input: z.object({ projectId: z.string() }),
  output: z.object({ problems: z.array(z.object({ kind: z.string(), nodeId: z.string(), message: z.string() })), judgeFailures: z.number() }),
});

export const sopProjectRepair = defineRpc({
  name: "sop.project.repair",
  input: z.object({ projectId: z.string() }),
  output: z.object({ steps: z.array(StepSchema) }),
});
