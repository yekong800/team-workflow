import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { allStageDefs, featureDir, leadRole, type ProjectConfig, type Question, type Run, type RunStatus, type Task, type TaskStatus } from "../../shared/model";
import { Badge, Button, Card, Dot, Empty, KeyValue, Section, formatDuration, formatTime, useBaseStyles, type Tone } from "../components";
import { BINDING_REASON_LABEL } from "../../shared/bindings";
import { errorText, useBindingCheck, useFile, useRunMutations } from "../hooks";
import { STAGE_STATUS_LABEL, stageTone } from "./PipelineView";

export const RUN_STATUS: Record<RunStatus, { label: string; tone: Tone }> = {
  running: { label: "进行中", tone: "warning" },
  paused: { label: "已暂停", tone: "muted" },
  completed: { label: "已完成", tone: "success" },
  needs_human: { label: "需人工介入", tone: "danger" },
  aborted: { label: "已中止", tone: "muted" },
};

export function currentStageNames(project: ProjectConfig, run: Run): string[] {
  return allStageDefs(project, run)
    .filter((d) => run.stages[d.id]?.status === "running" || run.stages[d.id]?.status === "awaiting_approval")
    .map((d) => d.name);
}

export function FeaturesView({
  theme,
  compact,
  project,
  runs,
  selectedRunId,
  onSelectRun,
  onGoTeam,
}: {
  theme: PluginTheme;
  compact: boolean;
  project: ProjectConfig;
  runs: Run[];
  selectedRunId: string | null;
  onSelectRun: (id: string | null) => void;
  onGoTeam?: () => void;
}) {
  const s = useBaseStyles(theme, compact);
  const [creating, setCreating] = useState(false);
  const bindings = useBindingCheck(project.id);
  const selected = runs.find((r) => r.id === selectedRunId) ?? null;

  if (selected) {
    return <RunDetail theme={theme} compact={compact} project={project} run={selected} onBack={() => onSelectRun(null)} />;
  }

  const hasActive = runs.some((r) => r.status === "running" || r.status === "paused");
  const problems = bindings.data?.problems ?? [];
  // Unknown until the first check returns; block creation rather than guess.
  const bindingsReady = bindings.isSuccess && problems.length === 0;

  return (
    <View style={s.pad}>
      <Section
        theme={theme}
        title={`需求 · ${runs.length}`}
        trailing={<Button theme={theme} small icon="Plus" variant="primary" label="新建需求" disabled={(hasActive || !bindingsReady) && !creating} onPress={() => setCreating((v) => !v)} />}
      >
        {problems.length ? (
          <Card theme={theme} style={{ borderColor: theme.colors.statusWarning }}>
            <Text style={s.body}>以下角色没有可用的 Agent，流水线无法派发，暂时不能新建需求：</Text>
            {problems.map((p) => (
              <Text key={p.roleKey} style={s.muted}>
                · {p.name}：{BINDING_REASON_LABEL[p.reason]}{p.detail ? `（${p.detail}）` : ""}
              </Text>
            ))}
            {onGoTeam ? (
              <View style={[s.row, { justifyContent: "flex-end" }]}>
                <Button theme={theme} small icon="Users" label="去团队视图绑定" onPress={onGoTeam} />
              </View>
            ) : null}
          </Card>
        ) : null}
        {bindings.isError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>检查角色绑定失败：{errorText(bindings.error)}</Text> : null}
        {hasActive && !creating ? <Text style={s.muted}>同一项目同时只允许一个进行中的运行。</Text> : null}
        {creating ? <CreateForm theme={theme} compact={compact} projectId={project.id} onDone={(id) => { setCreating(false); onSelectRun(id); }} /> : null}
        {runs.length === 0 && !creating ? <Empty theme={theme} text="还没有需求。新建一个需求会启动流水线：需求 Agent 先产出 PRD。" /> : null}
        {runs.map((run) => {
          const st = RUN_STATUS[run.status];
          const stages = currentStageNames(project, run);
          return (
            <Pressable key={run.id} accessibilityRole="button" onPress={() => onSelectRun(run.id)}>
              <Card theme={theme}>
                <View style={s.row}>
                  <Dot theme={theme} tone={st.tone} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                    {run.title}
                  </Text>
                  <Badge theme={theme} label={st.label} tone={st.tone} />
                </View>
                <Text style={s.muted} numberOfLines={1}>
                  {stages.length ? `当前：${stages.join("、")}` : run.statusReason ?? "—"} · 第 {run.loop} 轮 · bug {run.bugs.length} · {formatTime(run.createdAt)} · 用时 {formatDuration(run.createdAt, run.endedAt)}
                </Text>
              </Card>
            </Pressable>
          );
        })}
      </Section>
    </View>
  );
}

