import { allStageDefs, downstreamRoles, featureDir, type ProjectConfig, type Question, type Run, type StageDef, type Task } from "../shared/model";
import { bugsByPlatform, suggestNext, unreportedTasks } from "./ledger";

/**
 * Every prompt the plugin sends to an agent. Paths only, never file contents; the agent reads
 * what it needs with workflow_get_context or directly from disk.
 */

const TAG = "[Team Workflow]";

function roleLine(project: ProjectConfig, key: string): string {
  const role = project.roles[key];
  if (!role) return key;
  const dir = project.modules[role.module]?.dir ?? role.module;
  return `${key}（${role.name}，目录 ${dir}/，平台 ${role.platform}）`;
}

function playbook(project: ProjectConfig): string {
  const stages = project.pipeline.stages.filter((s) => s.enabled);
  return stages
    .map((s) => {
      const deps = s.dependsOn.length ? `，依赖 ${s.dependsOn.join("、")}` : "";
      const gate = s.approval === "human" ? "，汇报后需人工确认" : "";
      return `- ${s.id}「${s.name}」→ 角色 ${s.role}${deps}${gate}`;
    })
    .join("\n");
}

export function kickoffPrompt(project: ProjectConfig, run: Run, leadKey: string): string {
  const team = downstreamRoles(project, leadKey).map((k) => `- ${roleLine(project, k)}`).join("\n");
  return [
    `${TAG} 新需求 · 运行 ${run.id}`,
    `需求：${run.title}`,
    run.description ? `描述：\n${run.description}` : "描述：（无）",
    `产物目录：${featureDir(project, run.featureSlug)}/（PRD.md、test-cases.md、design/、api-contract.md、bug-list.md 都放这里）`,
    "",
    "你的下游（只能派任务给这些角色）：",
    team || "- （没有下游，请先在团队视图绑定）",
    "",
    "剧本（阶段 id → 角色；你可以调整顺序和并行，但不要跳过测试）：",
    playbook(project),
    "",
    "现在请：",
    "1. 用 workflow_get_context 确认团队和产物目录。",
    "2. 用 workflow_assign 派出第一步（通常是 clarify 给 pm），stageId 填阶段 id，instructions 写清楚读什么、产出什么、放哪里、完成标准。",
    "3. 之后每收到一条汇报，用 workflow_list_tasks 看是否汇报齐，再派下一步。",
    "4. 全部完成、bug 门禁通过后，用 workflow_report 向用户汇报总结。",
  ].join("\n");
}

export function taskPrompt(project: ProjectConfig, run: Run, task: Task, feedback?: string): string {
  const stage: StageDef | undefined = project.pipeline.stages.find((s) => s.id === task.stageId);
  const expected = stage?.expectedArtifacts.length ? stage.expectedArtifacts.map((a) => `${featureDir(project, run.featureSlug)}/${a}`).join("、") : "";
  const lines = [
    `${TAG} 任务 ${task.id} · 来自 ${project.roles[task.fromRole]?.name ?? task.fromRole} · 运行 ${run.id}${run.loop ? ` · 第 ${run.loop} 轮` : ""}`,
    `任务：${task.title}`,
    task.instructions ? `说明：\n${task.instructions}` : "",
    task.inputs.length ? `输入（先读这些文件）：\n${task.inputs.map((i) => `- ${i}`).join("\n")}` : "",
    expected ? `期望产物：${expected}` : "",
    `需求目录：${featureDir(project, run.featureSlug)}/`,
  ];
  if (feedback) lines.push("", `上一次汇报被打回，意见：${feedback}`, "请按意见修改后重新汇报。");
  if (stage?.kind === "test") {
    lines.push("", "测试阶段要求：执行后先用 workflow_report_bugs 提交结构化 bug 清单（没有 bug 也要调用，传空数组），再用 workflow_report 汇报。");
  } else {
    lines.push("", "完成标准：产物已写到约定路径，相关测试或编译已通过并在汇报里附结果。");
  }
  lines.push("完成后必须调用 workflow_report（summary 写一句话结论，artifacts 列出产物路径）。中途可用 workflow_report(status=\"partial\") 汇报进展；有疑问用 workflow_ask；无法继续用 workflow_block。");
  return lines.filter((l) => l !== "").join("\n");
}

export function reportForwardPrompt(project: ProjectConfig, run: Run, task: Task): string {
  const report = task.report;
  const pending = unreportedTasks(run, task.fromRole);
  const suggestions = suggestNext(project, run);
  const lines = [
    `${TAG} 汇报 · ${task.id}「${task.title}」· 来自 ${project.roles[task.toRole]?.name ?? task.toRole}`,
    `结论：${report?.summary ?? "（无）"}`,
    report?.artifacts.length ? `产物：\n${report.artifacts.map((a) => `- ${a}`).join("\n")}` : "产物：（无）",
    task.gate === "human" ? "该汇报已经过人工确认。" : "",
  ];
  const groups = bugsByPlatform(project, run);
  if (groups.length) {
    lines.push("", `当前未关闭的 bug（第 ${run.loop} 轮，上限 ${project.pipeline.maxLoops}）：`);
    for (const g of groups) {
      const owner = g.role ? `${g.role}（${project.roles[g.role]?.name}）` : "无人负责";
      lines.push(`- ${g.platform} → ${owner}：${g.bugs.map((b) => `${b.id} ${b.severity} ${b.title}`).join("；")}`);
    }
    lines.push(`门禁：${project.pipeline.gate.severities.join("/")} 清零才算完成。请按端派修复任务，修复汇报齐后派回归测试。`);
  }
  lines.push("", pending.length ? `仍未汇报：${pending.map((t) => `${t.id} ${t.title}（${project.roles[t.toRole]?.name ?? t.toRole}）`).join("、")}` : "你派出的任务已全部汇报。");
  if (suggestions.length) lines.push(`按剧本，下一步通常是：${suggestions.map((s) => `${s.id}「${s.name}」→ ${s.role}`).join("；")}。你可以调整。`);
  lines.push("请决定下一步：用 workflow_assign 派任务，或在全部完成时用 workflow_report 向用户汇报。");
  return lines.filter((l) => l !== "").join("\n");
}

