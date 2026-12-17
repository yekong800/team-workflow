import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, type ReactNode } from "react";
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from "react-native";

export type Tone = "muted" | "accent" | "success" | "warning" | "danger";

export function toneColor(theme: PluginTheme, tone: Tone): string {
  switch (tone) {
    case "accent":
      return theme.colors.accent;
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    default:
      return theme.colors.foregroundMuted;
  }
}

/** Common text and surface styles derived from the host theme. */
export function useBaseStyles(theme: PluginTheme, compact: boolean) {
  return useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 } as ViewStyle,
      pad: { padding: compact ? 12 : 20, gap: compact ? 10 : 14 } as ViewStyle,
      title: { color: theme.colors.foreground, fontSize: compact ? 16 : 18, fontWeight: "600" } as TextStyle,
      subtitle: { color: theme.colors.foregroundMuted, fontSize: 12 } as TextStyle,
      body: { color: theme.colors.foreground, fontSize: 13, lineHeight: 19 } as TextStyle,
      muted: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 17 } as TextStyle,
      mono: { color: theme.colors.foregroundMuted, fontSize: 11, fontFamily: "Menlo" } as TextStyle,
      sectionTitle: { color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.6, textTransform: "uppercase" } as TextStyle,
      card: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 10, padding: 12, gap: 8 } as ViewStyle,
      row: { flexDirection: "row", alignItems: "center", gap: 8 } as ViewStyle,
      wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 } as ViewStyle,
      input: {
        color: theme.colors.foreground,
        backgroundColor: theme.colors.surface2,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 13,
      } as TextStyle,
      divider: { height: 1, backgroundColor: theme.colors.border } as ViewStyle,
    }),
    [theme, compact],
  );
}

export function Button({
  theme,
  label,
  onPress,
  variant = "default",
  disabled,
  icon,
  small,
  iconOnly,
  style,
}: {
  theme: PluginTheme;
  /** Also the accessibility label, so it stays required when only the icon shows. */
  label: string;
  onPress: () => void;
  variant?: "default" | "primary" | "danger" | "ghost";
  disabled?: boolean;
  icon?: string;
  small?: boolean;
  iconOnly?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const bg =
    variant === "primary" ? theme.colors.accent : variant === "ghost" ? "transparent" : theme.colors.surface2;
  const fg = variant === "primary" ? theme.colors.accentForeground : variant === "danger" ? theme.colors.statusDanger : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: small ? 8 : 12,
          paddingVertical: small ? 5 : 8,
          borderRadius: 8,
          backgroundColor: bg,
          borderWidth: variant === "ghost" ? 0 : 1,
          borderColor: variant === "primary" ? theme.colors.accent : theme.colors.border,
          opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={small ? 12 : 14} color={fg} /> : null}
      {iconOnly && icon ? null : <Text style={{ color: fg, fontSize: small ? 12 : 13, fontWeight: "500" }}>{label}</Text>}
    </Pressable>
  );
}

export function Badge({ theme, label, tone = "muted", mono }: { theme: PluginTheme; label: string; tone?: Tone; mono?: boolean }) {
  const color = toneColor(theme, tone);
  return (
    <View
      style={{
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: tone === "muted" ? theme.colors.border : color,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text style={{ color: tone === "muted" ? theme.colors.foregroundMuted : color, fontSize: 10.5, fontFamily: mono ? "Menlo" : undefined }}>{label}</Text>
    </View>
  );
}

export function Dot({ theme, tone }: { theme: PluginTheme; tone: Tone }) {
  return <View style={{ width: 7, height: 7, borderRadius: 999, backgroundColor: toneColor(theme, tone) }} />;
}

export function Card({ theme, children, style, selected }: { theme: PluginTheme; children: ReactNode; style?: StyleProp<ViewStyle>; selected?: boolean }) {
  return (
    <View
      style={[
        {
          backgroundColor: theme.colors.surface1,
          borderColor: selected ? theme.colors.accent : theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 12,
          gap: 8,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function Section({ theme, title, children, trailing }: { theme: PluginTheme; title: string; children: ReactNode; trailing?: ReactNode }) {
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.6 }}>{title}</Text>
        {trailing}
      </View>
      {children}
    </View>
  );
}

export function Empty({ theme, text }: { theme: PluginTheme; text: string }) {
  return (
    <View style={{ padding: 24, alignItems: "center" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, textAlign: "center" }}>{text}</Text>
    </View>
  );
}

export function Bar({ theme, ratio, tone = "accent" }: { theme: PluginTheme; ratio: number; tone?: Tone }) {
  const pct = Math.max(0, Math.min(1, ratio));
  return (
    <View style={{ height: 4, borderRadius: 999, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
      <View style={{ width: `${pct * 100}%`, height: 4, backgroundColor: toneColor(theme, tone) }} />
    </View>
  );
}

export function KeyValue({ theme, label, value }: { theme: PluginTheme; label: string; value: string }) {
  return (
    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: 12, flexShrink: 1, textAlign: "right" }}>{value}</Text>
    </View>
  );
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDuration(from: string | undefined, to: string | undefined): string {
  if (!from) return "—";
  const ms = (to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1) return "<1 分钟";
  if (min < 60) return `${min} 分钟`;
  return `${Math.floor(min / 60)} 小时 ${min % 60} 分`;
}
