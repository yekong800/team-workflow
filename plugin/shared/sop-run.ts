import { z } from "zod";
import { BugSchema, EventLevelSchema } from "./model";
import { SopFileSchema } from "./sop";

// A run of an SOP (CR-004, PRD 4.10 / 4.11). Executes a snapshot of the project's SOP copy, so editing or
// upgrading the SOP never changes a run that is already going.

export const SopNodeStatusSchema = z.enum([
  /** Waiting for upstream nodes. */
  "pending",
  /** Upstream done; waits for its workspace to be free (one node per workspace across runs, PRD F-FLOW-9). */
  "ready",
  /** Task sent to the executing session. */
  "running",
  /** Reported done, waiting for the user's approval; or a human node waiting for the user. */
  "awaiting_approval",
  "done",
  /** Optional node skipped by the user (F-CHAT-13). */
  "skipped",
]);
export type SopNodeStatus = z.infer<typeof SopNodeStatusSchema>;

export const ExecutorSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session"), agentId: z.string().min(1), title: z.string().optional() }),
  z.object({ type: z.literal("human"), who: z.string().optional() }),
]);
export type Executor = z.infer<typeof ExecutorSchema>;

export const ChecklistAnswerSchema = z.object({ item: z.string(), done: z.boolean(), note: z.string().optional() });
export type ChecklistAnswer = z.infer<typeof ChecklistAnswerSchema>;

export const SopNodeStateSchema = z.object({
  status: SopNodeStatusSchema,
  /** How many times the node was dispatched. */
  attempts: z.number().int().nonnegative().default(0),
  /** How many times the node was sent back for rework (limited by the SOP's maxRejects). */
  rejects: z.number().int().nonnegative().default(0),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  summary: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
  checklist: z.array(ChecklistAnswerSchema).default([]),
  /** Why it was sent back; delivered with the next dispatch. */
  feedback: z.string().optional(),
  /** Completed by the user instead of the executor (F-CHAT-13 「标记完成」). */
  manual: z.boolean().optional(),
  /** Turns that ended without a report since the last dispatch (one reminder, then needs a human). */
  nudges: z.number().int().nonnegative().default(0),
});
export type SopNodeState = z.infer<typeof SopNodeStateSchema>;

export const AttentionSchema = z.object({
  id: z.string(),
  /** Node the problem is about; the card goes to its executing session. Absent = about the whole run. */
  nodeId: z.string().optional(),
  reason: z.string(),
  /** A rework stopped by maxRejects; 「重试」/「交给 X」 carries it out with fresh counters. */
  rework: z.object({ targets: z.array(z.string()), feedback: z.string() }).optional(),
  at: z.string(),
});
export type Attention = z.infer<typeof AttentionSchema>;

export const SopQuestionSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  agentId: z.string(),
  text: z.string(),
  at: z.string(),
  answer: z.string().optional(),
  answeredAt: z.string().optional(),
});
export type SopQuestion = z.infer<typeof SopQuestionSchema>;

export const SopRunStatusSchema = z.enum(["running", "paused", "needs_human", "completed", "aborted"]);
export type SopRunStatus = z.infer<typeof SopRunStatusSchema>;

export const SopRunSchema = z.object({
  id: z.string(),
  mode: z.literal("sop"),
  title: z.string(),
  featureSlug: z.string(),
  sop: z.object({ id: z.string(), version: z.string(), snapshot: SopFileSchema }),
  params: z.record(z.string(), z.string()).default({}),
  /** node id → who executes it. AI nodes: a session in the node's workspace; human nodes: the user. */
  assignments: z.record(z.string(), ExecutorSchema),
  /** needs_human while `attention` is not empty (unless paused / ended). */
  status: SopRunStatusSchema,
  /**
   * Open "需要你介入" items (F-CHAT-13). Only the node an item is about is locked; other branches go on
   * (review-closure-2 X4). Each item is cleared by an intervention on that node, or 「继续」 for run-level items.
   */
  attention: z.array(AttentionSchema).default([]),
  /** Questions from node sessions (workflow_ask), answered by the user (review-closure-2 Y3). */
  questions: z.array(SopQuestionSchema).default([]),
  /** The session that started the run (usually the project root session); fallback for cards. */
  startedBy: z.string().optional(),
  nodes: z.record(z.string(), SopNodeStateSchema),
  bugs: z.array(BugSchema).default([]),
  bugSeq: z.number().int().nonnegative().default(0),
  /** Rework rounds (each rework report starts a new loop); bugs remember the loop they were found in. */
  loop: z.number().int().nonnegative().default(0),
  createdAt: z.string(),
  updatedAt: z.string(),
  endedAt: z.string().optional(),
});
export type SopRun = z.infer<typeof SopRunSchema>;

export const SopEventSchema = z.object({
  at: z.string(),
  runId: z.string(),
  level: EventLevelSchema,
  type: z.string(),
  nodeId: z.string().optional(),
  message: z.string(),
});
export type SopEvent = z.infer<typeof SopEventSchema>;
