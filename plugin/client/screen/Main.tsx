import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Badge, Empty, useBaseStyles } from "../components";
import { useProject, useProjects, useRuns } from "../hooks";
import { BugsView } from "../views/BugsView";
import { FeaturesView } from "../views/FeaturesView";
import { MonitorView } from "../views/MonitorView";
import { OrchestrateView } from "../views/OrchestrateView";
import { PipelineView } from "../views/PipelineView";
import { ProjectsView } from "../views/ProjectsView";
import { SettingsView } from "../views/SettingsView";
import { SkillsView } from "../views/SkillsView";
import { TeamView } from "../views/TeamView";
import { VersionChip, VersionView } from "../version";

type ViewId = "projects" | "team" | "orchestrate" | "pipeline" | "skills" | "features" | "bugs" | "monitor" | "settings" | "version";

const NAV: { id: ViewId; label: string; icon: string; group: string }[] = [
  { id: "projects", label: "项目", icon: "FolderKanban", group: "工作区" },
  { id: "team", label: "团队", icon: "Users", group: "成员" },
  { id: "orchestrate", label: "编排", icon: "Network", group: "成员" },
  { id: "pipeline", label: "流水线", icon: "Workflow", group: "成员" },
  { id: "skills", label: "技能库", icon: "Sparkles", group: "资源" },
  { id: "features", label: "需求", icon: "ListChecks", group: "运行时" },
  { id: "bugs", label: "Bug", icon: "Bug", group: "运行时" },
  { id: "monitor", label: "运行监控", icon: "Activity", group: "运行时" },
  { id: "settings", label: "设置", icon: "Settings", group: "运行时" },
];

