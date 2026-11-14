import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { LABEL_PROJECT, LABEL_ROLE, type ProjectConfig, type Run } from "../../shared/model";
import { useLocalAgents, useProviderModels, useCreateAgent, useArchiveAgent, type LocalAgent } from "../agents";
import { Badge, Button, Card, Dot, Empty, KeyValue, Section, formatTime, useBaseStyles, type Tone } from "../components";
import { errorText, useInvalidateProject, useProjectMutations } from "../hooks";
import { useRpc } from "@getpaseo/plugin/client";
import * as rpc from "../../shared/rpc";

type Filter = "all" | "busy" | "idle" | "offline";

function agentTone(status: string): { tone: Tone; label: string; filter: Filter } {
  if (status === "running" || status === "initializing") return { tone: "warning", label: "工作中", filter: "busy" };
  if (status === "idle") return { tone: "success", label: "空闲", filter: "idle" };
  if (status === "error") return { tone: "danger", label: "出错", filter: "offline" };
  return { tone: "muted", label: "离线", filter: "offline" };
}

export function TeamView({ theme, compact, project, runs }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; runs: Run[] }) {
  const s = useBaseStyles(theme, compact);
  const { agents, loading, error, refresh } = useLocalAgents();
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null | false>(false); // false = closed, null = blank, string = role key

  const roleOfAgent = useMemo(() => {
    const map = new Map<string, string>();
    for (const [key, role] of Object.entries(project.roles)) if (role.agentId) map.set(role.agentId, key);
    return map;
  }, [project.roles]);

  const active = runs.find((r) => r.status === "running" || r.status === "paused") ?? null;
  const taskOfRole = (key: string): string | null => {
    if (!active) return null;
    for (const def of [...project.pipeline.stages, ...active.dynamicStages]) {
      if (def.role === key && active.stages[def.id]?.status === "running") return def.name;
    }
    return null;
  };

  const counts = { all: agents.length, busy: 0, idle: 0, offline: 0 };
  for (const a of agents) counts[agentTone(a.status).filter] += 1;

  const q = search.trim().toLowerCase();
  const list = agents.filter((a) => {
    const byFilter = filter === "all" || agentTone(a.status).filter === filter;
    const role = roleOfAgent.get(a.id);
    const byQ = !q || a.title.toLowerCase().includes(q) || a.cwd.toLowerCase().includes(q) || (role ? (project.roles[role]?.name ?? role).toLowerCase().includes(q) : false);
    return byFilter && byQ;
  });

  const unbound = Object.entries(project.roles).filter(([, r]) => !r.agentId || !agents.some((a) => a.id === r.agentId));
  const selectedAgent = agents.find((a) => a.id === selected) ?? null;

  return (
    <View style={[s.pad, { flexDirection: compact ? "column" : "row", alignItems: "flex-start" }]}>
      <View style={{ flex: 1, gap: 12, alignSelf: "stretch", minWidth: 0 }}>
        {unbound.length ? (
          <Card theme={theme} style={{ borderColor: theme.colors.statusWarning }}>
            <Text style={s.body}>还有 {unbound.length} 个角色没有绑定 Agent，流水线无法派发给它们。</Text>
            <View style={s.wrap}>
              {unbound.map(([key, role]) => (
                <Button key={key} theme={theme} small icon="Plus" label={`为「${role.name}」新建 Agent`} onPress={() => { setCreating(key); setSelected(null); }} />
              ))}
            </View>
          </Card>
        ) : null}

        <View style={[s.row, { flexWrap: "wrap" }]}>
          {(["all", "busy", "idle", "offline"] as Filter[]).map((f) => (
            <Button key={f} theme={theme} small variant={filter === f ? "primary" : "default"} label={`${{ all: "全部", busy: "工作中", idle: "空闲", offline: "离线" }[f]} ${counts[f]}`} onPress={() => setFilter(f)} />
          ))}
          <View style={{ flex: 1, minWidth: 140 }}>
            <TextInput value={search} onChangeText={setSearch} placeholder="搜索 Agent / 目录 / 角色" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
          </View>
          <Button theme={theme} small variant="ghost" icon="RefreshCw" label="刷新" onPress={refresh} />
          <Button theme={theme} small variant="primary" icon="Plus" label="新建 Agent" onPress={() => { setCreating(null); setSelected(null); }} />
        </View>

        {creating !== false ? (
          <CreateAgentForm theme={theme} compact={compact} project={project} roleKey={creating} onClose={() => setCreating(false)} onCreated={(id) => { setCreating(false); setSelected(id); }} />
        ) : null}

        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>读取 Agent 列表失败：{error}</Text> : null}
        {loading ? <Empty theme={theme} text="读取本机 Agent…" /> : null}
        {!loading && list.length === 0 ? <Empty theme={theme} text={agents.length ? "没有匹配的 Agent" : "本机还没有 Agent。点「新建 Agent」创建第一个。"} /> : null}

        <View style={[s.wrap, { alignItems: "stretch" }]}>
          {list.map((a) => {
            const roleKey = roleOfAgent.get(a.id) ?? null;
            const role = roleKey ? project.roles[roleKey] : null;
            const st = agentTone(a.status);
            const task = roleKey ? taskOfRole(roleKey) : null;
            return (
              <Pressable key={a.id} accessibilityRole="button" onPress={() => { setSelected(a.id); setCreating(false); }} style={{ width: compact ? "100%" : 260 }}>
                <Card theme={theme} selected={selected === a.id}>
                  <View style={s.row}>
                    <Avatar theme={theme} name={role?.name ?? a.title} accent={Boolean(role)} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }} numberOfLines={1}>{a.title}</Text>
                      <Text style={s.muted} numberOfLines={1}>{role ? `${role.name} · ${roleKey}` : "未绑定角色"}</Text>
                    </View>
                    <Dot theme={theme} tone={st.tone} />
                  </View>
                  <View style={s.wrap}>
                    <Badge theme={theme} label={a.model ? `${a.provider}/${a.model}` : a.provider} mono />
                    {a.lastUsage?.totalTokens ? <Badge theme={theme} label={`${(a.lastUsage.totalTokens / 1000).toFixed(1)}k tok`} mono /> : null}
                  </View>
                  <Text style={s.mono} numberOfLines={1}>{a.cwd}</Text>
                  <Text style={s.muted} numberOfLines={1}>{task ? `${st.label} · ${task}` : `${st.label} · ${formatTime(a.updatedAt)}`}</Text>
                </Card>
              </Pressable>
            );
          })}
        </View>
      </View>

      {selectedAgent ? (
        <View style={{ width: compact ? "100%" : 340, alignSelf: "stretch" }}>
          <Inspector theme={theme} compact={compact} project={project} agent={selectedAgent} roleKey={roleOfAgent.get(selectedAgent.id) ?? null} onClose={() => setSelected(null)} />
        </View>
      ) : null}
    </View>
  );
}

