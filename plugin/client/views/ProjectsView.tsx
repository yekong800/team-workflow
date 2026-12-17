import type { PluginTheme } from "@getpaseo/plugin";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { RegistryEntry } from "../../shared/model";
import { DEFAULT_MODULES, ROLE_TEMPLATES } from "../../shared/pipeline-template";
import { Badge, Button, Card, Empty, Section, useBaseStyles } from "../components";
import { errorText, useProjectMutations, useProjects } from "../hooks";

const MODULE_LABELS: Record<string, string> = { requirements: "需求 / 原型 / UI-UX", ios: "iOS 工程", android: "Android 工程", backend: "后台服务" };

export function ProjectsView({
  theme,
  compact,
  selectedId,
  onSelect,
}: {
  theme: PluginTheme;
  compact: boolean;
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const s = useBaseStyles(theme, compact);
  const projects = useProjects();
  const [adding, setAdding] = useState(false);

  return (
    <View style={s.pad}>
      <Section
        theme={theme}
        title="项目"
        trailing={<Button theme={theme} small icon="Plus" label={adding ? "收起" : "添加项目"} onPress={() => setAdding((v) => !v)} />}
      >
        {adding ? <SetupWizard theme={theme} compact={compact} onDone={(id) => { setAdding(false); onSelect(id); }} /> : null}
        {projects.isLoading ? <Empty theme={theme} text="加载中…" /> : null}
        {projects.data && projects.data.projects.length === 0 && !adding ? (
          <Empty theme={theme} text="还没有项目。点击「添加项目」，选择一个包含 iOS / Android / 后台 / 需求目录的根目录。" />
        ) : null}
        {projects.data?.projects.map((p) => (
          <ProjectRow key={p.id} theme={theme} entry={p} selected={p.id === selectedId} onPress={() => onSelect(p.id)} />
        ))}
      </Section>
    </View>
  );
}

function ProjectRow({ theme, entry, selected, onPress }: { theme: PluginTheme; entry: RegistryEntry; selected: boolean; onPress: () => void }) {
  const { remove } = useProjectMutations();
  return (
    <Pressable accessibilityRole="button" onPress={onPress}>
      <Card theme={theme} selected={selected}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{entry.name}</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "Menlo" }} numberOfLines={1}>
              {entry.rootPath}
            </Text>
          </View>
          {selected ? <Badge theme={theme} label="当前" tone="accent" /> : null}
          <Button theme={theme} small variant="ghost" icon="Trash2" label="移除" onPress={() => remove.mutate({ projectId: entry.id, deleteFiles: false })} />
        </View>
      </Card>
    </Pressable>
  );
}

function SetupWizard({ theme, compact, onDone }: { theme: PluginTheme; compact: boolean; onDone: (projectId: string) => void }) {
  const s = useBaseStyles(theme, compact);
  const { scan, init } = useProjectMutations();
  const [rootPath, setRootPath] = useState("");
  const [name, setName] = useState("");
  const [modules, setModules] = useState<Record<string, string>>({});
  const [withLead, setWithLead] = useState(true);

  const scanned = scan.data;
  const moduleKeys = Object.keys(DEFAULT_MODULES);

  const runScan = () => {
    scan.mutate(
      { rootPath: rootPath.trim() },
      { onSuccess: (r) => setModules(Object.fromEntries(moduleKeys.map((k) => [k, r.suggestions[k] ?? ""]))) },
    );
  };

  const canInit = scanned?.exists && Object.values(modules).some((v) => v.trim()) && modules.requirements?.trim();

  return (
    <Card theme={theme}>
      <Text style={s.title}>初始化项目</Text>
      <Text style={s.muted}>输入项目根目录的绝对路径，插件会扫描子目录并建议每个模块的映射。角色 Agent 在下一步（团队视图）创建。</Text>
      <View style={{ gap: 6 }}>
        <Text style={s.sectionTitle}>根目录</Text>
        <View style={s.row}>
          <TextInput
            value={rootPath}
            onChangeText={setRootPath}
            placeholder="/Users/me/projects/my-app"
            placeholderTextColor={theme.colors.foregroundMuted}
            autoCapitalize="none"
            autoCorrect={false}
            style={[s.input, { flex: 1 }]}
            onSubmitEditing={runScan}
          />
          <Button theme={theme} label={scan.isPending ? "扫描中…" : "扫描"} icon="FolderSearch" onPress={runScan} disabled={!rootPath.trim() || scan.isPending} />
        </View>
        {errorText(scan.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(scan.error)}</Text> : null}
        {scanned && !scanned.exists ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>目录不存在：{scanned.rootPath}</Text> : null}
      </View>

      {scanned?.exists ? (
        <View style={{ gap: 10 }}>
          {scanned.alreadyInitialized ? <Badge theme={theme} label="该目录已初始化，将更新模块映射" tone="warning" /> : null}
          <View style={{ gap: 6 }}>
            <Text style={s.sectionTitle}>项目名称</Text>
            <TextInput value={name} onChangeText={setName} placeholder={scanned.rootPath.split("/").pop() ?? ""} placeholderTextColor={theme.colors.foregroundMuted} style={s.input} />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={s.sectionTitle}>模块目录（留空则不启用该模块及其角色）</Text>
            {moduleKeys.map((key) => (
              <View key={key} style={[s.row, { alignItems: "flex-start" }]}>
                <View style={{ width: compact ? 110 : 150, paddingTop: 8 }}>
                  <Text style={s.body}>{MODULE_LABELS[key] ?? key}</Text>
                  <Text style={s.muted}>{Object.values(ROLE_TEMPLATES).filter((r) => r.module === key).map((r) => r.name).join("、")}</Text>
                </View>
                <TextInput
                  value={modules[key] ?? ""}
                  onChangeText={(v) => setModules((m) => ({ ...m, [key]: v }))}
                  placeholder={DEFAULT_MODULES[key]?.dir}
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[s.input, { flex: 1 }]}
                />
              </View>
            ))}
            <View style={s.wrap}>
              {scanned.directories.map((d) => (
                <Badge key={d} theme={theme} label={d} mono />
              ))}
              {scanned.directories.length === 0 ? <Text style={s.muted}>根目录下没有子目录，模块目录将在需要时创建。</Text> : null}
            </View>
          </View>
          <View style={{ gap: 6 }}>
            <Text style={s.sectionTitle}>编排方式</Text>
            <View style={s.wrap}>
              <Button theme={theme} small variant={withLead ? "primary" : "default"} label="项目负责人派发（推荐）" onPress={() => setWithLead(true)} />
              <Button theme={theme} small variant={!withLead ? "primary" : "default"} label="插件按阶段托管" onPress={() => setWithLead(false)} />
            </View>
            <Text style={s.muted}>{withLead ? "增加一个「项目负责人」角色：它读各角色的汇报，决定下一步并派任务。" : "没有负责人，插件按阶段依赖自动派发；适合固定流程。"}</Text>
          </View>
          {errorText(init.error) ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{errorText(init.error)}</Text> : null}
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button
              theme={theme}
              variant="primary"
              icon="Check"
              label={init.isPending ? "写入中…" : "创建项目配置"}
              disabled={!canInit || init.isPending}
              onPress={() =>
                init.mutate(
                  {
                    rootPath: scanned.rootPath,
                    name: name.trim() || undefined,
                    modules: Object.fromEntries(Object.entries(modules).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()])),
                    lead: withLead,
                  },
                  { onSuccess: (r) => onDone(r.project.id) },
                )
              }
            />
          </View>
        </View>
      ) : null}
    </Card>
  );
}
