import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { selectOptionalNodes, sopJsonSchema, validateSop } from "../shared/sop";
import { parseSopText, serializeSop, sopFormatOf } from "./sop-file";

const root = join(__dirname, "..");
const builtinText = readFileSync(join(root, "sops/software-multiplatform.sop.yaml"), "utf8");

function load(text: string, format: "yaml" | "json" = "yaml") {
  const result = parseSopText(text, format);
  if (!result.ok) throw new Error(result.errors.map((e) => `${e.path} ${e.message}`).join("\n"));
  return result;
}
const errorsOf = (text: string, format: "yaml" | "json" = "yaml") => {
  const result = parseSopText(text, format);
  return result.ok ? "" : result.errors.map((e) => `${e.path} ${e.message}`).join("\n");
};

const minimal = `sop: 1
id: t/min
name: 最小
version: "1.0.0"
category: general
roles: [{ id: a, name: 写手 }]
nodes:
  - id: write
    name: 写作
    role: a
    workspace: { path: 正文, title: 正文 }
    instructions: |-
      第一行
      注意: 这里有半角冒号也没关系
`;

describe("built-in SOP: 软件开发（多端）", () => {
  it("parses and passes every structure check", () => {
    const { sop, issues } = load(builtinText);
    expect(issues).toEqual([]);
    expect(sop.nodes.map((n) => n.id)).toEqual(["prd", "design", "api", "backend", "ios", "android", "harmony", "admin-web", "test", "release"]);
    expect(sop.nodes.filter((n) => n.optional).map((n) => n.id)).toEqual(["ios", "android", "harmony", "admin-web"]);
    expect(sop.nodes.find((n) => n.id === "release")!.workspace).toBeUndefined();
    expect(sop.maxRejects).toBe(5);
  });

  it("stays valid with no client selected (only the backend is built)", () => {
    const picked = selectOptionalNodes(load(builtinText).sop, []);
    expect(validateSop(picked)).toEqual([]);
    expect(picked.nodes.find((n) => n.id === "test")!.dependsOn).toEqual(["backend"]);
  });
});

describe("parseSopText", () => {
  it("keeps block text as written, including half-width colons inside it", () => {
    const { sop } = load(minimal);
    expect(sop.nodes[0].instructions).toBe("第一行\n注意: 这里有半角冒号也没关系");
  });

  it("explains an unquoted version that YAML reads as a number", () => {
    expect(errorsOf(minimal.replace('version: "1.0.0"', "version: 1.10"))).toMatch(/版本号被当成了数字 1\.1，请加引号/);
  });

  it("explains a half-width colon in plain text", () => {
    expect(errorsOf(minimal.replace("name: 最小", "name: 注意: 先读 PRD"))).toMatch(/半角冒号/);
  });

  it("refuses duplicate keys, aliases and custom tags", () => {
    expect(errorsOf(minimal.replace("name: 最小", "name: 最小\nname: 重复"))).toMatch(/DUPLICATE_KEY/);
    expect(errorsOf(`${minimal}tags: &t [a]\nindustry: *t\n`)).toMatch(/别名/);
    expect(errorsOf(minimal.replace("name: 最小", "name: !custom 最小"))).toMatch(/YAML 格式错误/);
  });

  it("refuses files over 256 KB and newer format versions", () => {
    expect(errorsOf(`${minimal}description: "${"x".repeat(270 * 1024)}"\n`)).toMatch(/超过 256 KB/);
    expect(errorsOf(minimal.replace("sop: 1", "sop: 2"))).toMatch(/升级插件/);
  });

  it("reports schema problems in Chinese with their path", () => {
    const text = errorsOf(minimal.replace("category: general", "category: art").replace("roles: [{ id: a, name: 写手 }]", "roles: []"));
    expect(text).toMatch(/category 只能是 "software" \/ "general"/);
    expect(text).toMatch(/roles 至少要有 1 项/);
  });

  it("loads files with structure problems but reports them as issues", () => {
    const result = parseSopText(minimal.replace("role: a", "role: ghost"), "yaml");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.issues.map((i) => i.message).join()).toMatch(/岗位「ghost」/);
  });

  it("keeps unknown fields so newer files round-trip", () => {
    const { sop } = load(`${minimal}futureField: { a: 1 }\n`);
    expect((sop as Record<string, unknown>).futureField).toEqual({ a: 1 });
    expect(load(serializeSop(sop, "yaml")).sop).toEqual(sop);
  });

  it("reads JSON with the same model", () => {
    expect(errorsOf("{ \"sop\": 1, }", "json")).toMatch(/JSON 格式错误/);
    const fromYaml = load(builtinText).sop;
    expect(load(JSON.stringify(fromYaml), "json").sop).toEqual(fromYaml);
  });
});

describe("serializeSop", () => {
  it("round-trips the built-in SOP through YAML and JSON", () => {
    const sop = load(builtinText).sop;
    const yaml = serializeSop(sop, "yaml");
    expect(yaml.startsWith("# yaml-language-server: $schema=")).toBe(true);
    expect(load(yaml).sop).toEqual(sop);
    expect(load(serializeSop(sop, "json"), "json").sop).toEqual({ ...sop, $schema: expect.any(String) });
  });

  it("writes multi-line text as literal blocks and leaves defaults out", () => {
    const yaml = serializeSop(load(minimal).sop, "yaml");
    expect(yaml).toContain("instructions: |-\n");
    expect(yaml).not.toMatch(/optional: false|approval: auto|dependsOn: \[\]|derivedFrom/);
  });

  it("quotes versions that would otherwise read as numbers", () => {
    const sop = { ...load(minimal).sop, version: "1.10.0" };
    expect(load(serializeSop(sop, "yaml")).sop.version).toBe("1.10.0");
  });
});

describe("sopFormatOf", () => {
  it("detects the format from the file name", () => {
    expect(sopFormatOf("a.sop.yaml")).toBe("yaml");
    expect(sopFormatOf("a.sop.yml")).toBe("yaml");
    expect(sopFormatOf("a.sop.json")).toBe("json");
    expect(sopFormatOf("a.txt")).toBeNull();
  });
});

describe("published JSON Schema", () => {
  it("matches the zod model (run `npm run gen:schema` after changing shared/sop.ts)", () => {
    const file = join(root, "schema/sop-v1.schema.json");
    const generated = `${JSON.stringify(sopJsonSchema(), null, 2)}\n`;
    if (process.env.UPDATE_SCHEMA === "1") writeFileSync(file, generated);
    expect(readFileSync(file, "utf8")).toBe(generated);
  });
});