export function MainScreen({ theme, layout, params, navigation }: PluginScreenProps) {
  const compact = layout.compact;
  const s = useBaseStyles(theme, compact);
  const initialView = typeof params.view === "string" ? (params.view as ViewId) : "projects";
  const [view, setView] = useState<ViewId>(NAV.some((n) => n.id === initialView) ? initialView : "projects");
  const [backTo, setBackTo] = useState<ViewId>("projects");
  const [projectId, setProjectId] = useState<string | null>(typeof params.projectId === "string" ? params.projectId : null);
  const [runId, setRunId] = useState<string | null>(null);

  const projects = useProjects();
  const project = useProject(projectId);
  const runs = useRuns(projectId);

  // Default to the most recent project once the registry loads.
  useEffect(() => {
    if (projectId === null && projects.data?.projects.length) setProjectId(projects.data.projects[0]!.id);
    if (projectId && projects.data && !projects.data.projects.some((p) => p.id === projectId)) setProjectId(projects.data.projects[0]?.id ?? null);
  }, [projects.data, projectId]);

  const runList = runs.data?.runs ?? [];
  const activeRun = useMemo(() => runList.find((r) => r.id === runId) ?? runList.find((r) => r.status === "running" || r.status === "paused" || r.status === "needs_human") ?? runList[0] ?? null, [runList, runId]);
  const config = project.data?.project ?? null;
  const busy = config && activeRun ? Object.values(activeRun.stages).filter((st) => st.status === "running").length : 0;

  const subtitle = useMemo(() => {
    switch (view) {
      case "projects":
        return `${projects.data?.projects.length ?? 0} 个项目`;
      case "team":
        return config ? `${Object.keys(config.roles).length} 个角色 · ${busy} 个正在工作` : "";
      case "skills":
        return "本机与项目技能 · 成员会话加载情况";
      case "orchestrate":
        return config ? `${Object.keys(config.roles).length} 个节点 · ${Object.values(config.roles).filter((r) => r.reportsTo && config.roles[r.reportsTo]).length} 条汇报线` : "";
      case "pipeline":
        return config ? `${config.pipeline.stages.filter((st) => st.enabled).length} 个阶段 · 循环上限 ${config.pipeline.maxLoops}` : "";
      case "features":
        return `${runList.length} 个需求 · ${runList.filter((r) => r.status === "running").length} 个进行中`;
      case "bugs":
        return activeRun ? `${activeRun.bugs.filter((b) => b.status === "open" || b.status === "reopened").length} 条待修` : "";
      case "monitor":
        return activeRun ? `「${activeRun.title}」· 第 ${activeRun.loop} 轮` : "暂无运行";
      case "version":
        return "当前版本 · 新版本检查 · 在线更新";
      default:
        return "运行时默认值 · 预算 · 存储";
    }
  }, [view, projects.data, config, busy, runList, activeRun]);

  const needsProject = view !== "projects" && view !== "settings" && view !== "version";

  const body = (() => {
    if (view === "projects") return <ProjectsView theme={theme} compact={compact} selectedId={projectId} onSelect={(id) => { setProjectId(id); setView("team"); }} />;
    if (view === "settings") return <SettingsView theme={theme} compact={compact} />;
    if (view === "version") return <VersionView theme={theme} compact={compact} onBack={() => setView(backTo)} />;
    if (!projectId) return <Empty theme={theme} text="先在「项目」里添加一个项目" />;
    if (project.isLoading) return <Empty theme={theme} text="加载项目…" />;
    if (!config) return <Empty theme={theme} text={project.data?.error ?? "该项目的 .team-workflow/project.json 不存在，请在「项目」里重新初始化。"} />;
    switch (view) {
      case "team":
        return <TeamView theme={theme} compact={compact} project={config} runs={runList} navigation={navigation} />;
      case "skills":
        return <SkillsView theme={theme} compact={compact} project={config} />;
      case "orchestrate":
        return <OrchestrateView theme={theme} compact={compact} project={config} runs={runList} />;
      case "pipeline":
        return <PipelineView theme={theme} compact={compact} project={config} run={activeRun} />;
      case "features":
        return <FeaturesView theme={theme} compact={compact} project={config} runs={runList} selectedRunId={runId} onSelectRun={setRunId} onGoTeam={() => setView("team")} />;
      case "bugs":
        return <BugsView theme={theme} compact={compact} project={config} run={activeRun} />;
      case "monitor":
        return <MonitorView theme={theme} compact={compact} project={config} runs={runList} run={activeRun} />;
      default:
        return null;
    }
  })();

  const nav = (
    <View style={compact ? { flexDirection: "row", gap: 4, paddingHorizontal: 8, paddingVertical: 6 } : { width: 170, paddingVertical: 10, paddingHorizontal: 8, gap: 2, borderRightWidth: 1, borderRightColor: theme.colors.border }}>
      {NAV.map((item, i) => {
        const on = view === item.id;
        const groupStart = !compact && (i === 0 || NAV[i - 1]!.group !== item.group);
        return (
          <View key={item.id}>
            {groupStart ? <Text style={[s.sectionTitle, { paddingHorizontal: 8, paddingTop: i === 0 ? 0 : 10, paddingBottom: 4 }]}>{item.group}</Text> : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={item.label}
              onPress={() => setView(item.id)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: compact ? 8 : 8, paddingVertical: 6, borderRadius: 7, backgroundColor: on ? theme.colors.surface2 : "transparent" }}
            >
              <Icon name={item.icon} size={14} color={on ? theme.colors.foreground : theme.colors.foregroundMuted} />
              {!compact || on ? <Text style={{ color: on ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 12.5 }}>{item.label}</Text> : null}
            </Pressable>
          </View>
        );
      })}
    </View>
  );

  return (
    <View style={[s.screen, { flexDirection: compact ? "column" : "row" }]}>
      {compact ? <ScrollView horizontal style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>{nav}</ScrollView> : nav}
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: compact ? 12 : 20, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
          <View style={{ flex: 1 }}>
            <Text style={s.title}>{view === "version" ? "版本与更新" : NAV.find((n) => n.id === view)?.label}</Text>
            <Text style={s.subtitle}>{subtitle}</Text>
          </View>
          {needsProject && config ? <Badge theme={theme} label={config.name} tone="accent" /> : null}
          {needsProject && activeRun && (view === "bugs" || view === "monitor" || view === "pipeline") ? <Badge theme={theme} label={activeRun.title} /> : null}
          <VersionChip
            theme={theme}
            active={view === "version"}
            onPress={() => {
              if (view !== "version") setBackTo(view);
              setView("version");
            }}
          />
        </View>
        <ScrollView style={{ flex: 1 }}>{body}</ScrollView>
      </View>
    </View>
  );
}
