import { defineRpc } from "@getpaseo/plugin";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";
import { providerIds } from "./providers";

export const PROFILER_SCHEMA_VERSION = 1 as const;
export const PROFILER_RULE_VERSION = "2026-12-16.1" as const;
export const PROFILE_DEFAULT_PAGE_SIZE = 20;
export const PROFILE_MAX_PAGE_SIZE = 50;
export const PROFILE_MAX_TIMELINE_ITEMS = 1_000;
export const PROFILE_MAX_NATIVE_BYTES = 16 * 1024 * 1024;
export const PROFILE_DEFAULT_WINDOW_DAYS = 30;
export const PROFILE_LARGE_RESULT_THRESHOLD_TOKENS = 4_096;
export const PROFILE_REPEATED_GENERATION_THRESHOLD_TOKENS = 256;
export const PROFILE_REPEATED_GENERATION_MIN_CALLS = 3;
export const PROFILE_INSTRUCTION_OVERHEAD_THRESHOLD_TOKENS = 256;
export const PROFILE_CONTEXT_PRESSURE_MIN_COMPACTIONS = 2;
export const PROFILE_COMPARISON_MIN_SUCCESSES = 5;
export const PROFILE_COMPARISON_MAX_COVERAGE_DIFF_PCT = 10;

export const profileViews = ["overview", "context", "consumption", "waste", "automation"] as const;
export type ProfileView = (typeof profileViews)[number];

export const profileScopes = ["current_segment", "scanned_history"] as const;
export type ProfileScope = (typeof profileScopes)[number];

export const metricUnits = ["tokens", "percent", "usd", "ms", "count", "ratio"] as const;
export type MetricUnit = (typeof metricUnits)[number];

export const metricSources = [
  "acp_usage",
  "native_log",
  "timeline",
  "commands",
  "derived",
  "private_store",
  "unknown",
] as const;
export type MetricSource = (typeof metricSources)[number];

export const metricScopes = [
  "window",
  "turn",
  "session",
  "segment",
  "history",
  "workspace",
  "cohort",
  "unknown",
] as const;
export type MetricScope = (typeof metricScopes)[number];

export const metricQualities = ["reported", "derived", "estimated", "unknown"] as const;
export type MetricQuality = (typeof metricQualities)[number];

export const metricCoverages = ["complete", "partial", "unavailable"] as const;
export type MetricCoverage = (typeof metricCoverages)[number];

export const capabilityStatuses = ["available", "partial", "unavailable", "unsupported", "denied"] as const;
export type CapabilityStatus = (typeof capabilityStatuses)[number];

export const spanCategories = [
  "harness",
  "rules",
  "skill_catalog",
  "tool_definitions",
  "memory",
  "injected_skill_body",
  "user_input",
  "visible_reasoning",
  "tool_arguments",
  "assistant_progress",
  "assistant_final",
  "assistant_unclassified",
  "tool_skill_body",
  "tool_file",
  "tool_shell",
  "tool_search",
  "tool_mcp",
  "tool_child_result",
  "tool_other",
  "compaction_summary",
  "unattributed",
] as const;
export type SpanCategory = (typeof spanCategories)[number];

export const spanCategoryLabels: Record<SpanCategory, string> = {
  harness: "Harness instructions",
  rules: "User & project rules",
  skill_catalog: "Skill catalog",
  tool_definitions: "Tool definitions",
  memory: "Memory",
  injected_skill_body: "Injected skill body",
  user_input: "User input",
  visible_reasoning: "Visible reasoning",
  tool_arguments: "Tool arguments",
  assistant_progress: "Assistant progress",
  assistant_final: "Assistant final replies",
  assistant_unclassified: "Assistant text (unclassified)",
  tool_skill_body: "Skill body reads",
  tool_file: "File tool results",
  tool_shell: "Shell tool results",
  tool_search: "Search tool results",
  tool_mcp: "MCP tool results",
  tool_child_result: "Child session results",
  tool_other: "Other tool results",
  compaction_summary: "Compaction summary",
  unattributed: "Unattributed",
};

export const wasteRuleIds = [
  "duplicate_read",
  "large_result",
  "retry_loop",
  "repeated_generation",
  "instruction_overhead",
  "context_pressure",
] as const;
export type WasteRuleId = (typeof wasteRuleIds)[number];

export const confidenceLevels = ["high", "medium", "low"] as const;
export type ConfidenceLevel = (typeof confidenceLevels)[number];

