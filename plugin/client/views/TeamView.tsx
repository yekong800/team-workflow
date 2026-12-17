import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { MEMBER_STATUS_LABEL, MEMBER_STATUS_ORDER, parseModel, relativeToProject, type MemberStatus } from "../../shared/agent-classify";
import { LABEL_PROJECT, LABEL_ROLE, type ProjectConfig, type Run } from "../../shared/model";
import * as rpc from "../../shared/rpc";
import { blankDraft, draftFromMember, draftFromRole, engineOptions, modelChangePending, providerValue, resolveModel, splitProviderModel, validateDraft, type MemberDraft } from "../../shared/member-form";
import { toolsForMember } from "../../shared/tool-names";
import { formatTokens, formatUsd, turnTokens } from "../../shared/usage";
import { skillsPromptLine } from "../../shared/skills";
import { activeFilterCount, buildTeam, facetValue, filterTeam, memberMatches, type MemberFacet, type MemberFilters, type TeamMember } from "../../shared/team-members";
import { useArchiveAgent, useCreateAgent, useLocalAgents, useProviderModels, type LocalAgent } from "../agents";
import { Badge, Button, Card, Dot, Empty, KeyValue, formatTime, useBaseStyles, type Tone } from "../components";
import { errorText, useInvalidateProject, useProjectMutations, useUiPreference } from "../hooks";

/**
 * Team view (PRD 0.8 §4.1b, design spec 0.4). Lists only this project's members, grouped by the
 * reporting tree; temporary Paseo sessions never appear.
 */

type Member = TeamMember<LocalAgent>;
type FacetState = Record<MemberFacet, string[]>;
const NO_FACETS: FacetState = { status: [], provider: [], model: [], role: [] };

const STATUS_TONE: Record<MemberStatus, Tone> = { running: "warning", idle: "success", error: "danger", closed: "muted", invalid: "danger" };

function modelText(m: Pick<Member, "model" | "provider">): string {
  return parseModel(m.model)?.label ?? m.model ?? "—";
}

function initial(text: string): string {
  return (text.trim()[0] ?? "?").toUpperCase();
}

