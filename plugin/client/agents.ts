import type { TurnUsage } from "../shared/usage";
import { usePaseo } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

type PaseoApi = ReturnType<typeof usePaseo>;
type ListResult = Awaited<ReturnType<PaseoApi["agents"]["list"]>>;
type Entry = ListResult["entries"][number];

/** The subset of an agent snapshot the team view renders. */
export interface LocalAgent {
  id: string;
  title: string;
  provider: string;
  model: string | null;
  status: string;
  cwd: string;
  workspaceId: string | null;
  labels: Record<string, string>;
  archived: boolean;
  lastUsage: TurnUsage | null;
  updatedAt: string;
  /** Paseo project placement from the directory entry. */
  projectKey: string | null;
  projectName: string | null;
}

function pickAgent(entry: Entry): LocalAgent | null {
  // The directory entry wraps the snapshot; tolerate either shape across SDK revisions.
  const raw = (entry as { agent?: unknown }).agent ?? entry;
  const placement = ((entry as { project?: unknown }).project ?? null) as { projectKey?: string; projectName?: string } | null;
  const a = raw as Record<string, unknown>;
  if (typeof a.id !== "string") return null;
  const usage = (a.lastUsage ?? null) as LocalAgent["lastUsage"];
  return {
    id: a.id,
    title: typeof a.title === "string" && a.title ? a.title : a.id,
    provider: typeof a.provider === "string" ? a.provider : "",
    model: typeof a.model === "string" ? a.model : null,
    status: typeof a.status === "string" ? a.status : "unknown",
    cwd: typeof a.cwd === "string" ? a.cwd : "",
    workspaceId: typeof a.workspaceId === "string" ? a.workspaceId : null,
    labels: (a.labels ?? {}) as Record<string, string>,
    archived: typeof a.archivedAt === "string",
    lastUsage: usage,
    updatedAt: typeof a.updatedAt === "string" ? a.updatedAt : "",
    projectKey: placement?.projectKey ?? null,
    projectName: placement?.projectName ?? null,
  };
}

/** Placement key → projectRootPath. Placement keys are the list's projectId, so index both ids. */
export function useProjectRoots(): ReadonlyMap<string, string> {
  const paseo = usePaseo();
  const query = useQuery({
    queryKey: ["tw", "project-roots"],
    queryFn: async () => {
      const { projects } = await paseo.projects.list();
      const roots = new Map<string, string>();
      for (const p of projects) {
        roots.set(p.projectId, p.projectRootPath);
        if (p.projectKey) roots.set(p.projectKey, p.projectRootPath);
      }
      return roots;
    },
    staleTime: 60_000,
  });
  return query.data ?? EMPTY_ROOTS;
}
const EMPTY_ROOTS: ReadonlyMap<string, string> = new Map();

/** Every agent on the selected host, kept live through the SDK directory subscription. */
export function useLocalAgents(): { agents: LocalAgent[]; loading: boolean; error: string | null; refresh: () => void } {
  const paseo = usePaseo();
  const [agents, setAgents] = useState<LocalAgent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const lifetime = new AbortController();
    let release: (() => void) | null = null;
    setLoading(true);
    paseo.agents
      .list({ subscribe: {} })
      .then((result) => {
        if (lifetime.signal.aborted) {
          void result.subscription.release();
          return;
        }
        const apply = (entries: ListResult["entries"]) => {
          const next = entries.map(pickAgent).filter((a): a is LocalAgent => a !== null && !a.archived);
          next.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
          setAgents(next);
          setLoading(false);
          setError(null);
        };
        apply(result.entries);
        result.subscription.subscribe({
          snapshot: (snapshot) => apply(snapshot.entries),
          update: () => {
            // Directory updates are incremental; re-read the full list to stay simple and correct.
            void paseo.agents.list().then((fresh) => {
              if (!lifetime.signal.aborted) apply(fresh.entries);
            });
          },
        });
        release = () => void result.subscription.release();
      })
      .catch((err: unknown) => {
        if (lifetime.signal.aborted) return;
        setError(err instanceof Error ? err.message : String(err));
        setLoading(false);
      });
    return () => {
      lifetime.abort();
      release?.();
    };
  }, [paseo, tick]);

  return { agents, loading, error, refresh: () => setTick((t) => t + 1) };
}

export interface ProviderModel {
  provider: string;
  id: string;
  label: string;
  isDefault: boolean;
  /** "builtin" for Paseo's providers, "custom" for providers contributed by plugins. */
  source: string;
}

/** Selectable provider/model pairs from the daemon's provider snapshot. */
export function useProviderModels() {
  const paseo = usePaseo();
  return useQuery({
    queryKey: ["tw", "providers"],
    queryFn: async (): Promise<ProviderModel[]> => {
      const snapshot = await paseo.providers.snapshot();
      const entries = (snapshot as { entries?: unknown[] }).entries ?? [];
      const models: ProviderModel[] = [];
      for (const raw of entries) {
        const e = raw as { provider?: string; status?: unknown; enabled?: boolean; source?: string; models?: { id: string; label?: string; isSelectable?: boolean; isDefault?: boolean }[] };
        if (!e.provider || e.enabled === false) continue;
        for (const m of e.models ?? []) {
          if (m.isSelectable === false) continue;
          models.push({ provider: e.provider, id: m.id, label: m.label ?? m.id, isDefault: Boolean(m.isDefault), source: e.source ?? "builtin" });
        }
      }
      return models;
    },
    staleTime: 60_000,
  });
}

export interface CreateAgentInput {
  title: string;
  provider: string;
  cwd: string;
  systemPrompt?: string;
  labels?: Record<string, string>;
}

export function useCreateAgent() {
  const paseo = usePaseo();
  const client = useQueryClient();
  return async (input: CreateAgentInput): Promise<string> => {
    const handle = await paseo.agents.create({
      config: { provider: input.provider, systemPrompt: input.systemPrompt || undefined },
      cwd: input.cwd,
      title: input.title,
      labels: input.labels,
    });
    void client.invalidateQueries({ queryKey: ["tw"] });
    return handle.id;
  };
}

export function useArchiveAgent() {
  const paseo = usePaseo();
  return async (agentId: string): Promise<void> => {
    await paseo.agents.ref(agentId).archive();
  };
}
