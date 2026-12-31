import type { ReportedBug } from "../shared/model";
import { upstreamMap, type SopFile, type SopNode } from "../shared/sop";
import type { Attention, ChecklistAnswer, Executor, SopEvent, SopNodeState, SopQuestion, SopRun } from "../shared/sop-run";
import { mergeBugs } from "./engine";

// SOP run state machine (CR-004 ①b). Pure: every transition returns the next run plus effects for the
// dispatcher and events for the log. Starting a ready node is a separate step (`startNode`) because the
// one-node-per-workspace rule spans runs; `pickStartable` decides across all open runs of a project.

export type SopEffect =
  /** Node may start once its workspace is free (scheduler calls startNode). */
  | { kind: "node_ready"; nodeId: string }
  /** Send the node task to its executing session. */
  | { kind: "dispatch"; nodeId: string; agentId: string; feedback?: string }
  /** Tell the user a node waits for them (human node, or approval after an AI node); `updated` = delivery replaced. */
  | { kind: "await_human"; nodeId: string; updated?: boolean }
  /** Post the "需要你介入" card (F-CHAT-13). */
  | { kind: "needs_human"; nodeId?: string; reason: string }
  | { kind: "completed" }
  /** Stop the executing sessions' current turns (pause / abort). */
  | { kind: "stop"; agentIds: string[] }
  /** Remind a session that its turn ended without a report. */
  | { kind: "nudge"; nodeId: string; agentId: string }
  /** A node session asked something; show it to the user (总控会话 + 待我处理). */
  | { kind: "question"; questionId: string }
  /** Deliver the user's answer to the session that asked. */
  | { kind: "answer"; questionId: string; agentId: string };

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
  startedBy?: string;
}

/** Problems that stop a run from starting: missing parameters or executors. Empty = can start. */
export function startProblems(sop: SopFile, params: Record<string, string>, assignments: Record<string, Executor>): string[] {
  const problems: string[] = [];
  for (const p of sop.params) if (p.required && !params[p.id]?.trim()) problems.push(`缺少参数「${p.label}」（键名 ${p.id}）`);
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
  for (const n of input.sop.nodes) nodes[n.id] = { status: "pending", attempts: 0, rejects: 0, artifacts: [], checklist: [], nudges: 0 };
  const run: SopRun = {
    id: input.id,
    mode: "sop",
    title: input.title,
    featureSlug: input.featureSlug,
    sop: { id: input.sop.id, version: input.sop.version, snapshot: input.sop },
    params: input.params,
    assignments: input.assignments,
    status: "running",
    attention: [],
    questions: [],
    ...(input.startedBy ? { startedBy: input.startedBy } : {}),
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
    next = { ...next, status: "completed", endedAt: now };
    effects.push({ kind: "completed" });
    events.push(ev(next, now, "ok", "run.completed", "运行完成"));
  }
  return { run: touch(next, now), effects, events };
}

/** Nodes with an open "需要你介入" item are locked; everything else keeps going (review-closure-2 X4). */
const lockedNodes = (run: SopRun) => new Set(run.attention.flatMap((a) => (a.nodeId ? [a.nodeId] : [])));

/** Keeps `status` in step with the attention list. */
function withAttention(run: SopRun, attention: Attention[]): SopRun {
  const status = run.status === "running" || run.status === "needs_human" ? (attention.length ? "needs_human" : "running") : run.status;
  return { ...run, attention, status };
}

/** Starts a ready node: marks it running and dispatches to its session. The scheduler checks the workspace is free. */
export function startNode(run: SopRun, nodeId: string, now: string): SopTransition {
  requireStatus(run, ["running", "needs_human"]);
  const node = nodeOf(run, nodeId);
  const state = run.nodes[nodeId];
  if (state?.status !== "ready") fail(`节点「${node.name}」现在不能开始（${state?.status ?? "不存在"}）`);
  if (lockedNodes(run).has(nodeId)) fail(`节点「${node.name}」在等你介入`);
  const executor = run.assignments[nodeId];
  if (executor?.type !== "session") fail(`节点「${node.name}」没有执行会话`);
  const { agentId, title } = executor as Extract<Executor, { type: "session" }>;
  const next = setNode(run, nodeId, { status: "running", attempts: state!.attempts + 1, nudges: 0, startedAt: now, endedAt: undefined });
  return {
    run: touch(next, now),
    effects: [{ kind: "dispatch", nodeId, agentId, ...(state!.feedback ? { feedback: state!.feedback } : {}) }],
    events: [ev(next, now, "info", "node.dispatched", `派发「${node.name}」→ ${title ?? agentId}`, nodeId)],
  };
}