function CreateForm({ theme, compact, projectId, onDone }: { theme: PluginTheme; compact: boolean; projectId: string; onDone: (runId: string) => void }) {
  const s = useBaseStyles(theme, compact);
  const { create } = useRunMutations(projectId);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  return (
    <Card theme={theme} style={{ gap: 10 }}>
      <Text style={s.title}>新建需求</Text>
      <TextInput value={title} onChangeText={setTitle} placeholder="一句话标题，例如：支持手机号验证码登录" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
      <TextInput
        value={description}
        onChangeText={setDescription}
        multiline
        placeholder="背景、目标用户、必须满足的点、不做什么、参考链接…"
        placeholderTextColor={theme.colors.foregroundMuted}
        style={[s.input, { minHeight: 110, textAlignVertical: "top" }]}
      />
      {errorText(create.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(create.error)}</Text> : null}
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button
          theme={theme}
          variant="primary"
          icon="Play"
          label={create.isPending ? "启动中…" : "启动流水线"}
          disabled={!title.trim() || create.isPending}
          onPress={() => create.mutate({ projectId, title: title.trim(), description }, { onSuccess: (r) => onDone(r.run.id) })}
        />
      </View>
    </Card>
  );
}

function RunDetail({ theme, compact, project, run, onBack }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run; onBack: () => void }) {
  const s = useBaseStyles(theme, compact);
  const m = useRunMutations(project.id);
  const [feedback, setFeedback] = useState("");
  const [viewing, setViewing] = useState<string | null>(null);
  const st = RUN_STATUS[run.status];
  const defs = allStageDefs(project, run);
  const dir = featureDir(project, run.featureSlug);
  const artifacts = [...new Set(defs.flatMap((d) => run.stages[d.id]?.artifacts ?? []))];
  const error = errorText(m.approve.error ?? m.reject.error ?? m.control.error ?? m.retry.error ?? m.forceComplete.error ?? m.approveTask.error ?? m.rejectTask.error ?? m.message.error ?? m.redispatch.error ?? m.answer.error);
  const openQuestions = run.questions.filter((q) => !q.answeredAt);
  const isLead = run.mode === "lead";
  const lead = leadRole(project);
  const [message, setMessage] = useState("");

  return (
    <View style={s.pad}>
      <View style={s.row}>
        <Button theme={theme} small variant="ghost" icon="ArrowLeft" label="返回" onPress={onBack} />
        <Text style={[s.title, { flex: 1 }]} numberOfLines={1}>{run.title}</Text>
        <Badge theme={theme} label={st.label} tone={st.tone} />
      </View>
      <Card theme={theme}>
        <KeyValue theme={theme} label="运行 ID" value={run.id} />
        <KeyValue theme={theme} label="模式" value={isLead ? `项目负责人派发（${lead ? project.roles[lead]?.name ?? lead : "—"}）` : "插件托管"} />
        <KeyValue theme={theme} label="产物目录" value={dir} />
        <KeyValue theme={theme} label="轮次 / 上限" value={`${run.loop} / ${project.pipeline.maxLoops}`} />
        <KeyValue theme={theme} label="创建" value={`${formatTime(run.createdAt)} · 用时 ${formatDuration(run.createdAt, run.endedAt)}`} />
        {run.statusReason ? <KeyValue theme={theme} label="说明" value={run.statusReason} /> : null}
        {run.description ? <Text style={s.body}>{run.description}</Text> : null}
        <View style={[s.wrap, { justifyContent: "flex-end" }]}>
          {run.status === "running" ? <Button theme={theme} small icon="Pause" label="暂停" onPress={() => m.control.mutate({ projectId: project.id, runId: run.id, action: "pause" })} /> : null}
          {run.status === "paused" || run.status === "needs_human" ? <Button theme={theme} small icon="Play" label="继续" onPress={() => m.control.mutate({ projectId: project.id, runId: run.id, action: "resume" })} /> : null}
          {run.status === "running" || run.status === "paused" || run.status === "needs_human" ? (
            <Button theme={theme} small variant="danger" icon="Square" label="中止" onPress={() => m.control.mutate({ projectId: project.id, runId: run.id, action: "abort" })} />
          ) : null}
        </View>
        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
      </Card>

      {openQuestions.length ? (
        <Section theme={theme} title={`待回答的问题 · ${openQuestions.length}`}>
          {openQuestions.map((q) => (
            <QuestionCard key={q.id} theme={theme} compact={compact} project={project} run={run} question={q} />
          ))}
        </Section>
      ) : null}

      {isLead ? (
        <Section theme={theme} title={`任务 · ${run.tasks.length}`}>
          {run.tasks.length === 0 ? <Text style={s.muted}>项目负责人还没有派出任务。它收到需求后会先用工具查看团队，再派第一步。</Text> : null}
          {[...run.tasks].reverse().map((task) => (
            <TaskCard key={task.id} theme={theme} compact={compact} project={project} run={run} task={task} onViewArtifact={setViewing} viewing={viewing} />
          ))}
        </Section>
      ) : null}

      {isLead && lead && (run.status === "running" || run.status === "needs_human" || run.status === "paused") ? (
        <Card theme={theme} style={{ gap: 6 }}>
          <Text style={s.sectionTitle}>给{project.roles[lead]?.name ?? "项目负责人"}发消息（回答它的提问、补充要求）</Text>
          <TextInput value={message} onChangeText={setMessage} multiline placeholder="例如：支持横屏，优先 iOS" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { minHeight: 60, textAlignVertical: "top" }]} />
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small icon="Send" label={m.message.isPending ? "发送中…" : "发送"} disabled={!message.trim() || m.message.isPending} onPress={() => { m.message.mutate({ projectId: project.id, runId: run.id, role: lead, text: message.trim() }); setMessage(""); }} />
          </View>
        </Card>
      ) : null}

      <Section theme={theme} title={isLead ? "剧本阶段（由任务自动同步）" : "阶段"}>
        {defs.map((def) => {
          const state = run.stages[def.id];
          if (!state) return null;
          const canAct = run.status === "running" || run.status === "paused" || run.status === "needs_human";
          return (
            <Card key={def.id} theme={theme} style={{ gap: 6 }}>
              <View style={s.row}>
                <Dot theme={theme} tone={stageTone(state.status)} />
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>{def.name}</Text>
                <Badge theme={theme} label={STAGE_STATUS_LABEL[state.status]} tone={stageTone(state.status)} />
              </View>
              <Text style={s.muted}>
                {project.roles[def.role]?.name ?? def.role} · 第 {state.attempts} 次 · {state.startedAt ? `开始 ${formatTime(state.startedAt)}` : "未开始"}
                {state.endedAt ? ` · 结束 ${formatTime(state.endedAt)}` : ""}
              </Text>
              {state.summary ? <Text style={s.body}>{state.summary}</Text> : null}
              {state.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{state.error}</Text> : null}
              {state.feedback ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>打回意见：{state.feedback}</Text> : null}
              {state.artifacts.length ? (
                <View style={s.wrap}>
                  {state.artifacts.map((a) => (
                    <Pressable key={a} accessibilityRole="button" onPress={() => setViewing(a)}>
                      <Badge theme={theme} label={a} mono tone={viewing === a ? "accent" : "muted"} />
                    </Pressable>
                  ))}
                </View>
              ) : null}
              {!isLead && state.status === "awaiting_approval" ? (
                <View style={{ gap: 6 }}>
                  <TextInput value={feedback} onChangeText={setFeedback} placeholder="打回时填写修改意见" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
                  <View style={[s.row, { justifyContent: "flex-end" }]}>
                    <Button theme={theme} small variant="danger" label="打回" disabled={!feedback.trim()} onPress={() => { m.reject.mutate({ projectId: project.id, runId: run.id, stageId: def.id, feedback: feedback.trim() }); setFeedback(""); }} />
                    <Button theme={theme} small variant="primary" icon="Check" label="确认" onPress={() => m.approve.mutate({ projectId: project.id, runId: run.id, stageId: def.id })} />
                  </View>
                </View>
              ) : null}
              {!isLead && canAct && state.status === "running" ? (
                <View style={[s.row, { justifyContent: "flex-end" }]}>
                  <Button theme={theme} small variant="ghost" label="手动标记完成" onPress={() => m.forceComplete.mutate({ projectId: project.id, runId: run.id, stageId: def.id, summary: "" })} />
                </View>
              ) : null}
              {!isLead && canAct && (state.status === "done" || state.status === "failed" || state.status === "blocked") ? (
                <View style={[s.row, { justifyContent: "flex-end" }]}>
                  <Button theme={theme} small variant="ghost" icon="RotateCcw" label="从此阶段重跑" onPress={() => m.retry.mutate({ projectId: project.id, runId: run.id, stageId: def.id })} />
                </View>
              ) : null}
            </Card>
          );
        })}
      </Section>

      {viewing ? <FileViewer theme={theme} compact={compact} projectId={project.id} dir={dir} relative={viewing} onClose={() => setViewing(null)} /> : null}
      {artifacts.length === 0 ? <Text style={s.muted}>阶段完成后，产物会列在对应阶段下，点击可预览。</Text> : null}
    </View>
  );
}

