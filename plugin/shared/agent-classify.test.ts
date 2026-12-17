import { describe, expect, it } from "vitest";
import { countByStatus, groupModelsByChannel, memberStatus, modelFamily, parseModel, relativeToProject } from "./agent-classify";

describe("parseModel", () => {
  // Every model id observed on this daemon on 2026-11-23.
  const observed: [string, string, string][] = [
    ["claude-opus-5-5", "原生", "Claude Opus 5.5"],
    ["claude-fable-5-1", "原生", "Claude Fable 5.1"],
    ["claude-opus-5", "原生", "Claude Opus 5"],
    ["claude-opus-5[1m]", "原生", "Claude Opus 5 (1M)"],
    ["gpt-6-sol", "原生", "GPT-6 Sol"],
    ["gpt-5.6-sol", "原生", "GPT-5.6 Sol"],
    ["co:gpt-6.1-sol", "公司", "公司 · GPT-6.1 Sol"],
    ["co:gpt-6-sol", "公司", "公司 · GPT-6 Sol"],
    ["co:gpt-5.6", "公司", "公司 · GPT-5.6"],
    ["co:gpt-5.6-sol", "公司", "公司 · GPT-5.6 Sol"],
    ["co:gpt-5.6-luna", "公司", "公司 · GPT-5.6 Luna"],
    ["co:deepseek-v4.1-flash-1017", "公司", "公司 · DeepSeek v4.1 Flash"],
    ["co:route:team-pool:gpt-6.1-sol", "公司·团队池", "公司·团队池 · GPT-6.1 Sol"],
    ["co:route:team-pool:gpt-6-sol", "公司·团队池", "公司·团队池 · GPT-6 Sol"],
    ["co:route:deepseek:deepseek-v4.1-flash-1017", "公司·路由", "公司·路由 · DeepSeek v4.1 Flash"],
    // Selectable in the provider snapshot on 2026-11-28.
    ["co:route:team-pool:codex-auto-review", "公司·团队池", "公司·团队池 · Codex Auto Review"],
    ["co:route:team-pool:gpt-6", "公司·团队池", "公司·团队池 · GPT-6"],
    ["co:route:team-pool:gpt-6-astra", "公司·团队池", "公司·团队池 · GPT-6 Astra"],
    ["co:route:team-pool:gpt-6.2-astra", "公司·团队池", "公司·团队池 · GPT-6.2 Astra"],
    ["co:route:goldai:deepseek-v4-1-flash-261017", "公司·路由", "公司·路由 · DeepSeek v4.1 Flash"],
    ["claude-opus-4-8[1m]", "原生", "Claude Opus 4.8 (1M)"],
    ["claude-sonnet-5[1m]", "原生", "Claude Sonnet 5 (1M)"],
    ["gpt-5.6-terra", "原生", "GPT-5.6 Terra"],
  ];

  it.each(observed)("%s → %s / %s", (raw, channel, label) => {
    const info = parseModel(raw)!;
    expect(info.channel).toBe(channel);
    expect(info.label).toBe(label);
    expect(info.raw).toBe(raw);
  });

  it("passes unknown ids through and rejects empty ones", () => {
    // All-letter hyphenated names are title-cased; anything else passes through unchanged.
    expect(parseModel("some-new-model")).toMatchObject({ family: "Some New Model", channel: "原生", label: "Some New Model" });
    expect(parseModel("weird_model.v2")).toMatchObject({ family: "weird_model.v2", label: "weird_model.v2" });
    expect(parseModel("co:route:other:mystery")).toMatchObject({ family: "mystery", channel: "公司·路由" });
    expect(parseModel(null)).toBeNull();
    expect(parseModel("  ")).toBeNull();
  });

  it("names families on their own", () => {
    expect(modelFamily("claude-mythos-5-1")).toBe("Claude Mythos 5.1");
    expect(modelFamily("gpt-6.1")).toBe("GPT-6.1");
  });
});

describe("groupModelsByChannel", () => {
  it("orders channels, keeps first-seen order inside a channel, and drops duplicates", () => {
    const groups = groupModelsByChannel(["co:route:team-pool:gpt-6.1-sol", "claude-opus-5-5", "co:gpt-6.1-sol", "claude-fable-5-1", "claude-opus-5-5", "co:route:deepseek:deepseek-v4.1-flash-1017", ""]);
    expect(groups.map((g) => g.channel)).toEqual(["原生", "公司", "公司·团队池", "公司·路由"]);
    expect(groups[0]!.models.map((m) => m.family)).toEqual(["Claude Opus 5.5", "Claude Fable 5.1"]);
  });

  it("tells apart one model offered through two routes", () => {
    // Both offered by the claude and codex engines on 2026-12-03.
    const [group] = groupModelsByChannel(["co:route:deepseek:deepseek-v4.1-flash-1017", "co:route:goldai:deepseek-v4-1-flash-261017"]);
    expect(group!.models.map((m) => m.family)).toEqual(["DeepSeek v4.1 Flash · deepseek", "DeepSeek v4.1 Flash · goldai"]);
    expect(parseModel("co:route:goldai:deepseek-v4-1-flash-261017")).toMatchObject({ route: "goldai", label: "公司·路由 · DeepSeek v4.1 Flash" });
  });
});

describe("memberStatus", () => {
  it("maps live sessions and treats a missing or archived session as invalid", () => {
    expect(memberStatus({ status: "running" })).toBe("running");
    expect(memberStatus({ status: "initializing" })).toBe("running");
    expect(memberStatus({ status: "idle" })).toBe("idle");
    expect(memberStatus({ status: "error" })).toBe("error");
    expect(memberStatus({ status: "closed" })).toBe("closed");
    expect(memberStatus({ status: "idle", archivedAt: "2026-11-27T00:00:00Z" })).toBe("invalid");
    expect(memberStatus(null)).toBe("invalid");
    expect(memberStatus({ status: "something-new" })).toBe("closed");
  });

  it("counts statuses", () => {
    expect(countByStatus(["running", "idle", "idle", "invalid"])).toEqual({ running: 1, idle: 2, error: 0, closed: 0, invalid: 1 });
  });
});

describe("relativeToProject", () => {
  it("shortens paths inside the project root only", () => {
    const root = "/Users/guest2/Projects/Jinyun-app";
    expect(relativeToProject(`${root}/iOS-开发`, root, "Jinyun-app")).toBe("Jinyun-app/iOS-开发");
    expect(relativeToProject(root, `${root}/`, "Jinyun-app")).toBe("Jinyun-app");
    expect(relativeToProject(`${root}-old/x`, root, "Jinyun-app")).toBe(`${root}-old/x`);
  });
});
