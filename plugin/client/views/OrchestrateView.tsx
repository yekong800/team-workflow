import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PanResponder, Pressable, Text, View, type GestureResponderEvent, type PanResponderGestureState } from "react-native";
import { MEMBER_STATUS_LABEL } from "../../shared/agent-classify";
import { SeveritySchema, type ProjectConfig, type Run, type Severity } from "../../shared/model";
import * as orch from "../../shared/orchestration";
import { DEFAULT_PROVIDER, DEFAULT_STAGES, ROLE_TEMPLATES } from "../../shared/pipeline-template";
import * as rpc from "../../shared/rpc";
import { buildTeam } from "../../shared/team-members";
import type { Template } from "../../shared/templates";
import { templateToDraft } from "../../shared/templates";
import { useLocalAgents } from "../agents";
import { Badge, Button, Card, Dot, Empty, KeyValue, useBaseStyles, type Tone } from "../components";
import { errorText, useInvalidateProject } from "../hooks";
import { Avatar, StatusText } from "./TeamView";

/**
 * M3 · orchestration canvas (PRD 4.2, F-ORCH-1..9). Agent library → canvas → node properties, with
 * templates, validation and deploy. React Native only: nodes move with PanResponder, links are thin
 * rotated views, and adding / linking is tap-based so it also works on touch screens.
 */

type Draft = orch.OrchDraft;

const STATUS_TONE: Record<string, Tone> = { running: "warning", idle: "success", error: "danger", closed: "muted", invalid: "danger" };

