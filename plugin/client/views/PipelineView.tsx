import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { allStageDefs, type ProjectConfig, type Run, type StageDef, type StageStatus } from "../../shared/model";
import { Badge, Button, Card, Dot, KeyValue, Section, useBaseStyles, type Tone } from "../components";
import { useProjectMutations } from "../hooks";

export function stageTone(status: StageStatus | undefined): Tone {
  switch (status) {
    case "running":
      return "warning";
    case "done":
      return "success";
    case "awaiting_approval":
      return "accent";
    case "failed":
    case "blocked":
      return "danger";
    default:
      return "muted";
  }
}

export const STAGE_STATUS_LABEL: Record<StageStatus, string> = {
  pending: "等待",
  running: "运行中",
  awaiting_approval: "待确认",
  done: "完成",
  failed: "失败",
  blocked: "阻塞",
  skipped: "跳过",
};

/** Groups stages into dependency layers for a left-to-right (or top-to-bottom) rendering. */
export function layers(defs: StageDef[]): StageDef[][] {
  const depth = new Map<string, number>();
  const byId = new Map(defs.map((d) => [d.id, d]));
  const visit = (id: string, seen: Set<string>): number => {
    if (depth.has(id)) return depth.get(id)!;
    if (seen.has(id)) return 0;
    seen.add(id);
    const def = byId.get(id);
    const d = def && def.dependsOn.length ? 1 + Math.max(...def.dependsOn.map((dep) => visit(dep, seen))) : 0;
    depth.set(id, d);
    return d;
  };
  for (const def of defs) visit(def.id, new Set());
  const result: StageDef[][] = [];
  for (const def of defs) {
    const d = depth.get(def.id) ?? 0;
    (result[d] ??= []).push(def);
  }
  return result.filter(Boolean);
}

export function PipelineView({ theme, compact, project, run }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run | null }) {
  const s = useBaseStyles(theme, compact);
  const { updatePipeline } = useProjectMutations();
  const defs = run ? allStageDefs(project, run) : project.pipeline.stages;
  const grouped = layers(defs);
  const enabledCount = defs.filter((d) => d.enabled).length;

  return (
    <View style={s.pad}>
      <Section
        theme={theme}
        title={run ? `流水线 · 当前运行「${run.title}」· 第 ${run.loop} 轮` : "流水线 · 模板"}
        trailing={<Badge theme={theme} label={`${enabledCount} 个阶段 · ${grouped.length} 层 · 循环上限 ${project.pipeline.maxLoops}`} />}
      >
        <View style={{ flexDirection: compact ? "column" : "row", gap: 10, alignItems: compact ? "stretch" : "flex-start" }}>
          {grouped.map((layer, i) => (
            <View key={i} style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center", gap: 10 }}>
              <View style={{ gap: 8, minWidth: compact ? undefined : 190 }}>
                {layer.map((def) => (
                  <StageNode key={def.id} theme={theme} compact={compact} project={project} def={def} run={run} />
                ))}
              </View>
              {i < grouped.length - 1 ? (
                <View style={{ alignItems: "center" }}>
                  <Icon name={compact ? "ArrowDown" : "ArrowRight"} size={14} color={theme.colors.foregroundMuted} />
                </View>
              ) : null}
            </View>
          ))}
        </View>
      </Section>

      <Section theme={theme} title="门禁与循环">
        <Card theme={theme}>
          <KeyValue theme={theme} label="完成门槛" value={`${project.pipeline.gate.severities.join(" / ")} 级别 bug 清零`} />
          <View style={[s.row, { justifyContent: "space-between" }]}>
            <Text style={s.muted}>修复 / 回归循环上限</Text>
            <View style={s.row}>
              <Button theme={theme} small label="−" disabled={project.pipeline.maxLoops <= 1} onPress={() => updatePipeline.mutate({ projectId: project.id, patch: { maxLoops: project.pipeline.maxLoops - 1 } })} />
              <Text style={s.body}>{project.pipeline.maxLoops}</Text>
              <Button theme={theme} small label="+" disabled={project.pipeline.maxLoops >= 20} onPress={() => updatePipeline.mutate({ projectId: project.id, patch: { maxLoops: project.pipeline.maxLoops + 1 } })} />
            </View>
          </View>
        </Card>
      </Section>
    </View>
  );
}

function StageNode({ theme, compact, project, def, run }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; def: StageDef; run: Run | null }) {
  const s = useBaseStyles(theme, compact);
  const { updatePipeline } = useProjectMutations();
  const state = run?.stages[def.id];
  const role = project.roles[def.role];
  const isTemplate = project.pipeline.stages.some((st) => st.id === def.id);
  const tone = run ? stageTone(state?.status) : def.enabled ? "muted" : "muted";
  return (
    <Card theme={theme} style={{ opacity: def.enabled ? 1 : 0.5, padding: 10, gap: 6 }}>
      <View style={s.row}>
        <Dot theme={theme} tone={tone} />
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5, fontWeight: "600", flex: 1 }} numberOfLines={1}>
          {def.name}
        </Text>
        {def.approval === "human" ? <Icon name="UserCheck" size={12} color={theme.colors.accent} /> : null}
      </View>
      <Text style={s.muted} numberOfLines={1}>
        {role?.name ?? def.role} · {def.kind === "test" ? "测试" : "任务"}
        {state ? ` · ${STAGE_STATUS_LABEL[state.status]}` : ""}
      </Text>
      {!run && isTemplate ? (
        <View style={[s.row, { gap: 4 }]}>
          <Button theme={theme} small variant="ghost" label={def.enabled ? "停用" : "启用"} onPress={() => updatePipeline.mutate({ projectId: project.id, patch: { stages: [{ id: def.id, enabled: !def.enabled }] } })} />
          <Button
            theme={theme}
            small
            variant="ghost"
            label={def.approval === "human" ? "改为自动" : "需人工确认"}
            onPress={() => updatePipeline.mutate({ projectId: project.id, patch: { stages: [{ id: def.id, approval: def.approval === "human" ? "auto" : "human" }] } })}
          />
        </View>
      ) : null}
    </Card>
  );
}
