import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginAgentPanelProps, PluginTimelineItemProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { roleBadge, type BugsCard, type ReportCard, type RoleSummary, type TaskCard } from "../shared/native";
import * as rpc from "../shared/rpc";
import { formatTokens, formatUsd } from "../shared/usage";
import { Badge, Button, Card, Dot, Empty, KeyValue, formatTime, useBaseStyles, type Tone } from "./components";

/**
 * M4 · native Paseo surfaces: the "工作流" panel in a member's workspace or agent view, and the timeline
 * cards the server appends to member sessions. Plain state + polling (no react-query) so these work in
 * any host container.
 */

function usePoll<T>(load: () => Promise<T>, ms: number, deps: unknown[]): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const run = useCallback(() => {
    loadRef.current().then(
      (d) => {
        setData(d);
        setError(null);
      },
      (e: unknown) => setError(e instanceof Error ? e.message : String(e)),
    );
  }, []);
  useEffect(() => {
    run();
    const t = setInterval(run, ms);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  return { data, error, reload: run };
}

export function WorkspaceRolePanel({ theme, layout, workspaceId }: PluginWorkspacePanelProps) {
  const ctx = useRpc(rpc.ctxWorkspace);
  const directory = useWorkspace(workspaceId, (w) => w.directory);
  const poll = usePoll(() => ctx({ workspaceId, directory: directory ?? undefined }), 5000, [workspaceId, directory]);
  return <RolePanel theme={theme} compact={layout.compact} roles={poll.data?.roles ?? null} error={poll.error} onChanged={poll.reload} empty="这个工作区里没有 Team Workflow 团队成员。成员在 Team Workflow 的团队视图里新建。" />;
}

export function AgentRolePanel({ theme, layout, params }: PluginAgentPanelProps) {
  const ctx = useRpc(rpc.ctxAgent);
  const poll = usePoll(() => ctx({ agentId: params.agentId }), 5000, [params.agentId]);
  return <RolePanel theme={theme} compact={layout.compact} roles={poll.data?.roles ?? null} error={poll.error} onChanged={poll.reload} empty="这个会话不是 Team Workflow 团队成员。" />;
}

function RolePanel({ theme, compact, roles, error, empty, onChanged }: { theme: PluginTheme; compact: boolean; roles: RoleSummary[] | null; error: string | null; empty: string; onChanged: () => void }) {
  const s = useBaseStyles(theme, true);
  return (
    <ScrollView style={{ flex: 1 }}>
      <View style={[s.pad, { gap: 12 }]}>
        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
        {roles === null && !error ? <Empty theme={theme} text="读取中…" /> : null}
        {roles?.length === 0 ? <Empty theme={theme} text={empty} /> : null}
        {roles?.map((r) => <RoleBlock key={`${r.projectId}:${r.roleKey}`} theme={theme} compact={compact} role={r} onChanged={onChanged} />)}
      </View>
    </ScrollView>
  );
}

const RUN_TONE: Record<string, Tone> = { running: "warning", paused: "muted", needs_human: "danger", completed: "success", aborted: "muted" };
const RUN_LABEL: Record<string, string> = { running: "进行中", paused: "已暂停", needs_human: "需人工介入", completed: "已完成", aborted: "已中止" };

function RoleBlock({ theme, compact, role: r, onChanged }: { theme: PluginTheme; compact: boolean; role: RoleSummary; onChanged: () => void }) {
  const s = useBaseStyles(theme, compact);
  const approve = useRpc(rpc.taskApprove);
  const answer = useRpc(rpc.questionAnswer);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [reply, setReply] = useState<Record<string, string>>({});
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card theme={theme} style={{ gap: 8 }}>
      <View style={s.row}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>{r.roleName}</Text>
          <Text style={s.muted} numberOfLines={1}>{r.projectName} · 汇报给 {r.reportsTo ?? "用户"} · 平台 {r.platform}</Text>
        </View>
        <Badge theme={theme} label={roleBadge(r).replace(`${r.roleName} · `, "")} tone="accent" />
      </View>

      {r.run ? (
        <View style={{ gap: 4 }}>
          <View style={s.row}>
            <Dot theme={theme} tone={RUN_TONE[r.run.status] ?? "muted"} />
            <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>{r.run.title}</Text>
            <Text style={s.muted}>{RUN_LABEL[r.run.status] ?? r.run.status} · 第 {r.run.loop}/{r.run.maxLoops} 轮</Text>
          </View>
          <KeyValue theme={theme} label="需求目录" value={r.run.featureDir} />
          <KeyValue theme={theme} label="本角色用量" value={r.run.roleUsage ? `${formatTokens(r.run.roleUsage.tokens)} · ${formatUsd(r.run.roleUsage.costUsd)} · ${r.run.roleUsage.turns} 回合` : "—"} />
          <KeyValue theme={theme} label="运行用量" value={`${formatTokens(r.run.usage.tokens)} · ${formatUsd(r.run.usage.costUsd)}`} />
        </View>
      ) : (
        <Text style={s.muted}>项目当前没有进行中的运行。</Text>
      )}

      {r.questions.map((q) => (
        <View key={q.id} style={{ gap: 4, padding: 8, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusWarning }}>
          <Text style={s.sectionTitle}>待回答 {q.id}</Text>
          <Text style={s.body}>{q.question}</Text>
          <TextInput value={reply[q.id] ?? ""} onChangeText={(t) => setReply((x) => ({ ...x, [q.id]: t }))} placeholder="代为回答（成员会话通常用 workflow_answer 回答）" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
          <Button theme={theme} small label="回答" disabled={busy || !(reply[q.id] ?? "").trim() || !r.run} onPress={() => void act(() => answer({ projectId: r.projectId, runId: r.run!.id, questionId: q.id, answer: (reply[q.id] ?? "").trim() }))} />
        </View>
      ))}

      {r.tasks.length ? <Text style={s.sectionTitle}>当前任务</Text> : null}
      {r.tasks.map((t) => (
        <View key={t.id} style={{ gap: 4 }}>
          <View style={s.row}>
            <Text style={s.mono}>{t.id}</Text>
            <Text style={[s.body, { flex: 1, fontWeight: "600" }]} numberOfLines={2}>{t.title}</Text>
            <Badge theme={theme} label={t.status === "awaiting_approval" ? "待确认" : "进行中"} tone={t.status === "awaiting_approval" ? "accent" : "warning"} />
          </View>
          {t.instructions ? <Text style={s.muted} numberOfLines={6}>{t.instructions}</Text> : null}
          {t.inputs.length ? <Text style={s.mono}>输入：{t.inputs.join("、")}</Text> : null}
          {t.feedback ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>打回意见：{t.feedback}</Text> : null}
          {t.report ? <Text style={s.body}>汇报：{t.report.summary}</Text> : null}
          {t.status === "awaiting_approval" && r.run ? <Button theme={theme} small variant="primary" icon="Check" label="确认" disabled={busy} onPress={() => void act(() => approve({ projectId: r.projectId, runId: r.run!.id, taskId: t.id }))} /> : null}
        </View>
      ))}
      {r.stages.length ? <KeyValue theme={theme} label="运行中的阶段" value={r.stages.join("、")} /> : null}
      {r.waitingOn.length ? <KeyValue theme={theme} label="等下游汇报" value={r.waitingOn.map((t) => `${t.id} ${t.toRole}`).join("、")} /> : null}

      {r.bugs.length ? <Text style={s.sectionTitle}>待修 bug · {r.bugs.length}</Text> : null}
      {r.bugs.map((b) => (
        <View key={b.id} style={s.row}>
          <Badge theme={theme} label={b.severity} tone={b.severity === "P0" || b.severity === "P1" ? "danger" : "warning"} />
          <Text style={s.mono}>{b.id}</Text>
          <Text style={[s.body, { flex: 1 }]} numberOfLines={2}>{b.title}</Text>
        </View>
      ))}
      {actionError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{actionError}</Text> : null}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Timeline cards
// ---------------------------------------------------------------------------

function CardFrame({ theme, icon, title, tone, children }: { theme: PluginTheme; icon: string; title: string; tone: Tone; children: ReactNode }) {
  return (
    <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderLeftWidth: 3, borderLeftColor: tone === "accent" ? theme.colors.accent : tone === "success" ? theme.colors.statusSuccess : tone === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning, borderRadius: 8, padding: 10, gap: 4, backgroundColor: theme.colors.surface1 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{icon} Team Workflow · {title}</Text>
      {children}
    </View>
  );
}

export function TaskCardView({ theme, item, timestamp }: PluginTimelineItemProps<TaskCard>) {
  const d = item.data;
  return (
    <CardFrame theme={theme} icon="▶" title={`任务 ${d.taskId} · 来自 ${d.from}${d.attempt > 1 ? ` · 第 ${d.attempt} 次` : ""}`} tone="accent">
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{d.title}</Text>
      {d.stage ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>阶段：{d.stage} · 需求「{d.runTitle}」</Text> : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>需求「{d.runTitle}」</Text>}
      {d.feedback ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>打回意见：{d.feedback}</Text> : null}
      {d.instructions ? <Text style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={8}>{d.instructions}</Text> : null}
      {d.inputs.length ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontFamily: "Menlo" }}>输入：{d.inputs.join("、")}</Text> : null}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }}>{formatTime(timestamp.toISOString())}</Text>
    </CardFrame>
  );
}