export function OrchestrateView({ theme, compact, project, runs }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; runs: Run[] }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const invalidate = useInvalidateProject();
  const { agents } = useLocalAgents();
  const team = useMemo(() => buildTeam(project, agents), [project, agents]);

  const [draft, setDraftState] = useState<Draft>(() => orch.draftFromProject(project));
  const [dirty, setDirty] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [linkFrom, setLinkFrom] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dialog, setDialog] = useState<null | "templates" | "save" | "deploy" | "issues">(null);
  /** Unassigned members dropped onto the canvas: bound to their new node after deploy. */
  const [pendingBind, setPendingBind] = useState<Record<string, string>>({});

  // Follow the deployed config until the user starts editing.
  useEffect(() => {
    if (!dirty) setDraftState(orch.draftFromProject(project));
  }, [project, dirty]);

  const setDraft = (next: Draft) => {
    setDraftState(next);
    setDirty(true);
  };

  const live = useMemo(() => {
    const set = new Set<string>();
    for (const m of team.members) if (m.roleKey && m.status !== "invalid") set.add(m.roleKey);
    return set;
  }, [team]);
  const issues = useMemo(() => orch.validateDraft(draft, { modules: project.modules, hasMember: (k) => live.has(k) || Boolean(pendingBind[k]) }), [draft, project.modules, live, pendingBind]);
  const errors = issues.filter((i) => i.level === "error");
  const stats = orch.draftStats(draft);
  const active = runs.find((r) => r.status === "running" || r.status === "paused" || r.status === "needs_human") ?? null;
  const layoutOnly = dirty && JSON.stringify({ ...orch.draftFromProject(project), layout: {} }) === JSON.stringify({ ...draft, layout: {} });

  const deploy = useRpc(rpc.orchDeploy);
  const saveLayout = useRpc(rpc.orchSaveLayout);
  const bind = useRpc(rpc.projectBindRole);
  const doDeploy = useMutation({
    mutationFn: async () => {
      const result = await deploy({ projectId: project.id, draft });
      const failed: string[] = [];
      for (const [roleKey, agentId] of Object.entries(pendingBind)) {
        if (!result.project.roles[roleKey]) continue;
        try {
          await bind({ projectId: project.id, roleKey, agentId });
        } catch (error) {
          failed.push(`${result.project.roles[roleKey]?.name}：${errorText(error)}`);
        }
      }
      return { failed };
    },
    onSuccess: ({ failed }) => {
      setDirty(false);
      setPendingBind({});
      setDialog(null);
      invalidate(project.id);
      toast.show(failed.length ? `已部署，但有成员没绑上：${failed.join("；")}` : "已部署。下一次运行使用新的编排。");
    },
  });
  const doSaveLayout = useMutation({
    mutationFn: () => saveLayout({ projectId: project.id, layout: draft.layout }),
    onSuccess: () => {
      setDirty(false);
      invalidate(project.id);
      toast.show("布局已保存");
    },
  });

  const tapNode = (key: string) => {
    if (linkFrom && linkFrom !== key) {
      const result = orch.setReportsTo(draft, linkFrom, key);
      if ("error" in result) toast.show(result.error);
      else {
        setDraft(result.draft);
        toast.show(`「${draft.roles[linkFrom]?.name}」汇报给「${draft.roles[key]?.name}」`);
      }
      setLinkFrom(null);
      setSelected(linkFrom);
      return;
    }
    setLinkFrom(null);
    setSelected(key);
  };

  const canvasHeight = compact ? 420 : 560;
  const sel = selected && draft.roles[selected] ? selected : null;

  return (
    <View style={[s.pad, { gap: 12 }]}>
      {/* Toolbar */}
      <View style={[s.wrap, { alignItems: "center" }]}>
        <Button theme={theme} small icon="Layers" label="模板" onPress={() => setDialog("templates")} />
        <Button theme={theme} small icon="Save" label="另存为模板" onPress={() => setDialog("save")} />
        <Button theme={theme} small icon="LayoutGrid" label="自动布局" onPress={() => setDraft({ ...draft, layout: orch.autoLayout(draft) })} />
        <View style={[s.row, { gap: 2 }]}>
          <Button theme={theme} small variant="ghost" icon="ZoomOut" label="缩小" iconOnly onPress={() => setZoom((z) => Math.max(0.4, Math.round((z - 0.1) * 10) / 10))} />
          <Text style={[s.mono, { width: 40, textAlign: "center" }]}>{Math.round(zoom * 100)}%</Text>
          <Button theme={theme} small variant="ghost" icon="ZoomIn" label="放大" iconOnly onPress={() => setZoom((z) => Math.min(1.6, Math.round((z + 0.1) * 10) / 10))} />
          <Button theme={theme} small variant="ghost" label="复位" onPress={() => { setZoom(compact ? 0.7 : 1); setPan({ x: 0, y: 0 }); }} />
        </View>
        <View style={{ flex: 1 }} />
        <Pressable accessibilityRole="button" onPress={() => setDialog("issues")}>
          <Badge theme={theme} label={errors.length ? `${errors.length} 个错误` : issues.length ? `校验通过 · ${issues.length} 个提醒` : "校验通过"} tone={errors.length ? "danger" : issues.length ? "warning" : "success"} />
        </Pressable>
        {dirty ? <Button theme={theme} small variant="ghost" label="放弃修改" onPress={() => { setDirty(false); setPendingBind({}); setSelected(null); }} /> : null}
        {layoutOnly ? (
          <Button theme={theme} small variant="primary" icon="Save" label={doSaveLayout.isPending ? "保存中…" : "保存布局"} disabled={doSaveLayout.isPending} onPress={() => doSaveLayout.mutate()} />
        ) : (
          <Button theme={theme} small variant="primary" icon="Rocket" label="部署" disabled={!dirty || errors.length > 0} onPress={() => setDialog("deploy")} />
        )}
      </View>
      {linkFrom ? (
        <Card theme={theme} style={{ borderColor: theme.colors.accent, flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={[s.body, { flex: 1 }]}>点画布上的一个节点，作为「{draft.roles[linkFrom]?.name}」的上游（汇报给它）。</Text>
          <Button theme={theme} small label="汇报给用户" onPress={() => { const r = orch.setReportsTo(draft, linkFrom, null); if (!("error" in r)) setDraft(r.draft); setLinkFrom(null); }} />
          <Button theme={theme} small variant="ghost" label="取消" onPress={() => setLinkFrom(null)} />
        </Card>
      ) : null}

      <View style={{ flexDirection: compact ? "column" : "row", gap: 12, alignItems: "flex-start" }}>
        {/* Agent library */}
        <Library theme={theme} compact={compact} project={project} draft={draft} team={team} onAdd={(input, bindAgent) => {
          const parent = orch.rootsOf(draft).length === 1 && orch.draftStats(draft).mode === "lead" ? orch.rootsOf(draft)[0]! : null;
          const { draft: next, key } = orch.addNode(draft, { ...input, reportsTo: input.reportsTo === undefined ? parent : input.reportsTo });
          setDraft(next);
          if (bindAgent) setPendingBind((p) => ({ ...p, [key]: bindAgent }));
          setSelected(key);
        }} />

        {/* Canvas */}
        <View style={{ flex: 1, alignSelf: "stretch", minWidth: 0, gap: 6 }}>
          <Canvas
            theme={theme}
            height={canvasHeight}
            draft={draft}
            zoom={zoom}
            pan={pan}
            onPan={setPan}
            selected={sel}
            linkFrom={linkFrom}
            issues={issues}
            overlay={(key) => nodeOverlay(team, active, key)}
            onTap={tapNode}
            onMove={(key, at) => setDraft(orch.moveNode(draft, key, at))}
            onBackground={() => { setSelected(null); setLinkFrom(null); }}
          />
          <View style={[s.wrap, { alignItems: "center" }]}>
            <Text style={s.muted}><Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{stats.nodes}</Text> 节点</Text>
            <Text style={s.muted}><Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{stats.edges}</Text> 条汇报线</Text>
            <Text style={s.muted}>最大深度 <Text style={{ color: stats.maxDepth > orch.MAX_DEPTH ? theme.colors.statusDanger : theme.colors.foreground, fontWeight: "600" }}>{stats.maxDepth}</Text>/{orch.MAX_DEPTH}</Text>
            <Badge theme={theme} label={stats.hasCycle ? "有环" : "环检测通过"} tone={stats.hasCycle ? "danger" : "success"} />
            <Text style={s.muted}>{stats.mode === "lead" ? "项目负责人派发" : "托管模式（全部直接汇报给用户）"}</Text>
            {active ? <Text style={[s.muted, { color: theme.colors.statusWarning }]}>运行「{active.title}」进行中，结束后才能部署</Text> : null}
            {dirty ? <Badge theme={theme} label="有未部署的修改" tone="accent" /> : null}
          </View>
          <Text style={[s.muted, { fontSize: 11 }]}>线从下游连到上游，圆点一端是上游（汇报给）。拖动节点改位置，拖动空白处平移画布。</Text>
        </View>

        {/* Properties */}
        <View style={{ width: compact ? "100%" : 320, alignSelf: "stretch" }}>
          {sel ? (
            <NodePanel
              key={sel}
              theme={theme}
              compact={compact}
              project={project}
              draft={draft}
              roleKey={sel}
              member={team.members.find((m) => m.roleKey === sel) ?? null}
              pendingAgent={pendingBind[sel] ? team.members.find((m) => m.agent?.id === pendingBind[sel])?.name ?? pendingBind[sel]! : null}
              issues={issues.filter((i) => i.role === sel)}
              onChange={setDraft}
              onLink={() => setLinkFrom(sel)}
              onRemove={() => { setDraft(orch.removeNode(draft, sel)); setPendingBind(({ [sel]: _x, ...rest }) => rest); setSelected(null); }}
              onError={(m) => toast.show(m)}
            />
          ) : (
            <TeamPanel theme={theme} compact={compact} draft={draft} onChange={setDraft} />
          )}
        </View>
      </View>

      <TemplatesDialog theme={theme} compact={compact} project={project} open={dialog === "templates"} onClose={() => setDialog(null)} onLoad={(t) => { setDraft(templateToDraft(t, project)); setPendingBind({}); setSelected(null); setDialog(null); toast.show(`已载入「${t.name}」，部署后生效`); }} />
      <SaveTemplateDialog theme={theme} compact={compact} project={project} draft={draft} open={dialog === "save"} onClose={() => setDialog(null)} />
      <Modal title="校验结果" open={dialog === "issues"} onOpenChange={(o) => !o && setDialog(null)}>
        <Modal.Content>
          {issues.length === 0 ? <Text style={s.body}>没有问题，可以部署。</Text> : null}
          {issues.map((i, n) => (
            <Pressable key={n} accessibilityRole="button" onPress={() => { if (i.role) setSelected(i.role); setDialog(null); }} style={[s.row, { alignItems: "flex-start" }]}>
              <Dot theme={theme} tone={i.level === "error" ? "danger" : "warning"} />
              <Text style={[s.body, { flex: 1 }]}>{i.message}</Text>
            </Pressable>
          ))}
        </Modal.Content>
      </Modal>
      <Modal title="部署编排" open={dialog === "deploy"} onOpenChange={(o) => !o && !doDeploy.isPending && setDialog(null)}>
        <Modal.Content>
          <DeploySummary theme={theme} compact={compact} project={project} draft={draft} pendingBind={pendingBind} />
          {issues.filter((i) => i.level === "warning").length ? <Text style={s.muted}>另有 {issues.filter((i) => i.level === "warning").length} 个提醒，不影响部署。</Text> : null}
          {errorText(doDeploy.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(doDeploy.error)}</Text> : null}
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="ghost" label="取消" disabled={doDeploy.isPending} onPress={() => setDialog(null)} />
            <Button theme={theme} small variant="primary" icon="Rocket" label={doDeploy.isPending ? "部署中…" : "确认部署"} disabled={doDeploy.isPending || errors.length > 0} onPress={() => doDeploy.mutate()} />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

/** Live status and current work for a node, from the deployed team and the active run (F-ORCH-8). */
function nodeOverlay(team: ReturnType<typeof buildTeam>, run: Run | null, key: string): { status: string | null; work: string | null } {
  const member = team.members.find((m) => m.roleKey === key) ?? null;
  const task = run ? [...run.tasks].reverse().find((t) => t.toRole === key && (t.status === "assigned" || t.status === "awaiting_approval")) : undefined;
  return { status: member ? member.status : null, work: task ? `${task.id} ${task.title}` : null };
}

// ---------------------------------------------------------------------------
// Canvas
// ---------------------------------------------------------------------------

function Canvas({
  theme,
  height,
  draft,
  zoom,
  pan,
  onPan,
  selected,
  linkFrom,
  issues,
  overlay,
  onTap,
  onMove,
  onBackground,
}: {
  theme: PluginTheme;
  height: number;
  draft: Draft;
  zoom: number;
  pan: { x: number; y: number };
  onPan: (p: { x: number; y: number }) => void;
  selected: string | null;
  linkFrom: string | null;
  issues: orch.DraftIssue[];
  overlay: (key: string) => { status: string | null; work: string | null };
  onTap: (key: string) => void;
  onMove: (key: string, at: orch.NodePos) => void;
  onBackground: () => void;
}) {
  const [drag, setDrag] = useState<{ key: string; dx: number; dy: number } | null>(null);
  const [panDelta, setPanDelta] = useState<{ x: number; y: number } | null>(null);
  const latest = useRef({ pan, zoom, onPan, onBackground });
  latest.current = { pan, zoom, onPan, onBackground };

  // Dragging the empty background pans; a short tap clears the selection.
  const background = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_e, g) => Math.abs(g.dx) + Math.abs(g.dy) > 4,
        onPanResponderMove: (_e, g) => setPanDelta({ x: g.dx, y: g.dy }),
        onPanResponderRelease: (_e, g) => {
          setPanDelta(null);
          if (Math.abs(g.dx) + Math.abs(g.dy) <= 4) latest.current.onBackground();
          else latest.current.onPan({ x: latest.current.pan.x + g.dx, y: latest.current.pan.y + g.dy });
        },
        onPanResponderTerminate: () => setPanDelta(null),
      }),
    [],
  );

  const pos = (key: string): orch.NodePos => {
    const base = draft.layout[key] ?? { x: 16, y: 16 };
    return drag && drag.key === key ? { x: base.x + drag.dx, y: base.y + drag.dy } : base;
  };
  const size = orch.canvasSize(draft.layout);
  const offset = { x: pan.x + (panDelta?.x ?? 0), y: pan.y + (panDelta?.y ?? 0) };
  const flagged = new Set(issues.filter((i) => i.role).map((i) => i.role!));
  const errorRoles = new Set(issues.filter((i) => i.role && i.level === "error").map((i) => i.role!));

  return (
    <View
      {...background.panHandlers}
      style={{ height, overflow: "hidden", borderRadius: 10, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}
    >
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: size.width,
          height: size.height,
          transformOrigin: "0 0",
          transform: [{ translateX: offset.x }, { translateY: offset.y }, { scale: zoom }],
        }}
      >
        {Object.keys(draft.roles).map((key) => {
          const parent = orch.parentOf(draft, key);
          if (!parent) return null;
          const g = orch.edgeGeometry(pos(key), pos(parent));
          const hot = key === selected || parent === selected;
          return (
            <View key={`edge:${key}`} pointerEvents="none" style={{ position: "absolute", left: g.x, top: g.y - 1, width: g.length, height: 2, backgroundColor: hot ? theme.colors.accent : theme.colors.border, transformOrigin: "0 50%", transform: [{ rotate: `${g.angleDeg}deg` }] }} />
          );
        })}
        {Object.keys(draft.roles).map((key) => {
          const parent = orch.parentOf(draft, key);
          if (!parent) return null;
          const p = pos(parent);
          return <View key={`end:${key}`} pointerEvents="none" style={{ position: "absolute", left: p.x + orch.NODE_W / 2 - 4, top: p.y + orch.NODE_H - 4, width: 8, height: 8, borderRadius: 4, backgroundColor: key === selected || parent === selected ? theme.colors.accent : theme.colors.foregroundMuted }} />;
        })}
        {Object.keys(draft.roles).map((key) => (
          <NodeView
            key={key}
            theme={theme}
            draft={draft}
            roleKey={key}
            at={pos(key)}
            zoom={zoom}
            selected={key === selected}
            linking={linkFrom !== null}
            linkSource={key === linkFrom}
            flagged={flagged.has(key)}
            error={errorRoles.has(key)}
            overlay={overlay(key)}
            onTap={() => onTap(key)}
            onDrag={(dx, dy) => setDrag({ key, dx, dy })}
            onDrop={(dx, dy) => {
              setDrag(null);
              const base = draft.layout[key] ?? { x: 16, y: 16 };
              onMove(key, { x: Math.max(0, base.x + dx), y: Math.max(0, base.y + dy) });
            }}
          />
        ))}
      </View>
      {Object.keys(draft.roles).length === 0 ? (
        <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: height / 2 - 20, alignItems: "center" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>从左侧 Agent 库添加节点，或从「模板」载入一个团队</Text>
        </View>
      ) : null}
    </View>
  );
}

