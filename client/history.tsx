import { useRpc } from "@getpaseo/plugin/client";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  assessBurnEfficiency,
  assessCacheHealth,
  assessOutputYield,
  dateBounds,
  historyRpc,
  periodRange,
  summarizeHistory,
} from "../shared/history";
import type { HealthTone, Period, UnifiedModelEntry } from "../shared/history";
import { providerSpec } from "../shared/providers";
import { formatEstimatedUsd } from "../shared/pricing";
import { formatHkt } from "../shared/usage";
import type { SupportedProvider } from "../shared/usage";
import { DailyTokenChart, modelSegmentColor, providerBaseColor, toneColor } from "./bar-chart";
import { AgentProfilerAndWorkspaceSection, AnalyticsHistoryCard } from "./analytics-panel";

type SortKey = "total" | "cost" | "fresh" | "cache" | "output";

const compact = (value: number) =>
  new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
const formatCount = (value: number | null) => (value === null ? "Not provided" : value.toLocaleString("en-US"));
const formatRate = (value: number) =>
  value === 0 ? "$0" : `$${Number(value.toFixed(value >= 1 ? 2 : 4))}`;

function StatusPill({
  text,
  tone,
  theme,
}: {
  text: string;
  tone: HealthTone;
  theme: PluginSurfaceProps["theme"];
}) {
  const color = toneColor(theme, tone);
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
      <Text style={{ color, fontSize: 11, fontWeight: "600" }}>{text}</Text>
    </View>
  );
}

