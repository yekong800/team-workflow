import type { PluginButtonRegistration, PluginClientContext, PluginCommandCapabilities, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { AgentRolePanel, BugsCardView, NoticeCardView, ReportCardView, TaskCardView, WorkspaceRolePanel } from "./client/native";
import { MainScreen } from "./client/screen/Main";
import { BugsCardSchema, CARD_VERSION, parseWf, ReportCardSchema, TaskCardSchema, WF_HELP, type RoleSummary } from "./shared/native";
import * as rpc from "./shared/rpc";

function WorkflowItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      label="Team Workflow"
      active={currentScreen?.screenId === "main"}
      onPress={() => openScreen({ screenId: "main" })}
    />
  );
}

const ROLE_PANEL = "role";
const AGENT_PANEL = "agent-role";

export default function contribute(client: PluginClientContext) {
  const cleanups: (() => void)[] = [];
  client.addScreen({ id: "main", title: "Team Workflow", Component: MainScreen });
  client.addSidebarHeaderItem({ id: "main", title: "Team Workflow", Component: WorkflowItem });

  // ---- M4: panels in a member's workspace and agent view (F-UI-8) ----
  cleanups.push(client.addWorkspacePanel({ id: ROLE_PANEL, title: "工作流", icon: "Workflow", Component: WorkspaceRolePanel }));
  cleanups.push(client.addAgentPanel({ id: AGENT_PANEL, title: "工作流", icon: "Workflow", Component: AgentRolePanel }));

  // ---- M4: timeline cards appended by the server (F-UI-10) ----
  cleanups.push(client.addTimelineRenderer({ kind: "task", version: CARD_VERSION, schema: TaskCardSchema, Component: TaskCardView }));
  cleanups.push(client.addTimelineRenderer({ kind: "report", version: CARD_VERSION, schema: ReportCardSchema, Component: ReportCardView }));
  cleanups.push(client.addTimelineRenderer({ kind: "bugs", version: CARD_VERSION, schema: BugsCardSchema, Component: BugsCardView }));
  cleanups.push(client.addTimelineRenderer({ kind: "notice", version: CARD_VERSION, schema: z.object({ text: z.string(), ok: z.boolean() }), Component: NoticeCardView }));

  // ---- M4: a header button in each workspace that hosts a team member, labelled with what it is doing (F-UI-9) ----
  // The SDK has no workspace-row badge, so the button label carries the current stage instead.
  const buttons = new Map<string, PluginButtonRegistration>();
  let refreshing = false;
  const refreshButtons = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const { workspaces } = await client.rpc(rpc.ctxMemberWorkspaces, {});
      const seen = new Set<string>();
      for (const ws of workspaces) {
        seen.add(ws.workspaceId);
        const existing = buttons.get(ws.workspaceId);
        if (existing) {
          existing.update({ label: ws.label });
          continue;
        }
        buttons.set(
          ws.workspaceId,
          client.addHeaderButton({
            id: `role-${ws.workspaceId}`,
            workspaceId: ws.workspaceId,
            button: { title: "Team Workflow · 工作流", icon: "Workflow", label: ws.label, behavior: { kind: "action", onPress: () => client.openPanel(ROLE_PANEL, { workspaceId: ws.workspaceId }) } },
          }),
        );
      }
      for (const [id, reg] of buttons) {
        if (seen.has(id)) continue;
        reg.remove();
        buttons.delete(id);
      }
    } catch {
      // The daemon may be reconnecting; try again on the next tick.
    } finally {
      refreshing = false;
    }
  };
  void refreshButtons();
  const timer = setInterval(() => void refreshButtons(), 60_000);
  cleanups.push(() => {
    clearInterval(timer);
    for (const reg of buttons.values()) reg.remove();
  });

  // ---- M4: Command Center (F-UI-11) ----
  client.addCommandCenterItem({
    id: "open-main",
    title: "Open Team Workflow",
    icon: "Workflow",
    keywords: ["workflow", "pipeline", "流水线", "团队", "编排"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "main" });
    },
  });
  cleanups.push(
    client.addCommandCenterItem({
      id: "new-requirement",
      title: "Team Workflow：新建需求",
      icon: "ListChecks",
      keywords: ["需求", "requirement", "start", "workflow"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "main", params: { view: "features" } });
      },
    }),
  );
  for (const action of ["pause", "resume"] as const) {
    cleanups.push(
      client.addCommandCenterItem({
        id: `run-${action}`,
        title: action === "pause" ? "Team Workflow：暂停当前运行" : "Team Workflow：继续当前运行",
        icon: action === "pause" ? "Pause" : "Play",
        keywords: ["workflow", action, action === "pause" ? "暂停" : "继续"],
        context: "global",
        async onSelect({ rpc: call, openScreen }) {
          const { runs } = await call(rpc.runActiveAll, {});
          const candidates = runs.filter((r) => (action === "pause" ? r.run.status === "running" : r.run.status === "paused" || r.run.status === "needs_human"));
          // Exactly one candidate: act on it. Otherwise let the user choose in the monitor view.
          if (candidates.length !== 1) return openScreen({ screenId: "main", params: { view: "monitor", ...(candidates[0] ? { projectId: candidates[0].projectId } : {}) } });
          const c = candidates[0]!;
          await call(rpc.runControl, { projectId: c.projectId, runId: c.run.id, action });
          openScreen({ screenId: "main", params: { view: "monitor", projectId: c.projectId } });
        },
      }),
    );
  }
  cleanups.push(
    client.addCommandCenterItem({
      id: "my-tasks",
      title: "Team Workflow：这个成员的任务",
      icon: "Workflow",
      keywords: ["workflow", "任务", "task"],
      context: "agent",
      onSelect({ openPanel }) {
        openPanel(AGENT_PANEL);
      },
    }),
  );

  // ---- M4: /wf slash command (F-UI-11) ----
  type Ctx = PluginCommandCapabilities & { openPanel(id: string): void; args: string; agentId?: string; workspaceId: string; directory: string };
  const wf = async (ctx: Ctx) => {
    const cmd = parseWf(ctx.args);
    const notice = async (text: string, ok = true) => {
      if (ctx.agentId) await ctx.paseo.agents.ref(ctx.agentId).timeline.append({ type: "plugin", id: `tw:notice:${Date.now()}`, kind: "notice", version: CARD_VERSION, data: { text, ok } }).catch(() => undefined);
      else if (!ok || cmd.kind === "help") ctx.openScreen({ screenId: "main" });
    };
    try {
      if (cmd.kind === "help") return notice(WF_HELP);
      if (cmd.kind === "open") return ctx.openScreen({ screenId: "main" });
      if (cmd.kind === "status") return ctx.openPanel(ctx.agentId ? AGENT_PANEL : ROLE_PANEL);
      // Which project: this member's, else the one whose module contains this workspace.
      let roles: RoleSummary[] = ctx.agentId ? (await ctx.rpc(rpc.ctxAgent, { agentId: ctx.agentId })).roles : [];
      if (!roles.length) roles = (await ctx.rpc(rpc.ctxWorkspace, { workspaceId: ctx.workspaceId, directory: ctx.directory })).roles;
      const projectId = roles[0]?.projectId;
      if (!projectId) {
        await notice("这里不属于任何 Team Workflow 项目。在 Team Workflow 里打开项目后再用 /wf。", false);
        return ctx.openScreen({ screenId: "main" });
      }
      if (cmd.kind === "start") {
        const { run } = await ctx.rpc(rpc.runCreate, { projectId, title: cmd.title, description: cmd.description });
        await notice(`已启动需求「${run.title}」（${run.id}），交给项目负责人。`);
        return ctx.openScreen({ screenId: "main", params: { view: "features", projectId } });
      }
      const { runs } = await ctx.rpc(rpc.runActiveAll, {});
      const active = runs.find((r) => r.projectId === projectId)?.run;
      if (!active) return notice("项目没有进行中的运行。", false);
      if (cmd.kind === "pause" || cmd.kind === "resume") {
        await ctx.rpc(rpc.runControl, { projectId, runId: active.id, action: cmd.kind });
        return notice(cmd.kind === "pause" ? `已暂停「${active.title}」，并停止成员的当前回合。` : `「${active.title}」已继续。`);
      }
      // approve
      const waiting = active.tasks.filter((t) => t.status === "awaiting_approval");
      const task = cmd.taskId ? waiting.find((t) => t.id === cmd.taskId) : waiting.length === 1 ? waiting[0] : undefined;
      if (!task) return notice(waiting.length ? `有 ${waiting.length} 个待确认任务（${waiting.map((t) => t.id).join("、")}），请写明任务号：/wf approve T-003` : "没有待确认的任务。", false);
      await ctx.rpc(rpc.taskApprove, { projectId, runId: active.id, taskId: task.id });
      return notice(`已确认 ${task.id}「${task.title}」，汇报已送给上游。`);
    } catch (error) {
      return notice(error instanceof Error ? error.message : String(error), false);
    }
  };
  cleanups.push(
    client.addSlashCommand({
      name: "wf",
      description: "Team Workflow：查看状态、发需求、确认、暂停 / 继续",
      argumentHint: "status | start <需求> | approve [T-xxx] | pause | resume",
      context: "agent",
      onSubmit: (c) => wf({ ...c, agentId: c.agent.id, workspaceId: c.workspace.id, directory: c.workspace.directory, openPanel: (id) => c.openPanel(id) }),
    }),
  );
  cleanups.push(
    client.addSlashCommand({
      name: "wf",
      description: "Team Workflow：查看状态、发需求、确认、暂停 / 继续",
      argumentHint: "status | start <需求> | approve [T-xxx] | pause | resume",
      context: "workspace",
      onSubmit: (c) => wf({ ...c, workspaceId: c.workspace.id, directory: c.workspace.directory, openPanel: (id) => c.openPanel(id) }),
    }),
  );

  return () => {
    for (const fn of cleanups) fn();
  };
}