export function TeamView({ theme, compact, project, runs, navigation }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; runs: Run[]; navigation?: PluginScreenProps["navigation"] }) {
  const s = useBaseStyles(theme, compact);
  const { agents, loading, error, refresh } = useLocalAgents();
  const [facets, setFacets] = useState<FacetState>(NO_FACETS);
  const [search, setSearch] = useState("");
  const [view, setView] = useUiPreference("teamView");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [form, setForm] = useState<FormRequest | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const [rebuilding, setRebuilding] = useState<Member | null>(null);

  const filters: MemberFilters = useMemo(
    () => ({ status: new Set(facets.status), provider: new Set(facets.provider), model: new Set(facets.model), role: new Set(facets.role) }),
    [facets],
  );
  const team = useMemo(() => buildTeam(project, agents), [project, agents]);
  const shown = useMemo(() => filterTeam(team, filters, search), [team, filters, search]);
  const selected = team.members.find((m) => m.key === selectedKey) ?? null;
  const filterCount = activeFilterCount(filters);

  const active = runs.find((r) => r.status === "running" || r.status === "paused") ?? null;
  const taskOf = (roleKey: string | null): string | null => {
    if (!active || !roleKey) return null;
    const task = [...active.tasks].reverse().find((t) => t.toRole === roleKey && t.status === "assigned");
    if (task) return `${task.id} ${task.title}`;
    const stage = [...project.pipeline.stages, ...active.dynamicStages].find((d) => d.role === roleKey && active.stages[d.id]?.status === "running");
    return stage?.name ?? null;
  };

  const toggle = (facet: MemberFacet, value: string) =>
    setFacets((f) => ({ ...f, [facet]: f[facet].includes(value) ? f[facet].filter((v) => v !== value) : [...f[facet], value] }));
  const facetLabel = (facet: MemberFacet, value: string) =>
    facet === "status" ? MEMBER_STATUS_LABEL[value as MemberStatus] : facet === "role" ? project.roles[value]?.name ?? value : value;

  // Narrow layout (F-TM-11): the inspector replaces the list, with a back button.
  const inspectorOnly = compact && selected !== null;

  return (
    <View style={[s.pad, { flexDirection: compact ? "column" : "row", alignItems: "flex-start" }]}>
      {inspectorOnly ? null : (
      <View style={{ flex: 1, gap: 12, alignSelf: "stretch", minWidth: 0 }}>
        {/* Stats bar: press a number to filter by that status. */}
        <View style={[s.wrap, { alignItems: "center" }]}>
          <Text style={s.muted}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{team.members.length}</Text> 个成员
          </Text>
          {MEMBER_STATUS_ORDER.filter((st) => team.counts[st] > 0).map((st) => (
            <Pressable key={st} accessibilityRole="button" accessibilityState={{ selected: facets.status.includes(st) }} onPress={() => toggle("status", st)}>
              <Text style={{ color: facets.status.includes(st) ? theme.colors.accent : st === "invalid" ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 12 }}>
                <Text style={{ fontWeight: "600" }}>{team.counts[st]}</Text> {MEMBER_STATUS_LABEL[st]}
              </Text>
            </Pressable>
          ))}
        </View>

        {/* Toolbar */}
        <View style={[s.row, { flexWrap: "wrap" }]}>
          <View style={{ flex: 1, minWidth: compact ? 140 : 180 }}>
            <TextInput value={search} onChangeText={setSearch} placeholder={compact ? "搜索成员" : "搜索名称、角色、目录、模型"} placeholderTextColor={theme.colors.foregroundMuted} style={s.input} accessibilityLabel="搜索成员" />
          </View>
          <Button theme={theme} small icon="Filter" label={filterCount ? `筛选 ${filterCount}` : "筛选"} iconOnly={compact && !filterCount} variant={filterCount ? "primary" : "default"} onPress={() => setFilterOpen(true)} />
          <Button theme={theme} small iconOnly={compact} variant={view === "card" ? "primary" : "ghost"} icon="LayoutGrid" label="卡片" onPress={() => setView("card")} />
          <Button theme={theme} small iconOnly={compact} variant={view === "list" ? "primary" : "ghost"} icon="List" label="列表" onPress={() => setView("list")} />
          {compact ? null : <Button theme={theme} small variant="ghost" icon="RefreshCw" label="刷新" onPress={refresh} />}
          <Button theme={theme} small iconOnly={compact} variant="primary" icon="Plus" label="新建成员" onPress={() => setForm({ mode: "create", roleKey: null })} />
        </View>

        {/* Active filters as removable chips. */}
        {filterCount ? (
          <View style={[s.wrap, { alignItems: "center" }]}>
            {(Object.keys(facets) as MemberFacet[]).flatMap((facet) =>
              facets[facet].map((v) => (
                <Button key={`${facet}:${v}`} theme={theme} small icon="X" label={facetLabel(facet, v)} onPress={() => toggle(facet, v)} />
              )),
            )}
            <Button theme={theme} small variant="ghost" label="清除全部" onPress={() => setFacets(NO_FACETS)} />
          </View>
        ) : null}

        {/* Role gaps (F-TM-2). */}
        {team.gaps.length ? (
          <Card theme={theme} style={{ borderColor: theme.colors.statusWarning }}>
            <Text style={s.body}>
              <Text style={{ color: theme.colors.statusWarning, fontWeight: "600" }}>{team.gaps.map((k) => project.roles[k]?.name ?? k).join("、")} 还没有成员</Text>
              ，流水线无法派任务给{team.gaps.length > 1 ? "这些角色" : "这个角色"}。
            </Text>
            <View style={s.wrap}>
              {team.gaps.map((k) => (
                <Button key={k} theme={theme} small icon="Plus" label={`新建「${project.roles[k]?.name ?? k}」成员`} onPress={() => setForm({ mode: "create", roleKey: k })} />
              ))}
            </View>
          </Card>
        ) : null}

        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>读取会话失败：{error}</Text> : null}
        {loading ? <Empty theme={theme} text="读取团队成员…" /> : null}
        {!loading && team.members.length === 0 ? <Empty theme={theme} text="还没有团队成员。按角色新建成员后，流水线才能派任务。Paseo 里的临时会话不属于团队。" /> : null}
        {!loading && team.members.length > 0 && shown.members.length === 0 ? (
          <Card theme={theme} style={{ alignItems: "center" }}>
            <Text style={s.muted}>没有符合条件的成员{search ? `（搜索“${search}”）` : ""}</Text>
            <Button theme={theme} small label="清除筛选与搜索" onPress={() => { setFacets(NO_FACETS); setSearch(""); }} />
          </Card>
        ) : null}

        {shown.sections.map((section) => (
          <View key={section.id} style={{ gap: 8 }}>
            <Text style={s.sectionTitle}>{section.title}</Text>
            {view === "card" ? (
              <View style={[s.wrap, { alignItems: "stretch" }]}>
                {section.members.map((m) => (
                  <MemberCard key={m.key} theme={theme} compact={compact} project={project} member={m} task={taskOf(m.roleKey)} selected={m.key === selectedKey} onPress={() => setSelectedKey(m.key)} onRebuild={() => setRebuilding(m)} />
                ))}
              </View>
            ) : (
              <View style={{ borderWidth: 1, borderColor: theme.colors.border, borderRadius: 10, overflow: "hidden" }}>
                {section.members.map((m) => (
                  <MemberRow key={m.key} theme={theme} compact={compact} project={project} member={m} task={taskOf(m.roleKey)} selected={m.key === selectedKey} onPress={() => setSelectedKey(m.key)} onRebuild={() => setRebuilding(m)} />
                ))}
              </View>
            )}
          </View>
        ))}
      </View>
      )}

      {selected ? (
        <View style={{ width: compact ? "100%" : 392, alignSelf: "stretch" }}>
          <Inspector key={selected.key} theme={theme} compact={compact} project={project} member={selected} run={active} navigation={navigation} onClose={() => setSelectedKey(null)} onRebuild={() => setRebuilding(selected)} onCopy={() => setForm({ mode: "copy", member: selected })} />
        </View>
      ) : null}

      <Modal title="筛选" open={filterOpen} onOpenChange={setFilterOpen}>
        <Modal.Content>
          {(["status", "provider", "model", "role"] as MemberFacet[]).map((facet) => {
            const values = [...new Set(team.members.map((m) => facetValue(m, facet)).filter(Boolean))];
            if (facet === "status") values.sort((a, b) => MEMBER_STATUS_ORDER.indexOf(a as MemberStatus) - MEMBER_STATUS_ORDER.indexOf(b as MemberStatus));
            return (
              <View key={facet} style={{ gap: 6 }}>
                <Text style={s.sectionTitle}>{{ status: "状态", provider: "引擎", model: "模型", role: "角色" }[facet]}</Text>
                <View style={s.wrap}>
                  {values.map((v) => {
                    const n = team.members.filter((m) => facetValue(m, facet) === v && memberMatches(m, filters, search, facet)).length;
                    const on = facets[facet].includes(v);
                    return <Button key={v} theme={theme} small variant={on ? "primary" : "default"} label={`${facetLabel(facet, v)} ${n}`} disabled={n === 0 && !on} onPress={() => toggle(facet, v)} />;
                  })}
                </View>
              </View>
            );
          })}
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button theme={theme} small variant="ghost" label="清除" onPress={() => setFacets(NO_FACETS)} />
            <Button theme={theme} small variant="primary" label="完成" onPress={() => setFilterOpen(false)} />
          </View>
        </Modal.Content>
      </Modal>

      <MemberFormModal
        theme={theme}
        compact={compact}
        project={project}
        request={form}
        onClose={() => setForm(null)}
        onCreated={(agentId, roleKey) => { setForm(null); setSelectedKey(roleKey ? `role:${roleKey}` : `agent:${agentId}`); }}
      />

      <RebuildDialog theme={theme} compact={compact} project={project} member={rebuilding} onClose={() => setRebuilding(null)} onDone={(key) => { setRebuilding(null); setSelectedKey(key); }} />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Member card and row
// ---------------------------------------------------------------------------

interface MemberItemProps {
  theme: PluginTheme;
  compact: boolean;
  project: ProjectConfig;
  member: Member;
  task: string | null;
  selected: boolean;
  onPress: () => void;
  onRebuild: () => void;
}

export function StatusText({ theme, status }: { theme: PluginTheme; status: MemberStatus }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <Dot theme={theme} tone={STATUS_TONE[status]} />
      <Text style={{ color: status === "invalid" ? theme.colors.statusDanger : theme.colors.foregroundMuted, fontSize: 11.5 }}>{MEMBER_STATUS_LABEL[status]}</Text>
    </View>
  );
}

