import { describe, expect, it } from "vitest";
import { COMMON_TOOLS, UPSTREAM_TOOLS, toolsForMember } from "../shared/tool-names";
import type { WorkflowService } from "./service";
import { createTools } from "./tools";

describe("tool names shown in the inspector", () => {
  // createTools only defines tools; the service is touched when a tool executes, never here.
  const set = createTools({} as WorkflowService);

  it("match the tools actually injected, in order", () => {
    expect(set.common.map((t) => t.name)).toEqual(COMMON_TOOLS.map((t) => t.name));
    expect(set.upstream.map((t) => t.name)).toEqual(UPSTREAM_TOOLS.map((t) => t.name));
  });

  it("give upstream tools only to members with downstream roles", () => {
    expect(toolsForMember(false)).toHaveLength(6);
    expect(toolsForMember(true).map((t) => t.name)).toEqual(expect.arrayContaining(["workflow_assign", "workflow_answer"]));
  });
});