function NodeView({
  theme,
  draft,
  roleKey,
  at,
  zoom,
  selected,
  linking,
  linkSource,
  flagged,
  error,
  overlay,
  onTap,
  onDrag,
  onDrop,
}: {
  theme: PluginTheme;
  draft: Draft;
  roleKey: string;
  at: orch.NodePos;
  zoom: number;
  selected: boolean;
  linking: boolean;
  linkSource: boolean;
  flagged: boolean;
  error: boolean;
  overlay: { status: string | null; work: string | null };
  onTap: () => void;
  onDrag: (dx: number, dy: number) => void;
  onDrop: (dx: number, dy: number) => void;
}) {
  const role = draft.roles[roleKey]!;
  const latest = useRef({ zoom, onTap, onDrag, onDrop });
  latest.current = { zoom, onTap, onDrag, onDrop };
  const responder = useMemo(
    () =>
      PanResponder.create({
        // Claim the touch so the canvas does not pan; a short press is a tap.
        onStartShouldSetPanResponder: () => true,
        onPanResponderTerminationRequest: () => false,
        onPanResponderMove: (_e: GestureResponderEvent, g: PanResponderGestureState) => {
          if (Math.abs(g.dx) + Math.abs(g.dy) > 4) latest.current.onDrag(g.dx / latest.current.zoom, g.dy / latest.current.zoom);
        },
        onPanResponderRelease: (_e: GestureResponderEvent, g: PanResponderGestureState) => {
          if (Math.abs(g.dx) + Math.abs(g.dy) <= 4) {
            latest.current.onDrop(0, 0);
            latest.current.onTap();
          } else latest.current.onDrop(g.dx / latest.current.zoom, g.dy / latest.current.zoom);
        },
        onPanResponderTerminate: () => latest.current.onDrop(0, 0),
      }),
    [],
  );
  const stages = draft.stages.filter((st) => st.enabled && st.role === roleKey);
  const border = linkSource ? theme.colors.accent : error ? theme.colors.statusDanger : selected ? theme.colors.accent : flagged ? theme.colors.statusWarning : theme.colors.border;
  return (
    <View
      {...responder.panHandlers}
      accessibilityRole="button"
      accessibilityLabel={`${role.name}${linking ? "，点击设为上游" : ""}`}
      style={{
        position: "absolute",
        left: at.x,
        top: at.y,
        width: orch.NODE_W,
        height: orch.NODE_H,
        borderRadius: 10,
        borderWidth: selected || linkSource ? 2 : 1,
        borderColor: border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        padding: 8,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
        <Avatar theme={theme} text={role.name} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }} numberOfLines={1}>{role.name}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }} numberOfLines={1}>{roleKey} · {role.platform}</Text>
        </View>
        {overlay.status ? <Dot theme={theme} tone={STATUS_TONE[overlay.status] ?? "muted"} /> : null}
      </View>
      <Text style={{ color: overlay.work ? theme.colors.statusWarning : theme.colors.foregroundMuted, fontSize: 10.5 }} numberOfLines={1}>
        {overlay.work ?? (stages.length ? stages.map((st) => st.name).join(" · ") : orch.childrenOf(draft, roleKey).length ? `统筹 ${orch.childrenOf(draft, roleKey).length} 个下游` : "没有负责的阶段")}
      </Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

