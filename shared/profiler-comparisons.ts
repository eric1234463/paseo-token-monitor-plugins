import {
  PROFILE_COMPARISON_MAX_COVERAGE_DIFF_PCT,
  PROFILE_COMPARISON_MIN_SUCCESSES,
  makeMetric,
} from "./profiler";
import type {
  CohortStats,
  ComparisonResult,
  DirectionalLabel,
  MetricRecord,
  TaskOutcome,
} from "./profiler";

export interface ComparisonTaskSample {
  workspaceKey: string;
  sessionKey: string;
  taskClass: string;
  workflowVersion: string;
  outcome: TaskOutcome;
  workloadBand: string;
  provider: string;
  model: string;
  scope: string;
  accountingComplete: boolean;
  provisional: boolean;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  totalCostUsd: number | null;
  costScope: string | null;
  elapsedMs: number | null;
  retries: number;
  requiredChecksPassed: boolean | null;
  recordedAt: string;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function safeRateMetric(
  numerator: number | null,
  denominator: number,
  unit: "tokens" | "usd",
  asOf: string | null,
  reasonIfNull: string,
): MetricRecord {
  if (numerator === null || denominator <= 0) {
    return makeMetric({
      value: null,
      unit,
      source: "derived",
      scope: "cohort",
      asOf,
      quality: "unknown",
      coverage: "unavailable",
      reason: reasonIfNull,
    });
  }
  const raw = numerator / denominator;
  const value = unit === "tokens" ? Math.round(raw * 100) / 100 : Math.round(raw * 1_000_000) / 1_000_000;
  return makeMetric({
    value,
    unit,
    source: "derived",
    scope: "cohort",
    asOf,
    quality: "derived",
    coverage: "complete",
    allowFloat: true,
  });
}

function buildCohortStats(
  workflowVersion: string,
  taskClass: string,
  samples: readonly ComparisonTaskSample[],
): CohortStats {
  let excludedUnknown = 0;
  let excludedIncomplete = 0;
  const eligible: ComparisonTaskSample[] = [];

  for (const s of samples) {
    if (s.outcome === "unknown") {
      excludedUnknown += 1;
      continue;
    }
    if (!s.accountingComplete || s.provisional || s.inputTokens === null || s.outputTokens === null) {
      excludedIncomplete += 1;
      continue;
    }
    eligible.push(s);
  }

  const attempts = eligible.length;
  const successes = eligible.filter((s) => s.outcome === "success").length;
  const failures = eligible.filter((s) => s.outcome === "failure").length;
  const totalObserved = samples.length;
  const coveragePct = totalObserved > 0 ? Math.round((attempts / totalObserved) * 1000) / 10 : null;
  const successRate = attempts > 0 ? Math.round((successes / attempts) * 10000) / 10000 : null;

  const latestAsOf =
    eligible.length > 0
      ? eligible.map((s) => s.recordedAt).sort().at(-1) ?? null
      : samples.map((s) => s.recordedAt).sort().at(-1) ?? null;

  const sumField = (getter: (s: ComparisonTaskSample) => number | null): number | null => {
    if (eligible.length === 0) return null;
    let total = 0;
    for (const s of eligible) {
      const v = getter(s);
      if (v === null || !Number.isFinite(v) || v < 0) return null;
      total += v;
    }
    return total;
  };

  // Divide total I + O of ALL eligible attempts (including failures!) by successful task count.
  const totalI = sumField((s) => s.inputTokens);
  const totalO = sumField((s) => s.outputTokens);
  const totalIO = totalI !== null && totalO !== null ? totalI + totalO : null;
  const totalC = sumField((s) => s.cacheReadTokens);
  const totalN = sumField((s) => s.nonReadInputTokens);

  const zeroReason = successes === 0 ? "Zero successful tasks; per-success ratio unavailable." : "Missing required counters.";

  // Cost per success only when every eligible attempt has a valid cost AND identical costScope.
  const costScopes = new Set(eligible.map((s) => s.costScope).filter((v): v is string => Boolean(v)));
  const totalCost =
    costScopes.size === 1 && eligible.every((s) => s.costScope !== null)
      ? sumField((s) => s.totalCostUsd)
      : null;

  const elapsedValues = eligible.map((s) => s.elapsedMs).filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  const retryValues = eligible.map((s) => s.retries).filter((v) => Number.isFinite(v) && v >= 0);

  return {
    workflowVersion,
    taskClass,
    attempts,
    successes,
    failures,
    excludedUnknown,
    excludedIncomplete,
    successRate,
    tokensPerSuccess: safeRateMetric(totalIO, successes, "tokens", latestAsOf, zeroReason),
    inputPerSuccess: safeRateMetric(totalI, successes, "tokens", latestAsOf, zeroReason),
    cacheReadPerSuccess: safeRateMetric(totalC, successes, "tokens", latestAsOf, zeroReason),
    nonReadInputPerSuccess: safeRateMetric(totalN, successes, "tokens", latestAsOf, zeroReason),
    outputPerSuccess: safeRateMetric(totalO, successes, "tokens", latestAsOf, zeroReason),
    medianElapsedMs: median(elapsedValues),
    medianRetries: median(retryValues),
    coveragePct,
    costPerSuccess: totalCost !== null ? safeRateMetric(totalCost, successes, "usd", latestAsOf, zeroReason) : null,
  };
}

/**
 * Compare matched workflow cohorts before (baseline) and after (candidate).
 * Enforces matched (workspaceKey, taskClass, scope, provider, model, workloadBand),
 * coverage delta <= 10pp, >= 5 successes per cohort for directional labels,
 * and endorsement withholding on lower success rate or failed required checks.
 */
export function compareWorkflowCohorts(
  samples: readonly ComparisonTaskSample[],
  options: {
    minSuccesses?: number;
    maxCoverageDiffPct?: number;
  } = {},
): ComparisonResult[] {
  const minSuccesses = options.minSuccesses ?? PROFILE_COMPARISON_MIN_SUCCESSES;
  const maxCoverageDiff = options.maxCoverageDiffPct ?? PROFILE_COMPARISON_MAX_COVERAGE_DIFF_PCT;

  // Group by matched dimensions: workspace, taskClass, scope, provider, model, workloadBand.
  const groups = new Map<string, ComparisonTaskSample[]>();
  for (const s of samples) {
    const key = [s.workspaceKey, s.taskClass, s.scope, s.provider, s.model, s.workloadBand].join("|");
    const list = groups.get(key) ?? [];
    list.push(s);
    groups.set(key, list);
  }

  const results: ComparisonResult[] = [];
  let idx = 0;

  for (const groupSamples of groups.values()) {
    const byVersion = new Map<string, ComparisonTaskSample[]>();
    for (const s of groupSamples) {
      const list = byVersion.get(s.workflowVersion) ?? [];
      list.push(s);
      byVersion.set(s.workflowVersion, list);
    }
    if (byVersion.size < 2) continue;

    // Order versions chronologically by earliest sample timestamp, tie-break by version string.
    const orderedVersions = [...byVersion.entries()].sort((a, b) => {
      const minA = a[1].map((x) => x.recordedAt).sort()[0] ?? "";
      const minB = b[1].map((x) => x.recordedAt).sort()[0] ?? "";
      return minA.localeCompare(minB) || a[0].localeCompare(b[0]);
    });

    const [baselineVer, baselineSamples] = orderedVersions[0];
    const [candidateVer, candidateSamples] = orderedVersions[orderedVersions.length - 1];
    const first = groupSamples[0];

    const baseline = buildCohortStats(baselineVer, first.taskClass, baselineSamples);
    const candidate = buildCohortStats(candidateVer, first.taskClass, candidateSamples);

    const suppressionReasons: string[] = [];
    let suppressed = false;

    if (baseline.successes === 0 || candidate.successes === 0) {
      suppressed = true;
      suppressionReasons.push("Zero successful tasks in baseline or candidate cohort; ratio unavailable.");
    }

    if (
      baseline.coveragePct !== null &&
      candidate.coveragePct !== null &&
      Math.abs(baseline.coveragePct - candidate.coveragePct) > maxCoverageDiff
    ) {
      suppressed = true;
      suppressionReasons.push(
        `Accounting coverage differs by ${Math.abs(baseline.coveragePct - candidate.coveragePct).toFixed(1)}pp (> ${maxCoverageDiff}pp limit).`,
      );
    }

    const baseVal = baseline.tokensPerSuccess.value;
    const candVal = candidate.tokensPerSuccess.value;
    const reductionPct =
      !suppressed && baseVal !== null && candVal !== null && baseVal > 0
        ? Math.round(((baseVal - candVal) / baseVal) * 1000) / 10
        : null;

    let endorsementWithheld = false;
    if (
      baseline.successRate !== null &&
      candidate.successRate !== null &&
      candidate.successRate < baseline.successRate
    ) {
      endorsementWithheld = true;
      suppressionReasons.push(
        `Candidate success rate (${(candidate.successRate * 100).toFixed(1)}%) is lower than baseline (${(baseline.successRate * 100).toFixed(1)}%).`,
      );
    }

    const candidateFailedChecks = candidateSamples.some((s) => s.requiredChecksPassed === false);
    if (candidateFailedChecks) {
      endorsementWithheld = true;
      suppressionReasons.push("Candidate cohort includes failed required checks; positive endorsement withheld.");
    }

    let directionalLabel: DirectionalLabel;
    if (suppressed || reductionPct === null) {
      directionalLabel = "suppressed";
    } else if (baseline.successes < minSuccesses || candidate.successes < minSuccesses) {
      directionalLabel = "insufficient_samples";
      endorsementWithheld = true;
      suppressionReasons.push(`Requires at least ${minSuccesses} successes per cohort for a directional label.`);
    } else if (endorsementWithheld) {
      directionalLabel = "suppressed";
    } else if (reductionPct > 1) {
      directionalLabel = "improved";
    } else if (reductionPct < -1) {
      directionalLabel = "regressed";
    } else {
      directionalLabel = "neutral";
    }

    results.push({
      id: `cmp:${idx++}:${baselineVer}:${candidateVer}`,
      workspaceKey: first.workspaceKey,
      taskClass: first.taskClass,
      provider: first.provider,
      model: first.model,
      scope: first.scope,
      workloadBand: first.workloadBand,
      baseline,
      candidate,
      reductionPct,
      directionalLabel,
      endorsementWithheld,
      suppressionReasons,
      observationalNote: "Observational comparison across matched cohorts; not a causal guarantee or dollar equivalence.",
    });
  }

  return results;
}
