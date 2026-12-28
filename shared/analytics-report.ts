import {
  ANALYTICS_REPORT_VERSION,
  formatReportedUsd as fmtCost,
  formatHktDateTime,
  hktWeekBounds,
} from "./analytics";
import type { AgentRole, AnalyticsCoverage, TurnOutcome } from "./analytics";
import { mineAutomationPatterns } from "./profiler-automation";
import type { PersistedTraceSummary } from "./profiler-automation";
import type { WasteToolCategory } from "./profiler";
import { normalizeWasteToolCategory } from "./profiler-waste";
import type { SkillCostSummary } from "./skill-costs";
import type { SkillTrend, SkillTrendMetrics } from "./skill-trends";
import { formatSkillMetric, skillMetrics, weeklyMedianDelta } from "./skill-comparison";

export interface WeeklyTotals {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  reportedCostUsd: number | null;
  sessionCount: number;
  turnCount: number;
  completedTurns: number;
  failedTurns: number;
  canceledTurns: number;
  unknownTurns: number;
  unitCount: number;
  provisionalUnitCount: number;
  wasteTokensEst: number;
  toolCallsCount: number;
  toolErrorsCount: number;
  compactionCount: number;
  duplicateReadCount: number;
  pollingCount: number;
  retryCount: number;
  repeatedSequenceCount: number;
}

export interface WeeklyGroupRow {
  key: string;
  label: string;
  provider?: string;
  model?: string;
  role?: AgentRole;
  sessionCount: number;
  turnCount: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: number | null;
  wasteTokensEst: number;
  provisionalSharePct: number | null;
}

export interface WeeklySessionRow {
  sessionKey: string;
  workspaceKey: string;
  parentAgentKey: string | null;
  agentRole: AgentRole;
  isBackground: boolean;
  provider: string;
  model: string;
  sourceKind: string;
  turnCount: number;
  completedTurns: number;
  failedTurns: number;
  canceledTurns: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: number | null;
  wasteTokensEst: number;
  coverage: AnalyticsCoverage;
  provisional: boolean;
  incompleteReason: string | null;
}

export interface WeeklyWasteAggregate {
  ruleId: string;
  affectedSessions: number;
  affectedTurns: number;
  matchedCount: number;
  estimatedTokens: number;
  measured: boolean;
}

export interface WeeklyWasteToolCategoryAggregate {
  ruleId: string;
  toolCategory: WasteToolCategory;
  measured: boolean;
  affectedSessions: number;
  affectedTurns: number;
  matchedCount: number;
  affectedTokensEst: number | null;
}

export interface WeeklyCoverageSummary {
  inputCoverage: AnalyticsCoverage;
  cacheCoverage: AnalyticsCoverage;
  outputCoverage: AnalyticsCoverage;
  costCoverage: AnalyticsCoverage;
  turnCoverage: AnalyticsCoverage;
  disabledIntervalCount: number;
  disabledMinutesInWeek: number;
  excludedWorkspaceCount: number;
  incompleteSessionCount: number;
  hasCoverageGaps?: boolean;
  unsupportedProviders: string[];
  cutoffNotes: string[];
}

export interface WeeklySkillRow {
  skillSlug: string;
  explicitActivationTurns: number;
  skillMdReadTurns: number;
  listedOrMentionedTurns: number;
  singleSkillTurns: number;
  sharedTurns: number;
  versionFingerprints: string[];
  estimatedLoadTokens: number | null;
  alignedSingleSkillTurns: number;
  medianAlignedInputTokens: number | null;
  medianAlignedNonReadTokens: number | null;
  medianAlignedOutputTokens: number | null;
  medianLatencyMs: number | null;
  toolErrorsCount: number;
  duplicateReadCount: number;
  retryLoopCount: number;
}

export interface WeeklySkillBucketSummary {
  singleSkillTurns: number;
  sharedTurns: number;
  unassignedTurns: number;
  sharedAlignedInputTokens: number | null;
  sharedAlignedNonReadTokens: number | null;
  sharedAlignedOutputTokens: number | null;
  unassignedAlignedInputTokens: number | null;
  unassignedAlignedNonReadTokens: number | null;
  unassignedAlignedOutputTokens: number | null;
}

export interface WeeklySkillCoUse {
  pair: string;
  turns: number;
}

export interface WeeklyWorkflowSequence {
  sequence: string;
  turns: number;
  medianLatencyMs: number | null;
}

export interface WeeklyDispatchSummary {
  createAgentCalls: number;
  sendPromptCalls: number;
  followUpSharePct: number | null;
  listProfilesCalls: number;
  compactionsCount: number;
  activeChildAgentsCount: number;
  singleTurnChildAgentsCount: number;
  coverageNote: string;
}

export interface WeeklyContextCategoryRow {
  category: "user" | "assistant" | "reasoning" | "tools" | "mcp" | "tasks_other";
  label: string;
  estimatedTokens: number;
  sharePct: number | null;
  argTokensEst: number | null;
  resultTokensEst: number | null;
}