function Library({
  theme,
  compact,
  project,
  draft,
  team,
  onAdd,
}: {
  theme: PluginTheme;
  compact: boolean;
  project: ProjectConfig;
  draft: Draft;
  team: ReturnType<typeof buildTeam>;
  onAdd: (input: { name: string; module: string; platform?: string; provider: string; soul?: string; reportsTo?: string | null; key?: string }, bindAgent?: string) => void;
}) {
  const s = useBaseStyles(theme, compact);
  const fallbackModule = project.modules.requirements ? "requirements" : Object.keys(project.modules)[0] ?? "requirements";
  const provider = Object.values(project.roles)[0]?.provider ?? DEFAULT_PROVIDER;
  const templates = Object.entries(ROLE_TEMPLATES).filter(([key]) => !draft.roles[key]);
  const pendingIds = new Set(Object.values(draft.roles).map((r) => r.agentId).filter(Boolean));
  const free = team.members.filter((m) => !m.roleKey && m.agent && !pendingIds.has(m.agent.id));
  const [name, setName] = useState("");
  return (
    <Card theme={theme} style={{ width: compact ? "100%" : 220, gap: 8 }}>
      <Text style={s.sectionTitle}>Agent 库</Text>
      <Text style={[s.muted, { fontSize: 11 }]}>点一下加入画布；有项目负责人时自动汇报给它。</Text>
      <View style={{ gap: 4 }}>
        <Text style={[s.muted, { fontSize: 11 }]}>空白节点</Text>
        <TextInput value={name} onChangeText={setName} placeholder="节点名称，如 HarmonyOS 开发" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
        <Button theme={theme} small icon="Plus" label="添加" disabled={!name.trim()} onPress={() => { onAdd({ name: name.trim(), module: fallbackModule, provider }); setName(""); }} />
      </View>
      {templates.length ? (
        <View style={{ gap: 4 }}>
          <Text style={[s.muted, { fontSize: 11 }]}>角色模板</Text>
          {templates.map(([key, tpl]) => (
            <LibraryItem key={key} theme={theme} title={tpl.name} subtitle={key} onPress={() => onAdd({ key, name: tpl.name, module: project.modules[tpl.module] ? tpl.module : fallbackModule, platform: tpl.platform, provider, soul: tpl.soul, reportsTo: key === "lead" ? null : undefined })} />
          ))}
        </View>
      ) : null}
      <View style={{ gap: 4 }}>
        <Text style={[s.muted, { fontSize: 11 }]}>未担任角色的成员 · {free.length}</Text>
        {free.length === 0 ? <Text style={[s.muted, { fontSize: 11 }]}>没有。成员在团队视图新建。</Text> : null}
        {free.map((m) => (
          <LibraryItem
            key={m.key}
            theme={theme}
            title={m.name}
            subtitle={`${MEMBER_STATUS_LABEL[m.status]} · ${m.model ?? m.provider}`}
            onPress={() => onAdd({ name: m.name, module: moduleFor(project, m.agent?.cwd ?? null) ?? fallbackModule, provider: m.model ? `${m.provider}/${m.model}` : m.provider }, m.agent!.id)}
          />
        ))}
      </View>
    </Card>
  );
}

