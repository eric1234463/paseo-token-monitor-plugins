import { computeSkillCosts } from "./skill-costs";
import type { SkillCostMethod, SkillCostSummary, SkillCostTurnInput, SkillCostUnitInput } from "./skill-costs";

export const SKILL_TREND_WEEKS = 6;

export interface SkillDistribution {
  n: number;
  mean: number | null;
  p50: number | null;
  p90: number | null;
}

export interface SkillTrendMetrics {
  turns: number;
  completed: number;
  totalTokens: SkillDistribution;
  freshTokens: SkillDistribution;
  reportedCostUsd: SkillDistribution;
  durationMs: SkillDistribution;
}

export interface SkillWeekPoint extends SkillTrendMetrics {
  weekId: string;
  partialWeek: boolean;
  fingerprints: string[];
  unknownVersions: number;
}

export interface SkillVersionPoint extends SkillTrendMetrics {
  fingerprint: string;
  firstWeekId: string;
  lastWeekId: string;
}

export type SkillTrendMethod = "exact" | "window" | "mixed" | "unmatched";

export interface SkillTrend {
  provider: string;
  model: string;
  skill: string;
  method: SkillTrendMethod;
  provisional: boolean;
  weeks: SkillWeekPoint[];
  versions: SkillVersionPoint[];
}

export interface SkillTrendUnitInput extends SkillCostUnitInput {
  /** Native provider model reported on the unit (preferred over turn fallback when known). */
  model?: string | null;
  /** Unit coverage ("complete" | "partial" | "estimated" | "unavailable"); non-complete units omit token/cost samples. */
  coverage?: string | null;
}

export interface SkillTrendTurnInput extends SkillCostTurnInput {
  model: string;
  outcome: string;
  /** A native exact link outside this week makes the turn's in-week costs incomplete. */
  hasForeignUsage?: boolean;
  coverage?: string | null;
  /** Observed 12-hex SKILL.md content fingerprints matching this turn and skill slug. */
  fingerprints?: readonly string[];
}

export interface SkillTrendWeekInput {
  weekId: string;
  /** Optional UTC ms start of this HKT week (used to detect turns starting before week start). */
  startMs?: number;
  partialWeek: boolean;
  units: readonly SkillTrendUnitInput[];
  turns: readonly SkillTrendTurnInput[];
}

export interface SkillPerformanceResult {
  summary: SkillCostSummary;
  trends: SkillTrend[];
}

const FINGERPRINT_12HEX_RE = /^[0-9a-f]{12}$/i;

const finiteNonNeg = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

const finitePos = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

const isKnownModel = (m: string | null | undefined): m is string =>
  typeof m === "string" && m.trim().length > 0 && m.trim().toLowerCase() !== "unknown";

const isIncompleteCoverage = (cov: string | null | undefined): boolean =>
  cov === "partial" || cov === "estimated" || cov === "unavailable";

const compositeTurnKey = (provider: string, sessionKey: string, turnKey: string): string =>
  `${provider}\0${sessionKey}\0${turnKey}`;

