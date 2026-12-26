import type { ReportedBug } from "../shared/model";
import { upstreamMap, type SopFile, type SopNode } from "../shared/sop";
import type { ChecklistAnswer, Executor, SopEvent, SopNodeState, SopRun } from "../shared/sop-run";
import { mergeBugs } from "./engine";

// SOP run state machine (CR-004 ①b). Pure: every transition returns the next run plus effects for the
// dispatcher and events for the log. Starting a ready node is a separate step (`startNode`) because the
// one-node-per-workspace rule spans runs; `pickStartable` decides across all open runs of a project.

export type SopEffect =
  /** Node may start once its workspace is free (scheduler calls startNode). */
  | { kind: "node_ready"; nodeId: string }
  /** Send the node task to its executing session. */
  | { kind: "dispatch"; nodeId: string; agentId: string; feedback?: string }
  /** Tell the user a node waits for them (human node, or approval after an AI node). */
  | { kind: "await_human"; nodeId: string }
  /** Post the "需要你介入" card (F-CHAT-13). */
  | { kind: "needs_human"; nodeId?: string; reason: string }
  | { kind: "completed" }
  /** Stop the executing sessions' current turns (pause / abort). */
  | { kind: "stop"; agentIds: string[] };

export interface SopTransition {
  run: SopRun;
  effects: SopEffect[];
  events: SopEvent[];
}

export class SopEngineError extends Error {}

const fail = (message: string): never => {
  throw new SopEngineError(message);
};

// ---------------------------------------------------------------------------
// Creating a run
// ---------------------------------------------------------------------------

export interface CreateSopRunInput {
  id: string;
  title: string;
  featureSlug: string;
  /** The project's SOP copy, optional nodes already applied (selectOptionalNodes). */
  sop: SopFile;
  params: Record<string, string>;
  assignments: Record<string, Executor>;
  now: string;
}

/** Problems that stop a run from starting: missing parameters or executors. Empty = can start. */
export function startProblems(sop: SopFile, params: Record<string, string>, assignments: Record<string, Executor>): string[] {
  const problems: string[] = [];
  for (const p of sop.params) if (p.required && !params[p.id]?.trim()) problems.push(`缺少参数「${p.label}」`);
  for (const n of sop.nodes) {
    const a = assignments[n.id];
    if (n.workspace) {
      if (!a || a.type !== "session") problems.push(`节点「${n.name}」（${n.workspace.path}/）还没有指派执行会话`);
    } else if (!a || a.type !== "human") problems.push(`人工节点「${n.name}」要由人处理`);
  }
  return problems;
}

export function createSopRun(input: CreateSopRunInput): SopTransition {
  const problems = startProblems(input.sop, input.params, input.assignments);
  if (problems.length) fail(`无法启动：${problems.join("；")}`);
  const nodes: Record<string, SopNodeState> = {};
  for (const n of input.sop.nodes) nodes[n.id] = { status: "pending", attempts: 0, rejects: 0, artifacts: [], checklist: [] };
  const run: SopRun = {
    id: input.id,
    mode: "sop",
    title: input.title,
    featureSlug: input.featureSlug,
    sop: { id: input.sop.id, version: input.sop.version, snapshot: input.sop },
    params: input.params,
    assignments: input.assignments,
    status: "running",
    nodes,
    bugs: [],
    bugSeq: 0,
    loop: 0,
    createdAt: input.now,
    updatedAt: input.now,
  };
  const started = ev(run, input.now, "info", "run.started", `运行开始：${input.sop.name} v${input.sop.version}`);
  return advance(run, input.now, [], [started]);
}

// ---------------------------------------------------------------------------
// Advancing
// ---------------------------------------------------------------------------

const finished = (s: SopNodeState | undefined) => s?.status === "done" || s?.status === "skipped";

/** Moves every pending node whose upstream is finished to ready (AI) or awaiting_approval (human). */
function advance(run: SopRun, now: string, effects: SopEffect[], events: SopEvent[]): SopTransition {
  let next = run;
  for (const node of run.sop.snapshot.nodes) {
    const state = next.nodes[node.id];
    if (state?.status !== "pending" || !node.dependsOn.every((d) => finished(next.nodes[d]))) continue;
    if (node.workspace) {
      next = setNode(next, node.id, { status: "ready" });
      effects.push({ kind: "node_ready", nodeId: node.id });
    } else {
      next = setNode(next, node.id, { status: "awaiting_approval", startedAt: now });
      effects.push({ kind: "await_human", nodeId: node.id });
      events.push(ev(next, now, "info", "node.awaiting_human", `等你处理：${node.name}`, node.id));
    }
  }
  if (next.status === "running" && run.sop.snapshot.nodes.every((n) => finished(next.nodes[n.id]))) {
    next = { ...next, status: "completed", endedAt: now, statusReason: undefined, attentionNode: undefined };
    effects.push({ kind: "completed" });
    events.push(ev(next, now, "ok", "run.completed", "运行完成"));
  }
  return { run: touch(next, now), effects, events };
}