function Avatar({ theme, name, accent }: { theme: PluginTheme; name: string; accent: boolean }) {
  return (
    <View style={{ width: 32, height: 32, borderRadius: 9, backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: accent ? theme.colors.accent : theme.colors.border, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: accent ? theme.colors.accent : theme.colors.foregroundMuted, fontSize: 14, fontWeight: "700" }}>{name.slice(0, 1)}</Text>
    </View>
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

function CreateAgentForm({ theme, compact, project, roleKey, onClose, onCreated }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; roleKey: string | null; onClose: () => void; onCreated: (agentId: string) => void }) {
  const s = useBaseStyles(theme, compact);
  const models = useProviderModels();
  const createAgent = useCreateAgent();
  const bind = useRpc(rpc.projectBindRole);
  const invalidate = useInvalidateProject();
  const [bindTo, setBindTo] = useState<string | null>(roleKey);
  const role = bindTo ? project.roles[bindTo] ?? null : null;
  const moduleDir = role ? project.modules[role.module]?.dir ?? "" : "";
  const [title, setTitle] = useState(role ? `${project.name} · ${role.name}` : "");
  const [provider, setProvider] = useState(role?.provider ?? "");
  const [cwd, setCwd] = useState(moduleDir ? `${project.rootPath}/${moduleDir}` : project.rootPath);
  const [soul, setSoul] = useState(role?.soul ?? "");

  const applyRole = (key: string | null) => {
    setBindTo(key);
    const r = key ? project.roles[key] : null;
    if (r) {
      setTitle(`${project.name} · ${r.name}`);
      setProvider(r.provider);
      setCwd(`${project.rootPath}/${project.modules[r.module]?.dir ?? ""}`.replace(/\/$/, ""));
      setSoul(r.soul);
    }
  };

  const create = useMutation({
    mutationFn: async () => {
      const labels: Record<string, string> = { [LABEL_PROJECT]: project.id };
      if (bindTo) labels[LABEL_ROLE] = bindTo;
      const id = await createAgent({ title: title.trim(), provider: provider.trim(), cwd: cwd.trim(), systemPrompt: soul, labels });
      if (bindTo) await bind({ projectId: project.id, roleKey: bindTo, agentId: id });
      return id;
    },
    onSuccess: (id) => { invalidate(project.id); onCreated(id); },
  });

  const ok = title.trim() && provider.includes("/") && cwd.trim();

  return (
    <Card theme={theme} style={{ gap: 10 }}>
      <View style={s.row}>
        <Text style={[s.title, { flex: 1 }]}>新建 Agent</Text>
        <Button theme={theme} small variant="ghost" icon="X" label="关闭" onPress={onClose} />
      </View>
      <Field theme={theme} compact={compact} label="绑定到角色（可选，带入该角色的 SOUL、目录与模型）">
        <View style={s.wrap}>
          <Button theme={theme} small variant={bindTo === null ? "primary" : "default"} label="不绑定" onPress={() => applyRole(null)} />
          {Object.entries(project.roles).map(([key, r]) => (
            <Button key={key} theme={theme} small variant={bindTo === key ? "primary" : "default"} label={`${r.name}${r.agentId ? " (已绑定，将替换)" : ""}`} onPress={() => applyRole(key)} />
          ))}
        </View>
      </Field>
      <Field theme={theme} compact={compact} label="标题">
        <TextInput value={title} onChangeText={setTitle} placeholder="例如：demo-app · iOS 开发" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
      </Field>
      <Field theme={theme} compact={compact} label="模型（provider/model）">
        <TextInput value={provider} onChangeText={setProvider} autoCapitalize="none" autoCorrect={false} placeholder="claude/opus" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
        {models.data?.length ? (
          <View style={s.wrap}>
            {models.data.slice(0, 12).map((m) => (
              <Pressable key={`${m.provider}/${m.id}`} accessibilityRole="button" onPress={() => setProvider(`${m.provider}/${m.id}`)}>
                <Badge theme={theme} label={`${m.provider}/${m.id}`} mono tone={provider === `${m.provider}/${m.id}` ? "accent" : "muted"} />
              </Pressable>
            ))}
          </View>
        ) : null}
      </Field>
      <Field theme={theme} compact={compact} label="工作目录（绝对路径）">
        <TextInput value={cwd} onChangeText={setCwd} autoCapitalize="none" autoCorrect={false} style={s.input} />
        {Object.entries(project.modules).length ? (
          <View style={s.wrap}>
            {Object.entries(project.modules).map(([key, m]) => (
              <Pressable key={key} accessibilityRole="button" onPress={() => setCwd(`${project.rootPath}/${m.dir}`)}>
                <Badge theme={theme} label={m.dir} mono />
              </Pressable>
            ))}
          </View>
        ) : null}
      </Field>
      <Field theme={theme} compact={compact} label="系统提示（SOUL）">
        <TextInput value={soul} onChangeText={setSoul} multiline placeholder="留空则使用 provider 默认行为" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { minHeight: 120, textAlignVertical: "top" }]} />
      </Field>
      {errorText(create.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(create.error)}</Text> : null}
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button theme={theme} variant="primary" icon="Plus" label={create.isPending ? "创建中…" : "创建 Agent"} disabled={!ok || create.isPending} onPress={() => create.mutate()} />
      </View>
    </Card>
  );
}

