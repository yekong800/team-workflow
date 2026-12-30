import { describe, expect, it } from "vitest";
import { authorises, matchesName, parseReply } from "./sop-replies";

describe("parseReply", () => {
  it("recognises every fixed phrase", () => {
    expect(parseReply("确认")).toEqual({ kind: "confirm" });
    expect(parseReply(" 开始。")).toEqual({ kind: "confirm" });
    expect(parseReply("通过")).toEqual({ kind: "approve" });
    expect(parseReply("通过 PRD 确认")).toEqual({ kind: "approve", node: "PRD 确认" });
    expect(parseReply("打回 UI/UX 设计 到 需求与 PRD：补充找回密码")).toEqual({ kind: "reject", node: "UI/UX 设计", to: "需求与 PRD", feedback: "补充找回密码" });
    expect(parseReply("打回到需求与 PRD: 补充")).toEqual({ kind: "reject", to: "需求与 PRD", feedback: "补充" });
    expect(parseReply("重试")).toEqual({ kind: "retry" });
    expect(parseReply("交给 后台-2")).toEqual({ kind: "reassign", to: "后台-2" });
    expect(parseReply("标记完成：P2 以下可上线")).toEqual({ kind: "complete", note: "P2 以下可上线" });
    expect(parseReply("跳过")).toEqual({ kind: "skip" });
    expect(parseReply("继续")).toEqual({ kind: "continue" });
    expect(parseReply("中止运行")).toEqual({ kind: "abort" });
    expect(parseReply("确定")).toEqual({ kind: "abort_confirm" });
  });

  it("does not treat longer sentences as decisions", () => {
    for (const text of ["不要确认", "确认一下需求再说", "先不中止", "打回", "标记完成", "通过了吗？", "交给"]) expect(parseReply(text), text).toBeNull();
  });
});

describe("authorises", () => {
  it("only looks at the latest message", () => {
    expect(authorises(["确认", "等一下"], "confirm")).toBeNull();
    expect(authorises(["等一下", "确认"], "confirm")).toEqual({ kind: "confirm" });
    expect(authorises(["交给 后台-2"], "retry")).toBeNull();
  });

  it("needs 中止运行 then 确定 for an abort", () => {
    expect(authorises(["中止运行"], "abort")).toBeNull();
    expect(authorises(["确定"], "abort")).toBeNull();
    expect(authorises(["中止运行", "确定"], "abort")).toEqual({ kind: "abort" });
    expect(authorises(["中止运行", "先不中止", "确定"], "abort")).toBeNull();
  });
});

describe("matchesName", () => {
  it("ignores spaces, quotes and case", () => {
    expect(matchesName("「需求与PRD」", "需求与 PRD")).toBe(true);
    expect(matchesName("prd", "需求与 PRD", "PRD")).toBe(true);
    expect(matchesName("设计", "UI/UX 设计")).toBe(false);
  });
});
