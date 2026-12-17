import { defineAgentTool, type AgentToolDefinition, type AgentToolResult } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BugStatusSchema, downstreamRoles, featureDir, ReportedBugSchema, SeveritySchema, type ProjectConfig, type Run } from "../shared/model";
import { openQuestions, openTasksFor, suggestNext, tasksAssignedBy, unreportedTasks } from "./ledger";
import type { AgentContext, WorkflowService } from "./service";
import { openBugs } from "./engine";

/**
 * Tools injected into bound role agents. Each tool resolves the caller by agent id, so an agent
 * can only act as the role it is bound to and only on its project's active run.
 */

const TEXT = (text: string, structuredContent?: unknown): AgentToolResult => ({ text, structuredContent });
const FAIL = (text: string): AgentToolResult => ({ text, isError: true });

export interface ToolSet {
  /** Tools every bound role gets. */
  common: AgentToolDefinition[];
  /** Tools only roles with downstream roles get. */
  upstream: AgentToolDefinition[];
}

export function createTools(service: WorkflowService): ToolSet {
  async function caller(agentId: string): Promise<AgentContext | { error: string }> {
    const ctx = await service.resolveAgent(agentId);
    if (!ctx) return { error: "这个 Agent 没有绑定到任何 Team Workflow 项目的角色。" };
    return ctx;
  }

  function requireRun(ctx: AgentContext): asserts ctx is AgentContext & { run: Run } {
    if (!ctx.run) throw new Error("项目当前没有进行中的运行。");
  }

  function requireLead(ctx: AgentContext): asserts ctx is AgentContext & { run: Run } {
    requireRun(ctx);
    if (ctx.run.mode !== "lead") throw new Error("当前运行是插件托管模式，由插件按阶段派发，不能派任务。");
  }

  const getContext = defineAgentTool({
    name: "workflow_get_context",
    title: "Team Workflow 上下文",
    description: "读取你在 Team Workflow 里的角色、上下游、当前运行、派给你的任务、你派出的任务、bug 清单和剧本。开始任何任务前先调用。",
    input: z.object({}),
    async execute(_input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      const { project, roleKey, run } = ctx;
      const role = project.roles[roleKey]!;
      const upstream = role.reportsTo && project.roles[role.reportsTo] ? role.reportsTo : null;
      const downstream = downstreamRoles(project, roleKey);
      const lines = [
        `项目：${project.name}（${project.rootPath}）`,
        `你的角色：${roleKey}（${role.name}），平台 ${role.platform}，目录 ${project.modules[role.module]?.dir ?? role.module}/`,
        `汇报给：${upstream ? `${upstream}（${project.roles[upstream]?.name}）` : "用户"}`,
        `下游：${downstream.length ? downstream.map((k) => `${k}（${project.roles[k]?.name}）`).join("、") : "无"}`,
      ];
      if (!run) {
        lines.push("当前没有进行中的运行。");
        return TEXT(lines.join("\n"), { project: project.id, role: roleKey, run: null });
      }
      lines.push(`运行：${run.id}「${run.title}」状态 ${run.status}，第 ${run.loop} 轮 / 上限 ${project.pipeline.maxLoops}`);
      lines.push(`需求目录：${featureDir(project, run.featureSlug)}/`);
      if (run.description) lines.push(`需求描述：${run.description}`);
      const mine = openTasksFor(run, roleKey);
      lines.push(mine.length ? `派给你的待办：${mine.map((t) => `${t.id}「${t.title}」`).join("、")}` : "派给你的待办：无");
      if (downstream.length) {
        const assigned = tasksAssignedBy(run, roleKey);
        lines.push(assigned.length ? `你派出的任务：${assigned.map((t) => `${t.id} ${t.toRole} ${t.title} [${t.status}]`).join("；")}` : "你派出的任务：无");
        const next = suggestNext(project, run);
        if (next.length) lines.push(`剧本建议的下一步：${next.map((s) => `${s.id}「${s.name}」→ ${s.role}`).join("；")}`);
      }
      const asked = openQuestions(run, roleKey);
      if (asked.length) lines.push(`等你回答的问题（用 workflow_answer）：${asked.map((q) => `${q.id} 来自 ${q.fromRole}：${q.question}`).join("；")}`);
      const bugs = openBugs(run);
      if (bugs.length) lines.push(`未关闭 bug：${bugs.map((b) => `${b.id} ${b.severity} ${b.platform} ${b.title} [${b.status}]`).join("；")}`);
      lines.push("剧本：" + project.pipeline.stages.filter((s) => s.enabled).map((s) => `${s.id}→${s.role}`).join(" · "));
      return TEXT(lines.join("\n"), { project: project.id, role: roleKey, run: run.id, tasks: mine.map((t) => t.id) });
    },
  });

  const report = defineAgentTool({
    name: "workflow_report",
    title: "向上游汇报",
    description: "完成派给你的任务后汇报（status=done），或汇报中途进展（status=partial）。根节点（项目负责人）用它向用户汇报总结。汇报后任务关闭，上游会收到你的结论和产物路径。",
    input: z.object({
      taskId: z.string().optional().describe("要汇报的任务 id，如 T-003；省略则取你最新的待办"),
      summary: z.string().min(1).describe("一句话结论；测试汇报写通过/失败数，开发汇报写编译与测试结果"),
      artifacts: z.array(z.string()).default([]).describe("产物路径，相对项目根目录"),
      status: z.enum(["done", "partial"]).default("done"),
    }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      try {
        requireRun(ctx);
        if (ctx.run.mode === "managed") {
          if (input.status === "partial") return TEXT("托管模式不记录中途进展，完成后再汇报。");
          const run = await service.reportStage(ctx.project.id, ctx.run.id, { role: ctx.roleKey, summary: input.summary, artifacts: input.artifacts });
          return TEXT(run.status === "completed" ? `已汇报，运行 ${run.id} 已完成。` : "已汇报，阶段已关闭；需要人工确认的阶段会等用户确认。");
        }
        const run = await service.reportTask(ctx.project.id, ctx.run.id, { role: ctx.roleKey, ...input });
        if (run.status === "completed") return TEXT(`已记录。运行 ${run.id} 已完成。`);
        const task = input.taskId ? run.tasks.find((t) => t.id === input.taskId) : run.tasks.filter((t) => t.toRole === ctx.roleKey).at(-1);
        if (input.status === "partial") return TEXT(`进展已转给上游，继续完成任务 ${task?.id ?? ""}。`);
        if (task?.status === "awaiting_approval") return TEXT(`已汇报，任务 ${task.id} 等待用户人工确认；确认后上游会收到。你可以先处理别的事。`);
        return TEXT(`已汇报，任务 ${task?.id ?? ""} 关闭，上游已收到。`);
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const assign = defineAgentTool({
    name: "workflow_assign",
    title: "派任务给下游",
    description: "向你的下游角色派一个或多个任务；一次派多个即并行。只能派给你的直接下游，且对方没有未汇报的任务。stageId 填剧本阶段 id 时，插件会按该阶段的门禁和期望产物处理。",
    input: z.object({
      tasks: z
        .array(
          z.object({
            toRole: z.string().min(1).describe("下游角色 key，如 pm、ios"),
            title: z.string().min(1),
            instructions: z.string().default("").describe("读什么、做什么、产出放哪、完成标准"),
            inputs: z.array(z.string()).default([]).describe("对方应先读的文件，相对项目根目录"),
            stageId: z.string().optional().describe("对应的剧本阶段 id，如 clarify、dev_ios、integration_test"),
          }),
        )
        .min(1),
    }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      try {
        requireLead(ctx);
        const run = await service.assignTasks(ctx.project.id, ctx.run.id, { fromRole: ctx.roleKey, tasks: input.tasks });
        const created = run.tasks.slice(-input.tasks.length);
        return TEXT(`已派发：${created.map((t) => `${t.id} → ${t.toRole}「${t.title}」`).join("；")}。对方汇报后你会收到提示。`, { taskIds: created.map((t) => t.id) });
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const listTasks = defineAgentTool({
    name: "workflow_list_tasks",
    title: "查看我派出的任务",
    description: "列出你派出的任务及状态（assigned 进行中 / awaiting_approval 等用户确认 / done 已汇报 / blocked 阻塞），用于判断是否可以进入下一步。",
    input: z.object({}),
    async execute(_input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      if (!ctx.run) return TEXT("当前没有进行中的运行。");
      const assigned = tasksAssignedBy(ctx.run, ctx.roleKey);
      if (!assigned.length) return TEXT("你还没有派出任务。");
      const pending = unreportedTasks(ctx.run, ctx.roleKey);
      const lines = assigned.map((t) => `${t.id} → ${t.toRole}「${t.title}」[${t.status}]${t.report ? `：${t.report.summary}` : ""}`);
      lines.push(pending.length ? `未汇报 ${pending.length} 个。` : "全部已汇报。");
      return TEXT(lines.join("\n"), { tasks: assigned.map((t) => ({ id: t.id, toRole: t.toRole, status: t.status })) });
    },
  });

  const reportBugs = defineAgentTool({
    name: "workflow_report_bugs",
    title: "提交 bug 清单",
    description: "测试角色提交结构化 bug 清单。已有的 bug 带 id 更新状态（verified / reopened），新 bug 不带 id。没有 bug 也要调用并传空数组。提交后再用 workflow_report 汇报。",
    input: z.object({
      bugs: z.array(
        ReportedBugSchema.extend({
          severity: SeveritySchema.describe("P0 阻断 / P1 严重 / P2 一般 / P3 轻微"),
          platform: z.string().min(1).describe("所属端，与角色的平台标识一致，如 ios、android、backend"),
          status: BugStatusSchema.default("open"),
        }),
      ),
    }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      try {
        requireRun(ctx);
        let run: Run;
        if (ctx.run.mode === "managed") {
          const stage = service.runningStageForRole(ctx.project, ctx.run, ctx.roleKey, "test");
          if (!stage) return FAIL("你当前没有运行中的测试阶段。");
          run = await service.reportBugs(ctx.project.id, ctx.run.id, { stageId: stage.id, bugs: input.bugs, by: ctx.roleKey });
          const open = openBugs(run);
          return TEXT(`已记录 ${input.bugs.length} 条；当前未关闭 ${open.length} 条，测试阶段已关闭，插件会按门禁派修复或结束运行。`, { open: open.map((b) => b.id) });
        }
        run = await service.reportBugsLead(ctx.project.id, ctx.run.id, { role: ctx.roleKey, bugs: input.bugs });
        const open = openBugs(run);
        return TEXT(`已记录 ${input.bugs.length} 条；当前未关闭 ${open.length} 条。清单已写入 ${featureDir(ctx.project, run.featureSlug)}/bug-list.md。现在请用 workflow_report 汇报。`, { open: open.map((b) => b.id) });
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const updateBug = defineAgentTool({
    name: "workflow_update_bug",
    title: "更新 bug 状态",
    description: "修复一个 bug 后标记 fixed（附根因）；测试验证后标 verified 或 reopened；不修标 wontfix 并说明理由。",
    input: z.object({ id: z.string().min(1), status: BugStatusSchema, note: z.string().optional() }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      if (!ctx.run) return FAIL("当前没有进行中的运行。");
      try {
        await service.updateBug(ctx.project.id, ctx.run.id, { bugId: input.id, status: input.status, by: ctx.roleKey, note: input.note });
        return TEXT(`${input.id} → ${input.status}`);
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const ask = defineAgentTool({
    name: "workflow_ask",
    title: "向上游提问",
    description: "把问题发给你的上游（项目负责人）；根节点的问题会显示给用户。提问不会结束你的任务，等回答到达后继续。",
    input: z.object({ question: z.string().min(1) }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      if (!ctx.run) return FAIL("当前没有进行中的运行。");
      try {
        const run = await service.ask(ctx.project.id, ctx.run.id, ctx.roleKey, input.question);
        const upstream = ctx.project.roles[ctx.roleKey]?.reportsTo;
        return TEXT(upstream && ctx.project.roles[upstream] ? `问题已发给 ${ctx.project.roles[upstream]?.name}，回答会发到你的会话。` : `问题已记录给用户（运行 ${run.id}），等用户在界面回复。`);
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const block = defineAgentTool({
    name: "workflow_block",
    title: "声明阻塞",
    description: "无法继续且上游也解决不了时调用：运行转交人工处理，直到用户在界面上继续。",
    input: z.object({ reason: z.string().min(1) }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      if (!ctx.run) return FAIL("当前没有进行中的运行。");
      try {
        if (ctx.run.mode === "lead") await service.blockTask(ctx.project.id, ctx.run.id, ctx.roleKey, input.reason);
        else {
          const stage = service.runningStageForRole(ctx.project, ctx.run, ctx.roleKey);
          if (!stage) return FAIL("你当前没有运行中的阶段。");
          await service.blockStage(ctx.project.id, ctx.run.id, stage.id, input.reason);
        }
        return TEXT("已转交人工处理。");
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  const answer = defineAgentTool({
    name: "workflow_answer",
    title: "回答下游的问题",
    description: "回答下游用 workflow_ask 提给你的问题，回答会原样发到提问者的会话。只在会话里写回答对方收不到。questionId 省略时回答最早的一条。",
    input: z.object({
      questionId: z.string().optional().describe("问题 id，如 Q-002"),
      answer: z.string().min(1),
    }),
    async execute(input, { agent }) {
      const ctx = await caller(agent.id);
      if ("error" in ctx) return FAIL(ctx.error);
      if (!ctx.run) return FAIL("当前没有进行中的运行。");
      try {
        const run = await service.answer(ctx.project.id, ctx.run.id, { by: ctx.roleKey, questionId: input.questionId, answer: input.answer });
        const q = [...run.questions].reverse().find((x) => x.answeredBy === ctx.roleKey);
        return TEXT(`已把回答发给 ${ctx.project.roles[q?.fromRole ?? ""]?.name ?? q?.fromRole ?? "提问者"}（${q?.id ?? ""}）。`);
      } catch (error) {
        return FAIL(error instanceof Error ? error.message : String(error));
      }
    },
  });

  // Every tool call carries a live connection; hand it to the service like RPCs and hooks do.
  const track = (tool: AgentToolDefinition): AgentToolDefinition => ({
    ...tool,
    execute: (input, context) => {
      service.usePaseo(context.paseo);
      return tool.execute(input, context);
    },
  });
  return { common: [getContext, report, reportBugs, updateBug, ask, block].map(track), upstream: [assign, listTasks, answer].map(track) };
}

/** Which tools an agent bound to `roleKey` should receive. */
export function toolsForRole(set: ToolSet, project: ProjectConfig, roleKey: string): AgentToolDefinition[] {
  return downstreamRoles(project, roleKey).length ? [...set.common, ...set.upstream] : set.common;
}