export const automationKinds = ["filter", "cli", "skill_update", "review_sequence"] as const;
export type AutomationKind = (typeof automationKinds)[number];

export const taskOutcomes = ["success", "failure", "unknown"] as const;
export type TaskOutcome = (typeof taskOutcomes)[number];

export const directionalLabels = [
  "improved",
  "regressed",
  "neutral",
  "insufficient_samples",
  "suppressed",
] as const;
export type DirectionalLabel = (typeof directionalLabels)[number];

const nonNegativeSafeInt = z.number().int().min(0).refine(Number.isSafeInteger, "Must be a safe integer");
const finiteNonNegativeNumber = z.number().finite().min(0);

export const metricRecordSchema = z.object({
  value: finiteNonNegativeNumber.nullable(),
  unit: z.enum(metricUnits),
  source: z.enum(metricSources),
  scope: z.enum(metricScopes),
  asOf: z.string().nullable(),
  quality: z.enum(metricQualities),
  coverage: z.enum(metricCoverages),
  reason: z.string().nullable(),
  provisional: z.boolean().default(false),
  diagnosticFlags: z.array(z.string()).default([]),
});
export type MetricRecord = z.infer<typeof metricRecordSchema>;

export const capabilityEntrySchema = z.object({
  status: z.enum(capabilityStatuses),
  source: z.string().nullable(),
  verified: z.boolean(),
  provisional: z.boolean(),
  reason: z.string().nullable(),
});
export type CapabilityEntry = z.infer<typeof capabilityEntrySchema>;

export const capabilityMapSchema = z.object({
  window: capabilityEntrySchema,
  nativeUsage: capabilityEntrySchema,
  timeline: capabilityEntrySchema,
  commands: capabilityEntrySchema,
  persistence: capabilityEntrySchema,
});
export type CapabilityMap = z.infer<typeof capabilityMapSchema>;

export const profileWarningSchema = z.object({
  code: z.string(),
  severity: z.enum(["info", "warning", "error"]),
  message: z.string(),
  scope: z.string().optional(),
});
export type ProfileWarning = z.infer<typeof profileWarningSchema>;

export const profileCoverageSchema = z.object({
  status: z.enum(metricCoverages),
  scannedItems: nonNegativeSafeInt,
  maxItems: nonNegativeSafeInt,
  truncated: z.boolean(),
  missingSummary: z.boolean(),
  unknownBoundary: z.boolean(),
  incompletePages: z.boolean(),
  compactionsCount: nonNegativeSafeInt,
  observedUnits: nonNegativeSafeInt.optional(),
  coveredUnits: nonNegativeSafeInt.optional(),
  missingIntervals: nonNegativeSafeInt.optional(),
});
export type ProfileCoverage = z.infer<typeof profileCoverageSchema>;

export const spanRecordSchema = z.object({
  id: z.string(),
  itemId: z.string(),
  turnId: z.string().nullable(),
  segmentIndex: nonNegativeSafeInt,
  category: z.enum(spanCategories),
  origin: z.string().nullable(),
  transport: z.enum(["builtin", "mcp", "child", "unknown"]).nullable(),
  toolName: z.string().nullable(),
  skillName: z.string().nullable(),
  charCount: nonNegativeSafeInt,
  estimatedTokens: nonNegativeSafeInt,
  partial: z.boolean(),
  clipped: z.boolean(),
  isError: z.boolean(),
  status: z.string().nullable(),
  previewLabel: z.string(),
});
export type SpanRecord = z.infer<typeof spanRecordSchema>;

export const toolBreakdownRowSchema = z.object({
  name: z.string(),
  transport: z.enum(["builtin", "mcp", "child", "unknown"]),
  tokens: nonNegativeSafeInt,
  spanCount: nonNegativeSafeInt,
  sharePct: z.number().finite().min(0).max(100).nullable(),
  eventIds: z.array(z.string()),
});
export type ToolBreakdownRow = z.infer<typeof toolBreakdownRowSchema>;

export const categoryTotalSchema = z.object({
  category: z.enum(spanCategories),
  label: z.string(),
  tokens: nonNegativeSafeInt,
  spanCount: nonNegativeSafeInt,
  sharePct: z.number().finite().min(0).max(100).nullable(),
  partialCount: nonNegativeSafeInt,
  tools: z.array(toolBreakdownRowSchema),
  eventIds: z.array(z.string()),
});
export type CategoryTotal = z.infer<typeof categoryTotalSchema>;

