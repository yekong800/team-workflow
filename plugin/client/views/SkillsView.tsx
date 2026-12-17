import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProjectConfig } from "../../shared/model";
import * as rpc from "../../shared/rpc";
import { mergeSessionSkills, SKILL_SOURCE_LABEL, SKILL_SOURCES, skillStats, type Skill, type SkillSource } from "../../shared/skills";
import { Badge, Button, Card, Dot, Empty, KeyValue, useBaseStyles } from "../components";
import { errorText, useProjectMutations } from "../hooks";

/**
 * M3.5 · skills library (PRD 4.2a, F-UI-13): stats, source filter, search, list, and a detail panel with
 * SKILL.md, role assignment, copying into a role's directory, and a trial run in a member's session.
 */

interface SessionReport {
  sessions: { role: string; commands: { name: string; description?: string; kind?: string }[]; error?: string }[];
}

export function SkillsView({ theme, compact, project }: { theme: PluginTheme; compact: boolean; project: ProjectConfig }) {
  const s = useBaseStyles(theme, compact);
  const listRpc = useRpc(rpc.skillsList);
  const sessionsRpc = useRpc(rpc.skillsSessions);
  const list = useQuery({ queryKey: ["tw", "skills", project.id], queryFn: () => listRpc({ projectId: project.id }) });
  const sessions = useMutation({ mutationFn: (): Promise<SessionReport> => sessionsRpc({ projectId: project.id }) });
  const [source, setSource] = useState<SkillSource | null>(null);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const all = useMemo(() => mergeSessionSkills(list.data?.skills ?? [], sessions.data?.sessions ?? []), [list.data, sessions.data]);
  const stats = skillStats(all);
  const q = search.trim().toLowerCase();
  const shown = all.filter((sk) => (!source || sk.source === source) && (!q || sk.name.toLowerCase().includes(q) || sk.description.toLowerCase().includes(q)));
  const current = all.find((sk) => sk.id === selected) ?? null;
  const counts = Object.fromEntries(SKILL_SOURCES.map((src) => [src, all.filter((sk) => sk.source === src).length])) as Record<SkillSource, number>;

  return (
    <View style={[s.pad, { flexDirection: compact ? "column" : "row", alignItems: "flex-start", gap: 12 }]}>
      {compact && current ? null : (
        <View style={{ flex: 1, gap: 12, alignSelf: "stretch", minWidth: 0 }}>
          {/* Stats */}
          <View style={s.wrap}>
            <Stat theme={theme} label="技能" value={stats.total} />
            <Stat theme={theme} label="已启用" value={stats.enabled} />
            <Stat theme={theme} label="没有角色使用" value={stats.unused} />
            <Stat theme={theme} label="依赖缺失" value={stats.missingDeps} danger={stats.missingDeps > 0} />
          </View>

          <View style={[s.row, { flexWrap: "wrap" }]}>
            <View style={{ flex: 1, minWidth: 160 }}>
              <TextInput value={search} onChangeText={setSearch} placeholder="搜索名称或描述" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
            </View>
            <Button theme={theme} small icon="Radar" label={sessions.isPending ? "读取中…" : sessions.data ? "重新读取会话" : "读取成员会话"} disabled={sessions.isPending} onPress={() => sessions.mutate()} />
            <Button theme={theme} small variant="primary" icon="Plus" label="新建技能" iconOnly={compact} onPress={() => setCreating(true)} />
          </View>
          <Text style={[s.muted, { fontSize: 11 }]}>
            「读取成员会话」会问本项目每个团队成员的会话实际加载了哪些技能（已关闭的会话会被唤醒一次，不发消息、不耗 token）。本机级目录只读：这台机器的账号由多人共用。
          </Text>
          {sessions.data?.sessions.some((x) => x.error) ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              {sessions.data.sessions.filter((x) => x.error).map((x) => `${project.roles[x.role]?.name ?? x.role}：${x.error}`).join("；")}
            </Text>
          ) : null}
          {errorText(sessions.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(sessions.error)}</Text> : null}

          <View style={s.wrap}>
            <Button theme={theme} small variant={source === null ? "primary" : "ghost"} label={`全部 ${all.length}`} onPress={() => setSource(null)} />
            {SKILL_SOURCES.filter((src) => counts[src] > 0).map((src) => (
              <Button key={src} theme={theme} small variant={source === src ? "primary" : "ghost"} label={`${SKILL_SOURCE_LABEL[src]} ${counts[src]}`} onPress={() => setSource(src)} />
            ))}
          </View>

          {list.isLoading ? <Empty theme={theme} text="扫描技能目录…" /> : null}
          {errorText(list.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(list.error)}</Text> : null}
          {list.data && shown.length === 0 ? <Empty theme={theme} text={all.length ? "没有符合条件的技能" : "还没有技能。新建一个，或把本机技能复制到项目里。"} /> : null}

          <View style={{ borderWidth: shown.length ? 1 : 0, borderColor: theme.colors.border, borderRadius: 10, overflow: "hidden" }}>
            {shown.map((sk) => (
              <Pressable key={sk.id} accessibilityRole="button" accessibilityLabel={sk.name} onPress={() => setSelected(sk.id)} style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 48, paddingHorizontal: 10, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: theme.colors.border, backgroundColor: sk.id === selected ? theme.colors.surface2 : theme.colors.surface1 }}>
                <Dot theme={theme} tone={!sk.enabled ? "muted" : sk.missing.length ? "danger" : "success"} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[s.body, { fontWeight: "600" }]} numberOfLines={1}>{sk.name}</Text>
                  <Text style={s.muted} numberOfLines={1}>{sk.description || "（没有描述）"}</Text>
                </View>
                {!compact ? <Badge theme={theme} label={SKILL_SOURCE_LABEL[sk.source]} tone={sk.editable ? "accent" : "muted"} /> : null}
                {sk.assignedTo.length ? <Badge theme={theme} label={`${sk.assignedTo.length} 个角色`} /> : null}
                {!sk.enabled ? <Badge theme={theme} label="已停用" /> : null}
              </Pressable>
            ))}
          </View>

          {list.data ? (
            <View style={{ gap: 2 }}>
              <Text style={s.sectionTitle}>扫描的目录</Text>
              {list.data.dirs.map((d) => (
                <Text key={d.dir} style={[s.mono, { fontSize: 11, color: d.exists ? theme.colors.foregroundMuted : theme.colors.border }]} numberOfLines={1}>
                  {d.exists ? "●" : "○"} {d.label}{d.editable ? "" : "（只读）"}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      )}

      {current ? (
        <View style={{ width: compact ? "100%" : 400, alignSelf: "stretch" }}>
          <SkillDetail key={current.id} theme={theme} compact={compact} project={project} skill={current} onClose={() => setSelected(null)} onDeleted={() => setSelected(null)} />
        </View>
      ) : null}

      <CreateSkillDialog theme={theme} compact={compact} project={project} open={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setSelected(id); }} />
    </View>
  );
}