/**
 * Which ready nodes can start now: at most one running node per workspace directory across all runs of the
 * project (PRD F-FLOW-9, review B11), first come first served (review-closure-2 Y5). Runs waiting for a human
 * keep going except for the locked nodes.
 */
export function pickStartable(runs: SopRun[]): { runId: string; nodeId: string }[] {
  const busy = new Set<string>();
  const open = runs.filter((r) => r.status === "running" || r.status === "paused" || r.status === "needs_human");
  for (const r of open)
    for (const n of r.sop.snapshot.nodes) if (n.workspace && r.nodes[n.id]?.status === "running") busy.add(n.workspace.path);
  const picked: { runId: string; nodeId: string }[] = [];
  for (const r of [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    if (r.status === "paused") continue;
    const locked = lockedNodes(r);
    for (const n of r.sop.snapshot.nodes) {
      if (!n.workspace || r.nodes[n.id]?.status !== "ready" || locked.has(n.id) || busy.has(n.workspace.path)) continue;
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

const isOpenSevere = (b: SopRun["bugs"][number]) => (b.severity === "P0" || b.severity === "P1") && (b.status === "open" || b.status === "reopened");

/** Problems that make the plugin refuse a report (PRD 4.10 汇报校验). Empty = accepted. */
export function reportProblems(run: SopRun, report: NodeReport, ctx: ReportContext): string[] {
  const node = run.sop.snapshot.nodes.find((n) => n.id === report.nodeId);
  if (!node) return [`节点「${report.nodeId}」不在这次运行里`];
  const state = run.nodes[node.id];
  const resubmit = state?.status === "awaiting_approval" && Boolean(node.workspace) && report.status === "done";
  if (state?.status !== "running" && !resubmit) return [`节点「${node.name}」现在不在进行中（${state?.status}），不能汇报`];
  if (lockedNodes(run).has(node.id)) return [`节点「${node.name}」在等用户介入，先按用户的决定处理`];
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
    // A gatekeeper (a node that may send work back) cannot pass while bugs it is responsible for are open (Y8).
    const open = run.bugs.filter((b) => isOpenSevere(b) && node.rejectTo.includes(b.platform));
    if (open.length) problems.push(`还有未关闭的 P0/P1 bug：${open.map((b) => `${b.id} ${b.title}`).join("、")}。先打回修复，或用 workflow_report_bugs 更新它们的状态`);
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
  const fromBugs = run.bugs.filter(isOpenSevere).map((b) => b.platform);
  return [...new Set(fromBugs)].filter((t) => allowed.has(t));
}

export function reportNode(run: SopRun, report: NodeReport, ctx: ReportContext, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const problems = reportProblems(run, report, ctx);
  if (problems.length) fail(`还不能完成这个节点：${problems.join("；")}。补完后再汇报。`);
  const node = nodeOf(run, report.nodeId);
  if (report.status === "rework") {
    const targets = reworkTargets(run, node, report.reworkTo);
    const withLoop: SopRun = { ...run, loop: run.loop + 1 };
    return sendBack(withLoop, node, targets, report.reason || report.summary, now, `「${node.name}」打回`);
  }
  const fields: Partial<SopNodeState> = { summary: report.summary, artifacts: report.artifacts, checklist: report.checklist, feedback: undefined };
  if (run.nodes[node.id]?.status === "awaiting_approval") {
    const next = setNode(run, node.id, fields);
    return {
      run: touch(next, now),
      effects: [{ kind: "await_human", nodeId: node.id, updated: true }],
      events: [ev(next, now, "info", "node.resubmitted", `「${node.name}」更新了交付，等你重新确认：${report.summary}`, node.id)],
    };
  }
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
 * Sends `targets` back for rework with feedback. Targets become ready again; every other node downstream of a
 * target that has already started goes back to pending (review-closure-2 Y2), and those still running are stopped.
 * A target sent back more than maxRejects times opens an attention item on `from` instead.
 */
function sendBack(run: SopRun, from: SopNode, targets: string[], feedback: string, now: string, label: string): SopTransition {
  const max = run.sop.snapshot.maxRejects;
  const over = targets.find((t) => (run.nodes[t]?.rejects ?? 0) + 1 > max);
  if (over) {
    const reason = `打回「${nodeOf(run, over).name}」已达 ${max} 次（上限 ${max}）：${feedback}`;
    const item: Attention = { id: attentionId(run, now), nodeId: from.id, reason, rework: { targets, feedback }, at: now };
    const stopped = touch(withAttention(run, [...run.attention, item]), now);
    return { run: stopped, effects: [{ kind: "needs_human", nodeId: from.id, reason }], events: [ev(stopped, now, "error", "run.needs_human", reason, from.id)] };
  }
  const up = upstreamMap(run.sop.snapshot.nodes);
  const downstream = run.sop.snapshot.nodes.filter((n) => !targets.includes(n.id) && targets.some((t) => up.get(n.id)?.has(t)));
  let next = run;
  const stop: string[] = [];
  for (const n of downstream) {
    const st = next.nodes[n.id]!.status;
    if (st === "pending" || st === "skipped") continue;
    if (st === "running") {
      const a = next.assignments[n.id];
      if (a?.type === "session" && n.id !== from.id) stop.push(a.agentId);
    }
    next = setNode(next, n.id, { status: "pending", endedAt: undefined });
  }
  const effects: SopEffect[] = stop.length ? [{ kind: "stop", agentIds: [...new Set(stop)] }] : [];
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

/** Opens an attention item (executor gone, dispatch failed, no response…). `nodeId` absent = about the whole run. */
export function markNeedsHuman(run: SopRun, nodeId: string | undefined, reason: string, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  if (nodeId) nodeOf(run, nodeId);
  const item: Attention = { id: attentionId(run, now), ...(nodeId ? { nodeId } : {}), reason, at: now };
  const next = touch(withAttention(run, [...run.attention, item]), now);
  return { run: next, effects: [{ kind: "needs_human", nodeId, reason }], events: [ev(next, now, "error", "run.needs_human", reason, nodeId)] };
}

export type Intervention =
  | { action: "retry"; nodeId: string }
  | { action: "reassign"; nodeId: string; executor: Executor }
  | { action: "complete"; nodeId: string; note: string }
  | { action: "skip"; nodeId: string }
  /** Clears run-level attention items (not about a node), review-closure-2 Y4. */
  | { action: "continue" }
  | { action: "abort" };

/**
 * The user's reply in the run's session (重试 / 交给 X / 标记完成 / 跳过 / 继续 / 中止运行); the plugin checks the
 * reply first. Only the attention item the action is about is cleared (review-closure-2 X1).
 */
export function intervene(run: SopRun, input: Intervention, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  if (input.action === "abort") return abortSopRun(run, now);
  if (input.action === "continue") {
    const left = run.attention.filter((a) => a.nodeId);
    if (left.length === run.attention.length) fail("没有需要「继续」的事项");
    const next = touch(withAttention(run, left), now);
    return advance(next, now, [], [ev(next, now, "info", "run.continued", "按你的决定继续")]);
  }
  const node = nodeOf(run, input.nodeId);
  const state = run.nodes[node.id]!;
  const about = (a: Attention) => a.nodeId === node.id || (a.rework?.targets.includes(node.id) ?? false);
  const item = run.attention.find(about);
  const rest = run.attention.filter((a) => a !== item);

  // A rework stopped at the limit: 「重试」 or 「交给 X」 carries it out with fresh counters.
  if (item?.rework && (input.action === "retry" || input.action === "reassign")) {
    if (input.action === "reassign" && !item.rework.targets.includes(node.id)) fail(`「交给」要指定被打回的节点：${item.rework.targets.map((t) => nodeOf(run, t).name).join("、")}`);
    let next = withAttention(run, rest);
    if (input.action === "reassign") next = { ...next, assignments: { ...next.assignments, [node.id]: sessionOnly(node, input.executor) } };
    for (const t of item.rework.targets) next = setNode(next, t, { rejects: 0 });
    return sendBack(next, nodeOf(run, item.nodeId!), item.rework.targets, item.rework.feedback, now, "按你的决定");
  }
  if (state.status === "done" || state.status === "skipped") fail(`「${node.name}」已经结束`);
  const cleared = withAttention(run, rest);
  switch (input.action) {
    case "retry": {
      if (!node.workspace) fail(`「${node.name}」是人工节点，不需要重试`);
      if (state.status === "pending") fail(`「${node.name}」还没轮到，不需要重试`);
      // A fresh attempt: the reject counter starts over so the run can go on after the user's decision.
      const next = setNode(cleared, node.id, { status: "ready", rejects: 0 });
      return { run: touch(next, now), effects: [{ kind: "node_ready", nodeId: node.id }], events: [ev(next, now, "info", "node.retry", `重试「${node.name}」`, node.id)] };
    }
    case "reassign": {
      const executor = sessionOnly(node, input.executor);
      const who = executor.type === "session" ? executor.title ?? executor.agentId : "";
      const assigned: SopRun = { ...cleared, assignments: { ...cleared.assignments, [node.id]: executor } };
      // Not reached yet: only the executor changes; it starts when its upstream is done (review-closure-2 X2).
      if (state.status === "pending") return { run: touch(assigned, now), effects: [], events: [ev(assigned, now, "info", "node.reassigned", `「${node.name}」以后交给 ${who}`, node.id)] };
      const next = setNode(assigned, node.id, { status: "ready", rejects: 0 });
      const stop: SopEffect[] = state.status === "running" && run.assignments[node.id]?.type === "session" ? [{ kind: "stop", agentIds: [(run.assignments[node.id] as { agentId: string }).agentId] }] : [];
      return { run: touch(next, now), effects: [...stop, { kind: "node_ready", nodeId: node.id }], events: [ev(next, now, "info", "node.reassigned", `「${node.name}」交给 ${who}`, node.id)] };
    }
    case "complete": {
      if (!input.note.trim()) fail("标记完成要写说明");
      const done = setNode(cleared, node.id, { status: "done", manual: true, summary: input.note, feedback: undefined, endedAt: now });
      return advance(done, now, [], [ev(done, now, "warn", "node.completed_manually", `「${node.name}」由你标记完成：${input.note}`, node.id)]);
    }
    case "skip": {
      if (!node.optional) fail(`「${node.name}」不是可选节点，不能跳过`);
      const skipped = setNode(cleared, node.id, { status: "skipped", endedAt: now });
      return advance(skipped, now, [], [ev(skipped, now, "warn", "node.skipped", `跳过「${node.name}」`, node.id)]);
    }
  }
}

function sessionOnly(node: SopNode, executor: Executor): Executor {
  if (!node.workspace || executor.type !== "session") fail(`「${node.name}」只能交给它工作区里的会话`);
  return executor;
}

/**
 * Changing a running run's snapshot (F-CHAT-11): only existing nodes may change — no nodes added or removed and
 * no workspace moved, because workspaces cannot be created while runs are open (review-closure-2 X8).
 */
export function runtimeChangeProblems(run: SopRun, next: SopFile): string[] {
  const before = new Map(run.sop.snapshot.nodes.map((n) => [n.id, n]));
  const after = new Map(next.nodes.map((n) => [n.id, n]));
  const problems: string[] = [];
  for (const id of after.keys()) if (!before.has(id)) problems.push(`运行中不能新增节点「${after.get(id)!.name}」：请在运行结束后升级工程的流程`);
  for (const [id, n] of before) {
    const m = after.get(id);
    if (!m) problems.push(`运行中不能删除节点「${n.name}」`);
    else if ((n.workspace?.path ?? "") !== (m.workspace?.path ?? "")) problems.push(`运行中不能改「${n.name}」的工作区目录`);
  }
  return problems;
}

export function applyRuntimeChange(run: SopRun, next: SopFile, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const problems = runtimeChangeProblems(run, next);
  if (problems.length) fail(problems.join("；"));
  const changed = touch({ ...run, sop: { ...run.sop, snapshot: next } }, now);
  return advance(changed, now, [], [ev(changed, now, "info", "run.sop_changed", "已按你的确认修改这次运行的流程")]);
}

// ---------------------------------------------------------------------------
// Session signals: turn ended, blocked, questions (F-CHAT-13, review-closure-2 Y3, Z3)
// ---------------------------------------------------------------------------

/**
 * A node this session may report on: the one it is running, or — after answering a question — one it delivered that
 * still waits for the user's approval (the delivery is replaced and the user asked to look again).
 */
export function reportableNodeOf(run: SopRun, agentId: string, nodeId: string): SopNode | null {
  const n = run.sop.snapshot.nodes.find((x) => x.id === nodeId);
  const a = n ? run.assignments[n.id] : undefined;
  if (!n || a?.type !== "session" || a.agentId !== agentId) return null;
  const st = run.nodes[n.id]?.status;
  return st === "running" || (st === "awaiting_approval" && n.workspace) ? n : null;
}

/** The running node a session is working on in this run, if any. */
export function runningNodeOf(run: SopRun, agentId: string): SopNode | null {
  for (const n of run.sop.snapshot.nodes) {
    const a = run.assignments[n.id];
    if (run.nodes[n.id]?.status === "running" && a?.type === "session" && a.agentId === agentId) return n;
  }
  return null;
}

/**
 * A session's turn ended while its node is still running and unreported: remind once, the second time open an
 * attention item (review-closure-2 Z3). Locked nodes and other states are left alone.
 */
export function turnEnded(run: SopRun, agentId: string, now: string): SopTransition | null {
  if (run.status !== "running" && run.status !== "needs_human") return null;
  const node = runningNodeOf(run, agentId);
  if (!node || lockedNodes(run).has(node.id)) return null;
  const nudges = run.nodes[node.id]!.nudges + 1;
  const next = setNode(run, node.id, { nudges });
  if (nudges === 1)
    return { run: touch(next, now), effects: [{ kind: "nudge", nodeId: node.id, agentId }], events: [ev(next, now, "warn", "node.nudged", `「${node.name}」回合结束但没有汇报，已提醒`, node.id)] };
  return markNeedsHuman(next, node.id, `「${node.name}」的会话连续 ${nudges} 次回合结束都没有汇报`, now);
}

/** workflow_block: the session cannot go on; the node waits for the user. */
export function blockNode(run: SopRun, nodeId: string, agentId: string, reason: string, now: string): SopTransition {
  const node = nodeOf(run, nodeId);
  const a = run.assignments[nodeId];
  if (run.nodes[nodeId]?.status !== "running" || a?.type !== "session" || a.agentId !== agentId) fail(`节点「${node.name}」不是这个会话正在做的`);
  if (!reason.trim()) fail("请写明卡在哪里");
  return markNeedsHuman(run, nodeId, `「${node.name}」做不下去：${reason}`, now);
}

/** workflow_ask: the question goes to the user; the session keeps working. */
export function askQuestion(run: SopRun, nodeId: string, agentId: string, text: string, now: string): SopTransition {
  const node = nodeOf(run, nodeId);
  const a = run.assignments[nodeId];
  if (run.nodes[nodeId]?.status !== "running" || a?.type !== "session" || a.agentId !== agentId) fail(`节点「${node.name}」不是这个会话正在做的`);
  if (!text.trim()) fail("问题不能为空");
  const q: SopQuestion = { id: `Q-${String(run.questions.length + 1).padStart(3, "0")}`, nodeId, agentId, text: text.trim(), at: now };
  const next = touch({ ...run, questions: [...run.questions, q] }, now);
  return { run: next, effects: [{ kind: "question", questionId: q.id }], events: [ev(next, now, "info", "node.question", `「${node.name}」提问 ${q.id}：${q.text}`, nodeId)] };
}

export function answerQuestion(run: SopRun, questionId: string, answer: string, now: string): SopTransition {
  const q = run.questions.find((x) => x.id === questionId) ?? fail(`没有问题 ${questionId}`);
  if (q.answer !== undefined) fail(`问题 ${questionId} 已经回答过了`);
  if (!answer.trim()) fail("回答不能为空");
  const next = touch({ ...run, questions: run.questions.map((x) => (x.id === questionId ? { ...x, answer: answer.trim(), answeredAt: now } : x)) }, now);
  return { run: next, effects: [{ kind: "answer", questionId, agentId: q.agentId }], events: [ev(next, now, "info", "node.answered", `已回答 ${questionId}`, q.nodeId)] };
}

export function pauseSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["running", "needs_human"]);
  const next = touch({ ...run, status: "paused" }, now);
  return { run: next, effects: [{ kind: "stop", agentIds: runningAgents(run) }], events: [ev(next, now, "info", "run.paused", "运行已暂停")] };
}

export function resumeSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["paused"]);
  const next = touch({ ...run, status: run.attention.length ? "needs_human" : "running" }, now);
  // Nodes that were running when paused had their turns stopped: dispatch them again.
  const effects: SopEffect[] = [];
  let out = next;
  const locked = lockedNodes(run);
  for (const n of run.sop.snapshot.nodes) if (run.nodes[n.id]?.status === "running" && !locked.has(n.id)) {
    out = setNode(out, n.id, { status: "ready" });
    effects.push({ kind: "node_ready", nodeId: n.id });
  }
  return advance(out, now, effects, [ev(out, now, "info", "run.resumed", "运行继续")]);
}

export function abortSopRun(run: SopRun, now: string): SopTransition {
  requireStatus(run, ["running", "paused", "needs_human"]);
  const next = touch({ ...run, status: "aborted", endedAt: now, attention: [] }, now);
  return { run: next, effects: [{ kind: "stop", agentIds: runningAgents(run) }], events: [ev(next, now, "warn", "run.aborted", "运行已中止")] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function attentionId(run: SopRun, now: string): string {
  return `A-${now.replace(/\D/g, "").slice(-12)}-${run.attention.length + 1}`;
}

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
