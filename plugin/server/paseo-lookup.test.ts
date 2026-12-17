import { describe, expect, it } from "vitest";
import { paseoAgentLookup, resolveAgentScope, scopeFromRefetch, type RefetchLike } from "./paseo-lookup";

const project = { id: "prj_jinyun", rootPath: "/Users/guest2/Projects/Jinyun-app" };
const MEMBER = { "team-workflow/project": "prj_jinyun" };
// Real shape: placements carry the project's projectId; the list's projectKey is host:…:path.
const roots = new Map([
  ["k_jinyun", "/Users/guest2/Projects/Jinyun-app"],
  ["k_nola", "/Users/guest2/workspace/nola"],
]);
const registry = [
  { projectId: "k_jinyun", projectKey: "host:srv_x:/Users/guest2/Projects/Jinyun-app", projectRootPath: "/Users/guest2/Projects/Jinyun-app" },
  { projectId: "k_nola", projectKey: "host:srv_x:/Users/guest2/workspace/nola", projectRootPath: "/Users/guest2/workspace/nola" },
];

function refetch(cwd: string, projectKey: string | null, extra: Partial<RefetchLike["agent"]> = {}, projectName = "x"): RefetchLike {
  return { agent: { cwd, labels: {}, archivedAt: null, ...extra }, project: projectKey ? { projectKey, projectName, checkout: { cwd } } : null };
}

/** Minimal fake of the SDK surface the lookup touches. */
function fakePaseo(agents: Record<string, RefetchLike | null>, options: { failProjects?: boolean } = {}) {
  let projectCalls = 0;
  const paseo = {
    agents: { ref: (id: string) => ({ refresh: async () => agents[id] ?? null }) },
    projects: {
      list: async () => {
        projectCalls += 1;
        if (options.failProjects) throw new Error("registry down");
        return { projects: registry };
      },
    },
  };
  return { paseo: paseo as never, calls: () => projectCalls };
}

describe("scopeFromRefetch", () => {
  it("uses the Paseo project root when the placement is known", () => {
    expect(scopeFromRefetch(project, refetch("/tmp/elsewhere", "k_jinyun"), roots).scope).toBe("current");
    const other = scopeFromRefetch(project, refetch("/Users/guest2/workspace/nola", "k_nola", {}, "nola"), roots);
    expect(other).toEqual({ exists: true, archived: false, scope: "readonly", member: false, projectName: "nola" });
  });

  it("falls back to the working directory and honours this plugin's label", () => {
    expect(scopeFromRefetch(project, refetch("/Users/guest2/Projects/Jinyun-app/ios", null), new Map()).scope).toBe("current");
    expect(scopeFromRefetch(project, refetch("/Users/guest2/workspace/nola", "k_nola", { labels: { "team-workflow/project": "p" } }), roots).scope).toBe("self");
  });

  it("reports missing and archived agents", () => {
    expect(scopeFromRefetch(project, null, roots)).toMatchObject({ exists: false, scope: "readonly" });
    expect(scopeFromRefetch(project, refetch("/Users/guest2/Projects/Jinyun-app", "k_jinyun", { archivedAt: "2026-11-01" }), roots).archived).toBe(true);
  });
});

describe("team membership", () => {
  it("is the project label: same project → member; other project or none → not", () => {
    expect(scopeFromRefetch(project, refetch("/Users/guest2/Projects/Jinyun-app/ios", "k_jinyun", { labels: MEMBER }), roots).member).toBe(true);
    // A temporary session inside the project directory is still not a member.
    expect(scopeFromRefetch(project, refetch("/Users/guest2/Projects/Jinyun-app/ios", "k_jinyun"), roots).member).toBe(false);
    expect(scopeFromRefetch(project, refetch("/x", null, { labels: { "team-workflow/project": "prj_other" } }), roots).member).toBe(false);
  });
});

describe("paseoAgentLookup", () => {
  it("maps each bound agent to ok / missing / archived / out_of_scope and reads the registry once", async () => {
    const { paseo, calls } = fakePaseo({
      a_ok: refetch("/Users/guest2/Projects/Jinyun-app/ios", "k_jinyun", { labels: MEMBER }),
      a_temp: refetch("/Users/guest2/Projects/Jinyun-app/ios", "k_jinyun"),
      a_gone: null,
      a_old: refetch("/Users/guest2/Projects/Jinyun-app", "k_jinyun", { archivedAt: "2026-11-01" }),
      a_other: refetch("/Users/guest2/workspace/nola", "k_nola"),
    });
    const lookup = paseoAgentLookup(paseo, project);
    expect(await lookup("a_ok")).toBe("ok");
    expect(await lookup("a_gone")).toBe("missing");
    expect(await lookup("a_old")).toBe("archived");
    expect(await lookup("a_other")).toBe("out_of_scope");
    expect(await lookup("a_temp")).toBe("out_of_scope");
    expect(calls()).toBe(1);
  });

  it("matches a placement by projectId even when the working directory is outside the root", async () => {
    const { paseo } = fakePaseo({ a_wt: refetch("/tmp/worktrees/jinyun-feature", "k_jinyun") });
    expect((await resolveAgentScope(paseo, project, "a_wt")).scope).toBe("current");
  });

  it("still decides by working directory when the project registry fails", async () => {
    const { paseo } = fakePaseo({ a_ios: refetch("/Users/guest2/Projects/Jinyun-app/ios", "k_jinyun"), a_other: refetch("/Users/guest2/workspace/nola", "k_nola") }, { failProjects: true });
    expect((await resolveAgentScope(paseo, project, "a_ios")).scope).toBe("current");
    expect((await resolveAgentScope(paseo, project, "a_other")).scope).toBe("readonly");
  });
});