function moduleFor(project: ProjectConfig, cwd: string | null): string | null {
  if (!cwd) return null;
  const root = project.rootPath.replace(/\/+$/, "");
  for (const [key, m] of Object.entries(project.modules)) {
    const dir = `${root}/${m.dir.replace(/^\/+|\/+$/g, "")}`;
    if (cwd === dir || cwd.startsWith(`${dir}/`)) return key;
  }
  return null;
}

function LibraryItem({ theme, title, subtitle, onPress }: { theme: PluginTheme; title: string; subtitle: string; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`添加 ${title}`} onPress={onPress} style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, padding: 6, borderRadius: 8, backgroundColor: pressed ? theme.colors.surface2 : "transparent" })}>
      <Avatar theme={theme} text={title} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12.5 }} numberOfLines={1}>{title}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 10.5 }} numberOfLines={1}>{subtitle}</Text>
      </View>
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

function NodePanel({
  theme,
  compact,
  project,
  draft,
  roleKey,
  member,
  pendingAgent,
  issues,
  onChange,
  onLink,
  onRemove,
  onError,
}: {
  theme: PluginTheme;
  compact: boolean;
  project: ProjectConfig;
  draft: Draft;
  roleKey: string;
  member: ReturnType<typeof buildTeam>["members"][number] | null;
  pendingAgent: string | null;
  issues: orch.DraftIssue[];
  onChange: (d: Draft) => void;
  onLink: () => void;
  onRemove: () => void;
  onError: (m: string) => void;
}) {
  const s = useBaseStyles(theme, compact);
  const role = draft.roles[roleKey]!;
  const parent = orch.parentOf(draft, roleKey);
  const others = Object.keys(draft.roles).filter((k) => k !== roleKey);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const patch = (p: Parameters<typeof orch.updateRole>[2]) => onChange(orch.updateRole(draft, roleKey, p));
  const num = (t: string) => (t.trim() === "" ? undefined : Number.isFinite(Number(t)) && Number(t) >= 0 ? Number(t) : undefined);
  return (
    <Card theme={theme} style={{ gap: 10 }}>
      <View style={s.row}>
        <Avatar theme={theme} text={role.name} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>{role.name}</Text>
          <Text style={s.mono}>{roleKey}</Text>
        </View>
      </View>
      {issues.map((i, n) => (
        <Text key={n} style={{ color: i.level === "error" ? theme.colors.statusDanger : theme.colors.statusWarning, fontSize: 12 }}>{i.message}</Text>
      ))}

      <Field theme={theme} compact={compact} label="名称">
        <TextInput value={role.name} onChangeText={(t) => patch({ name: t })} style={s.input} />
      </Field>

      <Field theme={theme} compact={compact} label="汇报给">
        <View style={s.wrap}>
          <Button theme={theme} small variant={parent === null ? "primary" : "default"} label="用户" onPress={() => { const r = orch.setReportsTo(draft, roleKey, null); if ("error" in r) onError(r.error); else onChange(r.draft); }} />
          {others.map((k) => (
            <Button key={k} theme={theme} small variant={parent === k ? "primary" : "default"} label={draft.roles[k]!.name} onPress={() => { const r = orch.setReportsTo(draft, roleKey, k); if ("error" in r) onError(r.error); else onChange(r.draft); }} />
          ))}
        </View>
        <Button theme={theme} small variant="ghost" icon="Link" label="在画布上点选上游" onPress={onLink} />
      </Field>

      <Field theme={theme} compact={compact} label={`负责的阶段（剧本）· ${draft.stages.filter((st) => st.enabled && st.role === roleKey).length}`}>
        <View style={{ gap: 4 }}>
          {draft.stages.map((st) => {
            const mine = st.role === roleKey && st.enabled;
            const owner = st.enabled && draft.roles[st.role] ? draft.roles[st.role]!.name : null;
            return (
              <View key={st.id} style={[s.row, { gap: 6 }]}>
                <Button theme={theme} small variant={mine ? "primary" : "ghost"} label={st.name} onPress={() => onChange(mine ? orch.updateStage(draft, st.id, { enabled: false }) : orch.assignStage(draft, st.id, roleKey))} />
                <Text style={[s.muted, { flex: 1, fontSize: 11 }]} numberOfLines={1}>{mine ? (st.kind === "test" ? "测试阶段" : "") : owner ? `现由 ${owner}` : "未启用"}</Text>
                {mine ? <Button theme={theme} small variant={st.approval === "human" ? "primary" : "ghost"} label={st.approval === "human" ? "人工确认" : "自动"} onPress={() => onChange(orch.updateStage(draft, st.id, { approval: st.approval === "human" ? "auto" : "human" }))} /> : null}
              </View>
            );
          })}
        </View>
        <Text style={[s.muted, { fontSize: 11 }]}>点阶段名把它交给这个节点；再点一次停用。门禁按钮切换汇报后是否需要你确认。</Text>
      </Field>

      <Field theme={theme} compact={compact} label="工作目录模块">
        <View style={s.wrap}>
          {Object.entries(project.modules).map(([k, m]) => (
            <Button key={k} theme={theme} small variant={role.module === k ? "primary" : "default"} label={`${k} (${m.dir})`} onPress={() => patch({ module: k })} />
          ))}
        </View>
      </Field>

      <Field theme={theme} compact={compact} label="平台标识（bug 按它分派）">
        <TextInput value={role.platform} onChangeText={(t) => patch({ platform: t.trim() || roleKey })} style={s.input} autoCapitalize="none" />
      </Field>

      <Field theme={theme} compact={compact} label="模型（引擎/模型）">
        <TextInput value={role.provider} onChangeText={(t) => patch({ provider: t.trim() })} style={[s.input, s.mono]} autoCapitalize="none" />
        <Text style={[s.muted, { fontSize: 11 }]}>新建或重建成员时使用；已有成员在团队视图的检查器里换模型更方便。</Text>
      </Field>

      <Field theme={theme} compact={compact} label="token 预算 / 成本预算（USD，留空不限）">
        <View style={s.row}>
          <TextInput value={role.budget?.tokens === undefined ? "" : String(role.budget.tokens)} onChangeText={(t) => patch({ budget: { ...role.budget, tokens: num(t) } })} placeholder="token" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { flex: 1 }]} keyboardType="numeric" />
          <TextInput value={role.budget?.costUsd === undefined ? "" : String(role.budget.costUsd)} onChangeText={(t) => patch({ budget: { ...role.budget, costUsd: num(t) } })} placeholder="USD" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { flex: 1 }]} keyboardType="numeric" />
        </View>
      </Field>

      <Field theme={theme} compact={compact} label="SOUL（人格与工作原则）">
        <TextInput value={role.soul} onChangeText={(t) => patch({ soul: t })} multiline style={[s.input, { minHeight: 120, textAlignVertical: "top" }]} />
      </Field>

      <Field theme={theme} compact={compact} label="成员">
        {member?.agent ? (
          <View style={[s.row, { gap: 6 }]}>
            <StatusText theme={theme} status={member.status} />
            <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>{member.name}</Text>
          </View>
        ) : pendingAgent ? (
          <Text style={s.body}>部署后绑定「{pendingAgent}」</Text>
        ) : (
          <Text style={s.muted}>{project.roles[roleKey] ? "这个角色还没有成员，在团队视图新建。" : "新节点：部署后在团队视图为它新建成员。"}</Text>
        )}
      </Field>

      {confirmRemove ? (
        <View style={{ gap: 6, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusDanger }}>
          <Text style={s.body}>删除「{role.name}」？它的下游改为汇报给{parent ? `「${draft.roles[parent]!.name}」` : "用户"}，它负责的阶段会停用。部署后才生效{member?.agent ? "；它的成员会变成未担任角色" : ""}。</Text>
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="ghost" label="取消" onPress={() => setConfirmRemove(false)} />
            <Button theme={theme} small variant="danger" icon="Trash2" label="删除节点" onPress={onRemove} />
          </View>
        </View>
      ) : (
        <Button theme={theme} small variant="danger" icon="Trash2" label="删除节点" onPress={() => setConfirmRemove(true)} />
      )}
    </Card>
  );
}