/** Starts a ready node: marks it running and dispatches to its session. The scheduler checks the workspace is free. */
export function startNode(run: SopRun, nodeId: string, now: string): SopTransition {
  requireStatus(run, ["running"]);
  const node = nodeOf(run, nodeId);
  const state = run.nodes[nodeId];
  if (state?.status !== "ready") fail(`节点「${node.name}」现在不能开始（${state?.status ?? "不存在"}）`);
  const executor = run.assignments[nodeId];
  if (executor?.type !== "session") fail(`节点「${node.name}」没有执行会话`);
  const { agentId, title } = executor as Extract<Executor, { type: "session" }>;
  const next = setNode(run, nodeId, { status: "running", attempts: state!.attempts + 1, startedAt: now, endedAt: undefined });
  return {
    run: touch(next, now),
    effects: [{ kind: "dispatch", nodeId, agentId, ...(state!.feedback ? { feedback: state!.feedback } : {}) }],
    events: [ev(next, now, "info", "node.dispatched", `派发「${node.name}」→ ${title ?? agentId}`, nodeId)],
  };
}

/**
 * Which ready nodes can start now: at most one running node per workspace directory across all runs of the
 * project (PRD F-FLOW-9, review B11). Older runs and earlier nodes go first.
 */
export function pickStartable(runs: SopRun[]): { runId: string; nodeId: string }[] {
  const busy = new Set<string>();
  const open = runs.filter((r) => r.status === "running" || r.status === "paused" || r.status === "needs_human");
  for (const r of open)
    for (const n of r.sop.snapshot.nodes) if (n.workspace && r.nodes[n.id]?.status === "running") busy.add(n.workspace.path);
  const picked: { runId: string; nodeId: string }[] = [];
  for (const r of [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (r.status !== "running") continue;
    for (const n of r.sop.snapshot.nodes) {
      if (!n.workspace || r.nodes[n.id]?.status !== "ready" || busy.has(n.workspace.path)) continue;
      busy.add(n.workspace.path);
      picked.push({ runId: r.id, nodeId: n.id });
    }
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Reports (workflow_report with nodeId)
// ---------------------------------------------------------------------------

export interface NodeReport {
  nodeId: string;
  /** Session that called the tool. */
  agentId: string;
  status: "done" | "rework";
  summary: string;
  /** Paths relative to the node's workspace directory. */
  artifacts: string[];
  checklist: ChecklistAnswer[];
  /** Rework: nodes to send back (must be in rejectTo). Empty = derive from open P0/P1 bugs. */
  reworkTo?: string[];
  reason?: string;
}

/** File checks are injected so the engine stays pure. Paths are relative to the project root. */
export interface ReportContext {
  exists: (projectRelativePath: string) => boolean;
}

/** Problems that make the plugin refuse a report (PRD 4.10 汇报校验). Empty = accepted. */
export function reportProblems(run: SopRun, report: NodeReport, ctx: ReportContext): string[] {
  const node = run.sop.snapshot.nodes.find((n) => n.id === report.nodeId);
  if (!node) return [`节点「${report.nodeId}」不在这次运行里`];
  const state = run.nodes[node.id];
  if (state?.status !== "running") return [`节点「${node.name}」现在不在进行中（${state?.status}），不能汇报`];
  const executor = run.assignments[node.id];
  if (executor?.type !== "session" || executor.agentId !== report.agentId) return [`节点「${node.name}」不是派给这个会话的`];
  const problems: string[] = [];
  const ws = node.workspace!.path.replace(/\/+$/, "");
  if (report.status === "done") {
    for (const o of node.outputs) if (!ctx.exists(`${ws}/${o.path}`)) problems.push(`产出 ${o.path} 不存在`);
    for (const a of report.artifacts) {
      if (a.startsWith("/") || a.split("/").includes("..")) problems.push(`产出 ${a} 不在本工作区目录内`);
      else if (!ctx.exists(`${ws}/${a}`)) problems.push(`产出 ${a} 不存在`);
    }
    node.checklist.forEach((item, i) => {
      if (!report.checklist.some((c) => c.item === item)) problems.push(`检查清单第 ${i + 1} 项「${item}」没有回答`);
    });
  } else {
    const targets = reworkTargets(run, node, report.reworkTo);
    if (targets.length === 0) problems.push(node.rejectTo.length ? "没有可以打回的节点：请写明打回哪个节点（rejectTo），或先用 workflow_report_bugs 提交所属节点的 P0/P1 bug" : `节点「${node.name}」不能打回`);
    for (const t of report.reworkTo ?? []) if (!node.rejectTo.includes(t)) problems.push(`「${t}」不在本节点可打回的范围（${node.rejectTo.join("、") || "无"}）`);
  }
  return problems;
}

/** Explicit targets, or the nodes owning open P0/P1 bugs (bug.platform = node id), limited to rejectTo. */
function reworkTargets(run: SopRun, node: SopNode, explicit?: string[]): string[] {
  const allowed = new Set(node.rejectTo.filter((id) => run.nodes[id]));
  if (explicit?.length) return explicit.filter((t) => allowed.has(t));
  const fromBugs = run.bugs.filter((b) => (b.severity === "P0" || b.severity === "P1") && (b.status === "open" || b.status === "reopened")).map((b) => b.platform);
  return [...new Set(fromBugs)].filter((t) => allowed.has(t));
}

export function reportNode(run: SopRun, report: NodeReport, ctx: ReportContext, now: string): SopTransition {
  requireStatus(run, ["running", "paused"]);
  const problems = reportProblems(run, report, ctx);
  if (problems.length) fail(`还不能完成这个节点：${problems.join("；")}。补完后再汇报。`);
  const node = nodeOf(run, report.nodeId);
  if (report.status === "rework") {
    const targets = reworkTargets(run, node, report.reworkTo);
    const withLoop: SopRun = { ...run, loop: run.loop + 1 };
    return sendBack(withLoop, node, targets, report.reason || report.summary, now, `「${node.name}」打回`);
  }
  const fields: Partial<SopNodeState> = { summary: report.summary, artifacts: report.artifacts, checklist: report.checklist, feedback: undefined };
  if (node.approval === "human") {
    const next = setNode(run, node.id, { ...fields, status: "awaiting_approval" });
    return {
      run: touch(next, now),
      effects: [{ kind: "await_human", nodeId: node.id }],
      events: [ev(next, now, "info", "node.awaiting_approval", `「${node.name}」已完成，等你确认`, node.id)],
    };
  }
  const done = setNode(run, node.id, { ...fields, status: "done", endedAt: now });
  return advance(done, now, [], [ev(done, now, "ok", "node.done", `「${node.name}」完成：${report.summary}`, node.id)]);
}

export function reportBugs(run: SopRun, nodeId: string, bugs: ReportedBug[], now: string): SopRun {
  const node = nodeOf(run, nodeId);
  if (run.nodes[nodeId]?.status !== "running") fail(`节点「${node.name}」现在不在进行中，不能提交 bug`);
  return touch(mergeBugs(run, bugs, nodeId, now), now);
}

// ---------------------------------------------------------------------------
// Human decisions
// ---------------------------------------------------------------------------

export function approveNode(run: SopRun, nodeId: string, now: string, note?: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const node = nodeOf(run, nodeId);
  if (run.nodes[nodeId]?.status !== "awaiting_approval") fail(`「${node.name}」现在不需要确认`);
  const done = setNode(run, nodeId, { status: "done", endedAt: now, ...(note ? { summary: note } : {}) });
  return advance(done, now, [], [ev(done, now, "ok", "node.approved", `已通过：${node.name}`, nodeId)]);
}

/** The user sends an approval back (人工节点打回): `to` must be in the node's rejectTo. */
export function rejectNode(run: SopRun, nodeId: string, to: string, feedback: string, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const node = nodeOf(run, nodeId);
  if (run.nodes[nodeId]?.status !== "awaiting_approval") fail(`「${node.name}」现在不需要确认`);
  if (!node.rejectTo.includes(to)) fail(`「${node.name}」只能打回到：${node.rejectTo.map((id) => nodeOf(run, id).name).join("、") || "（不能打回）"}`);
  if (!feedback.trim()) fail("打回要写意见");
  return sendBack(run, node, [to], feedback, now, `「${node.name}」被你打回`);
}

/**
 * Sends `targets` back for rework with feedback. Targets become ready again; every node on a path from a target
 * to `from` (including `from`) goes back to pending. A target sent back more than maxRejects times stops the run
 * for a human instead.
 */
function sendBack(run: SopRun, from: SopNode, targets: string[], feedback: string, now: string, label: string): SopTransition {
  const max = run.sop.snapshot.maxRejects;
  const over = targets.find((t) => (run.nodes[t]?.rejects ?? 0) + 1 > max);
  if (over) {
    const reason = `打回「${nodeOf(run, over).name}」已达 ${max} 次（上限 ${max}）：${feedback}`;
    const stopped = touch({ ...run, status: "needs_human", statusReason: reason, attentionNode: from.id, pendingRework: { from: from.id, targets, feedback } }, now);
    return { run: stopped, effects: [{ kind: "needs_human", nodeId: from.id, reason }], events: [ev(stopped, now, "error", "run.needs_human", reason, from.id)] };
  }
  const up = upstreamMap(run.sop.snapshot.nodes);
  const between = run.sop.snapshot.nodes.filter((n) => n.id === from.id || ((up.get(from.id)?.has(n.id) ?? false) && targets.some((t) => up.get(n.id)?.has(t))));
  let next = run;
  for (const n of between) if (!targets.includes(n.id)) next = setNode(next, n.id, { status: "pending", endedAt: undefined });
  const effects: SopEffect[] = [];
  for (const t of targets) {
    const state = next.nodes[t]!;
    next = setNode(next, t, { status: "ready", rejects: state.rejects + 1, feedback, endedAt: undefined });
    effects.push({ kind: "node_ready", nodeId: t });
  }
  const names = targets.map((t) => nodeOf(run, t).name).join("、");
  return { run: touch(next, now), effects, events: [ev(next, now, "warn", "node.rejected", `${label}到「${names}」：${feedback}`, from.id)] };
}

// ---------------------------------------------------------------------------
// Needs a human (F-CHAT-13) and run control
// ---------------------------------------------------------------------------

export function markNeedsHuman(run: SopRun, nodeId: string | undefined, reason: string, now: string): SopTransition {
  requireStatus(run, ["running", "paused"]);
  const next = touch({ ...run, status: "needs_human", statusReason: reason, attentionNode: nodeId }, now);
  return { run: next, effects: [{ kind: "needs_human", nodeId, reason }], events: [ev(next, now, "error", "run.needs_human", reason, nodeId)] };
}

export type Intervention =
  | { action: "retry"; nodeId: string }
  | { action: "reassign"; nodeId: string; executor: Executor }
  | { action: "complete"; nodeId: string; note: string }
  | { action: "skip"; nodeId: string }
  | { action: "abort" };

/** The user's reply in the run's session (重试 / 交给 X / 标记完成 / 跳过 / 中止运行). The plugin checks the reply first. */
export function intervene(run: SopRun, input: Intervention, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  if (input.action === "abort") return abortSopRun(run, now);
  const node = nodeOf(run, input.nodeId);
  const state = run.nodes[node.id]!;
  const resumed: SopRun = run.status === "needs_human" ? { ...run, status: "running", statusReason: undefined, attentionNode: undefined, pendingRework: undefined } : run;
  // A rework stopped at the limit: 「重试」 or 「交给 X」 carries it out with fresh counters.
  const pending = run.pendingRework;
  if (pending && (input.action === "retry" || input.action === "reassign") && (input.nodeId === pending.from || pending.targets.includes(input.nodeId))) {
    if (input.action === "reassign" && !pending.targets.includes(input.nodeId)) fail(`「交给」要指定被打回的节点：${pending.targets.map((t) => nodeOf(run, t).name).join("、")}`);
    let next = resumed;
    if (input.action === "reassign") {
      if (input.executor.type !== "session") fail(`「${node.name}」只能交给它工作区里的会话`);
      next = { ...next, assignments: { ...next.assignments, [input.nodeId]: input.executor } };
    }
    for (const t of pending.targets) next = setNode(next, t, { rejects: 0 });
    return sendBack(next, nodeOf(run, pending.from), pending.targets, pending.feedback, now, "按你的决定");
  }
  switch (input.action) {
    case "retry": {
      if (!node.workspace) fail(`「${node.name}」是人工节点，不需要重试`);
      if (state.status === "done" || state.status === "skipped") fail(`「${node.name}」已经结束`);
      // A fresh attempt: the reject counter starts over so the run can go on after the user's decision.
      const next = setNode(resumed, node.id, { status: "ready", rejects: 0 });
      return { run: touch(next, now), effects: [{ kind: "node_ready", nodeId: node.id }], events: [ev(next, now, "info", "node.retry", `重试「${node.name}」`, node.id)] };
    }
    case "reassign": {
      if (!node.workspace || input.executor.type !== "session") fail(`「${node.name}」只能交给它工作区里的会话`);
      if (state.status === "done" || state.status === "skipped") fail(`「${node.name}」已经结束`);
      const next = setNode({ ...resumed, assignments: { ...resumed.assignments, [node.id]: input.executor } }, node.id, { status: "ready", rejects: 0 });
      const who = input.executor.type === "session" ? input.executor.title ?? input.executor.agentId : "";
      return { run: touch(next, now), effects: [{ kind: "node_ready", nodeId: node.id }], events: [ev(next, now, "info", "node.reassigned", `「${node.name}」交给 ${who}`, node.id)] };
    }
    case "complete": {
      if (state.status === "done" || state.status === "skipped") fail(`「${node.name}」已经结束`);
      if (!input.note.trim()) fail("标记完成要写说明");
      const done = setNode(resumed, node.id, { status: "done", manual: true, summary: input.note, feedback: undefined, endedAt: now });
      return advance(done, now, [], [ev(done, now, "warn", "node.completed_manually", `「${node.name}」由你标记完成：${input.note}`, node.id)]);
    }
    case "skip": {
      if (!node.optional) fail(`「${node.name}」不是可选节点，不能跳过`);
      if (state.status === "done" || state.status === "skipped") fail(`「${node.name}」已经结束`);
      const skipped = setNode(resumed, node.id, { status: "skipped", endedAt: now });
      return advance(skipped, now, [], [ev(skipped, now, "warn", "node.skipped", `跳过「${node.name}」`, node.id)]);
    }
  }
}

export function pauseSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["running"]);
  const next = touch({ ...run, status: "paused" }, now);
  return { run: next, effects: [{ kind: "stop", agentIds: runningAgents(run) }], events: [ev(next, now, "info", "run.paused", "运行已暂停")] };
}

export function resumeSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["paused"]);
  const next = touch({ ...run, status: "running" }, now);
  // Nodes that were running when paused had their turns stopped: dispatch them again.
  const effects: SopEffect[] = [];
  let out = next;
  for (const n of run.sop.snapshot.nodes) if (run.nodes[n.id]?.status === "running") {
    out = setNode(out, n.id, { status: "ready" });
    effects.push({ kind: "node_ready", nodeId: n.id });
  }
  return advance(out, now, effects, [ev(out, now, "info", "run.resumed", "运行继续")]);
}