export const skillAttributionSchema = z.object({
  name: z.string(),
  available: z.boolean(),
  invoked: z.boolean(),
  read: z.boolean(),
  injected: z.boolean(),
  metadataTokens: nonNegativeSafeInt.nullable(),
  readBodyTokens: nonNegativeSafeInt.nullable(),
  injectedBodyTokens: nonNegativeSafeInt.nullable(),
  readCount: nonNegativeSafeInt,
  transport: z.enum(["builtin", "mcp", "child", "unknown"]).nullable(),
});
export type SkillAttribution = z.infer<typeof skillAttributionSchema>;

export const contextAttributionSchema = z.object({
  scope: z.enum(profileScopes),
  totalEstimatedTokens: nonNegativeSafeInt,
  catalogEstimatedTokens: nonNegativeSafeInt.nullable(),
  reportedMinusVisible: z.object({
    value: z.number().int().nullable(),
    aligned: z.boolean(),
    negativeWarning: z.boolean(),
    reason: z.string().nullable(),
  }),
  skippedBinaryCount: nonNegativeSafeInt,
  skippedModalityCount: nonNegativeSafeInt,
  partialSpanCount: nonNegativeSafeInt,
  unknownResultCount: nonNegativeSafeInt,
  categories: z.array(categoryTotalSchema),
  skills: z.array(skillAttributionSchema),
  compaction: z.object({
    count: nonNegativeSafeInt,
    failedCount: nonNegativeSafeInt,
    pendingCount: nonNegativeSafeInt,
    currentSegmentIndex: nonNegativeSafeInt,
    missingSummary: z.boolean(),
    unknownBoundary: z.boolean(),
  }),
  heuristicNote: z.string(),
});
export type ContextAttribution = z.infer<typeof contextAttributionSchema>;

export const accountingTotalsSchema = z.object({
  input: metricRecordSchema,
  cacheRead: metricRecordSchema,
  nonReadInput: metricRecordSchema,
  cacheWrite: metricRecordSchema,
  output: metricRecordSchema,
  reasoning: metricRecordSchema,
  nonReasoningOutput: metricRecordSchema,
  reasoningIncludedInOutput: z.boolean().nullable(),
  totalCostUsd: metricRecordSchema,
  totalInputPlusOutput: metricRecordSchema,
  isPartialSubtotal: z.boolean(),
  coveredUnits: nonNegativeSafeInt,
  observedUnits: nonNegativeSafeInt,
  missingIntervals: nonNegativeSafeInt,
});
export type AccountingTotals = z.infer<typeof accountingTotalsSchema>;

export const modelConsumptionSchema = z.object({
  model: z.string(),
  totals: accountingTotalsSchema,
  provisional: z.boolean(),
});
export type ModelConsumption = z.infer<typeof modelConsumptionSchema>;