/** Shown when no node is selected: loop limit, bug gate and the stage list (F-ORCH-9). */
function TeamPanel({ theme, compact, draft, onChange }: { theme: PluginTheme; compact: boolean; draft: Draft; onChange: (d: Draft) => void }) {
  const s = useBaseStyles(theme, compact);
  const [stageName, setStageName] = useState("");
  const roots = orch.rootsOf(draft);
  return (
    <Card theme={theme} style={{ gap: 10 }}>
      <Text style={s.sectionTitle}>团队设置</Text>
      <Text style={s.muted}>点画布上的节点编辑它；这里是整个团队的设置。</Text>
      <Field theme={theme} compact={compact} label="修复 / 回归循环上限">
        <View style={s.wrap}>
          {[1, 2, 3, 5, 8, 10].map((n) => (
            <Button key={n} theme={theme} small variant={draft.maxLoops === n ? "primary" : "default"} label={String(n)} onPress={() => onChange({ ...draft, maxLoops: n })} />
          ))}
        </View>
      </Field>
      <Field theme={theme} compact={compact} label="bug 门禁：这些级别清零才算完成">
        <View style={s.wrap}>
          {SeveritySchema.options.map((sev: Severity) => {
            const on = draft.severities.includes(sev);
            return <Button key={sev} theme={theme} small variant={on ? "primary" : "default"} label={sev} onPress={() => onChange({ ...draft, severities: on ? draft.severities.filter((x) => x !== sev) : [...draft.severities, sev].sort() })} />;
          })}
        </View>
      </Field>
      <Field theme={theme} compact={compact} label={`阶段 · ${draft.stages.filter((st) => st.enabled).length} 个启用`}>
        {draft.stages.map((st) => (
          <View key={st.id} style={[s.row, { gap: 6 }]}>
            <Dot theme={theme} tone={st.enabled ? (draft.roles[st.role] ? "success" : "danger") : "muted"} />
            <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>{st.name}</Text>
            <Text style={[s.muted, { fontSize: 11 }]} numberOfLines={1}>{st.enabled ? draft.roles[st.role]?.name ?? "无负责节点" : "停用"}</Text>
            {/* Built-in stages drive the bug loop; they can be disabled but not deleted. */}
            {DEFAULT_STAGES.some((d) => d.id === st.id) ? null : <Button theme={theme} small variant="ghost" icon="X" label="删除阶段" iconOnly onPress={() => onChange(orch.removeStage(draft, st.id))} />}
          </View>
        ))}
        <View style={s.row}>
          <TextInput value={stageName} onChangeText={setStageName} placeholder="新阶段名称" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { flex: 1 }]} />
          <Button theme={theme} small icon="Plus" label="添加" disabled={!stageName.trim() || !Object.keys(draft.roles).length} onPress={() => { onChange(orch.addStage(draft, { name: stageName.trim(), role: roots[0] ?? Object.keys(draft.roles)[0]! }).draft); setStageName(""); }} />
        </View>
        <Text style={[s.muted, { fontSize: 11 }]}>新阶段先交给根节点，再在节点属性里改负责人。</Text>
      </Field>
    </Card>
  );
}

