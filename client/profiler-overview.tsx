import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { ProfileSnapshot, WasteFinding } from "../shared/profiler";
import {
  ActionButton,
  BadgeTag,
  MetricRow,
  ProfilerProgressBar,
  SectionCard,
  confidenceText,
  coverageText,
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
      note: window.stale ? (window.staleReason ?? "Stale: turn completed without a new sample") : null,
    };
  }
  if (window.visibleEstimateFallback && window.visibleEstimateFallback.value !== null) {
    return {
      value: `${formatTokenCount(window.visibleEstimateFallback.value, true)} tokens`,
      pct: null,
      note: "Reported window maximum unavailable — utilization % hidden",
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
  onInspectFinding,
  theme,
}: {
  snapshot: ProfileSnapshot;
  compact: boolean;
  onInspectFinding(finding: WasteFinding): void;
  theme: ProfilerTheme;
}) {
  const [rawShowDetails, setShowDetails] = useState(false);
  const showDetails = Boolean(rawShowDetails);
  const windowInfo = windowSummaryText(snapshot);
  const { lastTurnOutput, sessionOutput, topFinding } = snapshot.overview;

  return (
    <View style={{ gap: 8 }}>
      <SectionCard
        title="Key metrics"
        trailing={snapshot.overview.window.stale ? <BadgeTag text="Stale" tone="warning" theme={theme} /> : undefined}
        theme={theme}
      >
        <MetricRow
          label="Window used / max"
          value={windowInfo.value}
          note={windowInfo.note}
          compact={compact}
          theme={theme}
          prominent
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
          prominent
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
          prominent
        />
      </SectionCard>

      {topFinding ? (
        <SectionCard
          title="Top finding"
          trailing={<BadgeTag text={confidenceText(topFinding.confidence)} tone="warning" theme={theme} />}
          theme={theme}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{topFinding.title}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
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
              paddingVertical: 10,
              borderRadius: 6,
              backgroundColor: theme.colors.accent,
              justifyContent: "center",
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" }}>
              Open finding evidence
            </Text>
          </Pressable>
        </SectionCard>
      ) : null}

      <SectionCard
        title="Summary status"
        trailing={
          <ActionButton
            label={showDetails ? "Hide details" : "Details"}
            accessibilityLabel={showDetails ? "Hide overview source details" : "Show overview source details"}
            onPress={() => setShowDetails((prev) => !prev)}
            theme={theme}
          />
        }
        theme={theme}
      >
        <MetricRow
          label="Waste findings"
          value={snapshot.waste ? `${snapshot.waste.totalFindings}` : "Unavailable"}
          compact={compact}
          theme={theme}
        />
        <MetricRow
          label="Automation"
          value={snapshot.automation ? (snapshot.automation.optInEnabled ? "Opted in" : "Memory-only") : "Unavailable"}
          compact={compact}
          theme={theme}
        />
        {showDetails ? (
          <View style={{ gap: 8, paddingTop: 4 }}>
            <MetricRow
              label="Provider / model"
              value={[snapshot.overview.provider ?? "Unknown", snapshot.overview.model ?? "Unknown model"].join(" · ")}
              compact={compact}
              theme={theme}
            />
            <MetricRow
              label="Usage source"
              value={snapshot.capabilities.nativeUsage.source ?? snapshot.capabilities.timeline.source ?? "Timeline"}
              compact={compact}
              theme={theme}
            />
            <MetricRow
              label="Scan coverage"
              value={`${coverageText(snapshot.coverage.status)} (${snapshot.coverage.scannedItems} items)`}
              compact={compact}
              theme={theme}
            />
          </View>
        ) : null}
      </SectionCard>
    </View>
  );
}