export interface WeeklyContextCompositionSummary {
  observedTurnsCount: number;
  missingTimelineTurnsCount: number;
  totalVisibleTokensEst: number | null;
  skillLoadTokensEstSeparate: number | null;
  categories: WeeklyContextCategoryRow[];
}

export interface WeeklyReportInput {
  weekId: string;
  generatedAtMs: number;
  totals: WeeklyTotals;
  previousWeekId: string;
  previousTotals: WeeklyTotals | null;
  coverage: WeeklyCoverageSummary;
  byProviderModel: WeeklyGroupRow[];
  byWorkspace: WeeklyGroupRow[];
  byRole: WeeklyGroupRow[];
  waste: WeeklyWasteAggregate[];
  wasteByToolCategory?: WeeklyWasteToolCategoryAggregate[];
  traces: PersistedTraceSummary[];
  sessions: WeeklySessionRow[];
  skills?: WeeklySkillRow[];
  skillBuckets?: WeeklySkillBucketSummary;
  skillCoUse?: WeeklySkillCoUse[];
  workflowSequences?: WeeklyWorkflowSequence[];
  dispatch?: WeeklyDispatchSummary;
  contextComposition?: WeeklyContextCompositionSummary;
  skillCosts?: SkillCostSummary;
  skillTrends?: SkillTrend[];
}

export interface RankedWeeklyAction {
  rank: number;
  title: string;
  category: "waste" | "cache" | "reliability" | "automation" | "coverage";
  affectedSessions: number;
  affectedTurns: number;
  estimatedImpactTokens: number | null;
  rationale: string;
}

export interface WeeklyReportResult {
  markdown: string;
  status: "ready" | "partial" | "empty";
  rankedActions: RankedWeeklyAction[];
}

const fmtInt = (n: number | null): string => (n === null ? "N/A" : Math.round(n).toLocaleString("en-US"));
const fmtPct = (n: number | null): string => (n === null ? "N/A" : `${n.toFixed(1)}%`);

const cacheHitPct = (input: number | null, cacheRead: number | null): number | null => {
  if (input === null || cacheRead === null || input <= 0) return null;
  return Math.max(0, Math.min(100, (cacheRead / input) * 100));
};

const fmtDelta = (curr: number | null, prev: number | null, formatter: (v: number) => string): string => {
  if (curr === null || prev === null) return "N/A";
  const diff = curr - prev;
  const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
  const pct = prev > 0 ? ` (${sign}${((Math.abs(diff) / prev) * 100).toFixed(1)}%)` : "";
  return `${sign}${formatter(Math.abs(diff))}${pct}`;
};

const shortKey = (prefix: string, key: string): string => `${prefix}:${key.slice(0, 10)}`;