/** Continuous linear-interpolation percentile `(n - 1) * p`, preserving 0 and small n. */
export function computeDistribution(values: readonly number[]): SkillDistribution {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  const n = clean.length;
  if (n === 0) return { n: 0, mean: null, p50: null, p90: null };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += clean[i];
  const pct = (p: number): number => {
    if (n === 1) return clean[0];
    const pos = (n - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? clean[lo] : clean[lo] + (clean[hi] - clean[lo]) * (pos - lo);
  };
  return { n, mean: sum / n, p50: pct(0.5), p90: pct(0.9) };
}

interface MetricSamples {
  turns: number;
  completed: number;
  totalTokens: number[];
  freshTokens: number[];
  reportedCostUsd: number[];
  durationMs: number[];
}

const emptySamples = (): MetricSamples => ({
  turns: 0,
  completed: 0,
  totalTokens: [],
  freshTokens: [],
  reportedCostUsd: [],
  durationMs: [],
});

const finalizeMetrics = (s: MetricSamples): SkillTrendMetrics => ({
  turns: s.turns,
  completed: s.completed,
  totalTokens: computeDistribution(s.totalTokens),
  freshTokens: computeDistribution(s.freshTokens),
  reportedCostUsd: computeDistribution(s.reportedCostUsd),
  durationMs: computeDistribution(s.durationMs),
});

interface SeriesAcc {
  provider: string;
  model: string;
  skill: string;
  method: SkillTrendMethod;
  provisional: boolean;
  weekSamples: Map<string, MetricSamples & { fingerprints: Set<string>; unknownVersions: number; partialOverride: boolean }>;
  versionSamples: Map<string, MetricSamples & { firstWeekId: string; lastWeekId: string; firstObservedEndMs: number }>;
  totalTurns: number;
  latestActiveWeekIdx: number;
}

const EMPTY_SUMMARY: SkillCostSummary = {
  rows: [],
  totalUnits: 0,
  unmatchedUnits: 0,
  ambiguousUnits: 0,
  sharedUnits: 0,
  unassignedUnits: 0,
};

/**
 * Compute both the selected (last) week's `SkillCostSummary` and the multi-week `SkillTrend[]`
 * in a single pass over `computeSkillCosts`, avoiding duplicate attribution work.
 */
export function computeSkillPerformance(weekInputs: readonly SkillTrendWeekInput[]): SkillPerformanceResult {
  const seriesMap = new Map<string, SeriesAcc>();
  let selectedSummary: SkillCostSummary = EMPTY_SUMMARY;

  for (let weekIdx = 0; weekIdx < weekInputs.length; weekIdx++) {
    const week = weekInputs[weekIdx];
    const assignedByTurn = new Map<string, Array<{ unit: SkillTrendUnitInput; method: SkillCostMethod }>>();

    const weekSummary = computeSkillCosts(week.units, week.turns, {
      onAssign(unit, turn, method) {
        if (turn.skillBucket !== "single_skill" || !turn.skillLabel || turn.foreignWeek) return;
        const cKey = compositeTurnKey(turn.provider, turn.sessionKey, turn.turnKey);
        let list = assignedByTurn.get(cKey);
        if (!list) assignedByTurn.set(cKey, (list = []));
        list.push({ unit: unit as SkillTrendUnitInput, method });
      },
    });
    if (weekIdx === weekInputs.length - 1) {
      selectedSummary = weekSummary;
    }

    for (const turn of week.turns) {
      if (turn.foreignWeek || turn.skillBucket !== "single_skill" || !turn.skillLabel) continue;

      const assigned = assignedByTurn.get(compositeTurnKey(turn.provider, turn.sessionKey, turn.turnKey)) ?? [];
      let method: SkillTrendMethod;
      if (assigned.length === 0) {
        method = "unmatched";
      } else {
        let hasExact = false;
        let hasWindow = false;
        for (const a of assigned) {
          if (a.method === "exact") hasExact = true;
          else hasWindow = true;
        }
        method = hasExact && hasWindow ? "mixed" : hasExact ? "exact" : "window";
      }

      const nativeModels = new Set<string>();
      for (const a of assigned) {
        if (isKnownModel(a.unit.model)) nativeModels.add(a.unit.model.trim());
      }
      const resolvedModel =
        nativeModels.size === 1
          ? [...nativeModels][0]
          : nativeModels.size > 1
            ? "multiple"
            : isKnownModel(turn.model)
              ? turn.model.trim()
              : "unknown";

      const turnProvisional = assigned.some((a) => a.unit.provisional);
      const duration = finitePos(turn.latencyMs);
      const spansWeeks = turn.hasForeignUsage || (
        typeof week.startMs === "number" &&
        duration !== null &&
        Number.isFinite(turn.endMs) &&
        turn.endMs - duration < week.startMs);
      const incompleteSource =
        isIncompleteCoverage(turn.coverage) ||
        assigned.some((a) => isIncompleteCoverage(a.unit.coverage));

      let totalTokens: number | null = null;
      let freshTokens: number | null = null;
      let reportedCostUsd: number | null = null;

      if (assigned.length > 0 && !incompleteSource && !spansWeeks) {
        let totSum = 0;
        let totOk = true;
        let freshSum = 0;
        let freshOk = true;
        let costSum = 0;
        let costOk = true;

        for (const { unit } of assigned) {
          const inp = finiteNonNeg(unit.inputTokens);
          const nr = finiteNonNeg(unit.nonReadInputTokens);
          const outp = finiteNonNeg(unit.outputTokens);
          const cost = finiteNonNeg(unit.reportedCostUsd);

          if (inp !== null && outp !== null) totSum += inp + outp;
          else totOk = false;

          if (nr !== null && outp !== null) freshSum += nr + outp;
          else freshOk = false;

          if (cost !== null) costSum += cost;
          else costOk = false;
        }

        if (totOk) totalTokens = totSum;
        if (freshOk) freshTokens = freshSum;
        if (costOk) reportedCostUsd = costSum;
      }

      const validFps = [
        ...new Set(
          (turn.fingerprints ?? [])
            .filter((fp) => typeof fp === "string" && FINGERPRINT_12HEX_RE.test(fp.trim()))
            .map((fp) => fp.trim().toLowerCase()),
        ),
      ].sort();

      const seriesKey = `${turn.provider}\0${resolvedModel}\0${turn.skillLabel}\0${method}`;
      let series = seriesMap.get(seriesKey);
      if (!series) {
        series = {
          provider: turn.provider,
          model: resolvedModel,
          skill: turn.skillLabel,
          method,
          provisional: false,
          weekSamples: new Map(),
          versionSamples: new Map(),
          totalTurns: 0,
          latestActiveWeekIdx: -1,
        };
        seriesMap.set(seriesKey, series);
      }

      if (turnProvisional) series.provisional = true;
      series.totalTurns += 1;
      if (weekIdx > series.latestActiveWeekIdx) series.latestActiveWeekIdx = weekIdx;

      let ws = series.weekSamples.get(week.weekId);
      if (!ws) {
        ws = { ...emptySamples(), fingerprints: new Set<string>(), unknownVersions: 0, partialOverride: false };
        series.weekSamples.set(week.weekId, ws);
      }
      if (spansWeeks) ws.partialOverride = true;

      const addTurnSample = (target: MetricSamples) => {
        target.turns += 1;
        if (turn.outcome === "completed") target.completed += 1;
        if (totalTokens !== null) target.totalTokens.push(totalTokens);
        if (freshTokens !== null) target.freshTokens.push(freshTokens);
        if (reportedCostUsd !== null) target.reportedCostUsd.push(reportedCostUsd);
        if (duration !== null) target.durationMs.push(duration);
      };

      addTurnSample(ws);
      // Multiple distinct valid fingerprints on one turn count once under unknownVersions, never duplicated in versions.
      if (validFps.length !== 1) {
        ws.unknownVersions += 1;
      } else {
        const fp = validFps[0];
        ws.fingerprints.add(fp);
        let vs = series.versionSamples.get(fp);
        if (!vs) {
          vs = {
            ...emptySamples(),
            firstWeekId: week.weekId,
            lastWeekId: week.weekId,
            firstObservedEndMs: turn.endMs,
          };
          series.versionSamples.set(fp, vs);
        } else {
          if (week.weekId < vs.firstWeekId) vs.firstWeekId = week.weekId;
          if (week.weekId > vs.lastWeekId) vs.lastWeekId = week.weekId;
          if (turn.endMs < vs.firstObservedEndMs) vs.firstObservedEndMs = turn.endMs;
        }
        addTurnSample(vs);
      }
    }
  }

  const lastIdx = weekInputs.length - 1;
  const trends = [...seriesMap.values()]
    .map((series): SkillTrend & { _activeLatest: number; _latestIdx: number; _totalTurns: number } => {
      const weeks: SkillWeekPoint[] = weekInputs.map((w) => {
        const ws = series.weekSamples.get(w.weekId);
        if (!ws) {
          return {
            weekId: w.weekId,
            partialWeek: w.partialWeek,
            ...finalizeMetrics(emptySamples()),
            fingerprints: [],
            unknownVersions: 0,
          };
        }
        return {
          weekId: w.weekId,
          partialWeek: w.partialWeek || ws.partialOverride,
          ...finalizeMetrics(ws),
          fingerprints: [...ws.fingerprints].sort(),
          unknownVersions: ws.unknownVersions,
        };
      });

      const versions: SkillVersionPoint[] = [...series.versionSamples.entries()]
        .map(([fingerprint, vs]) => ({
          fingerprint,
          firstWeekId: vs.firstWeekId,
          lastWeekId: vs.lastWeekId,
          ...finalizeMetrics(vs),
          _firstEndMs: vs.firstObservedEndMs,
        }))
        .sort(
          (a, b) =>
            b._firstEndMs - a._firstEndMs ||
            a.fingerprint.localeCompare(b.fingerprint),
        )
        .map(({ _firstEndMs, ...v }) => v);

      return {
        provider: series.provider,
        model: series.model,
        skill: series.skill,
        method: series.method,
        provisional: series.provisional,
        weeks,
        versions,
        _activeLatest: series.latestActiveWeekIdx === lastIdx ? 1 : 0,
        _latestIdx: series.latestActiveWeekIdx,
        _totalTurns: series.totalTurns,
      };
    })
    .sort(
      (a, b) =>
        b._activeLatest - a._activeLatest ||
        b._latestIdx - a._latestIdx ||
        b._totalTurns - a._totalTurns ||
        a.provider.localeCompare(b.provider) ||
        a.skill.localeCompare(b.skill) ||
        a.model.localeCompare(b.model) ||
        a.method.localeCompare(b.method),
    )
    .map(({ _activeLatest, _latestIdx, _totalTurns, ...trend }) => trend);

  return { summary: selectedSummary, trends };
}

export function computeSkillTrends(weekInputs: readonly SkillTrendWeekInput[]): SkillTrend[] {
  return computeSkillPerformance(weekInputs).trends;
}