export function Avatar({ theme, text }: { theme: PluginTheme; text: string }) {
  return (
    <View style={{ width: 32, height: 32, borderRadius: 9, backgroundColor: theme.colors.surface2, borderWidth: 1, borderColor: theme.colors.accent, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: "700" }}>{initial(text)}</Text>
    </View>
  );
}

function MemberCard({ theme, compact, project, member: m, task, selected, onPress, onRebuild }: MemberItemProps) {
  const s = useBaseStyles(theme, compact);
  const invalid = m.status === "invalid";
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`${m.name}，${MEMBER_STATUS_LABEL[m.status]}`} onPress={onPress} style={{ width: compact ? "100%" : 268 }}>
      <Card theme={theme} selected={selected} style={invalid || m.status === "closed" ? { opacity: 0.75 } : undefined}>
        <View style={s.row}>
          <Avatar theme={theme} text={m.roleName ?? m.name} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 13.5, fontWeight: "600" }} numberOfLines={1}>{m.name}</Text>
            <Text style={s.mono} numberOfLines={1}>{m.agent ? relativeToProject(m.agent.cwd, project.rootPath, project.name) : "—"}</Text>
          </View>
          {m.roleName ? <Badge theme={theme} label={m.roleName} tone="accent" /> : null}
        </View>
        <View style={s.wrap}>
          <Badge theme={theme} label={modelText(m)} mono />
          <Badge theme={theme} label={m.provider} mono />
        </View>
        <View style={[s.row, { borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 7 }]}>
          <StatusText theme={theme} status={m.status} />
          {invalid ? (
            <View style={{ marginLeft: "auto" }}>
              <Button theme={theme} small variant="danger" icon="RotateCcw" label="重建会话" onPress={onRebuild} />
            </View>
          ) : (
            <>
              <Text style={[s.muted, { flex: 1, color: task ? theme.colors.statusWarning : theme.colors.foregroundMuted }]} numberOfLines={1}>
                {task ?? formatTime(m.agent?.updatedAt)}
              </Text>
              {turnTokens(m.agent?.lastUsage) ? <Text style={s.mono}>{formatTokens(turnTokens(m.agent?.lastUsage))} tok</Text> : null}
            </>
          )}
        </View>
      </Card>
    </Pressable>
  );
}

