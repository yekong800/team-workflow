import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildProjectConfig, DEFAULT_MODULES } from "../shared/pipeline-template";
import { createRun } from "./engine";
import { ProjectStore, RegistryStore, resolveInside, writeJsonAtomic } from "./store";

const NOW = "2026-11-13T10:00:00.000Z";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "team-workflow-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function project() {
  return buildProjectConfig({
    id: "prj_store",
    name: "demo",
    rootPath: root,
    modules: Object.fromEntries(Object.entries(DEFAULT_MODULES).map(([k, v]) => [k, v.dir])),
    now: NOW,
  });
}

describe("ProjectStore", () => {
  it("round-trips the project config and creates the layout with a gitignore", async () => {
    const store = new ProjectStore(root);
    expect(await ProjectStore.isInitialized(root)).toBe(false);
    await store.ensureLayout(true);
    await store.writeProject(project());
    expect(await ProjectStore.isInitialized(root)).toBe(true);
    const loaded = await store.readProject();
    expect(loaded?.id).toBe("prj_store");
    expect(Object.keys(loaded!.roles).sort()).toEqual(["android", "backend", "design", "ios", "lead", "pm", "qa"]);
    expect(await readFile(path.join(root, ".team-workflow", ".gitignore"), "utf8")).toBe("runs/\nevents/\nsop-runs/\n");
  });

  it("stores runs and lists them newest first, skipping invalid files", async () => {
    const store = new ProjectStore(root);
    await store.ensureLayout(false);
    const p = project();
    await store.writeRun(createRun(p, { id: "run_a", featureSlug: "a", title: "A", now: "2026-01-01T00:00:00.000Z" }));
    await store.writeRun(createRun(p, { id: "run_b", featureSlug: "b", title: "B", now: "2026-02-01T00:00:00.000Z" }));
    await writeFile(path.join(root, ".team-workflow", "runs", "broken.json"), "{not json", "utf8");
    const runs = await store.listRuns();
    expect(runs.map((r) => r.id)).toEqual(["run_b", "run_a"]);
    expect(await store.readRun("missing")).toBeNull();
  });

  it("appends events with continuing sequence numbers and reads after a cursor", async () => {
    const store = new ProjectStore(root);
    await store.ensureLayout(false);
    const base = { at: NOW, runId: "run_a", level: "info" as const, type: "t", message: "m" };
    const first = await store.appendEvents("run_a", [base, base]);
    expect(first.map((e) => e.seq)).toEqual([0, 1]);
    const second = await store.appendEvents("run_a", [base]);
    expect(second[0]!.seq).toBe(2);
    expect((await store.readEvents("run_a", { afterSeq: 0, limit: 10 })).map((e) => e.seq)).toEqual([1, 2]);
    expect(await store.readEvents("nope", { afterSeq: -1, limit: 10 })).toEqual([]);
  });

  it("drops a torn trailing line instead of failing the read", async () => {
    const store = new ProjectStore(root);
    await store.ensureLayout(false);
    await store.appendEvents("run_a", [{ at: NOW, runId: "run_a", level: "info", type: "t", message: "m" }]);
    const file = path.join(root, ".team-workflow", "events", "run_a.jsonl");
    await writeFile(file, (await readFile(file, "utf8")) + '{"seq":1,"at":"x"', "utf8");
    const events = await store.readEvents("run_a", { afterSeq: -1, limit: 10 });
    expect(events).toHaveLength(1);
  });

  it("refuses ids and paths that escape the state directory", async () => {
    const store = new ProjectStore(root);
    await expect(store.readRun("../etc")).rejects.toThrow(/Unsafe id/);
    expect(() => resolveInside(root, "../outside.txt")).toThrow(/escapes/);
    expect(resolveInside(root, "requirements/PRD.md")).toBe(path.join(root, "requirements", "PRD.md"));
    await store.writeProjectFile("requirements/features/x/PRD.md", "# PRD");
    const read = await store.readProjectFile("requirements/features/x/PRD.md");
    expect(read).toEqual({ exists: true, content: "# PRD", truncated: false });
    expect((await store.readProjectFile("missing.md")).exists).toBe(false);
  });
});

describe("RegistryStore", () => {
  it("upserts by id or path and removes entries", async () => {
    const registry = new RegistryStore(path.join(root, "data"));
    expect((await registry.read()).projects).toEqual([]);
    await registry.upsert({ id: "a", rootPath: "/p/a", name: "A", addedAt: NOW });
    await registry.upsert({ id: "b", rootPath: "/p/b", name: "B", addedAt: NOW });
    await registry.upsert({ id: "a2", rootPath: "/p/a", name: "A again", addedAt: NOW });
    expect((await registry.read()).projects.map((p) => p.id).sort()).toEqual(["a2", "b"]);
    await registry.remove("b");
    expect((await registry.read()).projects.map((p) => p.id)).toEqual(["a2"]);
  });
});

describe("writeJsonAtomic", () => {
  it("leaves no temp files behind", async () => {
    const file = path.join(root, "nested", "x.json");
    await writeJsonAtomic(file, { ok: true });
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ ok: true });
    const { readdir } = await import("node:fs/promises");
    expect(await readdir(path.dirname(file))).toEqual(["x.json"]);
  });
});

describe("migrateProject", () => {
  it("renames the old completion tool in role SOULs", async () => {
    const { migrateProject } = await import("./store");
    const { buildProjectConfig } = await import("../shared/pipeline-template");
    const base = buildProjectConfig({ id: "p", name: "n", rootPath: "/r", modules: { requirements: "requirements" }, now: "2026-12-03T00:00:00.000Z" });
    const old = { ...base, roles: { ...base.roles, pm: { ...base.roles.pm!, soul: "5. 完成后必须调用 workflow_complete_stage。" } } };
    expect(migrateProject(old).roles.pm!.soul).toBe("5. 完成后必须调用 workflow_report。");
    expect(migrateProject(base)).toBe(base);
  });
});

describe("event paging", () => {
  it("reads the newest events, pages back, and keeps seq continuous across store instances", async () => {
    const { mkdtemp: mk, rm: remove } = await import("node:fs/promises");
    const { ProjectStore } = await import("./store");
    const dir = await mk(path.join(os.tmpdir(), "tw-events-"));
    try {
      const store = new ProjectStore(dir);
      const ev = (n: number) => ({ at: "2026-12-03T00:00:00.000Z", runId: "r", level: "info" as const, type: "t", message: `m${n}` });
      for (let i = 0; i < 5; i += 1) await store.appendEvents("r", [ev(i * 2), ev(i * 2 + 1)]);
      const tail = await store.readEvents("r", { afterSeq: -1, limit: 3, tail: true });
      expect(tail.map((e) => e.seq)).toEqual([7, 8, 9]);
      expect((await store.readEvents("r", { afterSeq: -1, limit: 2, tail: true, beforeSeq: 7 })).map((e) => e.seq)).toEqual([5, 6]);
      expect((await store.readEvents("r", { afterSeq: 8, limit: 10 })).map((e) => e.seq)).toEqual([9]);
      // A fresh store (plugin reload) continues from the file's last seq.
      const again = await new ProjectStore(dir).appendEvents("r", [ev(10)]);
      expect(again[0]!.seq).toBe(10);
    } finally {
      await remove(dir, { recursive: true, force: true });
    }
  });
});
