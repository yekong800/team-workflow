import path from "node:path";
import { defineAgentTool, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { ReportedBugSchema, SeveritySchema, BugStatusSchema } from "../shared/model";
import type { Executor } from "../shared/sop-run";
import type { SessionListing } from "./sop-port";
import type { SopService } from "./sop-service";
import type { ScopeJudge } from "./sop-judge";

// Tools for sessions inside SOP projects (PRD 4.10, CR-004 ①b). Every session under the project directory gets them
// (A1). Node work (report / bugs / ask / block) is checked against the run state; the user's decisions (start /
// decide / intervene / abort) also need the user's own reply in this session (PRD 4.10 「回复核对」).

const TEXT = (text: string, structuredContent?: unknown): AgentToolResult => ({ text, structuredContent });
const FAIL = (text: string): AgentToolResult => ({ text, isError: true });
const err = (error: unknown) => FAIL(error instanceof Error ? error.message : String(error));

export const SOP_TOOL_NAMES = [
  "workflow_get_context",
  "workflow_report",
  "workflow_report_bugs",
  "workflow_ask",
  "workflow_block",
  "workflow_check_scope",
  "sop_list_sessions",
  "sop_start",
  "sop_decide",
  "sop_intervene",
  "sop_answer",
] as const;

export function createSopTools(service: SopService, listSessions: () => Promise<SessionListing[]>, judge?: ScopeJudge): AgentToolDefinition[] {
  const placeOf = async (cwd: string) => {
    const place = await service.placeOf(cwd);
    if (!place) throw new Error("当前会话不在绑定了流程的工程里");
    return place;
  };

  const getContext = defineAgentTool({
    name: "workflow_get_context",
    title: "查看流程进度",
    description: "查看你所在的工作区、正在做的节点、本工程进行中的运行和待介入事项。开始工作前、用户提到流程时、不确定下一步时先调用。",
    input: z.object({}),
    async execute(_input, { agent }) {
      try {
        return TEXT(await service.context(agent.id, agent.cwd));
      } catch (error) {
        return err(error);
      }
    },
  });

  const report = defineAgentTool({
    name: "workflow_report",
    title: "汇报节点",
    description: "做完派给你的 SOP 节点后汇报；节点已交付、在等用户确认时，如果改了产出，可以再调用一次重新交付。status=done：列出产出文件（相对本工作区目录）并逐项回答检查清单；status=rework：需要上游返工，写明原因，可用 reworkTo 指定打回的节点（不写则按未关闭的 P0/P1 bug 所属节点）。不合格时会返回原因，补完再报。",
    input: z.object({
      nodeId: z.string().describe("节点 id，见任务消息"),
      status: z.enum(["done", "rework"]).default("done"),
      summary: z.string().min(1).describe("一句话结论"),
      artifacts: z.array(z.string()).default([]).describe("产出文件，相对本工作区目录"),
      checklist: z.array(z.object({ item: z.string(), done: z.boolean(), note: z.string().optional() })).default([]).describe("逐项回答检查清单，item 与任务消息里的原文一致"),
      reworkTo: z.array(z.string()).optional(),
      reason: z.string().optional(),
    }),
    async execute(input, { agent }) {
      try {
        const run = await service.report(agent.id, input);
        const st = run.nodes[input.nodeId]?.status;
        if (input.status === "rework") return TEXT(`已打回，运行 ${run.id} 等返工完成后会回到这个节点。`);
        return TEXT(st === "awaiting_approval" ? "已汇报，这个节点要等用户确认；确认前不要再改产出。" : run.status === "completed" ? `已汇报，运行 ${run.id} 全部完成。` : "已汇报，节点完成，下游会自动开始。");
      } catch (error) {
        return err(error);
      }
    },
  });

  const reportBugs = defineAgentTool({
    name: "workflow_report_bugs",
    title: "提交 bug",
    description: "提交或更新 bug。platform 填 bug 所属节点的 id（如 backend、ios）。已有 bug 带 id 更新状态（verified / reopened / wontfix）。插件会生成本节点的 bugs.md。",
    input: z.object({
      nodeId: z.string().optional(),
      bugs: z.array(ReportedBugSchema.extend({ severity: SeveritySchema, platform: z.string().min(1), status: BugStatusSchema.default("open") })),
    }),
    async execute(input, { agent }) {
      try {
        const run = await service.reportBugs(agent.id, input);
        const open = run.bugs.filter((b) => b.status === "open" || b.status === "reopened").length;
        return TEXT(`已记录。这次运行共 ${run.bugs.length} 个 bug，未关闭 ${open} 个。`);
      } catch (error) {
        return err(error);
      }
    },
  });

  const ask = defineAgentTool({
    name: "workflow_ask",
    title: "向用户提问",
    description: "当前节点有不清楚的地方时提问，不结束当前任务。问题会送到总控会话和「待我处理」，用户回答后转给你。",
    input: z.object({ nodeId: z.string().optional(), question: z.string().min(1) }),
    async execute(input, { agent }) {
      try {
        const run = await service.ask(agent.id, { nodeId: input.nodeId, text: input.question });
        return TEXT(`已提问 ${run.questions.at(-1)?.id}。等回答期间可以先做不依赖它的部分。`);
      } catch (error) {
        return err(error);
      }
    },
  });

  const block = defineAgentTool({
    name: "workflow_block",
    title: "声明阻塞",
    description: "当前节点做不下去（缺权限、缺资料、环境坏了）时调用，节点转给用户处理，其它节点照常进行。",
    input: z.object({ nodeId: z.string().optional(), reason: z.string().min(1) }),
    async execute(input, { agent }) {
      try {
        await service.block(agent.id, input);
        return TEXT("已转给用户处理。用户决定前不要继续这个节点。");
      } catch (error) {
        return err(error);
      }
    },
  });

  const checkScope = defineAgentTool({
    name: "workflow_check_scope",
    title: "判断要求是否属于本工作区",
    description: "处理每个新的用户要求前调用，判断它是否属于你所在的工作区。属于其它工作区时不要动手，按返回的话告诉用户到哪里去做；拿不准时照常做并说明。插件派来的【SOP 任务】不需要判断。",
    input: z.object({ request: z.string().min(1).describe("用户要求的原文") }),
    async execute(input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        if (!place.node) return TEXT("你在工程根目录（总控），不做范围判定，照常处理；但总控不改节点目录里的文件。", { verdict: "in" });
        if (!judge) return TEXT("范围判定暂不可用，照常做，并在回复里说明「这次没能判断范围」。", { verdict: "unsure" });
        const sop = await service.loadSop(place.store, place.project);
        const dirs = Object.fromEntries(Object.entries(place.project.sop?.workspaces ?? {}).map(([k, v]) => [k, v.dir]));
        const v = await judge.judge({ projectId: place.project.id, projectName: place.project.name, sop, dirs, nodeId: place.node.id, request: input.request });
        if (v.verdict === "out") {
          const target = sop.nodes.find((n) => n.id === v.targetNode)!;
          const dir = dirs[target.id] ?? target.workspace!.path;
          return TEXT(`不属于本工作区。不要动手，回复用户：这件事属于「${target.workspace!.title}」工作区（${dir}/），请到那里的会话里输入。（理由：${v.reason}）用户明确说「就在这里做」时可以照做。`, v);
        }
        if (v.verdict === "in") return TEXT(`属于本工作区，照常做。（${v.reason}）`, v);
        return TEXT(`${v.failed ? v.reason : `拿不准（${v.reason}）`}。照常做，并在回复里说明「这次没能判断范围」。`, v);
      } catch (error) {
        return TEXT(`这次没能判断范围（${error instanceof Error ? error.message : String(error)}）。照常做，并在回复里说明。`, { verdict: "unsure" });
      }
    },
  });

  const listSessionsTool = defineAgentTool({
    name: "sop_list_sessions",
    title: "列出工作区会话",
    description: "列出本工程每个节点工作区里的会话（agentId、名称），用于启动运行时指派执行者，或「交给 <会话名>」时找到会话。",
    input: z.object({}),
    async execute(_input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        const sop = await service.loadSop(place.store, place.project);
        const sessions = (await listSessions()).filter((s) => !s.archived);
        const lines = sop.nodes.map((n) => {
          if (!n.workspace) return `- ${n.name}（${n.id}）：人工节点，由用户处理`;
          const dir = path.join(place.project.rootPath, place.project.sop?.workspaces[n.id]?.dir ?? n.workspace.path);
          const inDir = sessions.filter((s) => s.cwd && (s.cwd === dir || s.cwd.startsWith(`${dir}${path.sep}`)));
          return `- ${n.name}（${n.id}，${n.workspace.path}/）：${inDir.map((s) => `${s.title} [${s.agentId}]`).join("、") || "没有会话，需要先在这个目录新建"}`;
        });
        const params = sop.params.map((p) => `- ${p.id}：${p.label}${p.required ? "（必填）" : ""}`);
        return TEXT([...lines, "", "sop_start 的 params（键名 → 含义）：", ...(params.length ? params : ["- 这个流程没有参数"])].join("\n"));
      } catch (error) {
        return err(error);
      }
    },
  });

  const start = defineAgentTool({
    name: "sop_start",
    title: "启动运行",
    description: "用户回复「确认」或「开始」后，启动本工程流程的一次运行。只能请用户回复这些原话：「确认 / 开始」「通过」或「通过 <节点名>」「打回 <节点名> 到 <节点名>：意见」「重试」「交给 <会话名>」「标记完成：<说明>」「跳过」「继续」「中止运行」然后「确定」。不要自创其它说法（例如「现在通过」），插件不认。assignments 为每个 AI 节点指定它工作区里的会话 agentId（用 sop_list_sessions 查）；人工节点不用写。未经用户确认会被拒绝。",
    input: z.object({
      title: z.string().min(1),
      params: z.record(z.string(), z.string()).default({}).describe("流程参数，键名用 sop_list_sessions 列出的 id（如 title、detail）"),
      assignments: z.record(z.string(), z.string()).describe("节点 id → 会话 agentId"),
    }),
    async execute(input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        await service.requireReply(agent.id, "confirm");
        const sop = await service.loadSop(place.store, place.project);
        const titles = new Map((await listSessions()).map((s) => [s.agentId, s.title]));
        const assignments: Record<string, Executor> = {};
        for (const n of sop.nodes) {
          const id = input.assignments[n.id] ?? "";
          assignments[n.id] = n.workspace ? { type: "session", agentId: id, ...(titles.get(id) ? { title: titles.get(id) } : {}) } : { type: "human" };
        }
        const missing = sop.nodes.filter((n) => n.workspace && !input.assignments[n.id]).map((n) => n.name);
        if (missing.length) return FAIL(`还没有指派：${missing.join("、")}。每个节点都要有执行会话才能启动`);
        const run = await service.startRun(place.project.id, { title: input.title, params: input.params, assignments, startedBy: agent.id });
        return TEXT(`运行 ${run.id}「${run.title}」已启动。需要用户确认的节点会在这个会话里提醒。`, { runId: run.id });
      } catch (error) {
        return err(error);
      }
    },
  });

  const decide = defineAgentTool({
    name: "sop_decide",
    title: "确认或打回节点",
    description: "用户回复「通过 <节点名>」或「打回 <节点名> 到 <节点名>：意见」后调用（只有一个节点在等时可以不写节点名）。插件核对用户原话，对不上会拒绝。只能请用户回复这些原话：「确认 / 开始」「通过」或「通过 <节点名>」「打回 <节点名> 到 <节点名>：意见」「重试」「交给 <会话名>」「标记完成：<说明>」「跳过」「继续」「中止运行」然后「确定」。不要自创其它说法（例如「现在通过」），插件不认。",
    input: z.object({ runId: z.string(), nodeId: z.string(), decision: z.enum(["approve", "reject"]), to: z.string().optional(), feedback: z.string().optional() }),
    async execute(input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        const run = await service.decide(agent.id, place.project.id, input.runId, input);
        return TEXT(input.decision === "approve" ? `已通过。运行 ${run.id} 继续。` : `已打回到 ${input.to}。`);
      } catch (error) {
        return err(error);
      }
    },
  });

  const intervene = defineAgentTool({
    name: "sop_intervene",
    title: "处理需人工介入",
    description: "用户回复「重试」「交给 <会话名>」「标记完成：<说明>」「跳过」「继续」，或先「中止运行」再「确定」后调用。交给别的会话时 toAgentId 用 sop_list_sessions 查。插件核对用户原话。只能请用户回复这些原话：「确认 / 开始」「通过」或「通过 <节点名>」「打回 <节点名> 到 <节点名>：意见」「重试」「交给 <会话名>」「标记完成：<说明>」「跳过」「继续」「中止运行」然后「确定」。不要自创其它说法（例如「现在通过」），插件不认。",
    input: z.object({
      runId: z.string(),
      action: z.enum(["retry", "reassign", "complete", "skip", "continue", "abort"]),
      nodeId: z.string().optional(),
      toAgentId: z.string().optional(),
      note: z.string().optional(),
    }),
    async execute(input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        const pid = place.project.id;
        if (input.action === "abort") {
          await service.control(agent.id, pid, input.runId, "abort");
          return TEXT(`运行 ${input.runId} 已中止，已完成的节点保留。`);
        }
        if (input.action === "continue") {
          await service.intervene(agent.id, pid, input.runId, { action: "continue" });
          return TEXT("已继续。");
        }
        if (!input.nodeId) return FAIL("要写明是哪个节点（nodeId）");
        if (input.action === "reassign") {
          if (!input.toAgentId) return FAIL("要写明交给哪个会话（toAgentId，用 sop_list_sessions 查）");
          const info = (await listSessions()).find((s) => s.agentId === input.toAgentId);
          await service.intervene(agent.id, pid, input.runId, { action: "reassign", nodeId: input.nodeId, executor: { type: "session", agentId: input.toAgentId, ...(info ? { title: info.title } : {}) } });
          return TEXT(`已交给 ${info?.title ?? input.toAgentId}。`);
        }
        const action = input.action === "complete" ? { action: "complete" as const, nodeId: input.nodeId, note: input.note ?? "" } : { action: input.action, nodeId: input.nodeId };
        await service.intervene(agent.id, pid, input.runId, action);
        return TEXT("已按用户的决定处理。");
      } catch (error) {
        return err(error);
      }
    },
  });

  const answer = defineAgentTool({
    name: "sop_answer",
    title: "转达回答",
    description: "用户回答了节点会话的提问（【提问 Q-xxx】）后，把用户的原话转给提问的会话。",
    input: z.object({ runId: z.string(), questionId: z.string(), answer: z.string().min(1) }),
    async execute(input, { agent }) {
      try {
        const place = await placeOf(agent.cwd);
        await service.answer(place.project.id, input.runId, input.questionId, input.answer);
        return TEXT(`已把回答转给提问的会话。`);
      } catch (error) {
        return err(error);
      }
    },
  });

  return [getContext, report, reportBugs, ask, block, checkScope, listSessionsTool, start, decide, intervene, answer];
}