function Stat({ theme, label, value, danger }: { theme: PluginTheme; label: string; value: number; danger?: boolean }) {
  return (
    <Card theme={theme} style={{ minWidth: 120, gap: 2 }}>
      <Text style={{ color: danger ? theme.colors.statusDanger : theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>{value}</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11.5 }}>{label}</Text>
    </Card>
  );
}

function SkillDetail({ theme, compact, project, skill, onClose, onDeleted }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; skill: Skill; onClose: () => void; onDeleted: () => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const client = useQueryClient();
  const paseo = usePaseo();
  const refresh = () => void client.invalidateQueries({ queryKey: ["tw", "skills", project.id] });
  const read = useRpc(rpc.skillsRead);
  const write = useRpc(rpc.skillsWrite);
  const del = useRpc(rpc.skillsDelete);
  const toggle = useRpc(rpc.skillsSetEnabled);
  const install = useRpc(rpc.skillsInstall);
  const { updateRole } = useProjectMutations();
  const file = useQuery({ queryKey: ["tw", "skill-file", project.id, skill.id], queryFn: () => read({ projectId: project.id, id: skill.id }), enabled: Boolean(skill.dir) });
  const [text, setText] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [tryRole, setTryRole] = useState<string | null>(null);
  const save = useMutation({ mutationFn: () => write({ projectId: project.id, id: skill.id, content: text ?? "" }), onSuccess: () => { toast.show("已保存 SKILL.md"); setText(null); refresh(); void file.refetch(); } });
  const remove = useMutation({ mutationFn: () => del({ projectId: project.id, id: skill.id }), onSuccess: () => { toast.show(`已删除「${skill.name}」`); refresh(); onDeleted(); } });
  const setEnabled = useMutation({ mutationFn: (enabled: boolean) => toggle({ projectId: project.id, id: skill.id, enabled }), onSuccess: (_r, enabled) => { toast.show(enabled ? "已启用" : "已停用：移到 skills-disabled/，会话不再加载"); refresh(); } });
  const copy = useMutation({ mutationFn: (roleKey: string) => install({ projectId: project.id, id: skill.id, roleKey }), onSuccess: (r) => { toast.show(`已复制到 ${r.path}`); refresh(); } });
  const trial = useMutation({
    mutationFn: async (roleKey: string) => {
      const agentId = project.roles[roleKey]?.agentId;
      if (!agentId) throw new Error("这个角色没有成员");
      await paseo.agents.ref(agentId).send(`/${skill.name}`);
    },
    onSuccess: () => { toast.show("已发送，去成员的会话里看结果"); setTryRole(null); },
  });
  const roles = Object.entries(project.roles);
  const error = errorText(save.error ?? remove.error ?? setEnabled.error ?? copy.error ?? trial.error ?? updateRole.error);

  return (
    <Card theme={theme} style={{ gap: 10 }}>
      {compact ? <Button theme={theme} small variant="ghost" icon="ChevronLeft" label="返回技能库" onPress={onClose} style={{ alignSelf: "flex-start" }} /> : null}
      <View style={s.row}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>{skill.name}</Text>
          <View style={[s.row, { gap: 6 }]}>
            <Badge theme={theme} label={SKILL_SOURCE_LABEL[skill.source]} tone={skill.editable ? "accent" : "muted"} />
            {skill.version ? <Badge theme={theme} label={`v${skill.version}`} /> : null}
            {!skill.enabled ? <Badge theme={theme} label="已停用" /> : null}
          </View>
        </View>
        {compact ? null : <Button theme={theme} small variant="ghost" icon="X" label="关闭" onPress={onClose} />}
      </View>
      {skill.description ? <Text style={s.body}>{skill.description}</Text> : null}
      {skill.dir ? <KeyValue theme={theme} label="目录" value={skill.dir} /> : <Text style={s.muted}>只在会话里报告过（Paseo / provider 自带或插件提供），本机目录里没有。</Text>}
      {skill.argumentHint ? <KeyValue theme={theme} label="参数" value={skill.argumentHint} /> : null}
      <KeyValue theme={theme} label="允许的工具" value={skill.allowedTools.length ? skill.allowedTools.join("、") : "未限制"} />
      {skill.requires.length ? <KeyValue theme={theme} label="依赖" value={skill.requires.join("、")} /> : null}
      {skill.missing.length ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>本机找不到：{skill.missing.join("、")}（不在 PATH 上）</Text> : null}
      {skill.loadedBy.length ? <KeyValue theme={theme} label="已加载的会话" value={skill.loadedBy.map((r) => project.roles[r]?.name ?? r).join("、")} /> : null}

      <View style={{ gap: 6 }}>
        <Text style={s.sectionTitle}>分配给角色（写进新成员的系统提示）</Text>
        <View style={s.wrap}>
          {roles.map(([key, role]) => {
            const on = role.skills.includes(skill.name);
            return (
              <Button key={key} theme={theme} small variant={on ? "primary" : "default"} label={role.name} disabled={updateRole.isPending} onPress={() => updateRole.mutate({ projectId: project.id, roleKey: key, patch: { skills: on ? role.skills.filter((x) => x !== skill.name) : [...role.skills, skill.name] } }, { onSuccess: refresh })} />
            );
          })}
        </View>
        <Text style={[s.muted, { fontSize: 11 }]}>已有成员要重建会话后才会在系统提示里看到；想让会话直接加载，用下面的「复制到角色目录」。</Text>
      </View>

      {skill.dir ? (
        <View style={{ gap: 6 }}>
          <Text style={s.sectionTitle}>复制到角色目录（{"<模块>"}/.claude/skills）</Text>
          <View style={s.wrap}>
            {roles.map(([key, role]) => (
              <Button key={key} theme={theme} small variant="ghost" icon="Copy" label={`${role.name}（${project.modules[role.module]?.dir ?? role.module}）`} disabled={copy.isPending || (skill.source === "module" && skill.module === role.module)} onPress={() => copy.mutate(key)} />
            ))}
          </View>
        </View>
      ) : null}

      <View style={{ gap: 6 }}>
        <Text style={s.sectionTitle}>在成员会话里试跑</Text>
        <View style={s.wrap}>
          {roles.filter(([, r]) => r.agentId).map(([key, role]) => (
            <Button key={key} theme={theme} small variant={tryRole === key ? "primary" : "ghost"} label={role.name} onPress={() => setTryRole(key)} />
          ))}
          {!roles.some(([, r]) => r.agentId) ? <Text style={s.muted}>还没有成员。</Text> : null}
        </View>
        {tryRole ? (
          <View style={{ gap: 6, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusWarning }}>
            <Text style={s.body}>向「{project.roles[tryRole]?.name}」的会话发送 /{skill.name}？会开始一个真实回合，消耗 token。</Text>
            <View style={[s.row, { justifyContent: "flex-end" }]}>
              <Button theme={theme} small variant="ghost" label="取消" onPress={() => setTryRole(null)} />
              <Button theme={theme} small variant="primary" icon="Play" label={trial.isPending ? "发送中…" : "发送"} disabled={trial.isPending} onPress={() => trial.mutate(tryRole)} />
            </View>
          </View>
        ) : null}
      </View>

      {skill.dir ? (
        <View style={{ gap: 6 }}>
          <Text style={s.sectionTitle}>SKILL.md{skill.editable ? "" : "（只读）"}</Text>
          {file.isLoading ? <Text style={s.muted}>读取中…</Text> : null}
          {file.data ? (
            skill.editable ? (
              <TextInput value={text ?? file.data.content} onChangeText={setText} multiline style={[s.input, s.mono, { minHeight: 220, textAlignVertical: "top", fontSize: 12 }]} />
            ) : (
              <Text style={[s.mono, { fontSize: 11.5 }]} numberOfLines={40}>{file.data.content}</Text>
            )
          ) : null}
          {skill.editable ? (
            <View style={[s.wrap, { justifyContent: "flex-end" }]}>
              <Button theme={theme} small variant="ghost" label={skill.enabled ? "停用" : "启用"} disabled={setEnabled.isPending} onPress={() => setEnabled.mutate(!skill.enabled)} />
              {confirmDelete ? (
                <>
                  <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>删除整个技能目录？</Text>
                  <Button theme={theme} small variant="ghost" label="取消" onPress={() => setConfirmDelete(false)} />
                  <Button theme={theme} small variant="danger" icon="Trash2" label={remove.isPending ? "删除中…" : "确认删除"} disabled={remove.isPending} onPress={() => remove.mutate()} />
                </>
              ) : (
                <Button theme={theme} small variant="danger" icon="Trash2" label="删除" onPress={() => setConfirmDelete(true)} />
              )}
              <Button theme={theme} small variant="primary" icon="Save" label={save.isPending ? "保存中…" : "保存"} disabled={text === null || save.isPending} onPress={() => save.mutate()} />
            </View>
          ) : null}
        </View>
      ) : null}
      {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text> : null}
    </Card>
  );
}