export const turnConsumptionSchema = z.object({
  turnId: z.string().nullable(),
  label: z.string(),
  inferred: z.boolean(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  totals: accountingTotalsSchema,
});
export type TurnConsumption = z.infer<typeof turnConsumptionSchema>;

export const consumptionSummarySchema = z.object({
  sessionTotals: accountingTotalsSchema,
  unassignedSubtotal: accountingTotalsSchema.nullable(),
  byModel: z.array(modelConsumptionSchema),
  byTurn: z.array(turnConsumptionSchema),
  visibleOutputEstimate: z.object({
    toolArgumentsTokens: nonNegativeSafeInt,
    assistantRepliesTokens: nonNegativeSafeInt,
    reasoningTokens: nonNegativeSafeInt,
    totalTokens: nonNegativeSafeInt,
  }),
  sourceStatus: z.enum(capabilityStatuses),
  parserVersion: z.string().nullable(),
  verified: z.boolean(),
  provisional: z.boolean(),
  unitCount: nonNegativeSafeInt,
  warnings: z.array(profileWarningSchema),
});
export type ConsumptionSummary = z.infer<typeof consumptionSummarySchema>;

export const wasteToolCategories = [
  "mcp_read",
  "mcp_search",
  "mcp_write",
  "mcp_other",
  "shell",
  "read",
  "search",
  "edit",
  "dispatch",
  "browser",
  "other",
  "unknown",
] as const;
export type WasteToolCategory = (typeof wasteToolCategories)[number];
export const wasteToolCategorySchema = z.enum(wasteToolCategories);

export const wasteFindingSchema = z.object({
  id: z.string(),
  ruleId: z.enum(wasteRuleIds),
  ruleVersion: z.string(),
  scope: z.enum(profileScopes),
  confidence: z.enum(confidenceLevels),
  measured: z.boolean(),
  affectedTokens: nonNegativeSafeInt.nullable(),
  overlapTokens: nonNegativeSafeInt,
  matchedCount: nonNegativeSafeInt,
  evidenceIds: z.array(z.string()),
  affectedSpanIds: z.array(z.string()),
  firstEventId: z.string().nullable(),
  repeatedEventIds: z.array(z.string()),
  toolName: z.string().nullable(),
  toolCategory: wasteToolCategorySchema.optional(),
  skillName: z.string().nullable(),
  turnId: z.string().nullable(),
  title: z.string(),
  reason: z.string(),
  limitations: z.array(z.string()),
  suggestedAction: z.string(),
});
export type WasteFinding = z.infer<typeof wasteFindingSchema>;

export const wasteSummarySchema = z.object({
  ruleVersion: z.string(),
  headlineUnionTokens: nonNegativeSafeInt,
  measuredFindings: z.array(wasteFindingSchema),
  unmeasuredFindings: z.array(wasteFindingSchema),
  totalFindings: nonNegativeSafeInt,
});
export type WasteSummary = z.infer<typeof wasteSummarySchema>;

export const automationStepSchema = z.object({
  signature: z.string(),
  toolFamily: z.string(),
  operation: z.string(),
  slots: z.array(z.string()),
  resultShape: z.string(),
});
export type AutomationStep = z.infer<typeof automationStepSchema>;

export const automationRecommendationSchema = z.object({
  id: z.string(),
  kind: z.enum(automationKinds),
  scope: z.enum(["local_hint", "recurring"]),
  signatureKey: z.string(),
  steps: z.array(automationStepSchema),
  distinctSessions: nonNegativeSafeInt,
  occurrenceCount: nonNegativeSafeInt,
  medianCalls: finiteNonNegativeNumber,
  repeatedSpanTokens: nonNegativeSafeInt,
  argumentTokens: nonNegativeSafeInt,
  returnTokens: nonNegativeSafeInt,
  confidence: z.enum(confidenceLevels),
  hasStructuredDependency: z.boolean(),
  proposedInputSlots: z.array(z.string()),
  minimalResultFields: z.array(z.string()),
  decisionsLeftToModel: z.array(z.string()),
  reviewChecklist: z.array(z.string()),
  missingCoverage: z.array(z.string()),
  exampleEventIds: z.array(z.string()),
});
export type AutomationRecommendation = z.infer<typeof automationRecommendationSchema>;

export const cohortStatsSchema = z.object({
  workflowVersion: z.string(),
  taskClass: z.string(),
  attempts: nonNegativeSafeInt,
  successes: nonNegativeSafeInt,
  failures: nonNegativeSafeInt,
  excludedUnknown: nonNegativeSafeInt,
  excludedIncomplete: nonNegativeSafeInt,
  successRate: z.number().finite().min(0).max(1).nullable(),
  tokensPerSuccess: metricRecordSchema,
  inputPerSuccess: metricRecordSchema,
  cacheReadPerSuccess: metricRecordSchema,
  nonReadInputPerSuccess: metricRecordSchema,
  outputPerSuccess: metricRecordSchema,
  medianElapsedMs: finiteNonNegativeNumber.nullable(),
  medianRetries: finiteNonNegativeNumber.nullable(),
  coveragePct: z.number().finite().min(0).max(100).nullable(),
  costPerSuccess: metricRecordSchema.nullable(),
});
export type CohortStats = z.infer<typeof cohortStatsSchema>;

export const comparisonResultSchema = z.object({
  id: z.string(),
  workspaceKey: z.string(),
  taskClass: z.string(),
  provider: z.string(),
  model: z.string(),
  scope: z.string(),
  workloadBand: z.string(),
  baseline: cohortStatsSchema,
  candidate: cohortStatsSchema,
  reductionPct: z.number().finite().nullable(),
  directionalLabel: z.enum(directionalLabels),
  endorsementWithheld: z.boolean(),
  suppressionReasons: z.array(z.string()),
  observationalNote: z.string(),
});
export type ComparisonResult = z.infer<typeof comparisonResultSchema>;

export const taskLabelRecordSchema = z.object({
  id: z.string(),
  workspaceKey: z.string(),
  sessionKey: z.string(),
  taskClass: z.string(),
  workflowVersion: z.string(),
  outcome: z.enum(taskOutcomes),
  workloadBand: z.string(),
  provider: z.string(),
  model: z.string(),
  scope: z.string(),
  elapsedMs: nonNegativeSafeInt.nullable(),
  retries: nonNegativeSafeInt,
  requiredChecksPassed: z.boolean().nullable(),
  linkedChildSessionKeys: z.array(z.string()),
  updatedAt: z.string(),
});
export type TaskLabelRecord = z.infer<typeof taskLabelRecordSchema>;

export const automationSummarySchema = z.object({
  optInEnabled: z.boolean(),
  persistenceAvailable: z.boolean(),
  windowDays: nonNegativeSafeInt,
  sampledSessionCount: nonNegativeSafeInt,
  incompleteHistory: z.boolean(),
  localHints: z.array(automationRecommendationSchema),
  recurringRecommendations: z.array(automationRecommendationSchema),
  comparisons: z.array(comparisonResultSchema),
  taskLabels: z.array(taskLabelRecordSchema),
});
export type AutomationSummary = z.infer<typeof automationSummarySchema>;

export const overviewSummarySchema = z.object({
  window: z.object({
    used: metricRecordSchema,
    max: metricRecordSchema,
    utilizationPct: metricRecordSchema,
    stale: z.boolean(),
    staleReason: z.string().nullable(),
    visibleEstimateFallback: metricRecordSchema.nullable(),
    asOf: z.string().nullable(),
  }),
  lastTurnOutput: metricRecordSchema,
  sessionOutput: metricRecordSchema,
  topFinding: wasteFindingSchema.nullable(),
  model: z.string().nullable(),
  provider: z.enum(providerIds).nullable(),
  asOf: z.string(),
  asOfHkt: z.string(),
});
export type OverviewSummary = z.infer<typeof overviewSummarySchema>;

export const profileRowSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("span"), span: spanRecordSchema }),
  z.object({ kind: z.literal("turn"), turn: turnConsumptionSchema }),
  z.object({ kind: z.literal("finding"), finding: wasteFindingSchema }),
  z.object({ kind: z.literal("recommendation"), recommendation: automationRecommendationSchema }),
]);
export type ProfileRow = z.infer<typeof profileRowSchema>;

