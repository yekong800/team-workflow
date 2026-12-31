import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSopText } from "./sop-file";
import { judgePrompt, parseVerdict, ScopeJudge, type JudgePort } from "./sop-judge";

const parsed = parseSopText(readFileSync(path.join(__dirname, "..", "sops", "software-multiplatform.sop.yaml"), "utf8"), "yaml");
if (!parsed.ok) throw new Error("built-in SOP must parse");
const SOP = parsed.sop;
const IDS = SOP.nodes.filter((n) => n.workspace).map((n) => n.id);

class FakeJudge implements JudgePort {
  created: { cwd: string; labels: Record<string, string> }[] = [];
  asked: string[] = [];
  dead = new Set<string>();
  answer: string | null = '{"verdict":"out","targetNode":"prd","reason":"整理需求属于需求工作区"}';
  async create(input: { cwd: string; title: string; systemPrompt: string; labels: Record<string, string> }) {
    this.created.push(input);
    return `judge-${this.created.length}`;
  }
  async alive(id: string) {
    return !this.dead.has(id);
  }
  async ask(_id: string, prompt: string) {
    this.asked.push(prompt);
    if (this.answer === "throw") throw new Error("模型不可用");
    return this.answer;
  }
}

let dir: string;
let port: FakeJudge;
let judge: ScopeJudge;
const ask = (request: string, nodeId = "backend") => judge.judge({ projectId: "prj_a", projectName: "demo", sop: SOP, dirs: {}, nodeId, request });

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "tw-judge-"));
  port = new FakeJudge();
  judge = new ScopeJudge({ port: () => port, dataDir: dir, dailyLimit: 3 });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("parseVerdict", () => {
  it("reads the JSON line and maps the target to a node", () => {
    expect(parseVerdict('结果：{"verdict":"out","targetNode":"requirements/","reason":"x"}', ["requirements"])).toEqual({ verdict: "out", targetNode: "requirements", reason: "x" });
    expect(parseVerdict('{"verdict":"in","reason":"后台代码"}', IDS)).toEqual({ verdict: "in", reason: "后台代码" });
    expect(parseVerdict('{"verdict":"out","targetNode":"nowhere","reason":"x"}', IDS)?.verdict).toBe("unsure");
    expect(parseVerdict("好的", IDS)).toBeNull();
    expect(parseVerdict('{"verdict":"maybe"}', IDS)).toBeNull();
  });

  it("gives the judge the whole scope table", () => {
    const prompt = judgePrompt(SOP, { prd: "docs/req" }, "backend", "写 PRD");
    expect(prompt).toMatch(/- prd（docs\/req\/，「需求」）：只做 需求整理、PRD、验收标准/);
    expect(prompt).toMatch(/当前会话所在工作区：backend\n用户要求：写 PRD/);
  });
});

describe("ScopeJudge", () => {
  it("creates one judge session per project in the plugin data directory and reuses it", async () => {
    expect(await ask("帮我整理需求")).toMatchObject({ verdict: "out", targetNode: "prd" });
    await ask("再整理一次需求");
    expect(port.created).toHaveLength(1);
    expect(port.created[0]!.cwd).toBe(path.join(dir, "scope-judge"));
    expect(port.created[0]!.labels["team-workflow/role"]).toBe("scope-judge");
    // A new ScopeJudge (plugin restart) reuses the saved session; an archived one is replaced.
    const again = new ScopeJudge({ port: () => port, dataDir: dir });
    await again.judge({ projectId: "prj_a", projectName: "demo", sop: SOP, dirs: {}, nodeId: "backend", request: "第三条" });
    expect(port.created).toHaveLength(1);
    port.dead.add("judge-1");
    await again.judge({ projectId: "prj_a", projectName: "demo", sop: SOP, dirs: {}, nodeId: "backend", request: "第四条" });
    expect(port.created).toHaveLength(2);
  });

  it("caches the same request in the same workspace", async () => {
    await ask("帮我整理需求");
    await ask("帮我整理需求 ");
    expect(port.asked).toHaveLength(1);
    await ask("帮我整理需求", "ios");
    expect(port.asked).toHaveLength(2);
  });

  it("treats timeouts, errors and unreadable answers as unsure and counts failures", async () => {
    port.answer = null;
    expect(await ask("a")).toMatchObject({ verdict: "unsure", failed: true, reason: expect.stringMatching(/判定超时/) });
    port.answer = "throw";
    expect((await ask("b")).reason).toMatch(/模型不可用/);
    port.answer = "我觉得是后台";
    expect((await ask("c")).reason).toMatch(/看不懂/);
    expect(judge.failureCount("prj_a")).toBe(3);
  });

  it("stops asking after the daily limit", async () => {
    for (const r of ["a", "b", "c"]) await ask(r);
    expect(await ask("d")).toMatchObject({ verdict: "unsure", failed: true, reason: "今天的范围判定次数已用完" });
    expect(port.asked).toHaveLength(3);
  });
});
