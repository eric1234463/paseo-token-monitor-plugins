import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  CapabilityEntry,
  ConfidenceLevel,
  MetricCoverage,
  ProfileSnapshot,
} from "../shared/profiler";

export type ClientMetricRecord = ProfileSnapshot["overview"]["window"]["used"];

export type ProfilerTheme = PluginButtonContentProps["theme"];

export type ProfilerUiStatusKind =
  | "loading"
  | "no_events"
  | "no_matching_patterns"
  | "unsupported_provider"
  | "denied_source"
  | "stale_snapshot"
  | "partial_scan";

export function themeSuccessColor(theme: ProfilerTheme): string {
  const colors = theme.colors as ProfilerTheme["colors"] & { statusSuccess?: string };
  return colors.statusSuccess ?? colors.accent;
}

export function themeSurface0(theme: ProfilerTheme): string {
  const colors = theme.colors as ProfilerTheme["colors"] & { surface0?: string };
  return colors.surface0 ?? colors.surface1;
}

export function formatTokenCount(value: number | null, estimated = false): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "Not provided";
  const rounded = Math.round(value);
  if (rounded === 0) return "0";
  return `${estimated ? "~" : ""}${rounded.toLocaleString("en-US")}`;
}

export function formatMetricValue(metric: ClientMetricRecord): string {
  if (metric.value === null || !Number.isFinite(metric.value) || metric.value < 0) {
    return metric.coverage === "unavailable" ? "Unavailable" : "Not provided";
  }
  if (metric.unit === "percent") return `${metric.value.toFixed(1)}%`;
  if (metric.unit === "usd") return `$${metric.value.toFixed(4)}`;
  if (metric.unit === "ms") return `${Math.round(metric.value).toLocaleString("en-US")} ms`;
  if (metric.unit === "ratio") return `${metric.value.toFixed(2)}x`;
  return formatTokenCount(metric.value, metric.quality === "estimated");
}

export function formatMetricWithUnits(metric: ClientMetricRecord, suffix = "tokens"): string {
  const base = formatMetricValue(metric);
  if (metric.value === null) return base;
  if (metric.unit === "tokens") return `${base} ${suffix}`;
  return base;
}

export function confidenceText(confidence: ConfidenceLevel): string {
  if (confidence === "high") return "High confidence";
  if (confidence === "medium") return "Medium confidence";
  return "Low confidence";
}

export function coverageText(status: MetricCoverage): string {
  if (status === "complete") return "Complete";
  if (status === "partial") return "Partial";
  return "Unavailable";
}