function Field({ theme, compact, label, children }: { theme: PluginTheme; compact: boolean; label: string; children: ReactNode }) {
  const s = useBaseStyles(theme, compact);
  return (
    <View style={{ gap: 5 }}>
      <Text style={s.sectionTitle}>{label}</Text>
      {children}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Dialogs
// ---------------------------------------------------------------------------

function TemplatesDialog({ theme, compact, project, open, onClose, onLoad }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; open: boolean; onClose: () => void; onLoad: (t: Template) => void }) {
  const s = useBaseStyles(theme, compact);
  const list = useRpc(rpc.orchTemplates);
  const remove = useRpc(rpc.orchDeleteTemplate);
  const templates = useQuery({ queryKey: ["tw", "templates", project.id], queryFn: () => list({ projectId: project.id }), enabled: open });
  const del = useMutation({ mutationFn: (id: string) => remove({ projectId: project.id, id }), onSuccess: () => void templates.refetch() });
  const all = [...(templates.data?.builtin ?? []), ...(templates.data?.saved ?? [])];
  return (
    <Modal title="团队模板" open={open} onOpenChange={(o) => !o && onClose()}>
      <Modal.Content>
        <Text style={s.muted}>载入会替换画布上的草稿（部署前不影响项目）。同名角色保留现有成员。</Text>
        {templates.isLoading ? <Text style={s.muted}>读取中…</Text> : null}
        {errorText(templates.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(templates.error)}</Text> : null}
        {all.map((t) => (
          <Card key={`${t.builtin ? "b" : "s"}:${t.id}`} theme={theme} style={{ gap: 6 }}>
            <View style={s.row}>
              <Text style={[s.body, { fontWeight: "600", flex: 1 }]}>{t.name}</Text>
              <Badge theme={theme} label={t.builtin ? "内置" : "已保存"} tone={t.builtin ? "accent" : "muted"} />
            </View>
            {t.description ? <Text style={s.muted}>{t.description}</Text> : null}
            <Text style={[s.muted, { fontSize: 11 }]}>{Object.keys(t.roles).length} 个节点 · {t.stages.filter((st) => st.enabled).length} 个阶段 · 循环上限 {t.maxLoops}</Text>
            <View style={[s.row, { justifyContent: "flex-end" }]}>
              {!t.builtin ? <Button theme={theme} small variant="ghost" icon="Trash2" label="删除" disabled={del.isPending} onPress={() => del.mutate(t.id)} /> : null}
              <Button theme={theme} small variant="primary" label="载入" onPress={() => onLoad(t)} />
            </View>
          </Card>
        ))}
        {templates.data && !all.length ? <Empty theme={theme} text="没有模板" /> : null}
      </Modal.Content>
    </Modal>
  );
}

function SaveTemplateDialog({ theme, compact, project, draft, open, onClose }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; draft: Draft; open: boolean; onClose: () => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const save = useRpc(rpc.orchSaveTemplate);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const m = useMutation({
    mutationFn: () => save({ projectId: project.id, name: name.trim(), description: description.trim(), draft }),
    onSuccess: ({ template }) => {
      toast.show(`已保存模板「${template.name}」（.team-workflow/templates/${template.id}.json）`);
      setName("");
      setDescription("");
      onClose();
    },
  });
  return (
    <Modal title="另存为模板" open={open} onOpenChange={(o) => !o && !m.isPending && onClose()}>
      <Modal.Content>
        <TextInput value={name} onChangeText={setName} placeholder="模板名称" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
        <TextInput value={description} onChangeText={setDescription} placeholder="说明（可选）" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
        <Text style={s.muted}>保存节点、汇报关系、阶段、门禁和布局；不保存成员绑定。模板随项目存放，可以提交到 git 共享。</Text>
        {errorText(m.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(m.error)}</Text> : null}
        <View style={[s.row, { justifyContent: "flex-end" }]}>
          <Button theme={theme} small variant="ghost" label="取消" disabled={m.isPending} onPress={onClose} />
          <Button theme={theme} small variant="primary" label={m.isPending ? "保存中…" : "保存"} disabled={!name.trim() || m.isPending} onPress={() => m.mutate()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

function DeploySummary({ theme, compact, project, draft, pendingBind }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; draft: Draft; pendingBind: Record<string, string> }) {
  const s = useBaseStyles(theme, compact);
  const d = orch.diffDraft(project, draft);
  const name = (k: string) => draft.roles[k]?.name ?? project.roles[k]?.name ?? k;
  const lines = [
    d.added.length ? `新增节点：${d.added.map(name).join("、")}` : "",
    d.removed.length ? `删除节点：${d.removed.map(name).join("、")}` : "",
    d.rewired.length ? `改了汇报关系：${d.rewired.map(name).join("、")}` : "",
    d.stagesChanged ? `阶段有 ${d.stagesChanged} 处变化` : "",
    d.unbound.length ? `这些节点的成员会变成未担任角色：${d.unbound.map(name).join("、")}` : "",
    Object.keys(pendingBind).length ? `部署后绑定成员：${Object.keys(pendingBind).map(name).join("、")}` : "",
  ].filter(Boolean);
  return (
    <View style={{ gap: 4 }}>
      {(lines.length ? lines : ["只有布局或文字有变化"]).map((l) => (
        <Text key={l} style={s.body}>· {l}</Text>
      ))}
      <KeyValue theme={theme} label="模式" value={orch.draftStats(draft).mode === "lead" ? "项目负责人派发" : "托管模式"} />
      <Text style={s.muted}>写入 .team-workflow/project.json；下一次运行使用新的编排。新节点在团队视图里为它新建成员后才能派任务。</Text>
    </View>
  );
}