function KpiCard({
  label,
  value,
  badgeText,
  badgeTone,
  detail,
  compactLayout,
  theme,
}: {
  label: string;
  value: string;
  badgeText: string;
  badgeTone: HealthTone;
  detail: string;
  compactLayout: boolean;
  theme: PluginSurfaceProps["theme"];
}) {
  return (
    <View
      style={{
        flex: compactLayout ? undefined : 1,
        width: compactLayout ? "48%" : undefined,
        minWidth: compactLayout ? 140 : 165,
        padding: 14,
        gap: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>{label}</Text>
        <StatusPill text={badgeText} tone={badgeTone} theme={theme} />
      </View>
      <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
        {value}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
        {detail}
      </Text>
    </View>
  );
}

function ModelEfficiencyCard({
  entry,
  totalEstimatedCostUsd,
  color,
  selected,
  onPress,
  theme,
  compactLayout,
}: {
  entry: UnifiedModelEntry;
  totalEstimatedCostUsd: number | null;
  color: string;
  selected: boolean;
  onPress: () => void;
  theme: PluginSurfaceProps["theme"];
  compactLayout: boolean;
}) {
  const cacheHealth = assessCacheHealth(entry.cacheHitPct);
  const cacheBadge = entry.cacheHitPct !== null ? `${Math.round(entry.cacheHitPct)}% · ${cacheHealth.label}` : "Cache N/A";
  const hasBar = entry.totalTokens !== null && entry.totalTokens > 0;
  const cacheVal = entry.cacheInput ?? 0;
  const freshVal = entry.input ?? 0;
  const outputVal = entry.output ?? 0;
  const barSum = cacheVal + freshVal + outputVal;
  const costSharePct =
    entry.estimatedCostUsd !== null && totalEstimatedCostUsd !== null && totalEstimatedCostUsd > 0
      ? (entry.estimatedCostUsd / totalEstimatedCostUsd) * 100
      : null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${entry.model} on ${entry.providerLabel}: Total ${formatCount(entry.totalTokens)}, Est. cost ${formatEstimatedUsd(entry.estimatedCostUsd)}, ${cacheBadge}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        padding: 14,
        gap: 10,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface1,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
          <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: color }} />
          <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14, flexShrink: 1 }}>
            {entry.model}
          </Text>
          <View
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "500" }}>
              {entry.providerLabel}
            </Text>
          </View>
          {entry.sharePct > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {entry.sharePct >= 1 ? `${Math.round(entry.sharePct)}%` : "<1%"}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <StatusPill
            text={
              entry.estimatedCostUsd !== null
                ? `${formatEstimatedUsd(entry.estimatedCostUsd)}${costSharePct !== null ? ` · ${costSharePct >= 1 ? `${Math.round(costSharePct)}%` : "<1%"}` : ""}`
                : "Unpriced"
            }
            tone={entry.estimatedCostUsd !== null ? "accent" : "neutral"}
            theme={theme}
          />
          <StatusPill text={cacheBadge} tone={cacheHealth.tone} theme={theme} />
        </View>
      </View>

      {hasBar && barSum > 0 ? (
        <View
          accessibilityLabel={`Token composition for ${entry.model}`}
          style={{
            height: 6,
            borderRadius: 3,
            backgroundColor: theme.colors.surface2,
            overflow: "hidden",
            flexDirection: "row",
          }}
        >
          {cacheVal > 0 ? <View style={{ flexGrow: cacheVal, backgroundColor: theme.colors.statusSuccess }} /> : null}
          {freshVal > 0 ? <View style={{ flexGrow: freshVal, backgroundColor: theme.colors.accent }} /> : null}
          {outputVal > 0 ? <View style={{ flexGrow: outputVal, backgroundColor: theme.colors.statusWarning }} /> : null}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", flexWrap: compactLayout ? "wrap" : "nowrap", gap: 12 }}>
        {([
          ["Est. cost", entry.estimatedCostUsd !== null ? formatEstimatedUsd(entry.estimatedCostUsd) : "Unpriced"],
          ["Total", entry.totalTokens !== null ? compact(entry.totalTokens) : "Not provided"],
          ["Fresh in", entry.input !== null ? compact(entry.input) : "Not provided"],
          ["Cache in", entry.cacheInput !== null ? compact(entry.cacheInput) : "Not provided"],
          ["Output", entry.output !== null ? compact(entry.output) : "Not provided"],
          ["Fresh:Out", entry.freshPerOutput !== null ? `${entry.freshPerOutput.toFixed(1)}:1` : "—"],
        ] as const).map(([fieldLabel, val]) => (
          <View key={fieldLabel} style={{ flex: compactLayout ? undefined : 1, width: compactLayout ? "30%" : undefined, gap: 2 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{fieldLabel}</Text>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {val}
            </Text>
          </View>
        ))}
      </View>

      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
        {entry.costBreakdown
          ? `API billing: In ${formatEstimatedUsd(entry.costBreakdown.inputUsd)} + Cache ${formatEstimatedUsd(entry.costBreakdown.cacheReadUsd)} + Out ${formatEstimatedUsd(entry.costBreakdown.outputUsd)}${entry.costBreakdown.cacheSavingsUsd >= 0.01 ? ` · Saved ${formatEstimatedUsd(entry.costBreakdown.cacheSavingsUsd)} via cache` : ""} · Rates ${formatRate(entry.costBreakdown.rate.inputPerMillion)}/${formatRate(entry.costBreakdown.rate.cacheReadPerMillion)}/${formatRate(entry.costBreakdown.rate.outputPerMillion)} per 1M`
          : "API billing: Unpriced (no public API list rate matched)"}
      </Text>
    </Pressable>
  );
}

export function TokenHistory({ theme, layout, host }: PluginSurfaceProps) {
  const initial = periodRange("weekly");
  const [period, setPeriod] = useState<Period | null>("weekly");
  const [offset, setOffset] = useState(0);
  const [range, setRange] = useState(initial);
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [showCustomRange, setShowCustomRange] = useState(false);
  const [validation, setValidation] = useState<string | null>(null);
  const [filterProvider, setFilterProvider] = useState<SupportedProvider | null>(null);
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<SortKey>("total");
  const [showSources, setShowSources] = useState(false);
  const [analyticsEpoch, setAnalyticsEpoch] = useState(0);

  const read = useRpc(historyRpc);
  const query = useQuery({
    queryKey: ["token-history", host.id, range.from, range.to, "daily-totals"],
    queryFn: () => read(range),
    staleTime: 60_000,
    retry: false,
  });

  const apply = (next: { from: string; to: string }) => {
    setRange(next);
    setFrom(next.from);
    setTo(next.to);
    setValidation(null);
  };
  const choosePeriod = (next: Period) => {
    setPeriod(next);
    setOffset(0);
    setShowCustomRange(false);
    apply(periodRange(next));
  };
  const shift = (direction: number) => {
    if (!period) return;
    setOffset(offset + direction);
    apply(periodRange(period, undefined, offset + direction));
  };

  // Full merged summary drives the unified provider+model bar so provider chips stay visible.
  const mergedSummary = query.data ? summarizeHistory(query.data, range.from, range.to, null) : null;
  // Scoped summary drives KPIs, insights, and model list when the user clicks a provider chip.
  const activeSummary = query.data
    ? (filterProvider ? summarizeHistory(query.data, range.from, range.to, filterProvider) : mergedSummary)
    : null;

  const toggleProvider = (provider: SupportedProvider) => {
    setSelectedModelKey(null);
    setFilterProvider((prev) => (prev === provider ? null : provider));
  };

  const toggleModel = (key: string) => {
    setSelectedModelKey((prev) => (prev === key ? null : key));
  };

  const sortedModels = activeSummary
    ? [...activeSummary.segments].sort((a, b) => {
        if (sortBy === "cost") return (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1) || (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
        if (sortBy === "fresh") return (b.input ?? -1) - (a.input ?? -1) || (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
        if (sortBy === "cache") return (b.cacheHitPct ?? -1) - (a.cacheHitPct ?? -1) || (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
        if (sortBy === "output") return (b.output ?? -1) - (a.output ?? -1) || (b.totalTokens ?? -1) - (a.totalTokens ?? -1);
        return (b.totalTokens ?? -1) - (a.totalTokens ?? -1) || a.model.localeCompare(b.model);
      })
    : [];

  const visibleModels = selectedModelKey
    ? sortedModels.filter((entry) => entry.key === selectedModelKey)
    : sortedModels;

  const selectedSegment = mergedSummary?.segments.find((entry) => entry.key === selectedModelKey) ?? null;

  const cacheHealth = activeSummary ? assessCacheHealth(activeSummary.cacheHitPct) : null;
  const burnHealth = activeSummary ? assessBurnEfficiency(activeSummary.freshBurnPct) : null;
  const yieldHealth = activeSummary ? assessOutputYield(activeSummary.freshInput, activeSummary.output) : null;

  const problemSources = query.data?.sources.filter((s) => s.status === "error" || s.status === "partial") ?? [];
  const availableSourcesCount = query.data?.sources.filter((s) => s.status === "available" || s.status === "partial").length ?? 0;

  const pillButton = (label: string, onPress: () => void, selected = false, disabled = false) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        opacity: disabled ? 0.45 : 1,
        backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
      }}
    >
      <Text
        style={{
          color: selected ? theme.colors.accentForeground : theme.colors.foreground,
          fontSize: 13,
          fontWeight: selected ? "600" : "500",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 16 }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 10,
        }}
      >
        <View style={{ gap: 4 }}>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>
            Token usage
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            {host.label} · All providers · HKT (UTC+8)
          </Text>
        </View>
        {pillButton(query.isFetching ? "Refreshing…" : "Refresh", () => { void query.refetch(); }, false, query.isFetching)}
      </View>

      <AnalyticsHistoryCard theme={theme} compact={layout.compact} hostId={host.id} invalidationEpoch={analyticsEpoch} />

      <AgentProfilerAndWorkspaceSection
        theme={theme}
        layout={layout}
        host={host}
        onInvalidated={() => setAnalyticsEpoch((n) => n + 1)}
      />

      {/* Period & Date Range Controls */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        {pillButton("Today", () => choosePeriod("daily"), period === "daily")}
        {pillButton("7 days", () => choosePeriod("weekly"), period === "weekly")}
        {pillButton("Month", () => choosePeriod("monthly"), period === "monthly")}
        {pillButton("‹ Prev", () => shift(-1), false, period === null)}
        {pillButton("Next ›", () => shift(1), false, period === null)}
        {pillButton(
          `${range.from === range.to ? range.from : `${range.from} — ${range.to}`}`,
          () => setShowCustomRange((prev) => !prev),
          showCustomRange || period === null,
        )}
      </View>

      {showCustomRange ? (
        <View
          style={{
            padding: 12,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", gap: 10 }}>
            {([["From", from, setFrom], ["To", to, setTo]] as const).map(([label, value, onChange]) => (
              <View key={label} style={{ gap: 4, minWidth: 140, flex: layout.compact ? 1 : undefined }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label} (HKT)</Text>
                <TextInput
                  accessibilityLabel={`${label} date in YYYY-MM-DD`}
                  value={value}
                  onChangeText={onChange}
                  placeholder="YYYY-MM-DD"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  maxLength={10}
                  style={{
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 8,
                    fontVariant: ["tabular-nums"],
                  }}
                />
              </View>
            ))}
            {pillButton("Apply range", () => {
              try {
                dateBounds(from, to);
                setPeriod(null);
                setOffset(0);
                apply({ from, to });
                setShowCustomRange(false);
              } catch {
                setValidation("Use YYYY-MM-DD dates with From on or before To.");
              }
            }, true)}
          </View>
          {validation ? (
            <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
              {validation}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Loading & Error states */}
      {query.isPending ? (
        <View
          style={{
            padding: 16,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            Reading local token history across all providers… The first scan may take a moment.
          </Text>
        </View>
      ) : null}

      {query.isError ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusWarning, fontSize: 13 }}>
          Could not refresh history. Any totals shown are the last successful reading; try Refresh.
        </Text>
      ) : null}

      {query.data && mergedSummary && activeSummary && cacheHealth && burnHealth && yieldHealth ? (
        <>
          {/* Hero KPI Strip */}
          <View
            accessibilityLabel="Token usage efficiency summary"
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 10,
            }}
          >
            <KpiCard
              label="Total burn"
              value={activeSummary.totalTokens > 0 ? compact(activeSummary.totalTokens) : "0"}
              badgeText={
                filterProvider
                  ? providerSpec(filterProvider).label
                  : `${activeSummary.providers.length} ${activeSummary.providers.length === 1 ? "provider" : "providers"}`
              }
              badgeTone={filterProvider ? "accent" : "neutral"}
              detail={
                activeSummary.dayCount > 1 && activeSummary.dailyAvgTokens !== null
                  ? `Avg ${compact(activeSummary.dailyAvgTokens)}/active day (${activeSummary.activeDayCount}/${activeSummary.dayCount}d)`
                  : `Exact ${formatCount(activeSummary.totalTokens)} tokens`
              }
              compactLayout={layout.compact}
              theme={theme}
            />
            <KpiCard
              label="Est. API billing"
              value={
                activeSummary.estimatedCostUsd !== null
                  ? `${activeSummary.costPartial ? "~" : ""}${formatEstimatedUsd(activeSummary.estimatedCostUsd)}`
                  : "N/A"
              }
              badgeText={
                activeSummary.estimatedCostUsd === null
                  ? "Unpriced"
                  : activeSummary.costPartial
                    ? `${activeSummary.pricedTokenSharePct !== null ? `${Math.round(activeSummary.pricedTokenSharePct)}% ` : ""}Partial`
                    : "List rates"
              }
              badgeTone={
                activeSummary.estimatedCostUsd === null
                  ? "neutral"
                  : activeSummary.costPartial
                    ? "warning"
                    : "accent"
              }
              detail={(() => {
                if (activeSummary.estimatedCostUsd === null) {
                  return activeSummary.unpricedModelCount > 0
                    ? `No list rates for ${activeSummary.unpricedModelCount} ${activeSummary.unpricedModelCount === 1 ? "model" : "models"}`
                    : "Public API list-rate estimate";
                }
                const parts: string[] = [];
                if (activeSummary.dayCount > 1 && activeSummary.dailyAvgCostUsd !== null) {
                  parts.push(`Avg ${formatEstimatedUsd(activeSummary.dailyAvgCostUsd)}/active day`);
                }
                if (activeSummary.cacheSavingsUsd !== null && activeSummary.cacheSavingsUsd >= 0.01) {
                  parts.push(`Saved ${formatEstimatedUsd(activeSummary.cacheSavingsUsd)} via cache`);
                }
                if (activeSummary.costPartial) {
                  parts.push(`${activeSummary.unpricedModelCount} unpriced`);
                }
                return parts.length > 0 ? parts.join(" · ") : "Estimated from public API list rates";
              })()}
              compactLayout={layout.compact}
              theme={theme}
            />
            <KpiCard
              label="Cache hit ratio"
              value={activeSummary.cacheHitPct !== null ? `${Math.round(activeSummary.cacheHitPct)}%` : "N/A"}
              badgeText={cacheHealth.label}
              badgeTone={cacheHealth.tone}
              detail={
                activeSummary.cacheHitPct !== null
                  ? `${compact(activeSummary.cacheInput)} cached / ${compact(activeSummary.totalInput)} in${activeSummary.cacheCoveragePartial ? " · partial" : ""}`
                  : cacheHealth.detail
              }
              compactLayout={layout.compact}
              theme={theme}
            />
            <KpiCard
              label="Fresh burn"
              value={
                activeSummary.freshBurnPct !== null
                  ? `${Math.round(activeSummary.freshBurnPct)}%`
                  : activeSummary.freshInput > 0
                    ? compact(activeSummary.freshInput)
                    : "0"
              }
              badgeText={burnHealth.label}
              badgeTone={burnHealth.tone}
              detail={`${compact(activeSummary.freshInput)} uncached input + cache writes`}
              compactLayout={layout.compact}
              theme={theme}
            />
            <KpiCard
              label="Output yield"
              value={activeSummary.output > 0 ? compact(activeSummary.output) : "0"}
              badgeText={yieldHealth.label}
              badgeTone={yieldHealth.tone}
              detail={yieldHealth.detail}
              compactLayout={layout.compact}
              theme={theme}
            />
          </View>

          {/* Unified Provider & Model Stacked Bar */}
          <View
            accessibilityLabel="Unified token usage bar grouped by provider and model"
            style={{
              padding: 16,
              gap: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <View style={{ gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>
                  Usage share by provider & model
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  Grouped by provider hue · Shades separate models · Tap a segment or chip to focus
                </Text>
              </View>
              {filterProvider || selectedModelKey ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Reset provider and model filter"
                  onPress={() => {
                    setFilterProvider(null);
                    setSelectedModelKey(null);
                  }}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 6,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>Show all</Text>
                </Pressable>
              ) : null}
            </View>

            {mergedSummary.totalTokens > 0 ? (
              <>
                {/* One long unified bar grouped by provider -> model */}
                <View
                  style={{
                    height: 28,
                    borderRadius: 7,
                    backgroundColor: theme.colors.surface2,
                    overflow: "hidden",
                    flexDirection: "row",
                  }}
                >
                  {mergedSummary.providers.map((group, groupIndex) => {
                    const visibleGroupModels = group.models.filter((m) => (m.totalTokens ?? 0) > 0);
                    if (visibleGroupModels.length === 0) return null;
                    return (
                      <View
                        key={group.provider}
                        style={{
                          flexGrow: group.totalTokens,
                          flexDirection: "row",
                          marginLeft: groupIndex > 0 ? 3 : 0,
                        }}
                      >
                        {visibleGroupModels.map((segment, modelIndex) => {
                          const color = modelSegmentColor(segment.provider, segment.modelIndexInProvider);
                          const isFocused =
                            selectedModelKey === segment.key
                            || (!selectedModelKey && filterProvider === segment.provider);
                          const isDimmed =
                            (selectedModelKey !== null && selectedModelKey !== segment.key)
                            || (selectedModelKey === null && filterProvider !== null && filterProvider !== segment.provider);
                          return (
                            <Pressable
                              key={segment.key}
                              accessibilityRole="button"
                              accessibilityLabel={`${segment.model} (${segment.providerLabel}): ${Math.round(segment.sharePct)}%, ${formatCount(segment.totalTokens)} tokens`}
                              accessibilityState={{ selected: isFocused }}
                              onPress={() => toggleModel(segment.key)}
                              style={{
                                flexGrow: segment.totalTokens ?? 0,
                                height: "100%",
                                backgroundColor: color,
                                marginLeft: modelIndex > 0 ? 1 : 0,
                                opacity: isDimmed ? 0.28 : 1,
                              }}
                            />
                          );
                        })}
                      </View>
                    );
                  })}
                </View>

                {/* Provider summary filter chips */}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  {mergedSummary.providers.map((group) => {
                    const selected = filterProvider === group.provider;
                    const shareText = group.sharePct >= 1 ? `${Math.round(group.sharePct)}%` : "<1%";
                    return (
                      <Pressable
                        key={group.provider}
                        accessibilityRole="button"
                        accessibilityLabel={`Filter by ${group.label}: ${shareText}, ${compact(group.totalTokens)} tokens`}
                        accessibilityState={{ selected }}
                        onPress={() => toggleProvider(group.provider)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 6,
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: selected ? theme.colors.accent : theme.colors.border,
                          backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface0,
                        }}
                      >
                        <View
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 3,
                            backgroundColor: providerBaseColor(group.provider),
                          }}
                        />
                        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                          {group.label}
                        </Text>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
                          {shareText} · {compact(group.totalTokens)}
                          {group.estimatedCostUsd !== null
                            ? ` · ${group.costPartial ? "~" : ""}${formatEstimatedUsd(group.estimatedCostUsd)}`
                            : ""}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Model color legend */}
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
                  {mergedSummary.segments
                    .filter((seg) => !filterProvider || seg.provider === filterProvider)
                    .map((seg) => {
                      const selected = selectedModelKey === seg.key;
                      return (
                        <Pressable
                          key={seg.key}
                          accessibilityRole="button"
                          accessibilityLabel={`Inspect ${seg.model} (${seg.providerLabel})`}
                          accessibilityState={{ selected }}
                          onPress={() => toggleModel(seg.key)}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            opacity: selectedModelKey && !selected ? 0.45 : 1,
                          }}
                        >
                          <View
                            style={{
                              width: 8,
                              height: 8,
                              borderRadius: 2,
                              backgroundColor: modelSegmentColor(seg.provider, seg.modelIndexInProvider),
                            }}
                          />
                          <Text
                            style={{
                              color: selected ? theme.colors.accent : theme.colors.foreground,
                              fontSize: 12,
                              fontWeight: selected ? "600" : "400",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            {seg.model} ({seg.sharePct >= 1 ? `${Math.round(seg.sharePct)}%` : "<1%"}
                            {seg.estimatedCostUsd !== null ? ` · ${formatEstimatedUsd(seg.estimatedCostUsd)}` : ""})
                          </Text>
                        </Pressable>
                      );
                    })}
                </View>

                {selectedSegment ? (
                  <View
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      backgroundColor: theme.colors.surface2,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      gap: 4,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                      {selectedSegment.model} ({selectedSegment.providerLabel}) · {formatCount(selectedSegment.totalTokens)} tokens ({selectedSegment.sharePct.toFixed(1)}%)
                      {selectedSegment.estimatedCostUsd !== null ? ` · Est. ${formatEstimatedUsd(selectedSegment.estimatedCostUsd)}` : ""}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
                      Fresh in {formatCount(selectedSegment.input)} · Cache in {formatCount(selectedSegment.cacheInput)} · Output {formatCount(selectedSegment.output)}
                      {selectedSegment.cacheHitPct !== null ? ` · Cache ${Math.round(selectedSegment.cacheHitPct)}%` : ""}
                      {selectedSegment.costBreakdown
                        ? ` · Bill: in ${formatEstimatedUsd(selectedSegment.costBreakdown.inputUsd)} + cache ${formatEstimatedUsd(selectedSegment.costBreakdown.cacheReadUsd)} + out ${formatEstimatedUsd(selectedSegment.costBreakdown.outputUsd)}`
                        : " · Rate unpriced"}
                    </Text>
                  </View>
                ) : null}
              </>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                No token usage recorded across any provider in this date range.
              </Text>
            )}
          </View>

          {/* Actionable Day-to-Day Insights */}
          {activeSummary.insights.length > 0 ? (
            <View
              accessibilityLabel="Efficiency insights"
              style={{
                padding: 14,
                gap: 8,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>
                Day-to-day analysis
              </Text>
              {activeSummary.insights.map((item) => (
                <View key={item.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <View
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: 4,
                      marginTop: 5,
                      backgroundColor: toneColor(theme, item.tone),
                    }}
                  />
                  <Text style={{ color: theme.colors.foreground, fontSize: 13, flex: 1, lineHeight: 19 }}>
                    <Text style={{ fontWeight: "600" }}>{item.title}: </Text>
                    <Text style={{ color: theme.colors.foregroundMuted }}>{item.detail}</Text>
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Unified Daily Trend Chart */}
          {activeSummary.dayCount > 1 ? (
            <DailyTokenChart
              days={query.data.days}
              sources={query.data.sources}
              from={range.from}
              to={range.to}
              filterProvider={filterProvider}
              theme={theme}
              compactLayout={layout.compact}
            />
          ) : null}

          {/* Sortable Model Efficiency Breakdown */}
          <View style={{ gap: 10 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <View style={{ gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 16 }}>
                  Models ({visibleModels.length})
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  Bar shows Cache (green) · Fresh input (accent) · Output (amber)
                </Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {([
                  ["total", "Total"],
                  ["cost", "Est. cost"],
                  ["fresh", "Fresh burn"],
                  ["cache", "Cache %"],
                  ["output", "Output"],
                ] as const).map(([key, label]) => pillButton(label, () => setSortBy(key), sortBy === key))}
              </View>
            </View>

            {visibleModels.length > 0 ? (
              visibleModels.map((entry) => (
                <ModelEfficiencyCard
                  key={entry.key}
                  entry={entry}
                  totalEstimatedCostUsd={activeSummary.estimatedCostUsd}
                  color={modelSegmentColor(entry.provider, entry.modelIndexInProvider)}
                  selected={selectedModelKey === entry.key}
                  onPress={() => toggleModel(entry.key)}
                  theme={theme}
                  compactLayout={layout.compact}
                />
              ))
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
                No model usage recorded in this date range.
              </Text>
            )}
          </View>

          {/* Source warnings + collapsible source health footer */}
          {problemSources.length > 0 ? (
            <View
              accessibilityRole="alert"
              style={{
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface1,
                gap: 4,
              }}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
                Some local history files could not be read
              </Text>
              {problemSources.map((src) => (
                <Text key={src.provider} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {providerSpec(src.provider).label}: {src.message} ({src.files} files)
                </Text>
              ))}
            </View>
          ) : null}

          <View style={{ gap: 8, paddingTop: 4 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Toggle local log sources details"
                onPress={() => setShowSources((prev) => !prev)}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "500" }}>
                  {showSources ? "▾" : "▸"} Local log sources ({availableSourcesCount}/{query.data.sources.length} active)
                </Text>
              </Pressable>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Updated {formatHkt(query.data.fetchedAt)}
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Est. API billing uses public list rates (excludes subscriptions, discounts, and cache-write surcharges).
            </Text>
            {showSources ? (
              <View
                style={{
                  padding: 12,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 6,
                }}
              >
                {query.data.sources.map((src) => (
                  <View key={src.provider} style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                      {providerSpec(src.provider).label}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                      {src.status} · {src.files} files · {src.message}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        </>
      ) : null}
    </ScrollView>
  );
}