function Inspector({ theme, compact, project, agent, roleKey, onClose }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; agent: LocalAgent; roleKey: string | null; onClose: () => void }) {
  const s = useBaseStyles(theme, compact);
  const bind = useRpc(rpc.projectBindRole);
  const invalidate = useInvalidateProject();
  const archiveAgent = useArchiveAgent();
  const { updateRole } = useProjectMutations();
  const [tab, setTab] = useState<"identity" | "role" | "budget">("identity");
  const role = roleKey ? project.roles[roleKey] ?? null : null;
  const [soul, setSoul] = useState(role?.soul ?? "");
  const st = agentTone(agent.status);

  const binding = useMutation({
    mutationFn: (key: string | null) => bind({ projectId: project.id, roleKey: key ?? roleKey!, agentId: key ? agent.id : null }),
    onSuccess: () => invalidate(project.id),
  });
  const archive = useMutation({
    mutationFn: async () => {
      if (roleKey) await bind({ projectId: project.id, roleKey, agentId: null });
      await archiveAgent(agent.id);
    },
    onSuccess: () => { invalidate(project.id); onClose(); },
  });

  return (
    <Card theme={theme} style={{ gap: 12 }}>
      <View style={s.row}>
        <Avatar theme={theme} name={role?.name ?? agent.title} accent={Boolean(role)} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>{agent.title}</Text>
          <Text style={s.muted}>{st.label} · {role ? `${role.name} (${roleKey})` : "未绑定角色"}</Text>
        </View>
        <Button theme={theme} small variant="ghost" icon="X" label="关闭" onPress={onClose} />
      </View>
      <View style={[s.row, { gap: 4 }]}>
        {(["identity", "role", "budget"] as const).map((t) => (
          <Button key={t} theme={theme} small variant={tab === t ? "primary" : "ghost"} label={{ identity: "身份", role: "角色", budget: "预算" }[t]} onPress={() => setTab(t)} />
        ))}
      </View>

      {tab === "identity" ? (
        <View style={{ gap: 8 }}>
          <KeyValue theme={theme} label="Agent ID" value={agent.id} />
          <KeyValue theme={theme} label="模型" value={agent.model ? `${agent.provider}/${agent.model}` : agent.provider} />
          <KeyValue theme={theme} label="状态" value={st.label} />
          <KeyValue theme={theme} label="工作目录" value={agent.cwd} />
          <KeyValue theme={theme} label="工作区" value={agent.workspaceId ?? "—"} />
          {Object.keys(agent.labels).length ? (
            <View style={s.wrap}>
              {Object.entries(agent.labels).map(([k, v]) => (
                <Badge key={k} theme={theme} label={`${k}=${v}`} mono />
              ))}
            </View>
          ) : null}
          {errorText(archive.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(archive.error)}</Text> : null}
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="danger" icon="Archive" label={archive.isPending ? "归档中…" : "归档 Agent"} disabled={archive.isPending} onPress={() => archive.mutate()} />
          </View>
        </View>
      ) : null}

      {tab === "role" ? (
        <View style={{ gap: 10 }}>
          <Field theme={theme} compact={compact} label="绑定到当前项目的角色">
            <View style={s.wrap}>
              {Object.entries(project.roles).map(([key, r]) => {
                const on = key === roleKey;
                const taken = r.agentId && r.agentId !== agent.id;
                return <Button key={key} theme={theme} small variant={on ? "primary" : "default"} label={`${r.name}${taken ? " (已绑定其它 Agent)" : ""}`} onPress={() => binding.mutate(on ? null : key)} />;
              })}
            </View>
            {roleKey ? <Button theme={theme} small variant="ghost" label="解绑" onPress={() => binding.mutate(null)} /> : null}
          </Field>
          {errorText(binding.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(binding.error)}</Text> : null}
          {role && roleKey ? (
            <Field theme={theme} compact={compact} label={`「${role.name}」的 SOUL（下次重建 Agent 时作为系统提示）`}>
              <TextInput value={soul} onChangeText={setSoul} multiline style={[s.input, { minHeight: 160, textAlignVertical: "top" }]} />
              <View style={[s.row, { justifyContent: "flex-end" }]}>
                <Button theme={theme} small variant="primary" label={updateRole.isPending ? "保存中…" : "保存 SOUL"} disabled={soul === role.soul || updateRole.isPending} onPress={() => updateRole.mutate({ projectId: project.id, roleKey, patch: { soul } })} />
              </View>
            </Field>
          ) : (
            <Text style={s.muted}>未绑定角色的 Agent 不参与流水线派发。</Text>
          )}
        </View>
      ) : null}

      {tab === "budget" ? (
        <View style={{ gap: 8 }}>
          <KeyValue theme={theme} label="最近一轮 token" value={agent.lastUsage?.totalTokens ? String(agent.lastUsage.totalTokens) : "—"} />
          <KeyValue theme={theme} label="最近一轮成本（USD）" value={agent.lastUsage?.totalCostUsd ? agent.lastUsage.totalCostUsd.toFixed(4) : "—"} />
          <KeyValue theme={theme} label="角色 token 上限" value={role?.budget?.tokens ? String(role.budget.tokens) : "未设置"} />
          <Text style={s.muted}>按运行累计的用量与预算告警在 M2 接入。</Text>
        </View>
      ) : null}
    </Card>
  );
}
