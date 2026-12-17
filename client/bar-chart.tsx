import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { assessCacheHealth, unifiedDailySeries } from "../shared/history";
import type { HealthTone, HistoryReport } from "../shared/history";
import { providerSpec } from "../shared/providers";
import type { SupportedProvider } from "../shared/usage";

export const PROVIDER_PALETTES: Record<SupportedProvider, readonly string[]> = {
  claude: ["#D97706", "#F59E0B", "#B45309", "#FBBF24", "#92400E"],
  codex: ["#059669", "#10B981", "#047857", "#34D399", "#065F46"],
  antigravity: ["#2563EB", "#3B82F6", "#1D4ED8", "#60A5FA", "#1E40AF"],
  grok: ["#E11D48", "#F43F5E", "#BE123C", "#FB7185", "#9F1239"],
  devin: ["#7C3AED", "#8B5CF6", "#6D28D9", "#A78BFA", "#5B21B6"],
  pi: ["#0891B2", "#06B6D4", "#0E7490", "#22D3EE", "#155E75"],
};

export function providerBaseColor(provider: SupportedProvider): string {
  return PROVIDER_PALETTES[provider][0];
}

export function modelSegmentColor(provider: SupportedProvider, indexInProvider: number): string {
  const palette = PROVIDER_PALETTES[provider];
  return palette[Math.abs(indexInProvider) % palette.length];
}

export function toneColor(theme: PluginSurfaceProps["theme"], tone: HealthTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "accent") return theme.colors.accent;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

const compact = (value: number) =>
  new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
const count = (value: number | null) => (value === null ? "Not provided" : value.toLocaleString("en-US"));

type ChartMode = "provider" | "efficiency";

