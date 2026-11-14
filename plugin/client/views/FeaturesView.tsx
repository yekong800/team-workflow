import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { allStageDefs, featureDir, type ProjectConfig, type Run, type RunStatus } from "../../shared/model";
import { Badge, Button, Card, Dot, Empty, KeyValue, Section, formatDuration, formatTime, useBaseStyles, type Tone } from "../components";
import { errorText, useFile, useRunMutations } from "../hooks";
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
}: {
  theme: PluginTheme;
  compact: boolean;
  project: ProjectConfig;
  runs: Run[];
  selectedRunId: string | null;
  onSelectRun: (id: string | null) => void;
}) {
  const s = useBaseStyles(theme, compact);
  const [creating, setCreating] = useState(false);
  const selected = runs.find((r) => r.id === selectedRunId) ?? null;

  if (selected) {
    return <RunDetail theme={theme} compact={compact} project={project} run={selected} onBack={() => onSelectRun(null)} />;
  }

  const hasActive = runs.some((r) => r.status === "running" || r.status === "paused");

  return (
    <View style={s.pad}>
      <Section
        theme={theme}
        title={`需求 · ${runs.length}`}
        trailing={<Button theme={theme} small icon="Plus" variant="primary" label="新建需求" disabled={hasActive && !creating} onPress={() => setCreating((v) => !v)} />}
      >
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
  const error = errorText(m.approve.error ?? m.reject.error ?? m.control.error ?? m.retry.error ?? m.forceComplete.error);

  return (
    <View style={s.pad}>
      <View style={s.row}>
        <Button theme={theme} small variant="ghost" icon="ArrowLeft" label="返回" onPress={onBack} />
        <Text style={[s.title, { flex: 1 }]} numberOfLines={1}>{run.title}</Text>
        <Badge theme={theme} label={st.label} tone={st.tone} />
      </View>
      <Card theme={theme}>
        <KeyValue theme={theme} label="运行 ID" value={run.id} />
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

      <Section theme={theme} title="阶段">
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
              {state.status === "awaiting_approval" ? (
                <View style={{ gap: 6 }}>
                  <TextInput value={feedback} onChangeText={setFeedback} placeholder="打回时填写修改意见" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
                  <View style={[s.row, { justifyContent: "flex-end" }]}>
                    <Button theme={theme} small variant="danger" label="打回" disabled={!feedback.trim()} onPress={() => { m.reject.mutate({ projectId: project.id, runId: run.id, stageId: def.id, feedback: feedback.trim() }); setFeedback(""); }} />
                    <Button theme={theme} small variant="primary" icon="Check" label="确认" onPress={() => m.approve.mutate({ projectId: project.id, runId: run.id, stageId: def.id })} />
                  </View>
                </View>
              ) : null}
              {canAct && state.status === "running" ? (
                <View style={[s.row, { justifyContent: "flex-end" }]}>
                  <Button theme={theme} small variant="ghost" label="手动标记完成" onPress={() => m.forceComplete.mutate({ projectId: project.id, runId: run.id, stageId: def.id, summary: "" })} />
                </View>
              ) : null}
              {canAct && (state.status === "done" || state.status === "failed" || state.status === "blocked") ? (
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
