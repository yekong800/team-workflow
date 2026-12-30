// Recognises the user's replies in a session (PRD 4.10 「回复核对」, review-closure-2 X5). The plugin only acts
// on a decision when the user's latest message is one of these phrases, so the AI can never decide for the user.

export type Reply =
  | { kind: "confirm" }
  | { kind: "approve"; node?: string }
  | { kind: "reject"; node?: string; to: string; feedback: string }
  | { kind: "retry" }
  | { kind: "reassign"; to: string }
  | { kind: "complete"; note: string }
  | { kind: "skip" }
  | { kind: "continue" }
  | { kind: "abort" }
  /** Second confirmation after 「中止运行」. */
  | { kind: "abort_confirm" };

const COLON = "[:：]";
const clean = (text: string) => text.trim().replace(/[。.!！\s]+$/u, "").trim();

/** Parses one user message; null when it is not one of the fixed phrases. */
export function parseReply(text: string): Reply | null {
  const t = clean(text);
  // A question is never a decision ("通过了吗？").
  if (/[?？]$/u.test(t) || /吗$/u.test(t)) return null;
  if (/^(确认|开始|确认启动|确认保存|同意|可以|ok|好的?)$/iu.test(t)) return { kind: "confirm" };
  if (t === "确定") return { kind: "abort_confirm" };
  if (t === "中止运行") return { kind: "abort" };
  if (t === "重试") return { kind: "retry" };
  if (t === "跳过") return { kind: "skip" };
  if (t === "继续") return { kind: "continue" };
  let m = t.match(/^通过(?:\s*(.+))?$/u);
  if (m) return m[1] ? { kind: "approve", node: m[1].trim() } : { kind: "approve" };
  m = t.match(new RegExp(`^打回(?:\\s*(.+?))?\\s*到\\s*(.+?)\\s*${COLON}\\s*([\\s\\S]+)$`, "u"));
  if (m) return { kind: "reject", ...(m[1] ? { node: m[1].trim() } : {}), to: m[2]!.trim(), feedback: m[3]!.trim() };
  m = t.match(/^交给\s*(.+)$/u);
  if (m) return { kind: "reassign", to: m[1]!.trim() };
  m = t.match(new RegExp(`^标记完成\\s*${COLON}\\s*([\\s\\S]+)$`, "u"));
  if (m) return { kind: "complete", note: m[1]!.trim() };
  return null;
}

/**
 * Whether the user's recent messages (oldest first) authorise `wanted`. Only the last message counts, except
 * 中止运行 which needs 「中止运行」 followed by 「确定」.
 */
export function authorises(messages: string[], wanted: Reply["kind"]): Reply | null {
  const last = messages.at(-1);
  if (last === undefined) return null;
  const reply = parseReply(last);
  if (wanted === "abort") {
    const before = messages.at(-2);
    return reply?.kind === "abort_confirm" && before !== undefined && parseReply(before)?.kind === "abort" ? { kind: "abort" } : null;
  }
  return reply?.kind === wanted ? reply : null;
}

/** Matches a node by id or name, as the user typed it. */
export function matchesName(typed: string, ...names: (string | undefined)[]): boolean {
  const t = typed.replace(/[「」"'\s]/gu, "").toLowerCase();
  return names.some((n) => n !== undefined && n.replace(/[「」"'\s]/gu, "").toLowerCase() === t);
}
