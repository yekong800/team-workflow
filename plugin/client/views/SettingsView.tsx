import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { settings, type Settings } from "../../shared/settings";
import { useBaseStyles } from "../components";

export function SettingsView({ theme, compact }: { theme: PluginTheme; compact: boolean }) {
  const s = useBaseStyles(theme, compact);
  const state = useSettings(settings);

  if (state.status === "loading") return <View style={s.pad}><Text style={s.muted}>加载设置…</Text></View>;
  if (state.status === "error" || state.status === "invalid") {
    return (
      <View style={s.pad}>
        <Text style={{ color: theme.colors.statusDanger }}>{state.error}</Text>
        {state.status === "invalid" ? <Text style={s.muted} onPress={() => void state.reset()}>点击恢复默认值</Text> : null}
      </View>
    );
  }

  const values = state.values;
  const save = (patch: Partial<Settings>) => void state.save({ ...values, ...patch }, state.revision);
  const number = (key: keyof Settings, text: string, integer = true) => {
    const n = integer ? Number.parseInt(text, 10) : Number.parseFloat(text);
    if (Number.isFinite(n) && n >= 0) save({ [key]: n } as Partial<Settings>);
  };

  return (
    <View style={{ gap: 4 }}>
      <SettingsSection title="运行时">
        <SettingsCard>
          <SettingsInput label="默认模型" hint="新建角色时使用的 provider/model" initialValue={values.defaultProvider} onChangeText={(t) => t.trim() && save({ defaultProvider: t.trim() })} />
          <SettingsInput label="默认循环上限" hint="新项目的修复 / 回归循环次数上限" initialValue={String(values.defaultMaxLoops)} onChangeText={(t) => number("defaultMaxLoops", t)} />
          <SettingsInput label="阶段超时（分钟）" hint="任务或阶段超过这么久没有汇报或进展时，在事件流里提醒（不会自动中止）" initialValue={String(values.stageTimeoutMin)} onChangeText={(t) => number("stageTimeoutMin", t)} />
          <SettingsSwitch label="PRD 需人工确认" hint="新项目的需求阶段默认设置为人工门禁" value={values.requirePrdApproval} onValueChange={(v) => save({ requirePrdApproval: v })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="预算与告警">
        <SettingsCard>
          <SettingsInput label="单次运行 token 上限" hint="0 表示不限制" initialValue={String(values.budgetTokensPerRun)} onChangeText={(t) => number("budgetTokensPerRun", t)} />
          <SettingsInput label="单次运行成本上限（USD）" hint="0 表示不限制" initialValue={String(values.budgetCostUsdPerRun)} onChangeText={(t) => number("budgetCostUsdPerRun", t, false)} />
          <SettingsSwitch label="超预算时暂停" hint="关闭时只在事件流中告警" value={values.pauseOnBudget} onValueChange={(v) => save({ pauseOnBudget: v })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="存储">
        <SettingsCard>
          <SettingsSwitch label="运行状态不进 git" hint="在 .team-workflow/.gitignore 中忽略 runs/ 与 events/，只提交 project.json" value={values.gitignoreRuntimeState} onValueChange={(v) => save({ gitignoreRuntimeState: v })} />
        </SettingsCard>
      </SettingsSection>
      {state.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12, padding: 12 }}>{state.saveError}</Text> : null}
    </View>
  );
}