const sanitizeLabel = (value: string): string => value.replace(/[\r\n|`<>]/g, " ").trim().slice(0, 80) || "unknown";

function appendSkillTrends(lines: string[], trends: readonly SkillTrend[]): void {
  lines.push("### Skill performance by week", "");
  lines.push("Each single-skill turn counts once. Mixed turns combine ID and window matches in their own group. Elapsed time includes waits. Completed turns can still contain unsuccessful work.");
  lines.push("Values show mean / P50 / P90 (sample count). Percentiles use linear interpolation. Missing metrics are omitted independently. Fresh includes non-read input plus output. Each week uses UTC+8.");
  lines.push("P50 changes compare adjacent, fully observed weeks only. Content fingerprints describe observed reads, which may be partial. Compare similar tasks before drawing conclusions.", "");
  if (!trends.length) {
    lines.push("No single-skill turns in this period.", "");
    return;
  }
  lines.push("| Skill · Provider · Model · Match | Week or observed content | Completed / Turns | Total tokens | Fresh + output | Elapsed | Reported USD |");
  lines.push("| :--- | :--- | ---: | :--- | :--- | :--- | :--- |");
  for (const trend of trends) {
    const label = [trend.skill, trend.provider, trend.model, trend.method].map(sanitizeLabel).join(" · ") +
      (trend.provisional ? " · provisional" : "");
    const addRow = (period: string, stats: SkillTrendMetrics, compare = false) => {
      const cells = skillMetrics.map(metric => {
        const d = stats[metric];
        if (!d.n) return "N/A";
        const values = [d.mean, d.p50, d.p90].map(v => formatSkillMetric(metric, v)).join(" / ");
        const delta = compare ? weeklyMedianDelta(trend.weeks, metric, trend.model) : null;
        return `${values} (${d.n})${delta ? " · P50 " + delta : ""}`;
      });
      lines.push(`| ${label} | ${period} | ${stats.completed} / ${stats.turns} | ${cells.join(" | ")} |`);
    };
    for (const week of [...trend.weeks].reverse()) {
      if (!week.turns) continue;
      const ids = week.fingerprints.map(sanitizeLabel);
      if (week.unknownVersions) ids.push(`${week.unknownVersions} unknown`);
      const content = ids.length ? " · " + ids.join(", ") : "";
      addRow(week.weekId + (week.partialWeek ? " partial" : "") + content, week, week === trend.weeks.at(-1));
    }
    if (trend.versions.length > 1) {
      for (const v of trend.versions) {
        addRow(`Read ${sanitizeLabel(v.fingerprint)} · ${v.firstWeekId}–${v.lastWeekId}`, v);
      }
    }
  }
  lines.push("");
}

function rankActions(input: WeeklyReportInput): RankedWeeklyAction[] {
  const candidates: Array<Omit<RankedWeeklyAction, "rank"> & { score: number }> = [];

  // 1. Waste rules (only measured estimated tokens, never unknowns)
  for (const w of input.waste) {
    if (!w.measured || w.matchedCount <= 0) continue;
    const ruleTitles: Record<string, string> = {
      duplicate_read: "Eliminate duplicate file/skill reads",
      large_tool_result: "Bound large tool outputs with targeted reads/filters",
      repeated_generation: "Cache or consolidate repeated tool generations",
      context_pressure: "Reduce mid-session context compactions",
      instruction_overhead: "Trim recurring instruction overhead",
      polling: "Replace repeated polling loops with event-driven waits",
      retries: "Fix recurring tool/turn retry loops",
    };
    candidates.push({
      title: ruleTitles[w.ruleId] ?? `Reduce ${sanitizeLabel(w.ruleId)} waste`,
      category: "waste",
      affectedSessions: w.affectedSessions,
      affectedTurns: w.affectedTurns,
      estimatedImpactTokens: w.estimatedTokens > 0 ? w.estimatedTokens : null,
      rationale: `${w.matchedCount} occurrences across ${w.affectedSessions} session(s) (~${fmtInt(w.estimatedTokens)} est. span tokens, separate from native accounting).`,
      score: w.estimatedTokens + w.matchedCount * 500,
    });
  }

  // 2. Low cache hit ratio on high-burn provider/model
  for (const row of input.byProviderModel) {
    const hit = cacheHitPct(row.inputTokens, row.cacheReadTokens);
    if (hit !== null && hit < 45 && (row.nonReadInputTokens ?? 0) >= 50_000) {
      const potential = Math.round((row.nonReadInputTokens ?? 0) * 0.25);
      candidates.push({
        title: `Improve prompt cache reuse on ${sanitizeLabel(row.label)}`,
        category: "cache",
        affectedSessions: row.sessionCount,
        affectedTurns: row.turnCount,
        estimatedImpactTokens: potential,
        rationale: `Cache hit ratio is ${hit.toFixed(1)}% with ${fmtInt(row.nonReadInputTokens)} non-read input tokens across ${row.sessionCount} session(s).`,
        score: potential * 0.6,
      });
    }
  }

  // 3. Elevated failed/canceled turns
  const failedOrCanceled = input.totals.failedTurns + input.totals.canceledTurns;
  if (failedOrCanceled > 0 && input.totals.turnCount > 0 && failedOrCanceled / input.totals.turnCount >= 0.1) {
    const affectedSessions = input.sessions.filter((s) => s.failedTurns + s.canceledTurns > 0).length;
    candidates.push({
      title: "Investigate failed and canceled turn churn",
      category: "reliability",
      affectedSessions,
      affectedTurns: failedOrCanceled,
      estimatedImpactTokens: null,
      rationale: `${failedOrCanceled}/${input.totals.turnCount} turns (${((failedOrCanceled / input.totals.turnCount) * 100).toFixed(1)}%) ended failed or canceled across ${affectedSessions} session(s).`,
      score: failedOrCanceled * 4_000,
    });
  }

  // 4. Automation candidates from allowlisted repeated sequences
  if (input.traces.length > 0) {
    const mined = mineAutomationPatterns(input.traces, {
      workspaceKey: "weekly-all",
      currentSessionKey: "weekly-all",
      optInEnabled: true,
    });
    const recs = [...mined.recurringRecommendations, ...mined.localHints];
    for (const rec of recs.slice(0, 2)) {
      candidates.push({
        title: `Automate repeated ${sanitizeLabel(rec.kind)} pattern (${sanitizeLabel(rec.signatureKey).slice(0, 48)})`,
        category: "automation",
        affectedSessions: rec.distinctSessions,
        affectedTurns: rec.occurrenceCount,
        estimatedImpactTokens: rec.repeatedSpanTokens > 0 ? rec.repeatedSpanTokens : null,
        rationale: `Seen ${rec.occurrenceCount} times across ${rec.distinctSessions} session(s); ~${fmtInt(rec.repeatedSpanTokens)} est. repeated span tokens.`,
        score: rec.repeatedSpanTokens + rec.occurrenceCount * 1_000,
      });
    }
  }

  // 5. Coverage / provisional data gap (never counted as savings!)
  if (input.coverage.incompleteSessionCount > 0 || input.totals.provisionalUnitCount > 0) {
    candidates.push({
      title: "Close accounting coverage gaps (not counted as savings)",
      category: "coverage",
      affectedSessions: input.coverage.incompleteSessionCount,
      affectedTurns: 0,
      estimatedImpactTokens: null,
      rationale: `${input.coverage.incompleteSessionCount} session(s) had partial/incomplete coverage and ${input.totals.provisionalUnitCount}/${input.totals.unitCount} unit(s) were provisional.`,
      score: 100,
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  return candidates.slice(0, 5).map(({ score: _score, ...rest }, idx) => ({
    rank: idx + 1,
    ...rest,
  }));
}

/**
 * Pure deterministic builder for the sanitized weekly Markdown report (`reports/YYYY-Www.md`).
 * Contains ONLY allowlisted aggregates and HMAC-pseudonymized identifiers.
 */
export function buildWeeklyReport(input: WeeklyReportInput): WeeklyReportResult {
  const bounds = hktWeekBounds(input.weekId);
  const { totals, previousTotals, coverage } = input;
  const currCachePct = cacheHitPct(totals.inputTokens, totals.cacheReadTokens);
  const prevCachePct = previousTotals ? cacheHitPct(previousTotals.inputTokens, previousTotals.cacheReadTokens) : null;
  const rankedActions = rankActions(input);
  const mined =
    input.traces.length > 0
      ? mineAutomationPatterns(input.traces, {
          workspaceKey: "weekly-all",
          currentSessionKey: "weekly-all",
          optInEnabled: true,
        })
      : null;
  const minedRecommendations = mined ? [...mined.recurringRecommendations, ...mined.localHints] : [];

  const hasMissingCounters =
    totals.unitCount > 0 &&
    (coverage.inputCoverage !== "complete" || coverage.outputCoverage !== "complete");
  const hasMissingTimeline = (input.contextComposition?.missingTimelineTurnsCount ?? 0) > 0;
  const hasMissingUnits = totals.turnCount > 0 && totals.unitCount === 0;

  const status: "ready" | "partial" | "empty" =
    totals.sessionCount === 0 && totals.unitCount === 0 && totals.turnCount === 0 && !coverage.hasCoverageGaps
      ? "empty"
      : coverage.incompleteSessionCount > 0 ||
          coverage.disabledIntervalCount > 0 ||
          totals.provisionalUnitCount > 0 ||
          Boolean(coverage.hasCoverageGaps) ||
          hasMissingCounters ||
          hasMissingTimeline ||
          hasMissingUnits
        ? "partial"
        : "ready";

  const lines: string[] = [];
  lines.push(`# Weekly Token & Efficiency Report — ${input.weekId}`);
  lines.push("");
  lines.push(`- **Week window (HKT):** ${bounds.startHkt} to ${bounds.endHkt}`);
  lines.push(`- **Generated at:** ${formatHktDateTime(input.generatedAtMs)}`);
  lines.push(`- **Report status:** ${status}`);
  lines.push(`- **Report schema:** ${ANALYTICS_REPORT_VERSION}`);
  lines.push(`- **Privacy:** Sanitized aggregates and HMAC pseudonymous IDs only (no raw paths, prompts, code, tool args/results, or raw IDs).`);
  lines.push("");

  // 1. Totals & Week-over-Week
  lines.push("## 1. Totals & Week-over-Week");
  lines.push("");
  lines.push(`| Metric | ${input.weekId} | ${input.previousWeekId} | WoW Delta |`);
  lines.push("| :--- | ---: | ---: | ---: |");
  lines.push(`| Sessions | ${fmtInt(totals.sessionCount)} | ${previousTotals ? fmtInt(previousTotals.sessionCount) : "N/A"} | ${fmtDelta(totals.sessionCount, previousTotals?.sessionCount ?? null, fmtInt)} |`);
  lines.push(`| Turns (completed / failed / canceled / unknown) | ${totals.turnCount} (${totals.completedTurns}/${totals.failedTurns}/${totals.canceledTurns}/${totals.unknownTurns}) | ${previousTotals ? previousTotals.turnCount : "N/A"} | ${fmtDelta(totals.turnCount, previousTotals?.turnCount ?? null, fmtInt)} |`);
  lines.push(`| Native input tokens | ${fmtInt(totals.inputTokens)} | ${previousTotals ? fmtInt(previousTotals.inputTokens) : "N/A"} | ${fmtDelta(totals.inputTokens, previousTotals?.inputTokens ?? null, fmtInt)} |`);
  lines.push(`| Cache read tokens | ${fmtInt(totals.cacheReadTokens)} | ${previousTotals ? fmtInt(previousTotals.cacheReadTokens) : "N/A"} | ${fmtDelta(totals.cacheReadTokens, previousTotals?.cacheReadTokens ?? null, fmtInt)} |`);
  lines.push(`| Cache write tokens | ${fmtInt(totals.cacheWriteTokens)} | ${previousTotals ? fmtInt(previousTotals.cacheWriteTokens) : "N/A"} | ${fmtDelta(totals.cacheWriteTokens, previousTotals?.cacheWriteTokens ?? null, fmtInt)} |`);
  lines.push(`| Non-read input tokens | ${fmtInt(totals.nonReadInputTokens)} | ${previousTotals ? fmtInt(previousTotals.nonReadInputTokens) : "N/A"} | ${fmtDelta(totals.nonReadInputTokens, previousTotals?.nonReadInputTokens ?? null, fmtInt)} |`);
  lines.push(`| Cache hit ratio | ${fmtPct(currCachePct)} | ${fmtPct(prevCachePct)} | ${currCachePct !== null && prevCachePct !== null ? `${currCachePct - prevCachePct >= 0 ? "+" : ""}${(currCachePct - prevCachePct).toFixed(1)} pp` : "N/A"} |`);
  lines.push(`| Output tokens | ${fmtInt(totals.outputTokens)} | ${previousTotals ? fmtInt(previousTotals.outputTokens) : "N/A"} | ${fmtDelta(totals.outputTokens, previousTotals?.outputTokens ?? null, fmtInt)} |`);
  lines.push(`| Reasoning tokens (reported) | ${fmtInt(totals.reasoningTokens)} | ${previousTotals ? fmtInt(previousTotals.reasoningTokens) : "N/A"} | ${fmtDelta(totals.reasoningTokens, previousTotals?.reasoningTokens ?? null, fmtInt)} |`);
  lines.push(`| Reported cost (USD) | ${fmtCost(totals.reportedCostUsd)} | ${previousTotals ? fmtCost(previousTotals.reportedCostUsd) : "N/A"} | ${fmtDelta(totals.reportedCostUsd, previousTotals?.reportedCostUsd ?? null, fmtCost)} |`);
  lines.push(`| Estimated waste tokens (span estimate, separate) | ${fmtInt(totals.wasteTokensEst)} | ${previousTotals ? fmtInt(previousTotals.wasteTokensEst) : "N/A"} | ${fmtDelta(totals.wasteTokensEst, previousTotals?.wasteTokensEst ?? null, fmtInt)} |`);
  lines.push("");

  // 2. Completeness & Coverage
  lines.push("## 2. Completeness & Coverage");
  lines.push("");
  lines.push(`- **Metric coverage:** input=${coverage.inputCoverage}, cache=${coverage.cacheCoverage}, output=${coverage.outputCoverage}, cost=${coverage.costCoverage}, turns=${coverage.turnCoverage}`);
  lines.push(`- **Provisional units:** ${totals.provisionalUnitCount} / ${totals.unitCount} (kept separate; unverified providers remain marked provisional).`);
  lines.push(`- **Incomplete sessions:** ${coverage.incompleteSessionCount}`);
  lines.push(`- **Paused/disabled windows in week:** ${coverage.disabledIntervalCount} (${coverage.disabledMinutesInWeek} min excluded; never backfilled).`);
  lines.push(`- **Workspaces excluded during this week** · ${coverage.excludedWorkspaceCount}`);
  if (coverage.unsupportedProviders.length > 0) {
    lines.push(`- **Unsupported/unreadable providers:** ${coverage.unsupportedProviders.map(sanitizeLabel).join(", ")}`);
  }
  for (const note of coverage.cutoffNotes) {
    lines.push(`- **Cutoff / honesty note:** ${sanitizeLabel(note)}`);
  }
  lines.push("- **Unknowns policy:** Missing counters (`N/A`), unmeasured attribution spans, and unverified provider fields are reported honestly as unknowns and are **never** counted as savings.");
  lines.push("");

  // 3. Ranked Actions (<= 5)
  lines.push("## 3. Ranked Actions (Top 5)");
  lines.push("");
  if (rankedActions.length === 0) {
    lines.push("No high-confidence action items detected for this week.");
  } else {
    for (const action of rankedActions) {
      const impact = action.estimatedImpactTokens !== null ? `~${fmtInt(action.estimatedImpactTokens)} est. tokens` : "unmeasured / reliability or coverage";
      lines.push(`${action.rank}. **[${action.category}] ${action.title}** — affected: ${action.affectedSessions} session(s), ${action.affectedTurns} turn(s); impact: ${impact}. ${action.rationale}`);
    }
  }
  lines.push("");

  // 4. Provider & Model Breakdown
  lines.push("## 4. Provider & Model Breakdown");
  lines.push("");
  if (input.byProviderModel.length === 0) {
    lines.push("_No eligible provider/model usage recorded._");
  } else {
    lines.push("| Provider / Model | Sessions | Turns | Input | Cache Read | Non-Read | Cache % | Output | Cost (USD) | Provisional % |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of input.byProviderModel) {
      lines.push(
        `| ${sanitizeLabel(row.label)} | ${row.sessionCount} | ${row.turnCount} | ${fmtInt(row.inputTokens)} | ${fmtInt(row.cacheReadTokens)} | ${fmtInt(row.nonReadInputTokens)} | ${fmtPct(cacheHitPct(row.inputTokens, row.cacheReadTokens))} | ${fmtInt(row.outputTokens)} | ${fmtCost(row.reportedCostUsd)} | ${fmtPct(row.provisionalSharePct)} |`,
      );
    }
  }
  lines.push("");

  // 5. Workspace Comparison (Pseudonymous)
  lines.push("## 5. Workspace Comparison");
  lines.push("");
  if (input.byWorkspace.length === 0) {
    lines.push("_No eligible workspace activity recorded._");
  } else {
    lines.push("| Workspace (HMAC) | Sessions | Turns | Input | Non-Read | Cache % | Output | Cost (USD) | Est. Waste |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of input.byWorkspace) {
      lines.push(
        `| ${shortKey("ws", row.key)} | ${row.sessionCount} | ${row.turnCount} | ${fmtInt(row.inputTokens)} | ${fmtInt(row.nonReadInputTokens)} | ${fmtPct(cacheHitPct(row.inputTokens, row.cacheReadTokens))} | ${fmtInt(row.outputTokens)} | ${fmtCost(row.reportedCostUsd)} | ${fmtInt(row.wasteTokensEst)} |`,
      );
    }
  }
  lines.push("");

  // 6. Agent Role & Parent vs Subagent Comparison
  lines.push("## 6. Agent Role & Parent vs Subagent Comparison");
  lines.push("");
  if (input.byRole.length === 0) {
    lines.push("_No role breakdown available._");
  } else {
    lines.push("| Agent Role | Sessions | Turns | Input | Non-Read | Cache % | Output | Cost (USD) | Est. Waste |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const row of input.byRole) {
      lines.push(
        `| ${sanitizeLabel(row.label)} | ${row.sessionCount} | ${row.turnCount} | ${fmtInt(row.inputTokens)} | ${fmtInt(row.nonReadInputTokens)} | ${fmtPct(cacheHitPct(row.inputTokens, row.cacheReadTokens))} | ${fmtInt(row.outputTokens)} | ${fmtCost(row.reportedCostUsd)} | ${fmtInt(row.wasteTokensEst)} |`,
      );
    }
    const parentRow = input.byRole.find((r) => r.role === "parent");
    const subagentRow = input.byRole.find((r) => r.role === "subagent");
    if (parentRow || subagentRow) {
      const parentIn = parentRow?.inputTokens ?? 0;
      const subIn = subagentRow?.inputTokens ?? 0;
      const combined = parentIn + subIn;
      const subShare = combined > 0 ? `${((subIn / combined) * 100).toFixed(1)}%` : "N/A";
      lines.push("");
      lines.push(`- **Parent vs Subagent share:** parent=${parentRow?.sessionCount ?? 0} session(s) (${fmtInt(parentRow?.inputTokens ?? null)} input), subagent=${subagentRow?.sessionCount ?? 0} session(s) (${fmtInt(subagentRow?.inputTokens ?? null)} input), subagent share of parent+subagent input=${subShare}.`);
    }
  }
  lines.push("");

  // 7. Skill & Workflow Analysis
  const skills = input.skills ?? [];
  const buckets = input.skillBuckets;
  const coUse = input.skillCoUse ?? [];
  const workflows = input.workflowSequences ?? [];
  lines.push("## 7. Skill & Workflow Analysis");
  lines.push("");
  lines.push("Explicit activations, skill file reads and listed skills are separate observations. The medians below use only usage units with matching turn IDs.");
  if (buckets) {
    lines.push(`- **Recorded turns** · Single skill ${buckets.singleSkillTurns} · Multiple skills ${buckets.sharedTurns} · No skill ${buckets.unassignedTurns}`);
  }
  if (skills.length === 0) {
    lines.push("- **Observed skills:** No per-turn skill activations or `SKILL.md` reads recorded this week.");
  } else {
    lines.push("");
    lines.push("| Skill | Explicit | SKILL.md Load | Listed Only | Single / Shared Turns | Est. Load Tokens | Aligned Turns | Med. Input (corr.) | Med. Non-Read | Med. Output | Med. Latency (ms) | Errors / DupReads / RetryLoops | Version FP |");
    lines.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
    for (const sk of skills) {
      const fp = sk.versionFingerprints.length > 0 ? sk.versionFingerprints.slice(0, 2).join(",") : "N/A";
      lines.push(
        `| ${sanitizeLabel(sk.skillSlug)} | ${sk.explicitActivationTurns} | ${sk.skillMdReadTurns} | ${sk.listedOrMentionedTurns} | ${sk.singleSkillTurns}/${sk.sharedTurns} | ${fmtInt(sk.estimatedLoadTokens)} | ${sk.alignedSingleSkillTurns} | ${fmtInt(sk.medianAlignedInputTokens)} | ${fmtInt(sk.medianAlignedNonReadTokens)} | ${fmtInt(sk.medianAlignedOutputTokens)} | ${fmtInt(sk.medianLatencyMs)} | ${sk.toolErrorsCount}/${sk.duplicateReadCount}/${sk.retryLoopCount} | ${sanitizeLabel(fp)} |`,
      );
    }
  }
  if (coUse.length > 0) {
    lines.push("");
    lines.push(`- **Co-used skill pairs (shared turns):** ${coUse.slice(0, 6).map((c) => `${sanitizeLabel(c.pair)} (${c.turns})`).join(", ")}.`);
  }
  if (workflows.length > 0) {
    lines.push("");
    lines.push("| Observed Workflow Sequence | Turns | Median Latency (ms) |");
    lines.push("| :--- | ---: | ---: |");
    for (const wf of workflows.slice(0, 6)) {
      lines.push(`| ${sanitizeLabel(wf.sequence)} | ${wf.turns} | ${fmtInt(wf.medianLatencyMs)} |`);
    }
  }
  lines.push("");

  // 7a. Cross-Provider Skill Execution Cost Estimates (exact + time-window canonical partition)
  if (input.skillCosts) {
    const sc = input.skillCosts;
    const attributedUnits = sc.rows.reduce((sum, r) => sum + r.units, 0);
    lines.push("### Cross-Provider Skill Execution Cost Estimates");
    lines.push("");
    lines.push("Each native usage unit counts once. `exact` requires the same provider, session and turn ID. Otherwise `window` requires one matching turn in that session, after its start and up to its end. Whole-second Antigravity timestamps cover that second. Overlaps stay ambiguous.");
    lines.push("Each row totals the associated units in its group. A turn may appear under both methods and may include unrelated work. A file read alone does not prove execution. Exclude extra charges for skill loads, cache reads and reasoning already counted. USD requires cost data for every unit. Matches across weeks remain unassigned to skills.");
    lines.push(`- **${sc.totalUnits} native units** · Single skill ${attributedUnits} · Shared ${sc.sharedUnits} · No skill ${sc.unassignedUnits} · Ambiguous ${sc.ambiguousUnits} · Unmatched ${sc.unmatchedUnits}`);
    if (sc.rows.length === 0) {
      lines.push("No single-skill turns matched native usage units this week.");
    } else {
      lines.push("");
      lines.push("| Provider | Skill | Method | Turns | Units | Input | Non-Read | Output | Reported Cost (USD) | Flags |");
      lines.push("| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
      for (const r of sc.rows) {
        const flags: string[] = [];
        if (r.provisional) flags.push("provisional");
        if (r.partial) flags.push("partial");
        lines.push(
          `| ${sanitizeLabel(r.provider)} | ${sanitizeLabel(r.skill)} | ${r.method} | ${r.turns} | ${r.units} | ${fmtInt(r.inputTokens)} | ${fmtInt(r.nonReadInputTokens)} | ${fmtInt(r.outputTokens)} | ${fmtCost(r.reportedCostUsd)} | ${flags.length > 0 ? flags.join(", ") : "complete"} |`,
        );
      }
    }
    lines.push("");
  }

  if (input.skillTrends) appendSkillTrends(lines, input.skillTrends);

  // 7b. Context Composition (Observed Turn Estimates — distinct from resident context & native billing)
  if (input.contextComposition) {
    const cc = input.contextComposition;
    lines.push("### Context Composition (Observed Turn Estimates)");
    lines.push("");
    lines.push("- **Scope & non-additivity:** Estimates reflect **new visible content observed per completed/recorded turn** only (NOT current resident context window after compaction, and NOT native provider billing tokens). `SKILL.md` load estimates overlap with `Tools`/`MCP` and are shown separately — never double-summed.");
    lines.push(`- **Timeline coverage:** observed=${cc.observedTurnsCount} turn(s), missing timeline (unknown)=${cc.missingTimelineTurnsCount} turn(s), total observed visible est.=${fmtInt(cc.totalVisibleTokensEst)} tokens, separate overlapping \`SKILL.md\` load est.=${fmtInt(cc.skillLoadTokensEstSeparate)} tokens.`);
    if (cc.observedTurnsCount === 0 || cc.categories.length === 0) {
      lines.push("- **Categories:** Unknown / N/A (no turn timelines observed in this week).");
    } else {
      lines.push("");
      lines.push("| Category | Est. Visible Tokens | Share | Args Est. | Returned Data Est. |");
      lines.push("| :--- | ---: | ---: | ---: | ---: |");
      for (const cat of cc.categories) {
        lines.push(
          `| ${sanitizeLabel(cat.label)} | ${fmtInt(cat.estimatedTokens)} | ${fmtPct(cat.sharePct)} | ${fmtInt(cat.argTokensEst)} | ${fmtInt(cat.resultTokensEst)} |`,
        );
      }
    }
    lines.push("");
  }

  // 7c. Observed Paseo Dispatch & Subagent Signals (from allowed turn observations only)
  if (input.dispatch) {
    const d = input.dispatch;
    lines.push("### Observed Paseo Dispatch & Subagent Signals");
    lines.push("");
    lines.push("- **Label:** Observed signals only (not guaranteed inefficiency; derived solely from allowed turn observations, no extra log scans).");
    lines.push(`- **Dispatch calls:** \`create_agent\`=${d.createAgentCalls}, \`send_agent_prompt\`=${d.sendPromptCalls} (observed follow-up share=${fmtPct(d.followUpSharePct)}), \`list_profiles\`=${d.listProfilesCalls}, compactions=${d.compactionsCount}.`);
    lines.push(`- **Child agents (distinct HMAC):** active child agents=${d.activeChildAgentsCount}, single-turn child agents=${d.singleTurnChildAgentsCount}.`);
    lines.push(`- **Coverage note:** ${sanitizeLabel(d.coverageNote)}`);
    lines.push("");
  }

  // 7c. Waste & Automation Candidates
  lines.push("### Waste & Automation Candidates");
  lines.push("");
  lines.push(`- **Turn telemetry totals:** toolCalls=${totals.toolCallsCount}, toolErrors=${totals.toolErrorsCount}, compactions=${totals.compactionCount}, duplicateReads=${totals.duplicateReadCount}, polling=${totals.pollingCount}, retries=${totals.retryCount}, repeatedSequences=${totals.repeatedSequenceCount}.`);
  if (input.waste.length === 0) {
    lines.push("- **Waste rules:** None triggered.");
  } else {
    lines.push("");
    lines.push("| Rule | Measured | Sessions | Turns | Matches | Est. Affected Tokens |");
    lines.push("| :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const w of input.waste) {
      lines.push(`| ${sanitizeLabel(w.ruleId)} | ${w.measured ? "yes" : "unknown"} | ${w.affectedSessions} | ${w.affectedTurns} | ${w.matchedCount} | ${w.measured ? fmtInt(w.estimatedTokens) : "N/A"} |`);
    }
  }
  if (input.wasteByToolCategory && input.wasteByToolCategory.length > 0) {
    const cap = 12;
    lines.push("");
    lines.push("**Waste by Rule & Tool Category**");
    lines.push("");
    lines.push("| Rule | Tool Category | Measured | Sessions | Turns | Matches | Est. Affected Tokens |");
    lines.push("| :--- | :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const w of input.wasteByToolCategory.slice(0, cap)) {
      const cat = normalizeWasteToolCategory(w.toolCategory);
      const tokens = w.measured && w.affectedTokensEst !== null ? fmtInt(w.affectedTokensEst) : "N/A";
      lines.push(`| ${sanitizeLabel(w.ruleId)} | ${cat} | ${w.measured ? "yes" : "unknown"} | ${w.affectedSessions} | ${w.affectedTurns} | ${w.matchedCount} | ${tokens} |`);
    }
    if (input.wasteByToolCategory.length > cap) {
      lines.push(`_Showing top ${cap} of ${input.wasteByToolCategory.length} rule/category rows._`);
    }
  }
  lines.push("");
  if (minedRecommendations.length === 0) {
    lines.push("- **Automation candidates:** No repeated allowlisted sequences met the cross-session threshold this week.");
  } else {
    lines.push("| Kind | Signature | Occurrences | Sessions | Repeated Est. Tokens | Confidence |");
    lines.push("| :--- | :--- | ---: | ---: | ---: | :--- |");
    for (const rec of minedRecommendations.slice(0, 8)) {
      lines.push(`| ${sanitizeLabel(rec.kind)} | ${sanitizeLabel(rec.signatureKey)} | ${rec.occurrenceCount} | ${rec.distinctSessions} | ${fmtInt(rec.repeatedSpanTokens)} | ${sanitizeLabel(rec.confidence)} |`);
    }
  }
  lines.push("");

  // 8. All-Session Breakdown
  lines.push("## 8. All-Session Breakdown");
  lines.push("");
  if (input.sessions.length === 0) {
    lines.push("_No eligible sessions in this week._");
  } else {
    lines.push("| Session (HMAC) | Workspace (HMAC) | Role | Provider / Model | Source | Turns (ok/fail/cancel) | Input | Cache % | Output | Cost | Est. Waste | Coverage |");
    lines.push("| :--- | :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :--- |");
    for (const s of input.sessions) {
      const roleLabel = s.isBackground ? `${s.agentRole} (bg)` : s.agentRole;
      const cov = s.provisional ? `${s.coverage} (prov)` : s.coverage;
      lines.push(
        `| ${shortKey("sess", s.sessionKey)} | ${shortKey("ws", s.workspaceKey)} | ${sanitizeLabel(roleLabel)} | ${sanitizeLabel(`${s.provider}/${s.model}`)} | ${sanitizeLabel(s.sourceKind)} | ${s.turnCount} (${s.completedTurns}/${s.failedTurns}/${s.canceledTurns}) | ${fmtInt(s.inputTokens)} | ${fmtPct(cacheHitPct(s.inputTokens, s.cacheReadTokens))} | ${fmtInt(s.outputTokens)} | ${fmtCost(s.reportedCostUsd)} | ${fmtInt(s.wasteTokensEst)} | ${sanitizeLabel(cov)} |`,
      );
    }
  }
  lines.push("");

  return {
    markdown: `${lines.join("\n")}\n`,
    status,
    rankedActions,
  };
}