const cancellationKey = z.string().min(8).max(100);
export const profileCancelRpc = defineRpc({
  name: "profiler.cancel",
  input: z.object({ agentId: z.string().min(1).max(200), requestKey: cancellationKey }),
  output: z.boolean(),
});

export const profileRpc = defineRpc({
  name: "profiler.query",
  input: z.object({
    agentId: z.string().min(1).max(200),
    requestKey: cancellationKey.optional(),
    view: z.enum(profileViews).default("overview"),
    scope: z.enum(profileScopes).default("current_segment"),
    model: z.string().min(1).max(200).optional(),
    turnId: z.string().min(1).max(200).optional(),
    cursor: z.string().min(1).max(200).optional(),
    pageSize: z.number().int().min(1).max(PROFILE_MAX_PAGE_SIZE).default(PROFILE_DEFAULT_PAGE_SIZE),
  }),
  output: z.object({
    snapshotId: z.string(),
    schemaVersion: z.literal(PROFILER_SCHEMA_VERSION),
    ruleVersion: z.string(),
    agentId: z.string(),
    view: z.enum(profileViews),
    scope: z.enum(profileScopes),
    asOf: z.string(),
    asOfHkt: z.string(),
    capabilities: capabilityMapSchema,
    coverage: profileCoverageSchema,
    warnings: z.array(profileWarningSchema),
    overview: overviewSummarySchema,
    context: contextAttributionSchema.optional(),
    consumption: consumptionSummarySchema.optional(),
    waste: wasteSummarySchema.optional(),
    automation: automationSummarySchema.optional(),
    rows: z.array(profileRowSchema),
    nextCursor: z.string().nullable(),
    totalRows: nonNegativeSafeInt,
  }),
});

export type ProfileQueryInput = RpcInput<typeof profileRpc>;
export type ProfileSnapshot = RpcOutput<typeof profileRpc>;