export function DailyTokenChart({
  days,
  sources,
  from,
  to,
  filterProvider,
  theme,
  compactLayout = false,
}: {
  days: HistoryReport["days"];
  sources: HistoryReport["sources"];
  from: string;
  to: string;
  filterProvider: SupportedProvider | null;
  compactLayout?: boolean;
} & Pick<PluginSurfaceProps, "theme">) {
  const points = unifiedDailySeries(days, sources, from, to, filterProvider);
  const max = Math.max(0, ...points.map((point) => point.totalTokens ?? 0));
  const activeTotals = points.map((p) => p.totalTokens ?? 0).filter((v) => v > 0);
  const avg = activeTotals.length > 0 ? activeTotals.reduce((a, b) => a + b, 0) / activeTotals.length : null;
  const [mode, setMode] = useState<ChartMode>("provider");
  const [selected, setSelected] = useState<string | null>(null);
  const detail = points.find((point) => point.date === selected);

  const activeProviders = new Map<SupportedProvider, number>();
  for (const point of points) {
    for (const entry of point.byProvider) {
      activeProviders.set(entry.provider, (activeProviders.get(entry.provider) ?? 0) + entry.totalTokens);
    }
  }
  const legendProviders = [...activeProviders.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([provider]) => provider);

  const efficiencySegments = [
    { field: "cacheInput" as const, label: "Cache input", color: theme.colors.statusSuccess },
    { field: "input" as const, label: "Fresh input", color: theme.colors.accent },
    { field: "output" as const, label: "Output", color: theme.colors.statusWarning },
  ];

  const barMaxHeight = 148;
  const avgOffset = avg !== null && max > 0 ? Math.min(barMaxHeight, Math.max(2, (avg / max) * barMaxHeight)) : null;

  return (
    <View
      accessibilityLabel="Daily token usage trend chart"
      style={{
        padding: 16,
        gap: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View
        style={{
          flexDirection: compactLayout ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compactLayout ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>Daily burn trend</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {filterProvider ? `${providerSpec(filterProvider).label} only` : "All providers combined"} · HKT
            {avg !== null ? ` · Active-day avg ${compact(avg)}` : ""}
          </Text>
        </View>
        <View
          accessibilityRole="tablist"
          accessibilityLabel="Daily chart breakdown mode"
          style={{
            flexDirection: "row",
            padding: 3,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            gap: 2,
          }}
        >
          {([
            ["provider", "By provider"],
            ["efficiency", "Cache vs fresh"],
          ] as const).map(([id, label]) => {
            const active = mode === id;
            return (
              <Pressable
                key={id}
                accessibilityRole="tab"
                accessibilityLabel={label}
                accessibilityState={{ selected: active }}
                onPress={() => setMode(id)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: active ? theme.colors.accent : "transparent",
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: active ? "600" : "500",
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
        {mode === "provider" ? (
          legendProviders.length > 0 ? (
            legendProviders.map((provider) => (
              <View key={provider} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: providerBaseColor(provider) }} />
                <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{providerSpec(provider).label}</Text>
              </View>
            ))
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>No active providers in this date range.</Text>
          )
        ) : (
          efficiencySegments.map(({ field, label, color }) => (
            <View key={field} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View style={{ width: 10, height: 10, borderRadius: 2, backgroundColor: color }} />
              <Text style={{ color: theme.colors.foreground, fontSize: 12 }}>{label}</Text>
            </View>
          ))
        )}
      </View>

      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ width: 48, height: barMaxHeight + 24, justifyContent: "space-between", paddingTop: 24 }}>
          {[max, max / 2, 0].map((value, index) => (
            <Text key={index} style={{ color: theme.colors.foregroundMuted, fontSize: 11, textAlign: "right", fontVariant: ["tabular-nums"] }}>
              {compact(value)}
            </Text>
          ))}
        </View>
        <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }} showsHorizontalScrollIndicator>
          <View style={{ flex: 1, minWidth: points.length * 44, position: "relative" }}>
            {avgOffset !== null ? (
              <View
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 22 + avgOffset,
                  borderTopWidth: 1,
                  borderStyle: "dashed",
                  borderColor: theme.colors.border,
                }}
              />
            ) : null}
            <View style={{ flex: 1, flexDirection: "row", gap: 6 }}>
              {points.map((point) => {
                const isSelected = point.date === selected;
                const barHeight = point.totalTokens && max > 0 ? Math.max(3, (point.totalTokens / max) * barMaxHeight) : 2;
                const hasEfficiencyBreakdown =
                  point.totalTokens !== null
                  && point.totalTokens > 0
                  && efficiencySegments.every(({ field }) => point[field] !== null);
                return (
                  <Pressable
                    key={point.date}
                    accessibilityRole="button"
                    accessibilityLabel={`${point.date} HKT: Total ${count(point.totalTokens)}${point.cacheHitPct !== null ? `, Cache hit ${Math.round(point.cacheHitPct)}%` : ""}`}
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => setSelected((prev) => (prev === point.date ? null : point.date))}
                    style={{ flex: 1, minWidth: 38, alignItems: "center", gap: 6 }}
                  >
                    <View style={{ height: barMaxHeight + 24, justifyContent: "flex-end", alignItems: "center", width: "100%", gap: 4 }}>
                      <Text style={{ color: isSelected ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: 10, fontVariant: ["tabular-nums"], fontWeight: isSelected ? "600" : "400" }}>
                        {point.totalTokens === null ? "—" : point.totalTokens === 0 ? "0" : compact(point.totalTokens)}
                      </Text>
                      <View
                        style={{
                          width: "72%",
                          height: barHeight,
                          borderTopLeftRadius: 4,
                          borderTopRightRadius: 4,
                          backgroundColor: point.totalTokens ? theme.colors.foregroundMuted : theme.colors.surface2,
                          overflow: "hidden",
                          opacity: selected && !isSelected ? 0.45 : 1,
                        }}
                      >
                        {mode === "provider" && point.byProvider.length > 0 && point.totalTokens && point.totalTokens > 0
                          ? [...point.byProvider].reverse().map(({ provider, totalTokens }) => (
                              <View
                                key={provider}
                                style={{
                                  flexGrow: totalTokens,
                                  backgroundColor: providerBaseColor(provider),
                                }}
                              />
                            ))
                          : mode === "efficiency" && hasEfficiencyBreakdown
                            ? [...efficiencySegments].reverse().map(({ field, color }) => (
                                <View
                                  key={field}
                                  style={{
                                    flexGrow: point[field] ?? 0,
                                    backgroundColor: color,
                                  }}
                                />
                              ))
                            : null}
                      </View>
                    </View>
                    <Text
                      style={{
                        color: isSelected ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: isSelected ? "600" : "400",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {point.date.slice(5)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </ScrollView>
      </View>

      {detail ? (
        <View
          style={{
            padding: 12,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 13 }}>
              {detail.date} HKT · Total {count(detail.totalTokens)}
            </Text>
            {detail.cacheHitPct !== null ? (
              <Text
                style={{
                  color: toneColor(theme, assessCacheHealth(detail.cacheHitPct).tone),
                  fontSize: 12,
                  fontWeight: "600",
                  fontVariant: ["tabular-nums"],
                }}
              >
                Cache {Math.round(detail.cacheHitPct)}% · {assessCacheHealth(detail.cacheHitPct).label}
              </Text>
            ) : null}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            Fresh input {count(detail.input)} · Cache input {count(detail.cacheInput)} · Output {count(detail.output)}
          </Text>
          {detail.byProvider.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {detail.byProvider.map(({ provider, totalTokens }) => (
                <View
                  key={provider}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: providerBaseColor(provider) }} />
                  <Text style={{ color: theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"] }}>
                    {providerSpec(provider).label}: {compact(totalTokens)}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Tap any day bar for exact token counts, cache hit rate, and provider split. Dashed line marks active-day average.
        </Text>
      )}
    </View>
  );
}
