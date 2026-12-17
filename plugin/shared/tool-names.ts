/**
 * Names and one-line descriptions of the tools Team Workflow injects into member sessions, for the
 * inspector's skills tab. Kept in sync with `server/tools.ts` by `server/tools.test.ts`.
 */
export interface WorkflowToolInfo {
  name: string;
  description: string;
}

/** Every member gets these. */
export const COMMON_TOOLS: readonly WorkflowToolInfo[] = [
  { name: "workflow_get_context", description: "读取角色、上下游、当前运行和待办" },
  { name: "workflow_report", description: "向上游汇报任务结果或进展" },
  { name: "workflow_report_bugs", description: "提交结构化 bug 清单" },
  { name: "workflow_update_bug", description: "更新单个 bug 状态" },
  { name: "workflow_ask", description: "向上游提问" },
  { name: "workflow_block", description: "声明阻塞，转人工处理" },
];

/** Only members whose role has downstream roles get these. */
export const UPSTREAM_TOOLS: readonly WorkflowToolInfo[] = [
  { name: "workflow_assign", description: "向下游派任务" },
  { name: "workflow_list_tasks", description: "查看派出任务的状态" },
  { name: "workflow_answer", description: "回答下游的提问" },
];

export function toolsForMember(hasDownstream: boolean): readonly WorkflowToolInfo[] {
  return hasDownstream ? [...COMMON_TOOLS, ...UPSTREAM_TOOLS] : COMMON_TOOLS;
}
