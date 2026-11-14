import { randomBytes } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type NewEvent,
  ProjectConfigSchema,
  type ProjectConfig,
  type Registry,
  RegistrySchema,
  type RegistryEntry,
  type Run,
  RunSchema,
  type WorkflowEvent,
  WorkflowEventSchema,
} from "../shared/model";

export const STATE_DIR = ".team-workflow";

export function pluginDataDir(): string {
  const home = process.env.PASEO_HOME ?? path.join(os.homedir(), ".paseo");
  return path.join(home, "plugin-data", "team-workflow");
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Writes through a temp file so a crash never leaves a half-written JSON document. */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(tmp, file);
}

async function readJson(file: string): Promise<unknown | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Registry (which project roots this daemon knows about)
// ---------------------------------------------------------------------------

export class RegistryStore {
  constructor(private readonly dir: string = pluginDataDir()) {}

  private get file(): string {
    return path.join(this.dir, "projects.json");
  }

  async read(): Promise<Registry> {
    const raw = await readJson(this.file);
    if (raw === null) return { version: 1, projects: [] };
    const parsed = RegistrySchema.safeParse(raw);
    if (!parsed.success) {
      console.error(`[team-workflow] registry invalid, starting empty: ${parsed.error.message}`);
      return { version: 1, projects: [] };
    }
    return parsed.data;
  }

  async upsert(entry: RegistryEntry): Promise<Registry> {
    const registry = await this.read();
    const projects = registry.projects.filter((p) => p.id !== entry.id && p.rootPath !== entry.rootPath);
    const next = { ...registry, projects: [...projects, entry] };
    await writeJsonAtomic(this.file, next);
    return next;
  }

  async remove(projectId: string): Promise<Registry> {
    const registry = await this.read();
    const next = { ...registry, projects: registry.projects.filter((p) => p.id !== projectId) };
    await writeJsonAtomic(this.file, next);
    return next;
  }
}

// ---------------------------------------------------------------------------
// Project store (<root>/.team-workflow)
// ---------------------------------------------------------------------------

export class ProjectStore {
  readonly dir: string;

  constructor(readonly rootPath: string) {
    this.dir = path.join(rootPath, STATE_DIR);
  }

  static async isInitialized(rootPath: string): Promise<boolean> {
    return exists(path.join(rootPath, STATE_DIR, "project.json"));
  }

  private get projectFile(): string {
    return path.join(this.dir, "project.json");
  }

  private runFile(runId: string): string {
    return path.join(this.dir, "runs", `${safeName(runId)}.json`);
  }

  private eventsFile(runId: string): string {
    return path.join(this.dir, "events", `${safeName(runId)}.jsonl`);
  }

  async ensureLayout(gitignoreRuntimeState: boolean): Promise<void> {
    await mkdir(path.join(this.dir, "runs"), { recursive: true });
    await mkdir(path.join(this.dir, "events"), { recursive: true });
    const ignore = path.join(this.dir, ".gitignore");
    if (gitignoreRuntimeState && !(await exists(ignore))) {
      await writeFile(ignore, "runs/\nevents/\n", "utf8");
    }
  }

  async readProject(): Promise<ProjectConfig | null> {
    const raw = await readJson(this.projectFile);
    if (raw === null) return null;
    return ProjectConfigSchema.parse(raw);
  }

  async writeProject(project: ProjectConfig): Promise<void> {
    await writeJsonAtomic(this.projectFile, ProjectConfigSchema.parse(project));
  }

  async listRuns(): Promise<Run[]> {
    const dir = path.join(this.dir, "runs");
    let files: string[];
    try {
      files = await readdir(dir);
    } catch {
      return [];
    }
    const runs: Run[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      let raw: unknown;
      try {
        raw = await readJson(path.join(dir, file));
      } catch (error) {
        console.error(`[team-workflow] skipping unreadable run file ${file}: ${(error as Error).message}`);
        continue;
      }
      const parsed = RunSchema.safeParse(raw);
      if (parsed.success) runs.push(parsed.data);
      else console.error(`[team-workflow] skipping invalid run file ${file}: ${parsed.error.message}`);
    }
    return runs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  async readRun(runId: string): Promise<Run | null> {
    const raw = await readJson(this.runFile(runId));
    if (raw === null) return null;
    return RunSchema.parse(raw);
  }

  async writeRun(run: Run): Promise<void> {
    await writeJsonAtomic(this.runFile(run.id), RunSchema.parse(run));
  }

  async deleteRun(runId: string): Promise<void> {
    await rm(this.runFile(runId), { force: true });
    await rm(this.eventsFile(runId), { force: true });
  }

  /** Appends events, assigning sequence numbers that continue from the file's last line. */
  async appendEvents(runId: string, events: NewEvent[]): Promise<WorkflowEvent[]> {
    if (events.length === 0) return [];
    const existing = await this.readEvents(runId, { afterSeq: -1, limit: Number.MAX_SAFE_INTEGER });
    let seq = existing.length ? existing[existing.length - 1]!.seq : -1;
    const stamped: WorkflowEvent[] = events.map((e) => ({ ...e, seq: ++seq }));
    await mkdir(path.dirname(this.eventsFile(runId)), { recursive: true });
    await appendFile(this.eventsFile(runId), stamped.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    return stamped;
  }

  async readEvents(runId: string, options: { afterSeq: number; limit: number }): Promise<WorkflowEvent[]> {
    let text: string;
    try {
      text = await readFile(this.eventsFile(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events: WorkflowEvent[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = WorkflowEventSchema.safeParse(JSON.parse(line));
        if (parsed.success && parsed.data.seq > options.afterSeq) events.push(parsed.data);
      } catch {
        // A torn final line after a crash is dropped rather than failing the whole read.
      }
    }
    return events.slice(0, options.limit);
  }

  /** Reads a project-relative file, refusing paths that escape the root. */
  async readProjectFile(relativePath: string, maxBytes = 256 * 1024): Promise<{ exists: boolean; content: string; truncated: boolean }> {
    const absolute = resolveInside(this.rootPath, relativePath);
    try {
      const buffer = await readFile(absolute);
      const truncated = buffer.byteLength > maxBytes;
      return { exists: true, content: buffer.subarray(0, maxBytes).toString("utf8"), truncated };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, content: "", truncated: false };
      throw error;
    }
  }

  async writeProjectFile(relativePath: string, content: string): Promise<string> {
    const absolute = resolveInside(this.rootPath, relativePath);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content, "utf8");
    return absolute;
  }
}

export function resolveInside(root: string, relativePath: string): string {
  const absoluteRoot = path.resolve(root);
  const absolute = path.resolve(absoluteRoot, relativePath);
  if (absolute !== absoluteRoot && !absolute.startsWith(absoluteRoot + path.sep)) {
    throw new Error(`Path escapes the project root: ${relativePath}`);
  }
  return absolute;
}

function safeName(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Unsafe id: ${id}`);
  return id;
}

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
}
