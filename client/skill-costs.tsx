import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { analyticsSkillCostsRpc, formatReportedUsd, type AnalyticsSkillCostsInput, type AnalyticsSkillCostsOutput } from "../shared/analytics";
import { providerSpec } from "../shared/providers";
import { SkillTrends } from "./skill-trends";

type Theme = PluginSurfaceProps["theme"];
type Period = AnalyticsSkillCostsInput["period"];
type Row = AnalyticsSkillCostsOutput["rows"][number];

const count = (n: number | null) => n === null ? "N/A" : n.toLocaleString("en-US");
const quantity = (n: number, label: string) => `${count(n)} ${label}${n === 1 ? "" : "s"}`;

function CostButton({ theme, label, onPress, selected }: {
  theme: Theme;
  label: string;
  onPress: () => void;
  selected?: boolean;
}) {
  const c = theme.colors;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={{
        minHeight: 44, justifyContent: "center", paddingHorizontal: 10, borderRadius: 6,
        borderWidth: 1, borderColor: selected ? c.accent : c.border,
        backgroundColor: selected ? c.accent : c.surface2,
      }}
    >
      <Text style={{ fontSize: 12, fontWeight: "600", color: selected ? c.accentForeground : c.foreground }}>
        {label}
      </Text>
    </Pressable>
  );
}

function MethodRows({ rows, method, theme }: { rows: Row[]; method: Row["method"]; theme: Theme }) {
  const [expanded, setExpanded] = useState(false);
  const c = theme.colors;
  const title = method === "exact" ? "Exact turn ID" : "Time-window estimate";
  const units = rows.reduce((sum, row) => sum + row.units, 0);
  const visible = expanded ? rows : rows.slice(0, 5);
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: c.foreground, fontWeight: "700", fontSize: 13, fontVariant: ["tabular-nums"] }}>
        {title} · {quantity(units, "unit")}
      </Text>
      {rows.length === 0 ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>No single-skill matches.</Text>
      ) : null}
      {visible.map((row) => (
        <View key={`${row.provider}:${row.skill}`} style={{ backgroundColor: c.surface2, borderRadius: 6, padding: 10, gap: 4 }}>
          <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>
            {row.skill} · {providerSpec(row.provider).label}
          </Text>
          <Text style={{ fontSize: 12, fontVariant: ["tabular-nums"], color: c.foregroundMuted }}>
            {quantity(row.turns, "turn")} · {quantity(row.units, "unit")}{row.provisional ? " · Provisional" : ""}{row.partial ? " · Partial" : ""}
          </Text>
          <Text style={{ fontSize: 13, fontVariant: ["tabular-nums"], color: c.foreground }}>
            Input {count(row.inputTokens)} · Non-read {count(row.nonReadInputTokens)} · Output {count(row.outputTokens)}
          </Text>
          <Text style={{ fontSize: 12, fontVariant: ["tabular-nums"], color: c.foregroundMuted }}>
            Reported USD {formatReportedUsd(row.reportedCostUsd)}
          </Text>
        </View>
      ))}
      {rows.length > 5 ? (
        <CostButton theme={theme} label={expanded ? "Show fewer" : `Show all ${rows.length}`} onPress={() => setExpanded(!expanded)} />
      ) : null}
    </View>
  );
}

export function SkillCostResults({ data, theme }: { data: AnalyticsSkillCostsOutput; theme: Theme }) {
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };
  return (
    <View style={{ gap: 10 }}>
      <Text style={[muted, { fontVariant: ["tabular-nums"] }]}>
        {data.weekId} · HKT · {quantity(data.totalUnits, "native usage unit")}
      </Text>
      <Text style={muted}>
        Counts cover turns with one observed skill. A file read alone does not prove execution. Each unit appears once. Non-read input is part of input.
      </Text>
      {data.trends?.length ? <SkillTrends trends={data.trends} theme={theme} /> : null}
      <Text style={{ fontSize: 14, fontWeight: "700", color: theme.colors.foreground }}>Usage totals by match</Text>
      <MethodRows theme={theme} method="exact" rows={data.rows.filter(row => row.method === "exact")} />
      <MethodRows theme={theme} method="window" rows={data.rows.filter(row => row.method === "window")} />
      <Text style={muted}>
        Estimates require one matching turn in the same provider and session. Whole-second Antigravity times cover that second. A turn can contain both kinds of units.
      </Text>
      <Text style={[muted, { fontVariant: ["tabular-nums"] }]}>
        Other units · Shared {count(data.sharedUnits)} · No skill {count(data.unassignedUnits)} · Ambiguous {count(data.ambiguousUnits)} · Unmatched {count(data.unmatchedUnits)}
      </Text>
    </View>
  );
}

export function SkillCostsPanel({ theme, hostId }: { theme: Theme; hostId: string }) {
  const [period, setPeriod] = useState<Period>("current");
  const readCosts = useRpc(analyticsSkillCostsRpc);
  const query = useQuery({
    queryKey: ["token-skill-costs", hostId, period],
    queryFn: () => readCosts({ period }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <CostButton theme={theme} label="This week" selected={period === "current"} onPress={() => setPeriod("current")} />
        <CostButton theme={theme} label="Last week" selected={period === "previous"} onPress={() => setPeriod("previous")} />
        <CostButton theme={theme} label="Refresh costs" onPress={() => void query.refetch()} />
      </View>
      {query.isError ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>Could not load skill costs.</Text>
      ) : query.data ? (
        <SkillCostResults key={query.data.weekId} theme={theme} data={query.data} />
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }}>Loading skill costs…</Text>
      )}
    </View>
  );
}
