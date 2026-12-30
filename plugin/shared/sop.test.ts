import { describe, expect, it } from "vitest";
import { SopFileSchema, selectOptionalNodes, upstreamMap, validateSop, type SopFile } from "./sop";

function sop(overrides: Record<string, unknown> = {}): SopFile {
  return SopFileSchema.parse({
    sop: 1,
    id: "test/demo",
    name: "示例",
    version: "1.0.0",
    category: "software",
    params: [{ id: "detail", label: "说明" }],
    roles: [
      { id: "pm", name: "产品经理" },
      { id: "dev", name: "开发" },
      { id: "owner", name: "负责人", kind: "human" },
    ],
    nodes: [
      { id: "prd", name: "PRD", role: "pm", workspace: { path: "requirements", title: "需求" }, inputs: ["param:detail"], approval: "human" },
      { id: "dev", name: "开发", role: "dev", workspace: { path: "code/app", title: "App", readOnly: ["requirements"] }, dependsOn: ["prd"], inputs: ["node:prd"] },
      { id: "ok", name: "上线确认", role: "owner", dependsOn: ["dev"], approval: "human" },
    ],
    ...overrides,
  });
}

const messages = (s: SopFile) => validateSop(s).map((i) => i.message).join("\n");

describe("validateSop", () => {
  it("accepts a well-formed SOP", () => {
    expect(validateSop(sop())).toEqual([]);
  });

  it("requires English paths for software SOPs but allows Chinese for general ones", () => {
    const nodes = sop().nodes.map((n) => (n.id === "prd" ? { ...n, workspace: { ...n.workspace!, path: "需求文档" } } : n));
    expect(messages(sop({ nodes }))).toMatch(/必须是英文/);
    expect(validateSop(sop({ nodes, category: "general" }))).toEqual([]);
  });

  it("refuses absolute, parent and .team-workflow paths", () => {
    for (const path of ["/abs", "../up", "a/../b", ".team-workflow/x"]) {
      const nodes = sop().nodes.map((n) => (n.id === "prd" ? { ...n, workspace: { ...n.workspace!, path } } : n));
      expect(validateSop(sop({ nodes })).length, path).toBeGreaterThan(0);
    }
  });

  it("refuses duplicate and nested workspace directories", () => {
    const dup = sop().nodes.map((n) => (n.id === "dev" ? { ...n, workspace: { ...n.workspace!, path: "requirements" } } : n));
    expect(messages(sop({ nodes: dup }))).toMatch(/重复/);
    const nested = sop().nodes.map((n) => (n.id === "dev" ? { ...n, workspace: { ...n.workspace!, path: "requirements/app" } } : n));
    expect(messages(sop({ nodes: nested }))).toMatch(/嵌套/);
  });

  it("requires a workspace for AI nodes and none for human nodes", () => {
    const noWs = sop().nodes.map((n) => (n.id === "dev" ? { ...n, workspace: undefined } : n));
    expect(messages(sop({ nodes: noWs }))).toMatch(/必须指定工作区/);
    const humanWs = sop().nodes.map((n) => (n.id === "ok" ? { ...n, workspace: { path: "release", title: "上线", does: [], doesNot: [], readOnly: [] } } : n));
    expect(messages(sop({ nodes: humanWs }))).toMatch(/不能占工作区/);
  });

  it("finds cycles, missing references and start nodes", () => {
    const cyclic = sop().nodes.map((n) => (n.id === "prd" ? { ...n, dependsOn: ["dev"] } : n));
    const text = messages(sop({ nodes: cyclic }));
    expect(text).toMatch(/有环/);
    expect(text).toMatch(/起始节点/);
    const missing = sop().nodes.map((n) => (n.id === "dev" ? { ...n, dependsOn: ["nope"], role: "ghost", inputs: ["param:x", "node:y"] } : n));
    const m = messages(sop({ nodes: missing }));
    expect(m).toMatch(/「nope」不存在/);
    expect(m).toMatch(/岗位「ghost」/);
    expect(m).toMatch(/参数「x」/);
    expect(m).toMatch(/节点「y」不存在/);
  });

  it("only allows reject targets upstream (or the node itself)", () => {
    const good = sop().nodes.map((n) => (n.id === "ok" ? { ...n, rejectTo: ["prd", "dev"] } : n));
    expect(validateSop(sop({ nodes: good }))).toEqual([]);
    const bad = sop().nodes.map((n) => (n.id === "prd" ? { ...n, rejectTo: ["dev"] } : n));
    expect(messages(sop({ nodes: bad }))).toMatch(/上游节点/);
    // X3 (review-closure-2): a human node can never be sent back — it has no workspace to run in.
    const toHuman = sop().nodes.map((n) => (n.id === "ok" ? { ...n, rejectTo: ["ok"] } : n));
    expect(messages(sop({ nodes: toHuman }))).toMatch(/是人工节点，不能被打回/);
  });

  it("checks parameters referenced in instructions", () => {
    const nodes = sop().nodes.map((n) => (n.id === "prd" ? { ...n, instructions: "按 {{params.detail}} 和 {{ params.missing }} 写" } : n));
    expect(messages(sop({ nodes }))).toMatch(/参数「missing」/);
  });

  it("refuses duplicate ids", () => {
    const nodes = [...sop().nodes, { ...sop().nodes[0], workspace: { ...sop().nodes[0].workspace!, path: "other" } }];
    expect(messages(sop({ nodes }))).toMatch(/节点 id「prd」重复/);
  });
});

describe("selectOptionalNodes", () => {
  const withOptional = () => {
    const base = sop();
    return sop({
      nodes: [
        base.nodes[0],
        { ...base.nodes[1], optional: true },
        { id: "web", name: "Web", role: "dev", optional: true, workspace: { path: "code/web", title: "Web" }, dependsOn: ["prd"] },
        { id: "qa", name: "测试", role: "dev", workspace: { path: "test", title: "测试" }, dependsOn: ["dev", "web"], rejectTo: ["dev", "web"], inputs: ["node:dev"] },
      ],
    });
  };

  it("drops unselected optional nodes and every reference to them", () => {
    const picked = selectOptionalNodes(withOptional(), ["web"]);
    expect(picked.nodes.map((n) => n.id)).toEqual(["prd", "web", "qa"]);
    const qa = picked.nodes.find((n) => n.id === "qa")!;
    expect(qa.dependsOn).toEqual(["web"]);
    expect(qa.rejectTo).toEqual(["web"]);
    expect(qa.inputs).toEqual([]);
    expect(validateSop(picked)).toEqual([]);
  });

  it("keeps the SOP unchanged when every optional node is selected", () => {
    const s = withOptional();
    expect(selectOptionalNodes(s, ["dev", "web"])).toBe(s);
  });
});

describe("upstreamMap", () => {
  it("collects transitive dependencies", () => {
    const up = upstreamMap(sop().nodes);
    expect([...up.get("ok")!].sort()).toEqual(["dev", "prd"]);
    expect(up.get("prd")!.size).toBe(0);
  });
});