const TASK_STATUS: Record<TaskStatus, { label: string; tone: Tone }> = {
  assigned: { label: "进行中", tone: "warning" },
  reported: { label: "已汇报", tone: "success" },
  awaiting_approval: { label: "待确认", tone: "accent" },
  done: { label: "完成", tone: "success" },
  blocked: { label: "阻塞", tone: "danger" },
};

function TaskCard({ theme, compact, project, run, task, onViewArtifact, viewing }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run; task: Task; onViewArtifact: (path: string) => void; viewing: string | null }) {
  const s = useBaseStyles(theme, compact);
  const m = useRunMutations(project.id);
  const [feedback, setFeedback] = useState("");
  const st = TASK_STATUS[task.status];
  const name = (key: string) => project.roles[key]?.name ?? key;
  return (
    <Card theme={theme} style={{ gap: 6 }}>
      <View style={s.row}>
        <Dot theme={theme} tone={st.tone} />
        <Text style={s.mono}>{task.id}</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }} numberOfLines={1}>{task.title}</Text>
        <Badge theme={theme} label={st.label} tone={st.tone} />
      </View>
      <Text style={s.muted}>
        {name(task.fromRole)} → {name(task.toRole)} · 第 {task.attempts} 次 · 派发 {formatTime(task.assignedAt)}{task.reportedAt ? ` · 汇报 ${formatTime(task.reportedAt)}` : ""}{task.stageId ? ` · 阶段 ${task.stageId}` : ""}
      </Text>
      {task.instructions ? <Text style={s.muted} numberOfLines={4}>{task.instructions}</Text> : null}
      {task.progress.length ? <Text style={s.muted}>进展：{task.progress[task.progress.length - 1]!.summary}</Text> : null}
      {task.report ? <Text style={s.body}>{task.report.summary}</Text> : null}
      {task.error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{task.error}</Text> : null}
      {task.feedback ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>打回意见：{task.feedback}</Text> : null}
      {task.status === "assigned" && (task.nudges > 0 || task.timeoutWarnedAt) ? (
        <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
          {[task.nudges > 0 ? "成员结束回合时没有汇报，已提醒" : "", task.timeoutWarnedAt ? `已超时（${formatTime(task.timeoutWarnedAt)} 提醒）` : ""].filter(Boolean).join(" · ")}
        </Text>
      ) : null}
      {task.status === "assigned" && run.status === "running" ? (
        <View style={[s.row, { justifyContent: "flex-end" }]}>
          <Button theme={theme} small variant="ghost" icon="Send" label={m.redispatch.isPending ? "发送中…" : "重新发送"} disabled={m.redispatch.isPending} onPress={() => m.redispatch.mutate({ projectId: project.id, runId: run.id, taskId: task.id })} />
        </View>
      ) : null}
      {task.report?.artifacts.length ? (
        <View style={s.wrap}>
          {task.report.artifacts.map((a) => (
            <Pressable key={a} accessibilityRole="button" onPress={() => onViewArtifact(a)}>
              <Badge theme={theme} label={a} mono tone={viewing === a ? "accent" : "muted"} />
            </Pressable>
          ))}
        </View>
      ) : null}
      {task.status === "awaiting_approval" ? (
        <View style={{ gap: 6 }}>
          <TextInput value={feedback} onChangeText={setFeedback} placeholder="打回时填写修改意见" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="danger" label="打回" disabled={!feedback.trim() || m.rejectTask.isPending} onPress={() => { m.rejectTask.mutate({ projectId: project.id, runId: run.id, taskId: task.id, feedback: feedback.trim() }); setFeedback(""); }} />
            <Button theme={theme} small variant="primary" icon="Check" label="确认" disabled={m.approveTask.isPending} onPress={() => m.approveTask.mutate({ projectId: project.id, runId: run.id, taskId: task.id })} />
          </View>
        </View>
      ) : null}
    </Card>
  );
}

