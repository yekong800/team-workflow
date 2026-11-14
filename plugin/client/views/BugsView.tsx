import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Bug, BugStatus, ProjectConfig, Run, Severity } from "../../shared/model";
import { Badge, Button, Card, Empty, Section, formatTime, useBaseStyles, type Tone } from "../components";
import { useRunMutations } from "../hooks";

const SEVERITY_TONE: Record<Severity, Tone> = { P0: "danger", P1: "warning", P2: "accent", P3: "muted" };
const STATUS_LABEL: Record<BugStatus, string> = { open: "待修", fixed: "已修复", verified: "已验证", reopened: "重新打开", wontfix: "不修" };
const COLUMNS: { key: string; title: string; statuses: BugStatus[] }[] = [
  { key: "open", title: "待修", statuses: ["open", "reopened"] },
  { key: "fixed", title: "已修复 · 待回归", statuses: ["fixed"] },
  { key: "closed", title: "已关闭", statuses: ["verified", "wontfix"] },
];

export function BugsView({ theme, compact, project, run }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run | null }) {
  const s = useBaseStyles(theme, compact);
  const [selected, setSelected] = useState<string | null>(null);
  const bugs = run?.bugs ?? [];
  const byPlatform = [...new Set(bugs.map((b) => b.platform))];

  if (!run) {
    return (
      <View style={s.pad}>
        <Empty theme={theme} text="选择一个需求后查看它的 bug 看板" />
      </View>
    );
  }

  return (
    <View style={s.pad}>
      <Section theme={theme} title={`Bug 看板 · ${run.title} · ${bugs.length} 条`} trailing={<Badge theme={theme} label={`第 ${run.loop} 轮`} />}>
        {bugs.length === 0 ? <Empty theme={theme} text="还没有 bug。测试阶段结束后，测试 Agent 提交的 bug 会出现在这里。" /> : null}
        <View style={{ flexDirection: compact ? "column" : "row", gap: 10, alignItems: "flex-start" }}>
          {COLUMNS.map((col) => {
            const items = bugs.filter((b) => col.statuses.includes(b.status));
            return (
              <View key={col.key} style={{ flex: 1, gap: 8, alignSelf: "stretch" }}>
                <Text style={s.sectionTitle}>
                  {col.title} · {items.length}
                </Text>
                {items.map((bug) => (
                  <Pressable key={bug.id} accessibilityRole="button" onPress={() => setSelected(selected === bug.id ? null : bug.id)}>
                    <Card theme={theme} selected={selected === bug.id} style={{ padding: 10, gap: 5 }}>
                      <View style={s.row}>
                        <Badge theme={theme} label={bug.severity} tone={SEVERITY_TONE[bug.severity]} />
                        <Text style={[s.mono, { flex: 1 }]}>{bug.id}</Text>
                        <Badge theme={theme} label={bug.platform} mono />
                      </View>
                      <Text style={s.body} numberOfLines={selected === bug.id ? undefined : 2}>{bug.title}</Text>
                      {selected === bug.id ? <BugDetail theme={theme} compact={compact} project={project} run={run} bug={bug} /> : null}
                    </Card>
                  </Pressable>
                ))}
              </View>
            );
          })}
        </View>
        {byPlatform.length ? (
          <View style={s.wrap}>
            {byPlatform.map((p) => (
              <Badge key={p} theme={theme} label={`${p}: ${bugs.filter((b) => b.platform === p && (b.status === "open" || b.status === "reopened")).length} 待修`} />
            ))}
          </View>
        ) : null}
      </Section>
    </View>
  );
}

function BugDetail({ theme, compact, project, run, bug }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; run: Run; bug: Bug }) {
  const s = useBaseStyles(theme, compact);
  const { updateBug } = useRunMutations(project.id);
  const set = (status: BugStatus) => updateBug.mutate({ projectId: project.id, runId: run.id, bugId: bug.id, status, note: "界面手动修改" });
  return (
    <View style={{ gap: 6, paddingTop: 4 }}>
      <Text style={s.muted}>复现：{bug.steps || "—"}</Text>
      <Text style={s.muted}>预期：{bug.expected || "—"}</Text>
      <Text style={s.muted}>实际：{bug.actual || "—"}</Text>
      {bug.evidence ? <Text style={s.muted}>证据：{bug.evidence}</Text> : null}
      <Text style={s.muted}>
        历史：{bug.history.map((h) => `${formatTime(h.at)} ${h.by}→${STATUS_LABEL[h.status]}`).join(" · ")}
      </Text>
      <View style={s.wrap}>
        {bug.status !== "fixed" ? <Button theme={theme} small label="标记已修复" onPress={() => set("fixed")} /> : null}
        {bug.status !== "verified" ? <Button theme={theme} small label="标记已验证" onPress={() => set("verified")} /> : null}
        {bug.status !== "reopened" && bug.status !== "open" ? <Button theme={theme} small variant="danger" label="重新打开" onPress={() => set("reopened")} /> : null}
        {bug.status !== "wontfix" ? <Button theme={theme} small variant="ghost" label="不修" onPress={() => set("wontfix")} /> : null}
      </View>
    </View>
  );
}
