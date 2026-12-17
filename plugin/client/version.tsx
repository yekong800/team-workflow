import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { versionState, versionUpdate, type VersionState } from "../shared/version";
import { Button, Card, useBaseStyles } from "./components";

const KEY = ["tw", "version"];
const DAY = 24 * 3600_000;

function useVersion(refetchMs: number) {
  const get = useRpc(versionState);
  return useQuery({
    queryKey: KEY,
    queryFn: () => get({}),
    // While an update runs the plugin restarts; keep polling quickly until it settles.
    refetchInterval: (q) => ((q.state.data as VersionState | undefined)?.update?.state === "running" ? 3000 : refetchMs),
    retry: true,
  });
}

function timeAgo(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "刚刚";
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)} 分钟前`;
  if (ms < DAY) return `${Math.floor(ms / 3600_000)} 小时前`;
  return `${Math.floor(ms / DAY)} 天前`;
}

function Notice({ theme, tone, children }: { theme: PluginTheme; tone: "info" | "success" | "warning" | "danger"; children: string }) {
  const color =
    tone === "success" ? theme.colors.statusSuccess : tone === "warning" ? theme.colors.statusWarning : tone === "danger" ? theme.colors.statusDanger : theme.colors.accent;
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, backgroundColor: theme.colors.surface1 }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, lineHeight: 18 }}>{children}</Text>
    </View>
  );
}

const SOURCE_LABEL: Record<VersionState["install"]["kind"], string> = { git: "GitHub 发布", directory: "本地目录（开发）", npm: "npm", unknown: "未知" };

/** Header pill: current version, or the newer release when there is one. */
export function VersionChip({ theme, active, onPress }: { theme: PluginTheme; active: boolean; onPress: () => void }) {
  const v = useVersion(10 * 60_000).data;
  if (!v) return null;
  const running = v.update?.state === "running";
  const fresh = v.updateAvailable && !running;
  const label = running ? `更新中 → ${v.update!.target}` : fresh ? `新版本 ${v.latest!.tag}` : `v${v.current}`;
  const fg = fresh ? theme.colors.accentForeground : theme.colors.foregroundMuted;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`版本：${label}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 10,
        minHeight: 26,
        borderRadius: 13,
        borderWidth: 1,
        borderColor: fresh || active ? theme.colors.accent : theme.colors.border,
        backgroundColor: fresh ? theme.colors.accent : theme.colors.surface1,
        opacity: pressed ? 0.8 : 1,
      })}
    >
      {running ? <ActivityIndicator size="small" color={fg} /> : null}
      <Text style={{ fontSize: 12, color: fg, fontWeight: fresh ? "500" : undefined }}>{label}</Text>
    </Pressable>
  );
}

