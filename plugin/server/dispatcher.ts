import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { ProjectConfig, Question, Run, StageDef, Task } from "../shared/model";
import type { Effect } from "./engine";
import type { LedgerEffect } from "./ledger";
import * as prompts from "./prompts";
import type { TurnUsage, WatchEffect } from "./watch";
import { bugsCard, CARD_VERSION, reportCard, taskCard, type Card } from "../shared/native";

type PaseoApi = PluginHandlerContext["paseo"];

/**
 * Executes engine and ledger effects against Paseo. The service decides what happens; this layer
 * only turns effects into prompts and delivers them to the bound agents.
 */
export interface Dispatcher {
  /** Managed mode: a stage became ready. */
  dispatchStage(input: { project: ProjectConfig; run: Run; stage: StageDef; feedback?: string }): Promise<void>;
  /** Lead mode: hand the requirement to the lead. */
  kickoff(input: { project: ProjectConfig; run: Run; role: string }): Promise<void>;
  /** Lead mode: deliver a task to its assignee. */
  dispatchTask(input: { project: ProjectConfig; run: Run; task: Task; feedback?: string }): Promise<void>;
  /** Lead mode: deliver a finished task's report to whoever assigned it. */
  forwardReport(input: { project: ProjectConfig; run: Run; task: Task }): Promise<void>;
  forwardProgress(input: { project: ProjectConfig; run: Run; task: Task }): Promise<void>;
  /** `toRole` null means the question goes to the user (an event); nothing is sent. */
  forwardQuestion(input: { project: ProjectConfig; run: Run; fromRole: string; toRole: string | null; question: string; questionId: string }): Promise<void>;
  /** Deliver an answer to the role that asked. */
  forwardAnswer(input: { project: ProjectConfig; run: Run; question: Question }): Promise<void>;
  /** Turn-end reminder (M2 B1). */
  nudge(input: { project: ProjectConfig; run: Run; effect: Extract<WatchEffect, { kind: "nudge" }> }): Promise<void>;
  /** The run continues after a pause: tell a role to pick up its task (or the lead to look again). */
  resume(input: { project: ProjectConfig; run: Run; role: string; task: Task | null }): Promise<void>;
  /** Deliver a free-form message to a role, e.g. an answer to its question. */
  message(input: { project: ProjectConfig; role: string; text: string }): Promise<void>;
  notify(input: { project: ProjectConfig; run: Run; effect: Effect | LedgerEffect }): Promise<void>;
}

export const loggingDispatcher: Dispatcher = {
  async dispatchStage({ run, stage }) {
    console.log(`[team-workflow] (log) stage ${run.id} ${stage.id} → ${stage.role}`);
  },
  async kickoff({ run, role }) {
    console.log(`[team-workflow] (log) kickoff ${run.id} → ${role}`);
  },
  async dispatchTask({ run, task }) {
    console.log(`[team-workflow] (log) task ${run.id} ${task.id} → ${task.toRole}`);
  },
  async forwardReport({ run, task }) {
    console.log(`[team-workflow] (log) report ${run.id} ${task.id} → ${task.fromRole}`);
  },
  async forwardProgress({ run, task }) {
    console.log(`[team-workflow] (log) progress ${run.id} ${task.id} → ${task.fromRole}`);
  },
  async forwardQuestion({ run, fromRole, toRole }) {
    console.log(`[team-workflow] (log) question ${run.id} ${fromRole} → ${toRole ?? "user"}`);
  },
  async forwardAnswer({ run, question }) {
    console.log(`[team-workflow] (log) answer ${run.id} ${question.id} → ${question.fromRole}`);
  },
  async nudge({ run, effect }) {
    console.log(`[team-workflow] (log) nudge ${run.id} ${effect.role} (${effect.reason})`);
  },
  async resume({ run, role }) {
    console.log(`[team-workflow] (log) resume ${run.id} → ${role}`);
  },
  async message({ role }) {
    console.log(`[team-workflow] (log) message → ${role}`);
  },
  async notify({ run, effect }) {
    console.log(`[team-workflow] (log) ${run.id} effect=${effect.kind}`);
  },
};

export type SendFn = (agentId: string, text: string) => Promise<void>;

/** What the plugin needs to know about a member session, read live from Paseo. */
export interface AgentState {
  exists: boolean;
  archived: boolean;
  /** A turn is running (or the session is starting one). */
  busy: boolean;
  labels: Record<string, string>;
  /** Usage of the session's most recent turn. */
  usage: TurnUsage | null;
}

/** Everything the server does to member sessions, so tests can replace Paseo. */
export interface AgentPort {
  send: SendFn;
  inspect(agentId: string): Promise<AgentState>;
  /** Stops a running turn. The SDK has no cancel for plugins; reloading the session interrupts it. */
  interrupt(agentId: string): Promise<void>;
  /** Appends a Team Workflow card to the member's timeline (M4). UI only; the agent never reads it. */
  card?(agentId: string, card: Card): Promise<void>;
  /** The Paseo workspace a session lives in, or null. */
  workspaceOf?(agentId: string): Promise<string | null>;
}

export type CardFn = (agentId: string, card: Card) => Promise<void>;

/**
 * Builds the port on whichever SDK connection is current at call time. RPC, hook and tool contexts each
 * carry one; the service keeps the latest, so long-lived work never holds a connection from a call
 * that has already returned.
 */
