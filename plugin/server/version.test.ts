import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bundledCli, compareVersions, isReleaseRemote, parseApiTags, parseInstall, parseTags, releaseNotes, VersionService, type VersionDeps } from "./version";

const TMP: string[] = [];
async function tmpDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tw-version-"));
  TMP.push(dir);
  return dir;
}
afterEach(async () => {
  for (const d of TMP.splice(0)) await fs.rm(d, { recursive: true, force: true });
});

describe("version helpers", () => {
  it("compares semantic versions", () => {
    expect(compareVersions("v0.2.0", "v0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.1.0", "v0.1.0")).toBe(0);
    expect(compareVersions("v1.0.0", "v0.9.9")).toBeGreaterThan(0);
  });

  it("parses release tags from git ls-remote, preferring annotated tag commits", () => {
    const out = [
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v0.1.0",
      "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v0.2.0",
      "cccccccccccccccccccccccccccccccccccccccc refs/tags/v0.2.0^{}",
      "dddddddddddddddddddddddddddddddddddddddd refs/tags/not-a-version",
      "",
    ].join("\n");
    expect(parseTags(out)).toEqual([
      { tag: "v0.1.0", commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      { tag: "v0.2.0", commit: "cccccccccccccccccccccccccccccccccccccccc" },
    ]);
  });

  it("parses and sorts GitHub API tags", () => {
    const tags = parseApiTags([
      { name: "v0.1.0", commit: { sha: "a" } },
      { name: "v0.10.0", commit: { sha: "b" } },
      { name: "latest" },
    ]);
    expect(tags.map((t) => t.tag)).toEqual(["v0.1.0", "v0.10.0"]);
  });

  it("extracts changelog sections between two versions", () => {
    const md = `# 更新记录\n\n## v0.2.0 · 2026-12-20\n\n- 新功能\n\n## v0.1.1 · 2026-12-18\n\n- 修复\n\n## v0.1.0 · 2026-12-16\n\n- 首个版本\n`;
    const notes = releaseNotes(md, "0.1.0", "v0.2.0");
    expect(notes).toContain("v0.1.1");
    expect(notes).toContain("v0.2.0");
    expect(notes).not.toContain("首个版本");
    expect(releaseNotes("# 更新记录\n", "0.1.0", "v0.2.0")).toBeNull();
  });

  it("recognises the release repository remote", () => {
    expect(isReleaseRemote("git@github.com:yekong800/team-workflow.git")).toBe(true);
    expect(isReleaseRemote("https://github.com/yekong800/team-workflow")).toBe(true);
    expect(isReleaseRemote("git@github.com:someone/team-workflow.git")).toBe(false);
    expect(isReleaseRemote(null)).toBe(false);
  });

  it("reads install info from paseo plugin ls json", () => {
    const info = parseInstall([
      { id: "other", installation: { identity: { kind: "directory", path: "/x" } } },
      { id: "team-workflow", installation: { identity: { kind: "git", remote: "git@github.com:yekong800/team-workflow.git" }, currentRevision: "abc123456" } },
    ]);
    expect(info).toEqual({ kind: "git", source: "git@github.com:yekong800/team-workflow.git", revision: "abc123456" });
    expect(parseInstall([])).toBeNull();
  });

  it("finds the paseo CLI bundled in the app", () => {
    expect(bundledCli("/Applications/Kinyo Buddy.app/Contents/MacOS/Buddy", (p) => p === "/Applications/Kinyo Buddy.app/Contents/Resources/bin/paseo")).toBe(
      "/Applications/Kinyo Buddy.app/Contents/Resources/bin/paseo",
    );
    expect(bundledCli("/usr/local/bin/node", () => true)).toBeNull();
  });
});

const CHANGELOG = `# 更新记录\n\n## v0.2.0 · 2026-12-20\n\n- 新功能\n\n## v0.1.0 · 2026-12-16\n\n- 首个版本\n`;

function fakeDeps(over: Partial<VersionDeps> = {}): VersionDeps & { spawned: string[]; calls: { bin: string; args: string[] }[] } {
  const spawned: string[] = [];
  const calls: { bin: string; args: string[] }[] = [];
  return {
    spawned,
    calls,
    run: async (bin, args) => {
      calls.push({ bin, args });
      if (bin === "git") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa refs/tags/v0.1.0\nbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb refs/tags/v0.2.0\n";
      if (args[0] === "plugin" && args[1] === "ls") return JSON.stringify([{ id: "team-workflow", installation: { identity: { kind: "git", remote: "git@github.com:yekong800/team-workflow.git" }, currentRevision: "abc1234" } }]);
      return "";
    },
    fetchText: async (url) => {
      if (url.includes("/tags")) return JSON.stringify([{ name: "v0.2.0" }]);
      if (url.includes("CHANGELOG.md")) return CHANGELOG;
      throw new Error(`unexpected url ${url}`);
    },
    spawnUpdate: (_cli, tag, logFile, exitFile) => {
      spawned.push(tag);
      void fs.writeFile(logFile, "updated ok\n");
      void fs.writeFile(exitFile, "0\n");
    },
    cli: () => "/bin/paseo",
    now: () => Date.now(),
    ...over,
  };
}

describe("VersionService", () => {
  it("finds the latest release and its notes", async () => {
    const dir = await tmpDir();
    const svc = new VersionService(dir, "0.1.0", fakeDeps());
    const st = await svc.state();
    expect(st.latest?.tag).toBe("v0.2.0");
    expect(st.latest?.notes).toContain("新功能");
    expect(st.updateAvailable).toBe(true);
    expect(st.canUpdate).toBe(true);
    expect(st.install).toEqual({ kind: "git", source: "git@github.com:yekong800/team-workflow.git", revision: "abc1234" });
  });

  it("falls back to the GitHub API when git fails", async () => {
    const dir = await tmpDir();
    const deps = fakeDeps({
      run: async (bin, args) => {
        if (bin === "git") throw new Error("git: not found");
        if (args[0] === "plugin" && args[1] === "ls")
          return JSON.stringify([{ id: "team-workflow", installation: { identity: { kind: "git", remote: "git@github.com:yekong800/team-workflow.git" } } }]);
        return "";
      },
    });
    const st = await new VersionService(dir, "0.1.0", deps).state();
    expect(st.latest?.tag).toBe("v0.2.0");
    expect(st.checkError).toBeNull();
  });

  it("reports no releases and cannot update a local directory install", async () => {
    const dir = await tmpDir();
    const deps = fakeDeps({
      run: async (bin, args) => {
        if (bin === "git") return "";
        if (args[0] === "plugin" && args[1] === "ls")
          return JSON.stringify([{ id: "team-workflow", installation: { identity: { kind: "directory", path: "/dev/team-workflow/plugin" } } }]);
        return "";
      },
      fetchText: async () => "[]",
    });
    const st = await new VersionService(dir, "0.1.0", deps).state();
    expect(st.latest).toBeNull();
    expect(st.checkError).toContain("还没有发布版本");
    expect(st.canUpdate).toBe(false);
    expect(st.cannotUpdateReason).toContain("本地目录");
  });

  it("reports a connection error when GitHub is unreachable", async () => {
    const dir = await tmpDir();
    const deps = fakeDeps({
      run: async (bin, args) => {
        if (bin === "git") throw new Error("network is unreachable");
        if (args[0] === "plugin" && args[1] === "ls") return "[]";
        return "";
      },
      fetchText: async () => {
        throw new Error("HTTP 502");
      },
    });
    const st = await new VersionService(dir, "0.1.0", deps).state();
    expect(st.latest).toBeNull();
    expect(st.checkError).toContain("连不上 GitHub");
    expect(st.checkError).toContain("network is unreachable");
  });

  it("records a successful update after the plugin restarts on the new version", async () => {
    const dir = await tmpDir();
    const deps = fakeDeps();
    const before = new VersionService(dir, "0.1.0", deps);
    await before.update("v0.2.0");
    expect(deps.spawned).toEqual(["v0.2.0"]);
    const running = await before.state();
    expect(running.update?.state).toBe("running");

    const after = new VersionService(dir, "0.2.0", deps);
    const done = await after.state();
    expect(done.update).toMatchObject({ state: "done", target: "v0.2.0", from: "v0.1.0" });
    expect(done.updateAvailable).toBe(false);
  });

  it("marks an update failed when the update command exits non-zero", async () => {
    const dir = await tmpDir();
    const deps = fakeDeps({
      spawnUpdate: (_cli, _tag, logFile, exitFile) => {
        void fs.writeFile(logFile, "fatal: could not install\n");
        void fs.writeFile(exitFile, "1\n");
      },
    });
    const svc = new VersionService(dir, "0.1.0", deps);
    await svc.update("v0.2.0");
    const st = await new VersionService(dir, "0.1.0", deps).state();
    expect(st.update?.state).toBe("failed");
    expect(st.update?.message).toContain("fatal: could not install");
  });

  it("rejects invalid update requests", async () => {
    const dir = await tmpDir();
    const svc = new VersionService(dir, "0.2.0", fakeDeps());
    await expect(svc.update("v0.2.0")).rejects.toThrow(/不需要更新/);
    await expect(svc.update("v0.3.0")).rejects.toThrow(/没有 v0\.3\.0/);
  });
});