export function abortSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const next = touch({ ...run, status: "aborted", endedAt: now, attentionNode: undefined, pendingRework: undefined }, now);
  return { run: next, effects: [{ kind: "stop", agentIds: runningAgents(run) }], events: [ev(next, now, "warn", "run.aborted", "运行已中止")] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function runningAgents(run: SopRun): string[] {
  const ids = new Set<string>();
  for (const [id, s] of Object.entries(run.nodes)) {
    const a = run.assignments[id];
    if (s.status === "running" && a?.type === "session") ids.add(a.agentId);
  }
  return [...ids];
}

function nodeOf(run: SopRun, nodeId: string): SopNode {
  return run.sop.snapshot.nodes.find((n) => n.id === nodeId) ?? fail(`节点「${nodeId}」不在这次运行里`);
}

function requireStatus(run: SopRun, allowed: SopRun["status"][]): void {
  if (!allowed.includes(run.status)) fail(`运行「${run.title}」现在是${STATUS_NAMES[run.status]}，不能这样操作`);
}

const STATUS_NAMES: Record<SopRun["status"], string> = { running: "进行中", paused: "已暂停", needs_human: "需人工介入", completed: "已完成", aborted: "已中止" };

function setNode(run: SopRun, nodeId: string, patch: Partial<SopNodeState>): SopRun {
  return { ...run, nodes: { ...run.nodes, [nodeId]: { ...run.nodes[nodeId]!, ...patch } } };
}

const touch = (run: SopRun, now: string): SopRun => ({ ...run, updatedAt: now });

function ev(run: SopRun, at: string, level: SopEvent["level"], type: string, message: string, nodeId?: string): SopEvent {
  return { at, runId: run.id, level, type, message, ...(nodeId ? { nodeId } : {}) };
}