function QuestionCard({ theme, compact, project, run, question: q }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run; question: Question }) {
  const s = useBaseStyles(theme, compact);
  const m = useRunMutations(project.id);
  const [answer, setAnswer] = useState("");
  const name = (key: string) => project.roles[key]?.name ?? key;
  // Questions to the user always wait here; a question to an upstream shows once it was reminded and still open.
  const forUser = q.toRole === null;
  return (
    <Card theme={theme} style={{ gap: 6, borderColor: forUser ? theme.colors.statusWarning : theme.colors.border }}>
      <View style={s.row}>
        <Text style={s.mono}>{q.id}</Text>
        <Text style={[s.muted, { flex: 1 }]} numberOfLines={1}>{name(q.fromRole)} → {forUser ? "用户" : name(q.toRole!)} · {formatTime(q.askedAt)}</Text>
        {!forUser && q.nudges > 0 ? <Badge theme={theme} label={q.nudges > 1 ? "上游未回答" : "已提醒上游"} tone="warning" /> : null}
      </View>
      <Text style={s.body}>{q.question}</Text>
      {forUser || q.nudges > 0 ? (
        <>
          <TextInput value={answer} onChangeText={setAnswer} multiline placeholder={forUser ? "你的回答" : `代 ${name(q.toRole!)} 回答`} placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { minHeight: 50, textAlignVertical: "top" }]} />
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="primary" icon="Send" label={m.answer.isPending ? "发送中…" : "回答"} disabled={!answer.trim() || m.answer.isPending} onPress={() => { m.answer.mutate({ projectId: project.id, runId: run.id, questionId: q.id, answer: answer.trim() }); setAnswer(""); }} />
          </View>
        </>
      ) : (
        <Text style={s.muted}>等 {name(q.toRole!)} 用 workflow_answer 回答。</Text>
      )}
    </Card>
  );
}

function FileViewer({ theme, compact, projectId, dir, relative, onClose }: { theme: PluginTheme; compact: boolean; projectId: string; dir: string; relative: string; onClose: () => void }) {
  const s = useBaseStyles(theme, compact);
  const path = relative.startsWith(dir) || relative.startsWith("/") ? relative : `${dir}/${relative}`;
  const file = useFile(projectId, path);
  return (
    <Card theme={theme}>
      <View style={s.row}>
        <Text style={[s.mono, { flex: 1 }]} numberOfLines={1}>{path}</Text>
        <Button theme={theme} small variant="ghost" icon="X" label="关闭" onPress={onClose} />
      </View>
      {file.isLoading ? <Text style={s.muted}>读取中…</Text> : null}
      {file.data && !file.data.exists ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>文件不存在</Text> : null}
      {file.data?.exists ? <Text style={[s.body, { fontFamily: "Menlo", fontSize: 12 }]}>{file.data.content}{file.data.truncated ? "\n…（已截断）" : ""}</Text> : null}
    </Card>
  );
}