export function ReportCardView({ theme, item }: PluginTimelineItemProps<ReportCard>) {
  const d = item.data;
  return (
    <CardFrame theme={theme} icon="✓" title={`汇报 ${d.taskId} · 来自 ${d.from}${d.approved ? " · 已人工确认" : ""}`} tone="success">
      <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{d.title}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{d.summary}</Text>
      {d.artifacts.length ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5, fontFamily: "Menlo" }}>产物：{d.artifacts.join("、")}</Text> : null}
    </CardFrame>
  );
}

export function BugsCardView({ theme, item }: PluginTimelineItemProps<BugsCard>) {
  const d = item.data;
  const blocking = d.bugs.filter((b) => d.gate.includes(b.severity) && (b.status === "open" || b.status === "reopened"));
  return (
    <CardFrame theme={theme} icon="✱" title={`Bug 清单 · 第 ${d.loop}/${d.maxLoops} 轮`} tone={blocking.length ? "danger" : "warning"}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{d.bugs.length} 条未关闭，其中 {blocking.length} 条阻塞门禁（{d.gate.join("/")}）</Text>
      {d.bugs.slice(0, 12).map((b) => (
        <Text key={b.id} style={{ color: theme.colors.foreground, fontSize: 12 }} numberOfLines={1}>
          {b.id} · {b.severity} · {b.platform} · {b.status} · {b.title}
        </Text>
      ))}
      {d.bugs.length > 12 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>还有 {d.bugs.length - 12} 条，见 bug-list.md</Text> : null}
    </CardFrame>
  );
}

/** Feedback for `/wf` in an agent's timeline. */
export function NoticeCardView({ theme, item }: PluginTimelineItemProps<{ text: string; ok: boolean }>) {
  return (
    <CardFrame theme={theme} icon="ℹ" title="/wf" tone={item.data.ok ? "success" : "danger"}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{item.data.text}</Text>
    </CardFrame>
  );
}
