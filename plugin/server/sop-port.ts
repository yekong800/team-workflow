import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { SessionInfo, SopPort } from "./sop-service";
import { isPluginMessage } from "./sop-prompts";

type PaseoApi = PluginHandlerContext["paseo"];

export interface SessionListing {
  agentId: string;
  title: string;
  cwd: string;
  archived: boolean;
}

/** SopPort on whichever Paseo connection is current at call time (same pattern as dispatcher.paseoPort). */
export function paseoSopPort(current: () => PaseoApi | null): SopPort & { listSessions(): Promise<SessionListing[]> } {
  const api = () => {
    const paseo = current();
    if (!paseo) throw new Error("还没有可用的 Paseo 连接（插件刚启动，等任一界面或会话操作后重试）");
    return paseo;
  };
  return {
    // Steering keeps a mid-turn session's work; the message lands after its current turn.
    send: async (agentId, text) => {
      await api().agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
    },
    inspect: async (agentId): Promise<SessionInfo> => {
      const found = await api().agents.ref(agentId).refresh();
      if (!found) return { exists: false, archived: false, cwd: null, title: null };
      const a = found.agent as { cwd?: string | null; title?: string | null; archivedAt?: string | null };
      return { exists: true, archived: Boolean(a.archivedAt), cwd: a.cwd ?? null, title: a.title ?? null };
    },
    interrupt: async (agentId) => {
      await api().agents.ref(agentId).reload();
    },
    userMessages: async (agentId, limit) => {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      const texts: string[] = [];
      for (const entry of (page as { entries?: { item?: { type?: string; text?: string } }[] }).entries ?? []) {
        if (entry.item?.type === "user_message" && typeof entry.item.text === "string" && !isPluginMessage(entry.item.text)) texts.push(entry.item.text);
      }
      return texts.slice(-limit);
    },
    listSessions: async () => {
      const result = await api().agents.list();
      const out: SessionListing[] = [];
      for (const entry of result.entries) {
        const a = ((entry as { agent?: unknown }).agent ?? entry) as Record<string, unknown>;
        if (typeof a.id !== "string") continue;
        out.push({ agentId: a.id, title: typeof a.title === "string" && a.title ? a.title : a.id, cwd: typeof a.cwd === "string" ? a.cwd : "", archived: typeof a.archivedAt === "string" });
      }
      return out;
    },
  };
}

/** WorkspacePort on the current Paseo connection (CR-004 ②). */
export function paseoWorkspacePort(current: () => PaseoApi | null): import("./sop-project").WorkspacePort {
  const api = () => {
    const paseo = current();
    if (!paseo) throw new Error("还没有可用的 Paseo 连接");
    return paseo;
  };
  return {
    list: async () => {
      const result = await api().workspaces.list();
      return result.entries.map((w) => {
        const e = w as unknown as { id: string; projectId?: string | null; workspaceDirectory?: string; projectRootPath?: string; archivingAt?: string | null };
        return { workspaceId: e.id, projectId: e.projectId ?? null, dir: e.workspaceDirectory ?? e.projectRootPath ?? "", archived: Boolean(e.archivingAt) };
      });
    },
    create: async (dir, title, projectId) => {
      const handle = await api().workspaces.create({ title, source: { kind: "directory", path: dir, ...(projectId ? { projectId } : {}) } });
      return { workspaceId: handle.id, projectId: handle.projectId ?? null };
    },
    projectIdFor: async (dir) => {
      const { realpath } = await import("node:fs/promises");
      const want = await realpath(dir).catch(() => dir);
      const { projects } = (await api().projects.list()) as unknown as { projects: { projectId: string; projectRootPath: string }[] };
      for (const p of projects) if ((await realpath(p.projectRootPath).catch(() => p.projectRootPath)) === want) return p.projectId;
      return null;
    },
  };
}

/** JudgePort on the current Paseo connection: a Haiku session in plan mode, so it cannot change files. */
export function paseoJudgePort(current: () => PaseoApi | null, model = "claude/claude-haiku-5-5"): import("./sop-judge").JudgePort {
  const api = () => {
    const paseo = current();
    if (!paseo) throw new Error("还没有可用的 Paseo 连接");
    return paseo;
  };
  return {
    create: async ({ cwd, title, systemPrompt, labels }) => {
      const handle = await api().agents.create({ config: { provider: model, modeId: "plan", systemPrompt }, cwd, title, labels });
      return handle.id;
    },
    alive: async (agentId) => {
      const found = await api().agents.ref(agentId).refresh();
      return Boolean(found) && !(found!.agent as { archivedAt?: string | null }).archivedAt;
    },
    ask: async (agentId, prompt, timeoutMs) => {
      const result = await api().agents.ref(agentId).run(prompt, { timeoutMs });
      return result.status === "timeout" ? null : result.lastMessage;
    },
  };
}
