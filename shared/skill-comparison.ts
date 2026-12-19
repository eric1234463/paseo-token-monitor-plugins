import { formatReportedUsd, previousHktWeekId } from "./analytics";
import { isKnownModel, type SkillTrend, type SkillWeekPoint } from "./skill-trends";

export const skillMetrics = ["totalTokens", "freshTokens", "durationMs", "reportedCostUsd"] as const;
export type SkillMetric = typeof skillMetrics[number];

export const metricNames: Record<SkillMetric, string> = {
  totalTokens: "Total tokens",
  freshTokens: "Fresh + output",
  durationMs: "Elapsed",
  reportedCostUsd: "Reported USD",
};

export const matchLabels: Record<SkillTrend["method"], string> = {
  exact: "Exact turn ID",
  window: "Time-window estimate",
  mixed: "Mixed ID and window",
  unmatched: "No matched usage",
};

export function formatSkillMetric(metric: SkillMetric, value: number | null, compact = false): string {
  if (value === null || !Number.isFinite(value)) return "N/A";
  if (metric === "reportedCostUsd") return formatReportedUsd(value);
  if (metric === "durationMs") {
    if (value < 1000) return `${Math.round(value)}ms`;
    if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
    const seconds = Math.round(value / 1000);
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
  }
  if (compact && value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (compact && value >= 10_000) return `${(value / 1000).toFixed(1)}k`;
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 });
}

// A percent change requires a real denominator. A missing week never becomes a zero.
export function medianDelta(current: number | null, previous: number | null): string | null {
  if (current === null || previous === null || previous <= 0) return null;
  const delta = (current - previous) / previous * 100;
  if (!Number.isFinite(delta)) return null;
  return `${delta > 0 ? "+" : ""}${delta.toFixed(1)}%`;
}

export function weeklyMedianDelta(weeks: readonly SkillWeekPoint[], metric: SkillMetric, model?: string): string | null {
  if (model !== undefined && (!isKnownModel(model) || model.trim().toLowerCase() === "multiple")) return null;
  const current = weeks.at(-1);
  const previous = weeks.at(-2);
  if (!current || !previous || current.partialWeek || previous.partialWeek ||
      previous.weekId !== previousHktWeekId(current.weekId) ||
      current[metric].n !== current.turns || previous[metric].n !== previous.turns) return null;
  return medianDelta(current[metric].p50, previous[metric].p50);
}
