import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { SkillTrend, SkillTrendMetrics } from "../shared/skill-trends";
import { providerSpecs } from "../shared/providers";
import {
  formatSkillMetric, matchLabels, metricNames, skillMetrics, weeklyMedianDelta, type SkillMetric,
} from "../shared/skill-comparison";

type Theme = PluginSurfaceProps["theme"];
const numbers = { fontVariant: ["tabular-nums"] as ["tabular-nums"] };

function StatsRow({ theme, label, stats, metric, peak }: {
  theme: Theme;
  label: string;
  stats?: SkillTrendMetrics;
  metric: SkillMetric;
  peak?: number;
}) {
  const c = theme.colors;
  const d = stats?.[metric];
  const text = { ...numbers, fontSize: 11, color: stats ? c.foreground : c.foregroundMuted };
  const share = peak && d?.p50 ? d.p50 / peak : 0;
  return (
    <View style={{ gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
        <Text style={[text, { flex: 1.3 }]}>{label}</Text>
        <Text style={[text, { flex: 0.55, textAlign: "right" }]}>{d ? d.n : "n"}</Text>
        {(["mean", "p50", "p90"] as const).map(k => (
          <Text key={k} style={[text, { flex: 1, textAlign: "right", fontWeight: k === "p50" ? "600" : "400" }]}>
            {d ? formatSkillMetric(metric, d[k], true) : k === "mean" ? "Mean" : k.toUpperCase()}
          </Text>
        ))}
      </View>
      {peak !== undefined ? (
        <View style={{ height: 3, backgroundColor: c.border, borderRadius: 2 }}>
          {share > 0 ? <View style={{ width: `${share * 100}%`, height: 3, backgroundColor: c.accent, borderRadius: 2 }} /> : null}
        </View>
      ) : null}
    </View>
  );
}

export function TrendDetail({ trend, theme }: { trend: SkillTrend; theme: Theme }) {
  const [metric, setMetric] = useState<SkillMetric>(trend.method === "unmatched" ? "durationMs" : "totalTokens");
  const current = trend.weeks.at(-1);
  if (!current) return null;
  const c = theme.colors;
  const muted = { color: c.foregroundMuted, fontSize: 12 };
  const delta = weeklyMedianDelta(trend.weeks, metric, trend.model);
  const peak = Math.max(0, ...trend.weeks.map(w => w[metric].p50 ?? 0));
  return (
    <View style={{ gap: 9 }}>
      <Text style={[muted, numbers]}>
        {current.weekId}{current.partialWeek ? " · Partial week" : ""} · {current.turns ? `${current.completed}/${current.turns} completed` : "No turns observed"}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {skillMetrics.map(key => {
          const dist = current[key];
          const selected = key === metric;
          return (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              accessibilityLabel={metricNames[key] + " trend"}
              onPress={() => setMetric(key)}
              style={{
                flexGrow: 1, flexBasis: "46%", minWidth: 100, padding: 8, borderWidth: 1,
                borderColor: selected ? c.accent : c.border, backgroundColor: c.surface1, borderRadius: 6, gap: 3,
              }}
            >
              <Text style={muted}>{metricNames[key]} · Mean</Text>
              <Text style={[numbers, { color: c.foreground, fontSize: 16, fontWeight: "700" }]}>
                {formatSkillMetric(key, dist.mean)}
              </Text>
              <Text style={[muted, numbers]}>P50 {formatSkillMetric(key, dist.p50)}</Text>
              <Text style={[muted, numbers]}>P90 {formatSkillMetric(key, dist.p90)}</Text>
              <Text style={[muted, numbers]}>{dist.n} of {current.turns} {current.turns === 1 ? "turn" : "turns"}</Text>
            </Pressable>
          );
        })}
      </View>
      <Text style={{ fontWeight: "600", color: c.foreground, fontSize: 13 }}>{metricNames[metric]} · Weekly trend</Text>
      <Text style={muted}>
        {delta ? `P50 ${delta} vs previous week. ` : ""}Bars show P50. * Partial week. n counts measured turns.
        {current[metric].n === 1 ? " One sample cannot establish a trend." : ""}
      </Text>
      <StatsRow theme={theme} metric={metric} label="Week" />
      {trend.weeks.map(w => (
        <StatsRow key={w.weekId} theme={theme} label={w.weekId.slice(2) + (w.partialWeek ? "*" : "")}
          stats={w} metric={metric} peak={peak} />
      ))}
      {trend.versions.length > 0 ? (
        <View style={{ gap: 7 }}>
          <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "600" }}>Observed SKILL.md content</Text>
          <Text style={muted}>Same metric across the weeks shown. A partial read can change the fingerprint.</Text>
          <StatsRow theme={theme} metric={metric} label="Read" />
          {trend.versions.map(v => (
            <View key={v.fingerprint} style={{ gap: 3 }}>
              <StatsRow theme={theme} label={v.fingerprint} stats={v} metric={metric} />
              <Text style={[numbers, muted]}>
                {v.firstWeekId}{v.lastWeekId === v.firstWeekId ? "" : " – " + v.lastWeekId} · {v.completed}/{v.turns} completed
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function SkillTrends({ trends, theme }: { trends: SkillTrend[]; theme: Theme }) {
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const c = theme.colors;
  return (
    <View style={{ gap: 8 }}>
      <Text style={{ color: c.foreground, fontWeight: "700", fontSize: 14 }}>Skill performance per turn</Text>
      <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>
        Choose a metric for its weekly trend. Total includes input and output. Fresh excludes cache reads. Elapsed time includes waits.
      </Text>
      {(all ? trends : trends.slice(0, 5)).map((trend, index) => {
        const key = JSON.stringify([trend.skill, trend.provider, trend.model, trend.method]);
        const expanded = open === null ? index === 0 : open === key;
        const provider = providerSpecs.find(p => p.id === trend.provider)?.label ?? trend.provider;
        const title = `${trend.skill} · ${provider}`;
        return (
          <View key={key} style={{ backgroundColor: c.surface2, borderRadius: 8, padding: 10, gap: expanded ? 6 : 0 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={title + " · " + trend.model + " · " + matchLabels[trend.method]}
              accessibilityState={{ expanded }}
              onPress={() => setOpen(expanded ? "" : key)}
              style={{ minHeight: 44, justifyContent: "center", gap: 3 }}
            >
              <Text style={{ color: c.foreground, fontWeight: "700", fontSize: 13 }}>{expanded ? "▾ " : "▸ "}{title}</Text>
              <Text style={{ color: c.foregroundMuted, fontSize: 12 }}>{trend.model} · {matchLabels[trend.method]}{trend.provisional ? " · Provisional" : ""}</Text>
            </Pressable>
            {expanded ? <TrendDetail trend={trend} theme={theme} /> : null}
          </View>
        );
      })}
      {trends.length > 5 ? (
        <Pressable accessibilityRole="button" onPress={() => { setAll(!all); setOpen(null); }} style={{ minHeight: 44, justifyContent: "center" }}>
          <Text style={{ color: c.foreground, fontSize: 13 }}>{all ? "Show fewer groups" : `Show all ${trends.length} groups`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