export const profileConsentRpc = defineRpc({
  name: "profiler.set-consent",
  input: z.object({
    agentId: z.string().min(1).max(200),
    optIn: z.boolean(),
  }),
  output: z.object({
    optInEnabled: z.boolean(),
    persistenceAvailable: z.boolean(),
    deletedSummaries: nonNegativeSafeInt,
  }),
});
export type ProfileConsentInput = RpcInput<typeof profileConsentRpc>;
export type ProfileConsentOutput = RpcOutput<typeof profileConsentRpc>;

export const profileTaskLabelRpc = defineRpc({
  name: "profiler.set-task-label",
  input: z.object({
    agentId: z.string().min(1).max(200),
    taskClass: z.string().min(1).max(120),
    workflowVersion: z.string().min(1).max(80),
    outcome: z.enum(taskOutcomes),
    workloadBand: z.string().min(1).max(80).default("default"),
    elapsedMs: nonNegativeSafeInt.nullable().optional(),
    retries: nonNegativeSafeInt.default(0),
    requiredChecksPassed: z.boolean().nullable().optional(),
    linkedChildAgentIds: z.array(z.string().min(1).max(200)).max(20).optional(),
    linkedChildSessionIds: z.array(z.string().min(1).max(200)).max(20).optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    label: taskLabelRecordSchema.nullable(),
    reason: z.string().nullable(),
  }),
});
export type ProfileTaskLabelInput = RpcInput<typeof profileTaskLabelRpc>;
export type ProfileTaskLabelOutput = RpcOutput<typeof profileTaskLabelRpc>;

export const profileDeleteDataRpc = defineRpc({
  name: "profiler.delete-data",
  input: z.object({
    agentId: z.string().min(1).max(200),
    scope: z.enum(["workspace", "all"]).default("workspace"),
  }),
  output: z.object({
    deleted: z.boolean(),
    rotatedKey: z.boolean(),
    clearedRecords: nonNegativeSafeInt,
  }),
});
export type ProfileDeleteDataInput = RpcInput<typeof profileDeleteDataRpc>;
export type ProfileDeleteDataOutput = RpcOutput<typeof profileDeleteDataRpc>;

/** Helper to format an ISO timestamp or epoch ms in UTC+8 (HKT/TWT). */
export function formatHktTimestamp(input: string | number | Date): string {
  const date = input instanceof Date ? input : new Date(input);
  if (!Number.isFinite(date.getTime())) return "unknown";
  const hkt = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = hkt.getUTCFullYear();
  const mm = String(hkt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(hkt.getUTCDate()).padStart(2, "0");
  const hh = String(hkt.getUTCHours()).padStart(2, "0");
  const mi = String(hkt.getUTCMinutes()).padStart(2, "0");
  const ss = String(hkt.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss} UTC+8`;
}

/**
 * Exact spec heuristic for nonempty visible text spans:
 * ceil(UTF-16 code units / 4), empty = 0.
 * Does NOT apply the 20,000-character preview cap.
 */
export function estimateSpanTokens(text: string): number {
  if (!text || text.length === 0) return 0;
  return Math.ceil(text.length / 4);
}

/** Construct a validated MetricRecord. Rejects negative, fractional (for integer units), unsafe, or NaN values. */
export function makeMetric(params: {
  value: number | null | undefined;
  unit: MetricUnit;
  source: MetricSource;
  scope: MetricScope;
  asOf: string | null;
  quality: MetricQuality;
  coverage: MetricCoverage;
  reason?: string | null;
  provisional?: boolean;
  diagnosticFlags?: string[];
  allowFloat?: boolean;
}): MetricRecord {
  const flags = [...(params.diagnosticFlags ?? [])];
  let value: number | null = null;
  let quality = params.quality;
  let coverage = params.coverage;
  let reason = params.reason ?? null;

  if (params.value !== null && params.value !== undefined) {
    const isFloatUnit = params.allowFloat ?? (params.unit === "percent" || params.unit === "usd" || params.unit === "ratio");
    const valid =
      typeof params.value === "number" &&
      Number.isFinite(params.value) &&
      params.value >= 0 &&
      (isFloatUnit ? true : Number.isSafeInteger(params.value));
    if (valid) {
      value = params.value;
    } else {
      flags.push("invalid_metric_value");
      quality = "unknown";
      coverage = "unavailable";
      reason = reason ?? "Rejected invalid metric value";
    }
  }

  return {
    value,
    unit: params.unit,
    source: params.source,
    scope: params.scope,
    asOf: params.asOf,
    quality,
    coverage,
    reason,
    provisional: params.provisional ?? false,
    diagnosticFlags: flags,
  };
}
