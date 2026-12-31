import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseSopText } from "./sop-file";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import os from "node:os";
import { canonicalPath, guardReason, writeTarget } from "./sop-guard";

const parsed = parseSopText(readFileSync(path.join(__dirname, "..", "sops", "software-multiplatform.sop.yaml"), "utf8"), "yaml");
if (!parsed.ok) throw new Error("built-in SOP must parse");
const sop = parsed.sop;
const root = "/work/demo";
const node = (id: string) => sop.nodes.find((n) => n.id === id)!;
const base = { root, sop, dirs: {} as Record<string, string> };

describe("writeTarget", () => {
  it("reads the path of file-writing tools only", () => {
    expect(writeTarget({ name: "Write", input: { file_path: "/a/b.md" } })).toBe("/a/b.md");
    expect(writeTarget({ name: "NotebookEdit", input: { notebook_path: "x.ipynb" } })).toBe("x.ipynb");
    expect(writeTarget({ name: "Bash", input: { command: "ls" } })).toBeNull();
    expect(writeTarget({ name: "Write" })).toBeNull();
  });
});

describe("guardReason", () => {
  it("lets a node write inside its own workspace", () => {
    expect(guardReason({ ...base, node: node("backend"), cwd: `${root}/code/backend`, target: "src/app.ts" })).toBeNull();
    expect(guardReason({ ...base, node: node("backend"), cwd: `${root}/code/backend`, target: `${root}/code/backend/README.md` })).toBeNull();
  });

  it("refuses a node writing elsewhere and names the owner", () => {
    expect(guardReason({ ...base, node: node("backend"), cwd: `${root}/code/backend`, target: "../../requirements/PRD.md" })).toMatch(/只能写 code\/backend\/ 里的文件.*属于「需求」工作区（requirements\/）/);
    expect(guardReason({ ...base, node: node("backend"), cwd: `${root}/code/backend`, target: "/etc/hosts" })).toMatch(/不在本工程的任何工作区里/);
    expect(guardReason({ ...base, node: node("backend"), cwd: `${root}/code/backend`, target: `${root}/README.md` })).toMatch(/不在本工作区/);
  });

  it("keeps the root session out of node directories but lets it write elsewhere in the root", () => {
    expect(guardReason({ ...base, node: null, cwd: root, target: "design/ui-spec.md" })).toMatch(/总控会话不改节点目录.*「设计」工作区/);
    expect(guardReason({ ...base, node: null, cwd: root, target: "NOTES.md" })).toBeNull();
  });

  it("honours directory overrides from the binding", () => {
    const dirs = { prd: "docs/req" };
    expect(guardReason({ ...base, dirs, node: node("prd"), cwd: `${root}/docs/req`, target: "PRD.md" })).toBeNull();
    expect(guardReason({ ...base, dirs, node: null, cwd: root, target: "docs/req/PRD.md" })).toMatch(/「需求」工作区（docs\/req\/）/);
  });
});

describe("canonicalPath", () => {
  it("resolves symlinks of the nearest existing ancestor and keeps the missing tail", async () => {
    const real = await mkdtemp(path.join(os.tmpdir(), "tw-real-"));
    const link = `${real}-link`;
    await symlink(real, link);
    try {
      expect(await canonicalPath(path.join(link, "a/b.md"))).toBe(path.join(await realpath(real), "a/b.md"));
      expect(await canonicalPath(link)).toBe(await realpath(real));
    } finally {
      await rm(link, { force: true });
      await rm(real, { recursive: true, force: true });
    }
  });
});