export function paseoPort(current: () => PaseoApi | null): AgentPort {
  const api = () => {
    const paseo = current();
    if (!paseo) throw new Error("还没有可用的 Paseo 连接（插件刚启动，等任一界面或会话操作后重试）");
    return paseo;
  };
  return {
    // Steering keeps a mid-turn agent's work; the prompt lands after its current turn.
    send: async (agentId, text) => {
      await api().agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    },
    inspect: async (agentId) => {
      const found = await api().agents.ref(agentId).refresh();
      if (!found) return { exists: false, archived: false, busy: false, labels: {}, usage: null };
      const a = found.agent;
      return {
        exists: true,
        archived: Boolean(a.archivedAt),
        busy: a.status === "running" || a.status === "initializing" || Boolean(a.activeTurn),
        labels: (a.labels ?? {}) as Record<string, string>,
        usage: (a.lastUsage ?? null) as TurnUsage | null,
      };
    },
    interrupt: async (agentId) => {
      await api().agents.ref(agentId).reload();
    },
    workspaceOf: async (agentId) => (await api().agents.ref(agentId).refresh())?.agent.workspaceId ?? null,
    card: async (agentId, card) => {
      await api().agents.ref(agentId).timeline.append({ type: "plugin", id: card.id, kind: card.kind, version: CARD_VERSION, data: card.data });
    },
  };
}

/** @deprecated Kept for callers that hold one fixed connection (tests, scripts). */
export function paseoSend(paseo: PaseoApi): SendFn {
  return paseoPort(() => paseo).send;
}

export class PaseoDispatcher implements Dispatcher {
  constructor(
    private readonly send: SendFn,
    private readonly cardFn?: CardFn,
  ) {}

  /** Cards are a nicety: a failure is logged and never blocks the prompt. */
  private async card(agentId: string, card: Card | null): Promise<void> {
    if (!card || !this.cardFn) return;
    try {
      await this.cardFn(agentId, card);
    } catch (error) {
      console.error(`[team-workflow] timeline card ${card.kind} → ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private agentFor(project: ProjectConfig, role: string): string {
    const def = project.roles[role];
    if (!def) throw new Error(`未知角色 ${role}`);
    if (!def.agentId) throw new Error(`角色 ${def.name} 没有绑定 Agent`);
    return def.agentId;
  }

  async dispatchStage({ project, run, stage, feedback }: { project: ProjectConfig; run: Run; stage: StageDef; feedback?: string }): Promise<void> {
    // Managed mode reuses the task prompt with a synthetic task so agents see one format.
    const task: Task = {
      id: stage.id,
      fromRole: "system",
      toRole: stage.role,
      title: stage.name,
      instructions: stage.promptTemplate ?? "",
      inputs: [],
      stageId: stage.id,
      gate: stage.approval,
      status: "assigned",
      assignedAt: run.updatedAt,
      progress: [],
      attempts: run.stages[stage.id]?.attempts ?? 1,
      nudges: 0,
    };
    await this.send(this.agentFor(project, stage.role), prompts.taskPrompt(project, run, task, feedback));
  }

  async kickoff({ project, run, role }: { project: ProjectConfig; run: Run; role: string }): Promise<void> {
    await this.send(this.agentFor(project, role), prompts.kickoffPrompt(project, run, role));
  }

  async dispatchTask({ project, run, task, feedback }: { project: ProjectConfig; run: Run; task: Task; feedback?: string }): Promise<void> {
    const agentId = this.agentFor(project, task.toRole);
    await this.card(agentId, taskCard(project, run, task, feedback));
    await this.send(agentId, prompts.taskPrompt(project, run, task, feedback));
  }

  async forwardReport({ project, run, task }: { project: ProjectConfig; run: Run; task: Task }): Promise<void> {
    const agentId = this.agentFor(project, task.fromRole);
    await this.card(agentId, reportCard(project, run, task));
    await this.card(agentId, bugsCard(project, run));
    await this.send(agentId, prompts.reportForwardPrompt(project, run, task));
  }

  async forwardProgress({ project, task }: { project: ProjectConfig; run: Run; task: Task }): Promise<void> {
    await this.send(this.agentFor(project, task.fromRole), prompts.progressForwardPrompt(project, task));
  }

  async forwardQuestion({ project, run, fromRole, toRole, question, questionId }: { project: ProjectConfig; run: Run; fromRole: string; toRole: string | null; question: string; questionId: string }): Promise<void> {
    if (!toRole) return; // Root questions surface to the user through the event stream.
    await this.send(this.agentFor(project, toRole), prompts.questionPrompt(project, run, fromRole, question, questionId));
  }

  async forwardAnswer({ project, question }: { project: ProjectConfig; run: Run; question: Question }): Promise<void> {
    await this.send(this.agentFor(project, question.fromRole), prompts.answerDeliveryPrompt(project, question));
  }

  async nudge({ project, run, effect }: { project: ProjectConfig; run: Run; effect: Extract<WatchEffect, { kind: "nudge" }> }): Promise<void> {
    await this.send(this.agentFor(project, effect.role), prompts.nudgePrompt(project, run, effect));
  }

  async resume({ project, run, role, task }: { project: ProjectConfig; run: Run; role: string; task: Task | null }): Promise<void> {
    await this.send(this.agentFor(project, role), prompts.resumePrompt(run, task));
  }

  async message({ project, role, text }: { project: ProjectConfig; role: string; text: string }): Promise<void> {
    await this.send(this.agentFor(project, role), text);
  }

  async notify({ project, run, effect }: { project: ProjectConfig; run: Run; effect: Effect | LedgerEffect }): Promise<void> {
    if (run.mode !== "lead") return;
    const lead = Object.entries(project.roles).find(([, r]) => !r.reportsTo)?.[0];
    if (!lead || !project.roles[lead]?.agentId) return;
    if (effect.kind === "run_completed") await this.send(this.agentFor(project, lead), prompts.completedPrompt(run));
    if (effect.kind === "needs_human") await this.send(this.agentFor(project, lead), prompts.needsHumanPrompt(run, effect.reason));
  }
}