export function toneColor(theme: ProfilerTheme, tone: "neutral" | "accent" | "success" | "warning" | "danger"): string {
  if (tone === "accent") return theme.colors.accent;
  if (tone === "success") return themeSuccessColor(theme);
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

export function BadgeTag({
  text,
  tone = "neutral",
  theme,
}: {
  text: string;
  tone?: "neutral" | "accent" | "success" | "warning" | "danger";
  theme: ProfilerTheme;
}) {
  const color = tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone);
  return (
    <View
      style={{
        paddingHorizontal: 8,
        paddingVertical: 3,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

export function SectionCard({
  title,
  trailing,
  theme,
  children,
}: {
  title?: string;
  trailing?: ReactNode;
  theme: ProfilerTheme;
  children: ReactNode;
}) {
  return (
    <View
      style={{
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      {title || trailing ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {title ? (
            <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>
              {title}
            </Text>
          ) : null}
          {trailing}
        </View>
      ) : null}
      {children}
    </View>
  );
}

export function MetricRow({
  label,
  value,
  note,
  compact,
  theme,
  valueTone = "default",
  prominent = false,
}: {
  label: string;
  value: string;
  note?: string | null;
  compact: boolean;
  theme: ProfilerTheme;
  valueTone?: "default" | "muted" | "warning" | "danger" | "accent";
  prominent?: boolean;
}) {
  const color = valueTone === "muted"
    ? theme.colors.foregroundMuted
    : valueTone === "warning"
      ? theme.colors.statusWarning
      : valueTone === "danger"
        ? theme.colors.statusDanger
        : valueTone === "accent"
          ? theme.colors.accent
          : theme.colors.foreground;
  return (
    <View style={{ gap: 2 }}>
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compact ? "flex-start" : "baseline",
          gap: compact ? 2 : 12,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, flexShrink: 1 }}>{label}</Text>
        <Text
          style={{
            color,
            fontSize: prominent ? 17 : 14,
            fontWeight: prominent ? "700" : "600",
            fontVariant: ["tabular-nums"],
            textAlign: compact ? "left" : "right",
            flexShrink: 1,
          }}
        >
          {value}
        </Text>
      </View>
      {note ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{note}</Text> : null}
    </View>
  );
}

export function ProfilerProgressBar({
  label,
  pct,
  valueText,
  barColor,
  theme,
}: {
  label: string;
  pct: number | null;
  valueText: string;
  barColor: string;
  theme: ProfilerTheme;
}) {
  const clamped = pct === null || !Number.isFinite(pct) ? null : Math.max(0, Math.min(100, pct));
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={
        clamped === null
          ? { text: valueText }
          : { min: 0, max: 100, now: clamped, text: valueText }
      }
      style={{ height: 8, borderRadius: 4, backgroundColor: theme.colors.surface2, overflow: "hidden" }}
    >
      {clamped === null || clamped <= 0 ? null : (
        <View style={{ height: 8, width: `${clamped}%`, backgroundColor: barColor }} />
      )}
    </View>
  );
}

export function StateBanner({
  tone,
  title,
  detail,
  theme,
}: {
  tone: "info" | "warning" | "danger";
  title: string;
  detail?: string | null;
  theme: ProfilerTheme;
}) {
  const color = tone === "danger"
    ? theme.colors.statusDanger
    : tone === "warning"
      ? theme.colors.statusWarning
      : theme.colors.foreground;
  return (
    <View
      accessibilityRole={tone === "info" ? undefined : "alert"}
      style={{
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: tone === "info" ? theme.colors.border : color,
        backgroundColor: theme.colors.surface2,
        gap: 4,
      }}
    >
      <Text style={{ color, fontSize: 14, fontWeight: "600" }}>
        {title}
      </Text>
      {detail ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{detail}</Text> : null}
    </View>
  );
}

export function deriveDiagnosticStates(snapshot: ProfileSnapshot, isPending: boolean): ProfilerUiStatusKind[] {
  const states: ProfilerUiStatusKind[] = [];
  if (isPending) states.push("loading");
  const caps: Array<[string, CapabilityEntry]> = [
    ["window", snapshot.capabilities.window],
    ["native usage", snapshot.capabilities.nativeUsage],
    ["timeline", snapshot.capabilities.timeline],
    ["commands", snapshot.capabilities.commands],
    ["persistence", snapshot.capabilities.persistence],
  ];
  if (caps.some(([, entry]) => entry.status === "denied")) states.push("denied_source");
  if (snapshot.capabilities.nativeUsage.status === "unsupported" || snapshot.overview.provider === null) {
    states.push("unsupported_provider");
  }
  if (snapshot.overview.window.stale) states.push("stale_snapshot");
  if (
    snapshot.coverage.status === "partial" ||
    snapshot.coverage.truncated ||
    snapshot.coverage.incompletePages ||
    snapshot.coverage.unknownBoundary ||
    snapshot.coverage.missingSummary
  ) {
    states.push("partial_scan");
  }
  if (
    snapshot.coverage.scannedItems === 0 &&
    (snapshot.consumption?.byTurn.length ?? 0) === 0 &&
    (snapshot.context?.categories.length ?? 0) === 0
  ) {
    states.push("no_events");
  }
  return states;
}

export function DiagnosticBanners({
  snapshot,
  isPending,
  isError,
  errorMessage,
  theme,
}: {
  snapshot: ProfileSnapshot | null;
  isPending: boolean;
  isError: boolean;
  errorMessage?: string | null;
  theme: ProfilerTheme;
}) {
  if (isPending && !snapshot) {
    return (
      <StateBanner
        tone="info"
        title="Loading profiler snapshot"
        detail="Scanning local timeline and authorized session logs…"
        theme={theme}
      />
    );
  }
  if (isError && !snapshot) {
    return (
      <StateBanner
        tone="warning"
        title="Could not refresh profiler"
        detail={errorMessage ? `${errorMessage} · Missing or denied sources never substitute zero.` : "Try Refresh. Missing or denied sources never substitute zero."}
        theme={theme}
      />
    );
  }
  if (!snapshot) return null;

  const states = deriveDiagnosticStates(snapshot, isPending);
  const deniedCaps = (Object.entries(snapshot.capabilities) as Array<[string, CapabilityEntry]>)
    .filter(([, entry]) => entry.status === "denied");

  return (
    <View style={{ gap: 8 }}>
      {isError ? (
        <StateBanner
          tone="warning"
          title="Could not refresh profiler (stale)"
          detail={errorMessage ? `${errorMessage} · Showing last known snapshot; try Refresh.` : "Showing last known snapshot; try Refresh."}
          theme={theme}
        />
      ) : null}
      {states.includes("denied_source") ? (
        <StateBanner
          tone="warning"
          title="Denied source"
          detail={deniedCaps.map(([name, entry]) => `${name}: ${entry.reason ?? "access denied"}`).join(" · ")}
          theme={theme}
        />
      ) : null}
      {states.includes("unsupported_provider") ? (
        <StateBanner
          tone="info"
          title="Unsupported provider log source"
          detail={snapshot.capabilities.nativeUsage.reason ?? "Native usage logs are unsupported for this provider; available timeline and live panels remain visible."}
          theme={theme}
        />
      ) : null}
      {states.includes("stale_snapshot") ? (
        <StateBanner
          tone="warning"
          title="Stale snapshot"
          detail={snapshot.overview.window.staleReason ?? "A turn completed without a newer usage sample."}
          theme={theme}
        />
      ) : null}
      {states.includes("partial_scan") ? (
        <StateBanner
          tone="warning"
          title="Partial scan"
          detail={[
            snapshot.coverage.truncated ? `Latest ${snapshot.coverage.scannedItems} items scanned` : null,
            snapshot.coverage.incompletePages ? "incomplete pages" : null,
            snapshot.coverage.unknownBoundary ? "compaction boundary unknown" : null,
            snapshot.coverage.missingSummary ? "replacement summary missing" : null,
          ].filter(Boolean).join(" · ") || "Some history or bodies are incomplete."}
          theme={theme}
        />
      ) : null}
      {states.includes("no_events") ? (
        <StateBanner
          tone="info"
          title="No events"
          detail="No timeline events or completed turns observed in this scope yet."
          theme={theme}
        />
      ) : null}
      {snapshot.warnings.map((warning, index) => (
        <StateBanner
          key={`${warning.code}-${index}`}
          tone={warning.severity === "error" ? "danger" : warning.severity === "warning" ? "warning" : "info"}
          title={warning.code}
          detail={warning.message}
          theme={theme}
        />
      ))}
    </View>
  );
}

export function ActionButton({
  label,
  onPress,
  disabled = false,
  selected = false,
  tone = "default",
  accessibilityLabel,
  theme,
}: {
  label: string;
  onPress(): void;
  disabled?: boolean;
  selected?: boolean;
  tone?: "default" | "accent" | "danger";
  accessibilityLabel?: string;
  theme: ProfilerTheme;
}) {
  const backgroundColor = selected || tone === "accent"
    ? theme.colors.accent
    : theme.colors.surface2;
  const textColor = selected || tone === "accent"
    ? theme.colors.accentForeground
    : tone === "danger"
      ? theme.colors.statusDanger
      : theme.colors.foreground;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        minHeight: 44,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: tone === "danger" && !selected ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor,
        justifyContent: "center",
        alignItems: "center",
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text style={{ color: textColor, fontSize: 14, fontWeight: "600", textAlign: "center" }}>{label}</Text>
    </Pressable>
  );
}
