import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import { allStageDefs, type EventLevel, type ProjectConfig, type Run } from "../../shared/model";
import { Badge, Bar, Card, Dot, Empty, KeyValue, Section, formatDuration, formatTime, useBaseStyles, type Tone } from "../components";
import { useEvents } from "../hooks";
import { RUN_STATUS } from "./FeaturesView";
import { STAGE_STATUS_LABEL, layers, stageTone } from "./PipelineView";

const LEVEL_TONE: Record<EventLevel, Tone> = { info: "muted", ok: "success", warn: "warning", error: "danger" };

export function MonitorView({ theme, compact, project, runs, run }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; runs: Run[]; run: Run | null }) {
  const s = useBaseStyles(theme, compact);
  const events = useEvents(project.id, run?.id ?? null);
  const history = runs.filter((r) => r.id !== run?.id);

  return (
    <View style={s.pad}>
      {run ? (
        <View style={{ flexDirection: compact ? "column" : "row", gap: 12, alignItems: "flex-start" }}>
          <View style={{ flex: 1, gap: 12, alignSelf: "stretch" }}>
            <Card theme={theme} style={{ gap: 10 }}>
              <View style={s.row}>
                <Text style={[s.title, { flex: 1 }]} numberOfLines={1}>{run.title}</Text>
                <Badge theme={theme} label={RUN_STATUS[run.status].label} tone={RUN_STATUS[run.status].tone} />
              </View>
              <Text style={s.muted}>
                {Object.keys(project.roles).length} 个角色 · 开始于 {formatTime(run.createdAt)} · 已用 {formatDuration(run.createdAt, run.endedAt)}
              </Text>
              <View style={{ gap: 4 }}>
                <KeyValue theme={theme} label="循环" value={`${run.loop} / ${project.pipeline.maxLoops}`} />
                <Bar theme={theme} ratio={run.loop / project.pipeline.maxLoops} tone={run.loop >= project.pipeline.maxLoops ? "danger" : "accent"} />
              </View>
              <View style={{ gap: 4 }}>
                <KeyValue theme={theme} label="token（M2 接入）" value={run.usage.tokens ? String(run.usage.tokens) : "—"} />
                <Bar theme={theme} ratio={0} />
              </View>
            </Card>

            <Section theme={theme} title="执行流">
              <View style={{ flexDirection: compact ? "column" : "row", gap: 8, flexWrap: "wrap" }}>
                {layers(allStageDefs(project, run)).map((layer, i) => (
                  <View key={i} style={{ gap: 6, minWidth: compact ? undefined : 160 }}>
                    {layer.map((def) => {
                      const state = run.stages[def.id];
                      return (
                        <View key={def.id} style={[s.row, { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 6 }]}>
                          <Dot theme={theme} tone={stageTone(state?.status)} />
                          <Text style={[s.body, { flex: 1, fontSize: 12 }]} numberOfLines={1}>{def.name}</Text>
                          <Text style={s.muted}>{state ? STAGE_STATUS_LABEL[state.status] : ""}</Text>
                        </View>
                      );
                    })}
                  </View>
                ))}
              </View>
            </Section>
          </View>

          <View style={{ width: compact ? "100%" : 360, alignSelf: "stretch" }}>
            <Section theme={theme} title="实时事件" trailing={<Badge theme={theme} label={String(events.data?.events.length ?? 0)} />}>
              <Card theme={theme} style={{ gap: 0, padding: 0 }}>
                {events.data?.events.length === 0 ? <Empty theme={theme} text="暂无事件" /> : null}
                {[...(events.data?.events ?? [])].reverse().slice(0, 80).map((e) => (
                  <View key={e.seq} style={{ flexDirection: "row", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
                    <Text style={[s.mono, { width: 42 }]}>{formatTime(e.at).slice(6)}</Text>
                    <View style={{ paddingTop: 4 }}>
                      <Dot theme={theme} tone={LEVEL_TONE[e.level]} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={[s.muted, { fontSize: 10.5 }]}>{e.role ? (project.roles[e.role]?.name ?? e.role) : "系统"} · {e.type}</Text>
                      <Text style={[s.body, { fontSize: 12 }]}>{e.message}</Text>
                    </View>
                  </View>
                ))}
              </Card>
            </Section>
          </View>
        </View>
      ) : (
        <Empty theme={theme} text="没有进行中的运行。选择一个需求查看它的执行流与事件。" />
      )}

      <Section theme={theme} title="历史运行">
        {history.length === 0 ? <Empty theme={theme} text="暂无历史运行" /> : null}
        {history.map((r) => (
          <View key={r.id} style={[s.row, { paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: theme.colors.border }]}>
            <Dot theme={theme} tone={RUN_STATUS[r.status].tone} />
            <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>{r.title}</Text>
            <Badge theme={theme} label={RUN_STATUS[r.status].label} tone={RUN_STATUS[r.status].tone} />
            <Text style={s.muted}>{r.loop} 轮 · {r.bugs.length} bug · {formatDuration(r.createdAt, r.endedAt)}</Text>
            <Text style={s.mono}>{formatTime(r.createdAt)}</Text>
          </View>
        ))}
      </Section>
    </View>
  );
}
