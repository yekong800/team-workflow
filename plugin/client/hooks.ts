import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as rpc from "../shared/rpc";

export const keys = {
  projects: ["tw", "projects"] as const,
  project: (id: string) => ["tw", "project", id] as const,
  runs: (id: string) => ["tw", "runs", id] as const,
  run: (id: string, runId: string) => ["tw", "run", id, runId] as const,
  events: (id: string, runId: string) => ["tw", "events", id, runId] as const,
  file: (id: string, path: string) => ["tw", "file", id, path] as const,
};

export function useProjects() {
  const list = useRpc(rpc.projectList);
  return useQuery({ queryKey: keys.projects, queryFn: () => list({}) });
}

export function useProject(projectId: string | null) {
  const get = useRpc(rpc.projectGet);
  return useQuery({
    queryKey: keys.project(projectId ?? "none"),
    queryFn: () => get({ projectId: projectId! }),
    enabled: projectId !== null,
  });
}

export function useRuns(projectId: string | null, live = true) {
  const list = useRpc(rpc.runList);
  return useQuery({
    queryKey: keys.runs(projectId ?? "none"),
    queryFn: () => list({ projectId: projectId! }),
    enabled: projectId !== null,
    refetchInterval: live ? 3000 : false,
  });
}

export function useEvents(projectId: string | null, runId: string | null) {
  const list = useRpc(rpc.eventsList);
  return useQuery({
    queryKey: keys.events(projectId ?? "none", runId ?? "none"),
    queryFn: () => list({ projectId: projectId!, runId: runId!, afterSeq: -1, limit: 500 }),
    enabled: projectId !== null && runId !== null,
    refetchInterval: 3000,
  });
}

export function useFile(projectId: string | null, relativePath: string | null) {
  const read = useRpc(rpc.fileRead);
  return useQuery({
    queryKey: keys.file(projectId ?? "none", relativePath ?? "none"),
    queryFn: () => read({ projectId: projectId!, relativePath: relativePath! }),
    enabled: projectId !== null && relativePath !== null,
  });
}

/** Invalidates every query of one project after a mutation. */
export function useInvalidateProject() {
  const client = useQueryClient();
  return (projectId?: string) => {
    void client.invalidateQueries({ queryKey: keys.projects });
    if (projectId) void client.invalidateQueries({ queryKey: ["tw"], predicate: (q) => q.queryKey.includes(projectId) });
  };
}

export function useProjectMutations() {
  const invalidate = useInvalidateProject();
  const scan = useRpc(rpc.projectScan);
  const init = useRpc(rpc.projectInit);
  const remove = useRpc(rpc.projectRemove);
  const updateRole = useRpc(rpc.projectUpdateRole);
  const updatePipeline = useRpc(rpc.projectUpdatePipeline);
  return {
    scan: useMutation({ mutationFn: scan }),
    init: useMutation({ mutationFn: init, onSuccess: (r) => invalidate(r.project.id) }),
    remove: useMutation({ mutationFn: remove, onSuccess: () => invalidate() }),
    updateRole: useMutation({ mutationFn: updateRole, onSuccess: (r) => invalidate(r.project.id) }),
    updatePipeline: useMutation({ mutationFn: updatePipeline, onSuccess: (r) => invalidate(r.project.id) }),
  };
}

export function useRunMutations(projectId: string | null) {
  const invalidate = useInvalidateProject();
  const done = () => invalidate(projectId ?? undefined);
  const create = useRpc(rpc.runCreate);
  const control = useRpc(rpc.runControl);
  const approve = useRpc(rpc.stageApprove);
  const reject = useRpc(rpc.stageReject);
  const retry = useRpc(rpc.stageRetry);
  const force = useRpc(rpc.stageForceComplete);
  const updateBug = useRpc(rpc.bugUpdate);
  return {
    create: useMutation({ mutationFn: create, onSuccess: done }),
    control: useMutation({ mutationFn: control, onSuccess: done }),
    approve: useMutation({ mutationFn: approve, onSuccess: done }),
    reject: useMutation({ mutationFn: reject, onSuccess: done }),
    retry: useMutation({ mutationFn: retry, onSuccess: done }),
    forceComplete: useMutation({ mutationFn: force, onSuccess: done }),
    updateBug: useMutation({ mutationFn: updateBug, onSuccess: done }),
  };
}

export function errorText(error: unknown): string | null {
  if (!error) return null;
  return error instanceof Error ? error.message : String(error);
}