function MemberRow({ theme, compact, project, member: m, task, selected, onPress, onRebuild }: MemberItemProps) {
  const s = useBaseStyles(theme, compact);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${m.name}，${MEMBER_STATUS_LABEL[m.status]}`}
      onPress={onPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingHorizontal: 10, borderBottomWidth: 1, borderBottomColor: theme.colors.border, backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1 }}
    >
      <Text style={[s.body, { flex: 2, minWidth: 0 }]} numberOfLines={1}>{m.name}</Text>
      {m.roleName ? <Badge theme={theme} label={m.roleName} tone="accent" /> : null}
      <View style={{ width: 84 }}><StatusText theme={theme} status={m.status} /></View>
      {!compact ? <Text style={[s.mono, { flex: 2, minWidth: 0 }]} numberOfLines={1}>{modelText(m)} · {m.provider}</Text> : null}
      {!compact ? <Text style={[s.mono, { flex: 2, minWidth: 0 }]} numberOfLines={1}>{m.agent ? relativeToProject(m.agent.cwd, project.rootPath, project.name) : "—"}</Text> : null}
      {m.status === "invalid" ? (
        <Button theme={theme} small variant="danger" label="重建会话" onPress={onRebuild} />
      ) : compact ? null : (
        <Text style={[s.muted, { width: 120, color: task ? theme.colors.statusWarning : theme.colors.foregroundMuted }]} numberOfLines={1}>{task ?? formatTime(m.agent?.updatedAt)}</Text>
      )}
    </Pressable>
  );
}

// ---------------------------------------------------------------------------
// New / copy member modal (F-TM-3, F-TM-7; design spec §6.1)
// ---------------------------------------------------------------------------

type FormRequest = { mode: "create"; roleKey: string | null } | { mode: "copy"; member: Member };

function Field({ theme, compact, label, children }: { theme: PluginTheme; compact: boolean; label: string; children: ReactNode }) {
  const s = useBaseStyles(theme, compact);
  return (
    <View style={{ gap: 5 }}>
      <Text style={s.sectionTitle}>{label}</Text>
      {children}
    </View>
  );
}

/** Engines and models a member can be created with (built-in providers only). */
function useEngines() {
  const models = useProviderModels();
  const engines = useMemo(() => engineOptions(models.data ?? []), [models.data]);
  return { engines, loading: models.isLoading, error: errorText(models.error) };
}

/** Creates a member session (also used to rebuild an invalid one) and binds it to its role. */
function useCreateMember(project: ProjectConfig) {
  const createAgent = useCreateAgent();
  const bind = useRpc(rpc.projectBindRole);
  const invalidate = useInvalidateProject();
  return useMutation({
    mutationFn: async (draft: MemberDraft) => {
      const labels: Record<string, string> = { [LABEL_PROJECT]: project.id };
      if (draft.roleKey) labels[LABEL_ROLE] = draft.roleKey;
      // A role's preferred skills are declared in its member's system prompt (F-SKILL-5).
      const skills = draft.roleKey ? project.roles[draft.roleKey]?.skills ?? [] : [];
      const agentId = await createAgent({ title: draft.title.trim(), provider: providerValue(draft), cwd: draft.cwd.trim(), systemPrompt: draft.soul + skillsPromptLine(skills), labels });
      if (draft.roleKey) await bind({ projectId: project.id, roleKey: draft.roleKey, agentId });
      return { agentId, roleKey: draft.roleKey };
    },
    onSuccess: () => invalidate(project.id),
  });
}

function MemberFormModal({ theme, compact, project, request, onClose, onCreated }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; request: FormRequest | null; onClose: () => void; onCreated: (agentId: string, roleKey: string | null) => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const { engines, loading, error } = useEngines();
  const create = useCreateMember(project);
  const [draft, setDraft] = useState<MemberDraft | null>(null);
  const [template, setTemplate] = useState<string | null>(null);

  // Seed the draft when the modal opens, once the engine list is known.
  useEffect(() => {
    if (!request) { setDraft(null); setTemplate(null); return; }
    if (!engines.length) return;
    if (request.mode === "copy") {
      const m = request.member;
      setDraft(draftFromMember(project, { name: m.name, provider: m.provider, model: m.model, roleKey: m.roleKey, cwd: m.agent?.cwd ?? null }, engines));
      setTemplate(null);
    } else {
      setDraft(request.roleKey ? draftFromRole(project, request.roleKey, engines) : blankDraft(project, engines));
      setTemplate(request.roleKey);
    }
    create.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, engines.length]);

  const set = (patch: Partial<MemberDraft>) => setDraft((d) => (d ? { ...d, ...patch } : d));
  const applyTemplate = (key: string | null) => {
    setTemplate(key);
    setDraft(key ? draftFromRole(project, key, engines) : blankDraft(project, engines));
  };
  const engine = draft ? engines.find((e) => e.provider === draft.provider) ?? null : null;
  const problems = draft ? validateDraft(draft, project, engines) : [];
  const submit = () => {
    if (!draft || problems.length) return;
    create.mutate(draft, { onSuccess: (r) => { toast.show(`已创建「${draft.title.trim()}」`); onCreated(r.agentId, r.roleKey); } });
  };

  return (
    <Modal title={request?.mode === "copy" ? "复制成员" : "新建成员"} open={request !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content>
        {loading ? <Text style={s.muted}>读取可用的引擎和模型…</Text> : null}
        {error ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>读取模型失败：{error}</Text> : null}
        {!loading && !error && engines.length === 0 ? <Text style={s.muted}>daemon 上没有可用的内置引擎（claude / codex），暂时无法新建成员。</Text> : null}
        {draft ? (
          <View style={{ gap: 14 }}>
            {request?.mode === "create" ? (
              <Field theme={theme} compact={compact} label="从模板开始">
                <View style={s.wrap}>
                  <Button theme={theme} small variant={template === null ? "primary" : "default"} label="空白" onPress={() => applyTemplate(null)} />
                  {Object.entries(project.roles).map(([key, r]) => (
                    <Button key={key} theme={theme} small variant={template === key ? "primary" : "default"} label={r.name} onPress={() => applyTemplate(key)} />
                  ))}
                </View>
              </Field>
            ) : null}
            <Field theme={theme} compact={compact} label="名称">
              <TextInput value={draft.title} onChangeText={(title) => set({ title })} placeholder="例如：Jinyun-app · 测试" placeholderTextColor={theme.colors.foregroundMuted} style={s.input} accessibilityLabel="名称" />
            </Field>
            <Field theme={theme} compact={compact} label="担任角色">
              <View style={s.wrap}>
                <Button theme={theme} small variant={draft.roleKey === null ? "primary" : "default"} label="暂不担任" onPress={() => set({ roleKey: null })} />
                {Object.entries(project.roles).map(([key, r]) => (
                  <Button key={key} theme={theme} small variant={draft.roleKey === key ? "primary" : "default"} label={`${r.name}${r.agentId ? "（已有成员，将替换）" : ""}`} onPress={() => set({ roleKey: key })} />
                ))}
              </View>
            </Field>
            <Field theme={theme} compact={compact} label="引擎">
              <View style={s.wrap}>
                {engines.map((e) => (
                  <Button key={e.provider} theme={theme} small variant={draft.provider === e.provider ? "primary" : "default"} label={e.provider} onPress={() => set(resolveModel(engines, e.provider, draft.model))} />
                ))}
              </View>
            </Field>
            <Field theme={theme} compact={compact} label="模型">
              <View style={{ gap: 8 }}>
                {engine?.groups.map((g) => (
                  <View key={g.channel} style={{ gap: 4 }}>
                    <Text style={[s.muted, { fontSize: 11 }]}>{g.channel}</Text>
                    {g.models.map((m) => {
                      const on = m.raw === draft.model;
                      return (
                        <Pressable
                          key={m.raw}
                          accessibilityRole="button"
                          accessibilityState={{ selected: on }}
                          accessibilityLabel={m.label}
                          onPress={() => set({ model: m.raw })}
                          style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, paddingHorizontal: 10, borderRadius: 7, borderWidth: 1, borderColor: on ? theme.colors.accent : "transparent", backgroundColor: on ? theme.colors.surface2 : "transparent" }}
                        >
                          <Text style={[s.body, { flex: 1 }]} numberOfLines={1}>{m.family}{m.raw === engine.defaultModel ? "（默认）" : ""}</Text>
                          {!compact ? <Text style={s.mono} numberOfLines={1}>{m.raw}</Text> : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ))}
              </View>
            </Field>
            <Field theme={theme} compact={compact} label="工作目录">
              <TextInput value={draft.cwd} onChangeText={(cwd) => set({ cwd })} autoCapitalize="none" autoCorrect={false} style={s.input} accessibilityLabel="工作目录" />
              <View style={s.wrap}>
                {Object.entries(project.modules).map(([key, m]) => (
                  <Button key={key} theme={theme} small variant="ghost" icon="Folder" label={m.dir} onPress={() => set({ cwd: `${project.rootPath.replace(/\/+$/, "")}/${m.dir}` })} />
                ))}
              </View>
            </Field>
            <Field theme={theme} compact={compact} label="SOUL（身份与行为原则，作为会话的系统提示）">
              <TextInput value={draft.soul} onChangeText={(soul) => set({ soul })} multiline placeholder="留空则使用引擎默认行为" placeholderTextColor={theme.colors.foregroundMuted} style={[s.input, { minHeight: 110, textAlignVertical: "top" }]} accessibilityLabel="SOUL" />
            </Field>
            {problems.length ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{problems.join("；")}</Text> : null}
            {errorText(create.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(create.error)}</Text> : null}
            <View style={[s.row, { justifyContent: "flex-end" }]}>
              <Button theme={theme} small variant="ghost" label="取消" disabled={create.isPending} onPress={onClose} />
              <Button theme={theme} small variant="primary" icon="Plus" label={create.isPending ? "创建中…" : "创建"} disabled={problems.length > 0 || create.isPending} onPress={submit} />
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Rebuild a member's session (F-TM-6; also "rebuild now" after a model or SOUL change)
// ---------------------------------------------------------------------------

function RebuildDialog({ theme, compact, project, member, onClose, onDone }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member | null; onClose: () => void; onDone: (key: string) => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const create = useCreateMember(project);
  const archiveAgent = useArchiveAgent();
  const { engines } = useEngines();
  const roleKey = member?.roleKey ?? null;
  const replacing = member?.agent ?? null;
  const rebuild = useMutation({
    mutationFn: async () => {
      if (!member || !roleKey) throw new Error("只有担任角色的成员可以重建会话");
      // The role's stored model may be an alias the snapshot does not list; resolve it like the form does.
      const d = draftFromRole(project, roleKey, engines);
      const created = await create.mutateAsync({ ...d, title: member.name || d.title });
      // Bind first (done inside create), then archive the old session, so the archive hook sees it unbound.
      if (replacing) await archiveAgent(replacing.id);
      return created;
    },
    onSuccess: () => { toast.show(`已为「${member?.name ?? ""}」重建会话`); if (roleKey) onDone(`role:${roleKey}`); },
  });
  return (
    <Modal title={member ? `重建「${member.name}」的会话` : "重建会话"} open={member !== null} onOpenChange={(open) => { if (!open && !rebuild.isPending) { rebuild.reset(); onClose(); } }}>
      <Modal.Content>
        <Text style={s.body}>会用「{member?.roleName ?? ""}」当前的设定（模型、目录、SOUL）新建一个会话，并自动绑定到这个角色。</Text>
        <Text style={s.muted}>原会话的上下文不会带过来。</Text>
        {replacing ? <Text style={s.muted}>当前会话会被归档，历史仍保留在 Paseo。</Text> : null}
        {member?.status === "running" ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>它正在运行，重建会中断当前回合。</Text> : null}
        {errorText(rebuild.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(rebuild.error)}</Text> : null}
        <View style={[s.row, { justifyContent: "flex-end" }]}>
          <Button theme={theme} small variant="ghost" label="取消" disabled={rebuild.isPending} onPress={() => { rebuild.reset(); onClose(); }} />
          <Button theme={theme} small variant="primary" icon="RotateCcw" label={rebuild.isPending ? "重建中…" : "重建会话"} disabled={rebuild.isPending || !roleKey || engines.length === 0} onPress={() => rebuild.mutate()} />
        </View>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Inspector (F-TM-4, F-TM-9; design spec §6.3)
// ---------------------------------------------------------------------------

type Navigation = PluginScreenProps["navigation"];
type InspectorTab = "identity" | "soul" | "usage" | "skills";

function Inspector({ theme, compact, project, member: m, run, navigation, onClose, onRebuild, onCopy }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member; run: Run | null; navigation: Navigation; onClose: () => void; onRebuild: () => void; onCopy: () => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const bind = useRpc(rpc.projectBindRole);
  const invalidate = useInvalidateProject();
  const archiveAgent = useArchiveAgent();
  const [tab, setTab] = useState<InspectorTab>("identity");
  const [confirmArchive, setConfirmArchive] = useState(false);
  const role = m.roleKey ? project.roles[m.roleKey] ?? null : null;
  const upstream = role?.reportsTo ? project.roles[role.reportsTo]?.name ?? role.reportsTo : null;
  const running = m.status === "running";

  const archive = useMutation({
    mutationFn: async () => {
      if (m.roleKey) await bind({ projectId: project.id, roleKey: m.roleKey, agentId: null });
      if (m.agent) await archiveAgent(m.agent.id);
    },
    onSuccess: () => { toast.show(`已归档「${m.name}」`); invalidate(project.id); onClose(); },
  });

  const openSession = async () => {
    if (!m.agent) return;
    if (navigation?.openAgent) return navigation.openAgent({ agentId: m.agent.id });
    try {
      await copyText(m.agent.id);
      toast.show("这个版本的 Paseo 不支持从插件跳转，已复制会话 ID");
    } catch {
      toast.show(`会话 ID：${m.agent.id}`);
    }
  };

  return (
    <Card theme={theme} style={{ gap: 12 }}>
      {compact ? <Button theme={theme} small variant="ghost" icon="ChevronLeft" label="返回团队" onPress={onClose} style={{ alignSelf: "flex-start" }} /> : null}
      <View style={s.row}>
        <Avatar theme={theme} text={m.roleName ?? m.name} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={s.title} numberOfLines={1}>{m.name}</Text>
          <View style={[s.row, { gap: 6 }]}>
            <StatusText theme={theme} status={m.status} />
            {m.roleName ? <Badge theme={theme} label={m.roleName} tone="accent" /> : null}
          </View>
        </View>
        {compact ? null : <Button theme={theme} small variant="ghost" icon="X" label="关闭" onPress={onClose} />}
      </View>

      {m.status === "invalid" ? (
        <View style={{ gap: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusWarning, backgroundColor: theme.colors.surface2 }}>
          <Text style={s.body}>会话已失效。成员设定还在，重建会话后恢复工作。</Text>
          {m.roleKey ? <Button theme={theme} small variant="danger" icon="RotateCcw" label="重建会话" onPress={onRebuild} /> : null}
        </View>
      ) : null}

      <View style={[s.wrap, { gap: 4 }]}>
        {(["identity", "soul", "usage", "skills"] as const).map((t) => (
          <Button key={t} theme={theme} small variant={tab === t ? "primary" : "ghost"} label={{ identity: "身份", soul: "SOUL", usage: "用量", skills: "技能" }[t]} onPress={() => setTab(t)} />
        ))}
      </View>

      {tab === "identity" ? (
        <View style={{ gap: 8 }}>
          <KeyValue theme={theme} label="角色" value={m.roleName ?? "未担任"} />
          <KeyValue theme={theme} label="汇报给" value={role ? upstream ?? "用户" : "—"} />
          <KeyValue theme={theme} label="引擎" value={m.provider} />
          <KeyValue theme={theme} label="模型" value={modelText(m)} />
          <KeyValue theme={theme} label="工作目录" value={m.agent?.cwd ?? "—"} />
          <KeyValue theme={theme} label="会话" value={m.agent?.id ?? "—（已失效）"} />
          <KeyValue theme={theme} label="最近活动" value={formatTime(m.agent?.updatedAt)} />
          {role && m.roleKey ? <ModelSettings theme={theme} compact={compact} project={project} member={m} roleKey={m.roleKey} onRebuild={onRebuild} /> : null}
          {errorText(archive.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(archive.error)}</Text> : null}
          {confirmArchive ? (
            <View style={{ gap: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.statusDanger, backgroundColor: theme.colors.surface2 }}>
              <Text style={[s.body, { fontWeight: "600" }]}>归档「{m.name}」？</Text>
              {running ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>它正在运行，归档会立即中断当前回合。</Text> : null}
              <Text style={s.muted}>归档后成员从团队移除，会话历史保留在 Paseo。</Text>
              {m.roleName ? <Text style={s.muted}>角色「{m.roleName}」会空出来，需要新建成员后流水线才能继续派任务给它。</Text> : null}
              <View style={[s.row, { justifyContent: "flex-end" }]}>
                <Button theme={theme} small variant="ghost" label="取消" disabled={archive.isPending} onPress={() => setConfirmArchive(false)} />
                <Button theme={theme} small variant="danger" icon="Archive" label={archive.isPending ? "归档中…" : running ? "中断并归档" : "确认归档"} disabled={archive.isPending} onPress={() => archive.mutate()} />
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      {tab === "soul" ? <SoulEditor theme={theme} compact={compact} project={project} member={m} onRebuild={onRebuild} /> : null}
      {tab === "usage" ? <UsagePanel theme={theme} compact={compact} project={project} member={m} run={run} /> : null}
      {tab === "skills" ? <SkillsPanel theme={theme} compact={compact} project={project} member={m} /> : null}

      <View style={[s.wrap, { justifyContent: "flex-end", borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }]}>
        <Button theme={theme} small variant="primary" icon="MessageCircle" label="打开会话" disabled={!m.agent} onPress={() => void openSession()} />
        <Button theme={theme} small icon="Copy" label="复制成员" onPress={onCopy} />
        <Button theme={theme} small variant="danger" icon="Archive" label="归档" disabled={confirmArchive} onPress={() => { setTab("identity"); setConfirmArchive(true); }} />
      </View>
    </Card>
  );
}

/** Change the member's engine/model. Saved to its role; takes effect when the session is rebuilt. */
function ModelSettings({ theme, compact, project, member: m, roleKey, onRebuild }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member; roleKey: string; onRebuild: () => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const { engines } = useEngines();
  const { updateRole } = useProjectMutations();
  const role = project.roles[roleKey]!;
  const saved = resolveModel(engines, splitProviderModel(role.provider).provider, splitProviderModel(role.provider).model);
  const [choice, setChoice] = useState<{ provider: string; model: string } | null>(null);
  const current = choice ?? saved;
  const engine = engines.find((e) => e.provider === current.provider) ?? null;
  const dirty = providerValue(current) !== role.provider;
  const pending = modelChangePending(role.provider, m.agent ? { provider: m.agent.provider, model: m.agent.model } : null);
  if (!engines.length) return null;
  return (
    <View style={{ gap: 8, borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: 10 }}>
      <Text style={s.sectionTitle}>成员设定 · 模型</Text>
      {pending ? (
        <View style={[s.row, { flexWrap: "wrap" }]}>
          <Text style={{ color: theme.colors.statusWarning, fontSize: 12, flex: 1 }}>设定为 {parseModel(splitProviderModel(role.provider).model)?.label ?? role.provider}，当前会话仍在用旧模型，重建会话后生效。</Text>
          <Button theme={theme} small icon="RotateCcw" label="现在重建" onPress={onRebuild} />
        </View>
      ) : null}
      <View style={s.wrap}>
        {engines.map((e) => (
          <Button key={e.provider} theme={theme} small variant={current.provider === e.provider ? "primary" : "default"} label={e.provider} onPress={() => setChoice(resolveModel(engines, e.provider, current.model))} />
        ))}
      </View>
      {engine?.groups.map((g) => (
        <View key={g.channel} style={{ gap: 4 }}>
          <Text style={[s.muted, { fontSize: 11 }]}>{g.channel}</Text>
          <View style={s.wrap}>
            {g.models.map((x) => (
              <Button key={x.raw} theme={theme} small variant={x.raw === current.model ? "primary" : "ghost"} label={x.family} onPress={() => setChoice({ provider: current.provider, model: x.raw })} />
            ))}
          </View>
        </View>
      ))}
      {dirty ? (
        <View style={[s.row, { justifyContent: "flex-end" }]}>
          <Button theme={theme} small variant="ghost" label="还原" onPress={() => setChoice(null)} />
          <Button
            theme={theme}
            small
            variant="primary"
            label={updateRole.isPending ? "保存中…" : "保存模型"}
            disabled={updateRole.isPending}
            onPress={() => updateRole.mutate({ projectId: project.id, roleKey, patch: { provider: providerValue(current) } }, { onSuccess: () => { setChoice(null); toast.show("已保存。重建会话后使用新模型。"); } })}
          />
        </View>
      ) : null}
      {errorText(updateRole.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(updateRole.error)}</Text> : null}
    </View>
  );
}

function SoulEditor({ theme, compact, project, member: m, onRebuild }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member; onRebuild: () => void }) {
  const s = useBaseStyles(theme, compact);
  const toast = useToast();
  const { updateRole } = useProjectMutations();
  const role = m.roleKey ? project.roles[m.roleKey] ?? null : null;
  const [soul, setSoul] = useState(role?.soul ?? "");
  const [savedOnce, setSavedOnce] = useState(false);
  if (!role || !m.roleKey) return <Text style={s.muted}>未担任角色的成员没有角色设定。</Text>;
  const roleKey = m.roleKey;
  return (
    <View style={{ gap: 8 }}>
      <TextInput value={soul} onChangeText={setSoul} multiline style={[s.input, { minHeight: 180, textAlignVertical: "top" }]} accessibilityLabel="SOUL" />
      <Text style={s.muted}>保存后写入成员设定；会话在重建后才会使用新的 SOUL。</Text>
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        {savedOnce ? <Button theme={theme} small icon="RotateCcw" label="现在重建" onPress={onRebuild} /> : null}
        <Button
          theme={theme}
          small
          variant="primary"
          label={updateRole.isPending ? "保存中…" : "保存 SOUL"}
          disabled={soul === role.soul || updateRole.isPending}
          onPress={() => updateRole.mutate({ projectId: project.id, roleKey, patch: { soul } }, { onSuccess: () => { setSavedOnce(true); toast.show("已保存。SOUL 在重建会话后生效。"); } })}
        />
      </View>
      {errorText(updateRole.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(updateRole.error)}</Text> : null}
    </View>
  );
}

function UsagePanel({ theme, compact, project, member: m, run }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member; run: Run | null }) {
  const s = useBaseStyles(theme, compact);
  const u = m.agent?.lastUsage ?? null;
  const n = (v: number | undefined) => (typeof v === "number" ? v.toLocaleString() : "—");
  const mine = run && m.roleKey ? run.roleUsage[m.roleKey] ?? null : null;
  const budget = m.roleKey ? project.roles[m.roleKey]?.budget : undefined;
  return (
    <View style={{ gap: 8 }}>
      <Text style={s.sectionTitle}>最近一轮</Text>
      {u ? (
        <>
          <KeyValue theme={theme} label="token" value={n(turnTokens(u))} />
          <KeyValue theme={theme} label="输入 / 其中缓存" value={`${n(u.inputTokens)} / ${n(u.cachedInputTokens)}`} />
          <KeyValue theme={theme} label="输出" value={n(u.outputTokens)} />
          <KeyValue theme={theme} label="成本" value={typeof u.totalCostUsd === "number" ? formatUsd(u.totalCostUsd) : "—"} />
        </>
      ) : (
        <Text style={s.muted}>{m.agent ? "这个会话还没有用量数据（还没跑过回合）。" : "会话已失效，没有用量数据。"}</Text>
      )}
      <Text style={s.sectionTitle}>{run ? `本次运行「${run.title}」累计` : "运行累计"}</Text>
      {!run ? <Text style={s.muted}>没有进行中的运行。</Text> : !m.roleKey ? <Text style={s.muted}>未担任角色的成员不计入运行。</Text> : (
        <>
          <KeyValue theme={theme} label="回合" value={String(mine?.turns ?? 0)} />
          <KeyValue theme={theme} label="token" value={`${formatTokens(mine?.tokens ?? 0)}${budget?.tokens ? ` / 预算 ${formatTokens(budget.tokens)}` : ""}`} />
          <KeyValue theme={theme} label="成本" value={`${formatUsd(mine?.costUsd ?? 0)}${budget?.costUsd ? ` / 预算 ${formatUsd(budget.costUsd)}` : ""}`} />
        </>
      )}
    </View>
  );
}

type CommandsResult = Awaited<ReturnType<ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>["commands"]>>;

function SkillsPanel({ theme, compact, project, member: m }: { theme: PluginTheme; compact: boolean; project: ProjectConfig; member: Member }) {
  const s = useBaseStyles(theme, compact);
  const paseo = usePaseo();
  const hasDownstream = m.roleKey ? Object.values(project.roles).some((r) => r.reportsTo === m.roleKey) : false;
  const tools = toolsForMember(hasDownstream);
  const load = useMutation({ mutationFn: async (): Promise<CommandsResult> => paseo.agents.ref(m.agent!.id).commands() });
  const commands = load.data?.commands ?? [];
  return (
    <View style={{ gap: 10 }}>
      <Text style={s.sectionTitle}>Team Workflow 注入的工具 · {m.roleKey ? tools.length : 0}</Text>
      {m.roleKey ? (
        tools.map((t) => (
          <View key={t.name} style={[s.row, { alignItems: "flex-start" }]}>
            <Badge theme={theme} label="工具" tone="accent" />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={s.mono}>{t.name}</Text>
              <Text style={s.muted}>{t.description}</Text>
            </View>
          </View>
        ))
      ) : (
        <Text style={s.muted}>未担任角色的成员不会被注入工具。</Text>
      )}
      <Text style={s.sectionTitle}>会话加载的技能与命令</Text>
      {!m.agent ? <Text style={s.muted}>会话已失效，无法读取。</Text> : null}
      {m.agent && !load.data && !load.isPending ? (
        <View style={{ gap: 6 }}>
          <Text style={s.muted}>向会话查询它实际加载的技能和斜杠命令。已关闭的会话会被唤醒一次，不发送消息、不消耗 token。</Text>
          <Button theme={theme} small icon="Search" label="读取" onPress={() => load.mutate()} />
        </View>
      ) : null}
      {load.isPending ? <Text style={s.muted}>读取中…</Text> : null}
      {errorText(load.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(load.error)}</Text> : null}
      {load.data?.error ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>会话未能列出：{load.data.error}</Text> : null}
      {load.data && !load.data.error && commands.length === 0 ? <Text style={s.muted}>这个会话没有报告任何技能或命令。</Text> : null}
      {commands.map((c) => (
        <View key={`${c.kind ?? "command"}:${c.name}`} style={[s.row, { alignItems: "flex-start" }]}>
          <Badge theme={theme} label={c.kind === "skill" ? "技能" : "命令"} tone={c.kind === "skill" ? "accent" : "muted"} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={s.mono}>{c.kind === "skill" ? c.name : `/${c.name.replace(/^\//, "")}`}{c.argumentHint ? ` ${c.argumentHint}` : ""}</Text>
            {c.description ? <Text style={s.muted} numberOfLines={2}>{c.description}</Text> : null}
          </View>
        </View>
      ))}
    </View>
  );
}
