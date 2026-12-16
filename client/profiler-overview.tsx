import { Pressable, Text, View } from "react-native";
import type { ProfileSnapshot, ProfileView, WasteFinding } from "../shared/profiler";
import {
  BadgeTag,
  MetricRow,
  ProfilerProgressBar,
  SectionCard,
  confidenceText,
  formatMetricValue,
  formatTokenCount,
} from "./profiler-components";
import type { ProfilerTheme } from "./profiler-components";

function windowSummaryText(snapshot: ProfileSnapshot): {
  value: string;
  pct: number | null;
  note: string | null;
} {
  const { window } = snapshot.overview;
  const used = window.used.value;
  const max = window.max.value;
  const pct = window.utilizationPct.value;
  if (used !== null && max !== null && max > 0) {
    const pctText = pct !== null ? ` (${pct.toFixed(1)}%)` : "";
    return {
      value: `${Math.round(used).toLocaleString("en-US")} / ${Math.round(max).toLocaleString("en-US")} tokens${pctText}`,
      pct: pct ?? Math.min(100, (used / max) * 100),
      note: window.stale ? (window.staleReason ?? "Stale: turn completed without a new sample") : "Occupancy excludes output",
    };
  }
  if (window.visibleEstimateFallback && window.visibleEstimateFallback.value !== null) {
    return {
      value: `${formatTokenCount(window.visibleEstimateFallback.value, true)} tokens`,
      pct: null,
      note: "Absent reported max — no utilization %",
    };
  }
  return {
    value: formatMetricValue(window.used),
    pct: null,
    note: window.used.reason ?? "Window usage not provided",
  };
}

export function ProfilerOverviewView({
  snapshot,
  compact,
  onSelectView,
  onInspectFinding,
  theme,
}: {
  snapshot: ProfileSnapshot;
  compact: boolean;
  onSelectView(view: ProfileView): void;
  onInspectFinding(finding: WasteFinding): void;
  theme: ProfilerTheme;
}) {
  const windowInfo = windowSummaryText(snapshot);
  const { lastTurnOutput, sessionOutput, topFinding } = snapshot.overview;

  return (
    <View style={{ gap: 10 }}>
      <SectionCard
        title="Overview"
        trailing={snapshot.overview.window.stale ? <BadgeTag text="Stale" tone="warning" theme={theme} /> : undefined}
        theme={theme}
      >
        <MetricRow
          label="Window used / max"
          value={windowInfo.value}
          note={windowInfo.note}
          compact={compact}
          theme={theme}
        />
        {windowInfo.pct !== null ? (
          <ProfilerProgressBar
            label="Overview context window used"
            pct={windowInfo.pct}
            valueText={`${windowInfo.pct.toFixed(1)}% used`}
            barColor={
              windowInfo.pct >= 90
                ? theme.colors.statusDanger
                : windowInfo.pct >= 70
                  ? theme.colors.statusWarning
                  : theme.colors.accent
            }
            theme={theme}
          />
        ) : null}

        <MetricRow
          label={lastTurnOutput.scope === "unknown" && lastTurnOutput.value !== null ? "Latest reported output (scope unknown)" : "Last completed turn output"}
          value={
            lastTurnOutput.value !== null
              ? `${formatMetricValue(lastTurnOutput)} tokens`
              : formatMetricValue(lastTurnOutput)
          }
          note={lastTurnOutput.reason}
          compact={compact}
          theme={theme}
        />

        <MetricRow
          label="Session output"
          value={
            sessionOutput.value !== null
              ? `${sessionOutput.coverage === "partial" ? "Known subtotal " : ""}${formatMetricValue(sessionOutput)} tokens`
              : formatMetricValue(sessionOutput)
          }
          note={sessionOutput.reason}
          compact={compact}
          theme={theme}
        />
      </SectionCard>

      {topFinding ? (
        <SectionCard
          title="Top finding"
          trailing={<BadgeTag text={confidenceText(topFinding.confidence)} tone="warning" theme={theme} />}
          theme={theme}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{topFinding.title}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {topFinding.measured && topFinding.affectedTokens !== null
              ? `${formatTokenCount(topFinding.affectedTokens, true)} affected tokens · `
              : "Unmeasured · "}
            {topFinding.reason}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open evidence for ${topFinding.title}`}
            onPress={() => onInspectFinding(topFinding)}
            style={{
              minHeight: 44,
              paddingHorizontal: 12,
              borderRadius: 6,
              backgroundColor: theme.colors.accent,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
              Open finding evidence
            </Text>
          </Pressable>
        </SectionCard>
      ) : null}

      <SectionCard title="Profiler views" theme={theme}>
        <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 8 }}>
          {([
            ["context", "Context", "Capacity, composition & instructions"],
            ["consumption", "Consumption", snapshot.consumption ? "I/C/N/O/W/R & per-turn bars" : "Unavailable"],
            ["waste", "Waste", snapshot.waste ? `${snapshot.waste.totalFindings} finding(s)` : "Unavailable"],
            ["automation", "Automation", snapshot.automation ? (snapshot.automation.optInEnabled ? "Opted in" : "Local hints & opt-in") : "Unavailable"],
          ] as const).map(([viewId, label, hint]) => (
            <Pressable
              key={viewId}
              accessibilityRole="button"
              accessibilityLabel={`Open ${label} view: ${hint}`}
              onPress={() => onSelectView(viewId)}
              style={{
                flex: compact ? undefined : 1,
                minWidth: compact ? undefined : 140,
                minHeight: 44,
                padding: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                justifyContent: "center",
                gap: 2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>{label}</Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{hint}</Text>
            </Pressable>
          ))}
        </View>
      </SectionCard>
    </View>
  );
}