export function progressForwardPrompt(project: ProjectConfig, task: Task): string {
  const latest = task.progress[task.progress.length - 1];
  return `${TAG} 进展 · ${task.id}「${task.title}」· ${project.roles[task.toRole]?.name ?? task.toRole}：${latest?.summary ?? ""}\n（任务尚未完成，无需回复；如需调整可直接给该角色派新任务或用 workflow_ask 询问。）`;
}

export function questionPrompt(project: ProjectConfig, run: Run, fromRole: string, question: string, questionId: string): string {
  return [
    `${TAG} 提问 ${questionId} · 来自 ${project.roles[fromRole]?.name ?? fromRole} · 运行 ${run.id}`,
    question,
    "",
    `请用 workflow_answer（questionId="${questionId}"）回答，回答会原样转给 ${project.roles[fromRole]?.name ?? fromRole}。只在会话里写回答对方收不到。需要补充资料时先更新相关文档再回答；你也答不了就用 workflow_ask 继续往上问。`,
  ].join("\n");
}

/** Delivers an answer to the role that asked. */
export function answerDeliveryPrompt(project: ProjectConfig, question: Question): string {
  const who = question.answeredBy === "user" ? "用户" : project.roles[question.answeredBy ?? ""]?.name ?? question.answeredBy ?? "";
  return `${TAG} 回答 ${question.id} · 来自 ${who}\n你的问题：${question.question}\n回答：${question.answer ?? ""}\n\n请继续当前任务。`;
}

/** Turn-end reminder (M2 B1). */
export function nudgePrompt(project: ProjectConfig, run: Run, input: { reason: "task"; taskId: string } | { reason: "stage"; stageId: string } | { reason: "question"; questionId: string } | { reason: "lead_idle" }): string {
  switch (input.reason) {
    case "task": {
      const task = run.tasks.find((t) => t.id === input.taskId);
      return `${TAG} 提醒：任务 ${input.taskId}「${task?.title ?? ""}」还没有汇报。完成了就调用 workflow_report（summary 一句话结论，artifacts 列产物路径）；没完成就继续做，中途可用 workflow_report(status="partial") 汇报进展；有疑问用 workflow_ask；做不下去用 workflow_block。如果再次结束回合仍不汇报，任务会转给用户人工确认。`;
    }
    case "stage": {
      const def = allStageDefs(project, run).find((d) => d.id === input.stageId);
      return `${TAG} 提醒：阶段「${def?.name ?? input.stageId}」还没有汇报。完成了就调用 workflow_report；${def?.kind === "test" ? "测试阶段先用 workflow_report_bugs 提交 bug 清单（没有 bug 传空数组）；" : ""}做不下去用 workflow_block。如果再次结束回合仍不汇报，阶段会转给用户人工确认。`;
    }
    case "question": {
      const q = run.questions.find((x) => x.id === input.questionId);
      return `${TAG} 提醒：${project.roles[q?.fromRole ?? ""]?.name ?? q?.fromRole ?? ""} 的问题 ${input.questionId} 还在等你回答：${q?.question ?? ""}\n请用 workflow_answer（questionId="${input.questionId}"）回答；在会话里直接写对方收不到。`;
    }
    case "lead_idle":
      return `${TAG} 提醒：运行 ${run.id}「${run.title}」没有进行中的任务，你也还没有向用户汇报。请用 workflow_list_tasks 看看进度，然后用 workflow_assign 派下一步；全部完成且 bug 门禁通过时用 workflow_report 向用户汇报。需要用户决定时用 workflow_ask。如果再次结束回合仍没有动作，运行会转给用户处理。`;
  }
}

/** After a pause or needs-human, the run continues (M2 B6). */
export function resumePrompt(run: Run, task: Task | null): string {
  return task
    ? `${TAG} 运行 ${run.id} 已继续。请接着完成任务 ${task.id}「${task.title}」，完成后用 workflow_report 汇报。`
    : `${TAG} 运行 ${run.id}「${run.title}」已继续。请用 workflow_list_tasks 看看进度，决定下一步。`;
}

export function answerPrompt(project: ProjectConfig, toRole: string, fromRole: string, answer: string): string {
  return `${TAG} 回答 · 来自 ${project.roles[fromRole]?.name ?? fromRole}\n${answer}\n\n请继续当前任务（${project.roles[toRole]?.name ?? toRole}）。`;
}

export function userAnswerPrompt(answer: string): string {
  return `${TAG} 用户回答\n${answer}\n\n请继续。`;
}

export function completedPrompt(run: Run): string {
  return `${TAG} 运行 ${run.id}「${run.title}」已完成：bug 门禁通过。请用 workflow_report 向用户做一段总结（做了什么、产物在哪、遗留的低优先级 bug）。`;
}

export function needsHumanPrompt(run: Run, reason: string): string {
  return `${TAG} 运行 ${run.id} 已转交人工处理：${reason}。在用户处理前不要再派任务。`;
}