function CreateSkillDialog({ theme, compact, project, open, onClose, onCreated }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const s = useBaseStyles(theme, compact);
  const client = useQueryClient();
  const create = useRpc(rpc.skillsCreate);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [target, setTarget] = useState("project");
  const m = useMutation({
    mutationFn: () => create({ projectId: project.id, target, name: name.trim(), description: description.trim() }),
    onSuccess: ({ id }) => {
      void client.invalidateQueries({ queryKey: ["tw", "skills", project.id] });
      setName("");
      setDescription("");
      onCreated(id);
    },
  });
  return (
    <Modal title="新建技能" open={open} onOpenChange={(o) => !o && !m.isPending && onClose()}>
      <Modal.Content>
        <TextInput value={name} onChangeText={setName} placeholder="名称（英文，用作目录名，如 xcode-build）" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} autoCapitalize="none" />
        <TextInput value={description} onChangeText={setDescription} placeholder="描述：做什么、什么时候用" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
        <Text style={s.sectionTitle}>放在哪里</Text>
        <View style={s.wrap}>
          <Button theme={theme} small variant={target === "project" ? "primary" : "default"} label="项目 .claude/skills" onPress={() => setTarget("project")} />
          {Object.entries(project.modules).map(([k, mod]) => (
            <Button key={k} theme={theme} small variant={target === k ? "primary" : "default"} label={`${mod.dir}/.claude/skills`} onPress={() => setTarget(k)} />
          ))}
        </View>
        <Text style={s.muted}>放在模块目录里，只有工作目录在该模块的成员会加载。</Text>
        {errorText(m.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(m.error)}</Text> : null}
        <View style={[s.row, { justifyContent: "flex-end" }]}>
          <Button theme={theme} small variant="ghost" label="取消" disabled={m.isPending} onPress={onClose} />
          <Button theme={theme} small variant="primary" label={m.isPending ? "创建中…" : "创建"} disabled={!name.trim() || m.isPending} onPress={() => m.mutate()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}
