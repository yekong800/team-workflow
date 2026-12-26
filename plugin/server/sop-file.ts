import { isAlias, parseDocument, stringify, visit, type YamlProblem } from "./vendor/yaml.mjs";
import { SOP_FORMAT_VERSION, SOP_MAX_BYTES, SOP_SCHEMA_URL, SopFileSchema, validateSop, type SopFile, type SopIssue } from "../shared/sop";

// Reads and writes SOP files (PRD F-SOP-1). YAML 1.2 core schema, strict: duplicate keys, aliases, unknown
// tags and anything over 256 KB are refused before the zod model sees the data.

export type SopFormat = "yaml" | "json";

export type SopParseResult =
  /** `issues` are structure problems (F-SOP-2): the file loads and can be viewed or edited, but not started. */
  | { ok: true; sop: SopFile; issues: SopIssue[] }
  | { ok: false; errors: SopIssue[] };

export function sopFormatOf(fileName: string): SopFormat | null {
  if (/\.sop\.ya?ml$/i.test(fileName) || /\.ya?ml$/i.test(fileName)) return "yaml";
  if (/\.json$/i.test(fileName)) return "json";
  return null;
}

export function parseSopText(text: string, format: SopFormat): SopParseResult {
  if (Buffer.byteLength(text, "utf8") > SOP_MAX_BYTES) return fail("", `文件超过 ${SOP_MAX_BYTES / 1024} KB，不能加载`);
  const raw = format === "yaml" ? readYaml(text) : readJson(text);
  if ("errors" in raw) return { ok: false, errors: raw.errors };

  const sopVersion = (raw.data as { sop?: unknown } | null)?.sop;
  if (typeof sopVersion === "number" && sopVersion > SOP_FORMAT_VERSION)
    return fail("sop", `这是第 ${sopVersion} 版 SOP 格式，当前插件只支持到第 ${SOP_FORMAT_VERSION} 版，请先升级插件`);

  const parsed = SopFileSchema.safeParse(raw.data, { reportInput: true });
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map(zodIssue) };
  return { ok: true, sop: parsed.data, issues: validateSop(parsed.data) };
}

function readYaml(text: string): { data: unknown } | { errors: SopIssue[] } {
  const doc = parseDocument(text, { version: "1.2", schema: "core", uniqueKeys: true, prettyErrors: false, strict: true });
  const problems = [...doc.errors, ...doc.warnings];
  if (problems.length > 0) return { errors: problems.map(yamlProblem) };
  let alias = false;
  visit(doc, (_key, node) => {
    if (isAlias(node)) alias = true;
  });
  if (alias) return { errors: [{ path: "", message: "SOP 文件不能使用 YAML 别名（*名称），请直接写出内容" }] };
  return { data: doc.toJS({ maxAliasCount: 0 }) };
}

function readJson(text: string): { data: unknown } | { errors: SopIssue[] } {
  try {
    return { data: JSON.parse(text) };
  } catch (error) {
    return { errors: [{ path: "", message: `JSON 格式错误：${error instanceof Error ? error.message : String(error)}` }] };
  }
}

const COLON_HINT = "如果这一行的文字里有「: 」（半角冒号加空格），请改用块文本（写成 key: |- ，正文换行缩进），或改用全角冒号「：」";

function yamlProblem(p: YamlProblem): SopIssue {
  const where = p.linePos ? `第 ${p.linePos[0].line} 行` : "";
  const firstLine = p.message.split("\n")[0];
  const hint =
    p.code === "BLOCK_AS_IMPLICIT_KEY" || p.code === "MULTILINE_IMPLICIT_KEY"
      ? COLON_HINT
      : p.code === "DUPLICATE_KEY"
        ? "同一层里有重复的键"
        : p.code === "BAD_INDENT" || p.code === "MISSING_CHAR"
          ? "缩进或列表的短横「- 」写得不对"
          : p.code === "TAG_RESOLVE_FAILED"
            ? "SOP 文件不能使用自定义标签（!标签）"
            : "";
  return { path: where, message: `YAML 格式错误（${p.code}）：${firstLine}${hint ? `。${hint}` : ""}` };
}

const TYPE_NAMES: Record<string, string> = { string: "文字", number: "数字", boolean: "是 / 否", array: "列表", object: "对象" };

function zodIssue(issue: { code: string; path: PropertyKey[]; message: string; expected?: string; input?: unknown; values?: unknown[]; minimum?: unknown; origin?: string }): SopIssue {
  const path = issue.path.map((p) => (typeof p === "number" ? `[${p}]` : `.${String(p)}`)).join("").replace(/^\./, "");
  const last = issue.path.at(-1);
  if (last === "version" && typeof issue.input === "number")
    return { path, message: `版本号被当成了数字 ${issue.input}，请加引号，例如 version: "1.0.0"` };
  switch (issue.code) {
    case "invalid_type":
      return { path, message: issue.input === undefined ? "缺少这一项" : `类型不对：应为${TYPE_NAMES[issue.expected ?? ""] ?? issue.expected}` };
    case "invalid_value":
      return { path, message: `只能是 ${(issue.values ?? []).map((v) => JSON.stringify(v)).join(" / ")}` };
    case "too_small":
      return { path, message: issue.origin === "array" ? `至少要有 ${String(issue.minimum)} 项` : issue.origin === "string" ? "不能为空" : `不能小于 ${String(issue.minimum)}` };
    case "too_big":
      return { path, message: "超出允许的范围" };
    case "invalid_format":
      return { path, message: /[一-龥]/.test(issue.message) ? issue.message : "格式不对" };
    default:
      return { path, message: issue.message };
  }
}

function fail(path: string, message: string): SopParseResult {
  return { ok: false, errors: [{ path, message }] };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Values equal to the schema default are left out so saved files stay short and readable. */
const DEFAULTS: Record<string, unknown> = {
  optional: false,
  required: false,
  approval: "auto",
  kind: "ai",
  type: "string",
  derivedFrom: null,
  maxRejects: 3,
};

function compact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(compact);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (v === "") continue;
    if (key in DEFAULTS && DEFAULTS[key] === v) continue;
    out[key] = compact(v);
  }
  return out;
}

export function serializeSop(sop: SopFile, format: SopFormat): string {
  const { $schema: _schema, ...rest } = sop;
  const data = compact(rest);
  if (format === "json") return `${JSON.stringify({ $schema: SOP_SCHEMA_URL, ...(data as object) }, null, 2)}\n`;
  const body = stringify(data, { version: "1.2", lineWidth: 0, minContentWidth: 0, blockQuote: "literal", indentSeq: true, aliasDuplicateObjects: false });
  return `# yaml-language-server: $schema=${SOP_SCHEMA_URL}\n${body}`;
}