/** 版本与更新（CR-003）：installed vs latest release, release notes, and a confirmed one-click update. */
export function VersionView({ theme, compact, onBack }: { theme: PluginTheme; compact: boolean; onBack: () => void }) {
  const s = useBaseStyles(theme, compact);
  const qc = useQueryClient();
  const v = useVersion(60_000);
  const get = useRpc(versionState);
  const update = useRpc(versionUpdate);
  const [confirming, setConfirming] = useState(false);
  const refresh = useMutation({ mutationFn: () => get({ refresh: true }), onSuccess: (d) => qc.setQueryData(KEY, d) });
  const doUpdate = useMutation({
    mutationFn: (tag: string) => update({ tag }),
    onSuccess: () => {
      setConfirming(false);
      void qc.invalidateQueries({ queryKey: KEY });
    },
  });

  const d = v.data;
  const running = d?.update?.state === "running";
  const recent = d?.update && d.update.state !== "running" && d.update.finishedAt && Date.now() - Date.parse(d.update.finishedAt) < DAY ? d.update : null;

  return (
    <View style={[s.pad, { maxWidth: 720, gap: 12 }]}>
      <View style={s.row}>
        <Button theme={theme} label="返回" icon="ChevronLeft" small onPress={onBack} />
      </View>
      {v.isLoading ? <Text style={s.muted}>加载中…</Text> : null}
      {/* During an update the plugin restarts and the call fails for a moment; that is expected. */}
      {v.error && !d ? <Notice theme={theme} tone="danger">{String((v.error as Error).message ?? v.error)}</Notice> : null}
      {d ? (
        <>
          <Card theme={theme} style={{ gap: 6 }}>
            <View style={[s.row, { justifyContent: "space-between" }]}>
              <Text style={s.sectionTitle}>当前版本</Text>
              <Button theme={theme} label="检查更新" icon="RefreshCw" small disabled={refresh.isPending || running} onPress={() => refresh.mutate()} />
            </View>
            <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "600" }}>{`v${d.current}`}</Text>
            <Text style={s.muted}>
              {`安装来源：${SOURCE_LABEL[d.install.kind]}${d.install.revision ? ` · 提交 ${d.install.revision.slice(0, 7)}` : ""}`}
            </Text>
            <Text style={s.muted}>
              {d.latest ? `最新发布：${d.latest.tag}` : "最新发布：未知"}
              {d.checkedAt ? ` · ${timeAgo(d.checkedAt)}检查` : ""}
            </Text>
            {d.checkError ? <Notice theme={theme} tone="warning">{`${d.checkError}。稍后再点「检查更新」。`}</Notice> : null}
          </Card>

          {running ? (
            <Notice theme={theme} tone="info">
              {`正在更新到 ${d.update!.target}：Paseo 正在下载并安装依赖，约 1–2 分钟。完成后 team-workflow 会自动重启，期间不派发、不监控运行。`}
            </Notice>
          ) : null}
          {recent?.state === "done" ? <Notice theme={theme} tone="success">{`已从 ${recent.from} 更新到 ${recent.target}。界面没有变化的话，重新加载 App。`}</Notice> : null}
          {recent?.state === "failed" ? <Notice theme={theme} tone="danger">{recent.message ?? "更新失败。"}</Notice> : null}

          {d.updateAvailable && !running ? (
            <Card theme={theme} style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{`新版本 ${d.latest!.tag}`}</Text>
              {d.latest!.notes ? (
                <Text style={s.body}>{d.latest!.notes.replace(/^## /gm, "")}</Text>
              ) : (
                <Text style={s.muted}>这个版本没有附更新说明。</Text>
              )}
              {!d.canUpdate ? (
                <Notice theme={theme} tone="warning">{d.cannotUpdateReason ?? "当前安装方式不支持在线更新。"}</Notice>
              ) : confirming ? (
                <>
                  <Notice theme={theme} tone="warning">
                    更新会影响这台电脑上所有使用 team-workflow 的人：插件重启约 1–2 分钟，期间不派发、不监控运行；已打开的会话会在下次空闲时重新打开。项目配置、成员绑定、运行状态和事件都保留。
                  </Notice>
                  <View style={s.wrap}>
                    <Button theme={theme} label={`确认更新到 ${d.latest!.tag}`} variant="primary" disabled={doUpdate.isPending} onPress={() => doUpdate.mutate(d.latest!.tag)} />
                    <Button theme={theme} label="取消" onPress={() => setConfirming(false)} />
                  </View>
                </>
              ) : (
                <View style={s.wrap}>
                  <Button theme={theme} label={`更新到 ${d.latest!.tag}`} variant="primary" icon="Download" onPress={() => setConfirming(true)} />
                </View>
              )}
              {doUpdate.error ? <Notice theme={theme} tone="danger">{String((doUpdate.error as Error).message ?? doUpdate.error)}</Notice> : null}
            </Card>
          ) : null}

          {!d.updateAvailable && d.latest && !running ? (
            <Notice theme={theme} tone="success">{`已是最新版本（${d.latest.tag}）。每 6 小时自动检查一次。`}</Notice>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
