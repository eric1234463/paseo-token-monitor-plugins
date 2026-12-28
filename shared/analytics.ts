import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { providerIds } from "./providers";

export const HKT_OFFSET_MS = 8 * 60 * 60 * 1000;

export const ANALYTICS_SCHEMA_VERSION = 3 as const;
export const ANALYTICS_REPORT_VERSION = "2026-12-19.5" as const;
export const ANALYTICS_DETAIL_RETENTION_DAYS = 90 as const;
export const ANALYTICS_REPORT_RETENTION_DAYS = 365 as const;

export const recordingStates = ["disabled", "active", "paused", "unavailable"] as const;
export type RecordingState = (typeof recordingStates)[number];

export const agentRoles = ["parent", "subagent", "background", "standalone_cli", "unknown"] as const;
export type AgentRole = (typeof agentRoles)[number];

export const turnOutcomes = ["completed", "failed", "canceled", "unknown"] as const;
export type TurnOutcome = (typeof turnOutcomes)[number];

export const analyticsSources = ["live_hook", "provider_reconcile", "estimated"] as const;
export type AnalyticsSource = (typeof analyticsSources)[number];

export const analyticsCoverages = ["complete", "partial", "estimated", "unavailable"] as const;
export type AnalyticsCoverage = (typeof analyticsCoverages)[number];

export const analyticsControlActions = [
  "enable_consent",
  "pause",
  "resume",
  "set_weekly",
  "exclude_workspace",
  "include_workspace",
  "delete_all",
  "generate_weekly",
  "reconcile_now",
] as const;
export type AnalyticsControlAction = (typeof analyticsControlActions)[number];

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

/** Format a UTC timestamp in ms into HKT (UTC+8) YYYY-MM-DD HH:MM HKT. */
export function formatHktDateTime(ms: number): string {
  const shifted = new Date(ms + HKT_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm} HKT`;
}

/** Format a UTC timestamp in ms into HKT YYYY-MM-DD. */
export function formatHktDate(ms: number): string {
  return new Date(ms + HKT_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Return the ISO 8601 week identifier (`YYYY-Www`) for a timestamp evaluated in HKT (UTC+8),
 * where each week runs Monday 00:00:00.000 UTC+8 to next Monday 00:00:00.000 UTC+8.
 */
export function hktWeekId(ms: number): string {
  const shifted = new Date(ms + HKT_OFFSET_MS);
  const utcDayStart = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const d = new Date(utcDayStart);
  const isoDay = (d.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  // Move to Thursday of the same ISO week to determine ISO week year.
  d.setUTCDate(d.getUTCDate() - isoDay + 3);
  const isoYear = d.getUTCFullYear();
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4IsoDay = (jan4.getUTCDay() + 6) % 7;
  const week1Monday = Date.UTC(isoYear, 0, 4 - jan4IsoDay);
  const thisMonday = utcDayStart - isoDay * DAY_MS;
  const weekNum = Math.floor((thisMonday - week1Monday) / WEEK_MS) + 1;
  return `${isoYear}-W${String(weekNum).padStart(2, "0")}`;
}

export function isValidWeekId(value: string): boolean {
  return /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])$/.test(value);
}

/**
 * Return exact UTC millisecond bounds `[startMs, endMs)` for an HKT ISO week (`YYYY-Www`),
 * corresponding to Monday 00:00:00.000 UTC+8 through the next Monday 00:00:00.000 UTC+8.
 */
export function hktWeekBounds(weekId: string): { startMs: number; endMs: number; startHkt: string; endHkt: string } {
  const match = /^(\d{4})-W(\d{2})$/.exec(weekId);
  if (!match) throw new Error(`Invalid HKT week ID: ${weekId}`);
  const isoYear = Number(match[1]);
  const weekNum = Number(match[2]);
  if (weekNum < 1 || weekNum > 53) throw new Error(`Invalid HKT week number: ${weekId}`);
  const jan4 = new Date(Date.UTC(isoYear, 0, 4));
  const jan4IsoDay = (jan4.getUTCDay() + 6) % 7;
  const week1MondayUtc = Date.UTC(isoYear, 0, 4 - jan4IsoDay);
  const startUtcMidnight = week1MondayUtc + (weekNum - 1) * WEEK_MS;
  const startMs = startUtcMidnight - HKT_OFFSET_MS;
  const endMs = startMs + WEEK_MS;
  if (hktWeekId(startMs) !== weekId) {
    throw new Error(`Week ${weekId} does not exist in ISO calendar.`);
  }
  return {
    startMs,
    endMs,
    startHkt: `${formatHktDate(startMs)} 00:00 UTC+8`,
    endHkt: `${formatHktDate(endMs)} 00:00 UTC+8`,
  };
}

export function previousHktWeekId(weekId: string): string {
  const { startMs } = hktWeekBounds(weekId);
  return hktWeekId(startMs - DAY_MS);
}

/**
 * Timestamp (UTC ms) when the weekly report for `weekId` becomes due:
 * the following Monday at 09:00:00.000 UTC+8 (i.e. `endMs + 9h`).
 */
export function weeklyReportDueMs(weekId: string): number {
  const { endMs } = hktWeekBounds(weekId);
  return endMs + 9 * 60 * 60 * 1000;
}

/**
 * Return the most recent completed HKT week whose Monday 09:00 UTC+8 generation time has passed.
 * Returns null if `consentGrantedAtMs` is after the end of that week.
 */
export function latestDueCompletedWeekId(nowMs: number, consentGrantedAtMs: number | null): string | null {
  if (consentGrantedAtMs === null) return null;
  const currentWeek = hktWeekId(nowMs);
  const prevWeek = previousHktWeekId(currentWeek);
  const dueMs = weeklyReportDueMs(prevWeek);
  const targetWeek = nowMs >= dueMs ? prevWeek : previousHktWeekId(prevWeek);
  const { endMs } = hktWeekBounds(targetWeek);
  if (consentGrantedAtMs >= endMs) return null;
  return targetWeek;
}

export const weeklyReportMetaSchema = z.object({
  weekId: z.string(),
  startMs: z.number().int(),
  endMs: z.number().int(),
  generatedAt: z.string(),
  fileName: z.string(),
  filePath: z.string(),
  contentSha256: z.string(),
  sessionCount: z.number().int().min(0),
  turnCount: z.number().int().min(0),
  status: z.enum(["ready", "partial", "empty"]),
});
export type WeeklyReportMeta = z.infer<typeof weeklyReportMetaSchema>;

export const analyticsStatusInputSchema = z.object({
  agentId: z.string().min(1).max(200).optional(),
});

export const analyticsStatusOutputSchema = z.object({
  schemaVersion: z.number().int().min(1),
  storageAvailable: z.boolean(),
  storageRuntime: z.string().nullable(),
  dbPath: z.string(),
  reportsDir: z.string(),
  readinessPath: z.string(),
  consentGranted: z.boolean(),
  consentGrantedAt: z.string().nullable(),
  recordingState: z.enum(recordingStates),
  recordingEnabled: z.boolean(),
  weeklyEnabled: z.boolean(),
  pausedAt: z.string().nullable(),
  resumedAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  lastReconcileAt: z.string().nullable(),
  lastError: z.string().nullable(),
  counts: z.object({
    sessions: z.number().int().min(0),
    turns: z.number().int().min(0),
    usageUnits: z.number().int().min(0),
    excludedWorkspaces: z.number().int().min(0),
    reports: z.number().int().min(0),
    dbBytes: z.number().int().min(0).nullable(),
  }),
  workspaceStatus: z
    .object({
      resolved: z.boolean(),
      excluded: z.boolean(),
      workspaceKey: z.string().nullable(),
    })
    .nullable(),
  latestReport: weeklyReportMetaSchema.nullable(),
  recentReports: z.array(weeklyReportMetaSchema),
});
export type AnalyticsStatus = z.infer<typeof analyticsStatusOutputSchema>;

export const analyticsControlInputSchema = z.object({
  action: z.enum(analyticsControlActions),
  weeklyEnabled: z.boolean().optional(),
  agentId: z.string().min(1).max(200).optional(),
  confirm: z.boolean().optional(),
  weekId: z.string().optional(),
});
export type AnalyticsControlInput = z.infer<typeof analyticsControlInputSchema>;

export const analyticsControlOutputSchema = z.object({
  ok: z.boolean(),
  action: z.enum(analyticsControlActions),
  message: z.string(),
  deletedRows: z.number().int().min(0).optional(),
  deletedReports: z.number().int().min(0).optional(),
  rotatedKey: z.boolean().optional(),
  generatedReport: weeklyReportMetaSchema.nullable().optional(),
  reconciledUnits: z.number().int().min(0).optional(),
  status: analyticsStatusOutputSchema,
});
export type AnalyticsControlOutput = z.infer<typeof analyticsControlOutputSchema>;

export const analyticsReportInputSchema = z.object({
  weekId: z.string().optional(),
});

export const analyticsReportOutputSchema = z.object({
  found: z.boolean(),
  meta: weeklyReportMetaSchema.nullable(),
  markdown: z.string().nullable(),
});
export type AnalyticsReportOutput = z.infer<typeof analyticsReportOutputSchema>;

const count = z.number().int().nonnegative();

export function formatReportedUsd(value: number | null): string {
  if (value === null) return "N/A";
  return value > 0 && value < 0.0001 ? "<$0.0001" : `$${value.toFixed(4)}`;
}

export const analyticsSkillCostsInputSchema = z.object({
  period: z.enum(["current", "previous"]),
});
export type AnalyticsSkillCostsInput = z.infer<typeof analyticsSkillCostsInputSchema>;

const weekIdSchema = z.string().refine(isValidWeekId);
const fingerprintSchema = z.string().regex(/^[0-9a-f]{12}$/);
const valueOrMissing = z.number().finite().nonnegative().nullable();
const distributionSchema = z.object({
  n: count,
  mean: valueOrMissing,
  p50: valueOrMissing,
  p90: valueOrMissing,
});
const turnMetricsSchema = z.object({
  turns: count,
  completed: count,
  totalTokens: distributionSchema,
  freshTokens: distributionSchema,
  durationMs: distributionSchema,
  reportedCostUsd: distributionSchema,
});
const skillTrendSchema = z.object({
  // Unsupported providers can still supply elapsed time on unmatched turns.
  provider: z.string().min(1),
  model: z.string(),
  skill: z.string().min(1),
  method: z.enum(["exact", "window", "mixed", "unmatched"]),
  provisional: z.boolean(),
  weeks: z.array(turnMetricsSchema.extend({
    weekId: weekIdSchema,
    partialWeek: z.boolean(),
    fingerprints: z.array(fingerprintSchema),
    unknownVersions: count,
  })),
  versions: z.array(turnMetricsSchema.extend({
    fingerprint: fingerprintSchema,
    firstWeekId: weekIdSchema,
    lastWeekId: weekIdSchema,
  })),
});

// Only displayable aggregates cross the RPC boundary. Keep per-unit identities local.
export const analyticsSkillCostsOutputSchema = z.object({
  weekId: weekIdSchema,
  trends: z.array(skillTrendSchema).optional(),
  totalUnits: count,
  unmatchedUnits: count,
  ambiguousUnits: count,
  sharedUnits: count,
  unassignedUnits: count,
  rows: z.array(z.object({
    provider: z.enum(providerIds),
    skill: z.string().min(1),
    method: z.enum(["exact", "window"]),
    turns: count,
    units: count,
    inputTokens: count.nullable(),
    nonReadInputTokens: count.nullable(),
    outputTokens: count.nullable(),
    reportedCostUsd: z.number().finite().nonnegative().nullable(),
    provisional: z.boolean(),
    partial: z.boolean(),
  })),
});
export type AnalyticsSkillCostsOutput = z.infer<typeof analyticsSkillCostsOutputSchema>;

export const analyticsSkillCostsRpc = defineRpc({
  name: "analytics.skill-costs",
  input: analyticsSkillCostsInputSchema,
  output: analyticsSkillCostsOutputSchema,
});

export const analyticsStatusRpc = defineRpc({
  name: "analytics.status",
  input: analyticsStatusInputSchema,
  output: analyticsStatusOutputSchema,
});

export const analyticsControlRpc = defineRpc({
  name: "analytics.control",
  input: analyticsControlInputSchema,
  output: analyticsControlOutputSchema,
});

export const analyticsReportRpc = defineRpc({
  name: "analytics.report",
  input: analyticsReportInputSchema,
  output: analyticsReportOutputSchema,
});

export const supportedProviderSet = new Set<string>(providerIds);

/**
 * Historical slash-stripped routing prefixes persisted on pre-fix `pi` rows
 * (e.g. `opencode-gomuse-ember-1.1` from `opencode-go/muse-ember-1.1`).
 */
export const HISTORICAL_PI_MODEL_PREFIXES = [
  "google-ai-ultra",
  "opencode-go",
  "openai",
] as const;

/**
 * Safely sanitize a provider/model identifier while preserving single `/`
 * routing separators. Rejects path traversal (`..`), collapses repeated `//`,
 * trims leading/trailing `/`, restricts to `[a-zA-Z0-9._:@+/-]`, and caps at 100 chars.
 */
export function sanitizeProviderOrModel(value: string | null | undefined, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const filtered = value.replace(/[^a-zA-Z0-9._:@+/-]/g, "");
  if (filtered.includes("..")) return fallback;
  const cleaned = filtered
    .replace(/\/{2,}/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .slice(0, 100)
    .replace(/\/+$/g, "");
  return cleaned || fallback;
}

/**
 * Canonicalize model keys per provider so Section 4 merges routing-prefixed `pi`
 * turn rows with bare native usage rows without touching non-`pi` providers
 * (e.g. `antigravity/gemini-4-neon` vs `antigravity/gemini-4-neon-medium`).
 */
export function canonicalizeModelForProvider(
  provider: string | null | undefined,
  model: string | null | undefined,
  options?: { stripLegacyPrefixes?: boolean },
): string {
  const safe = sanitizeProviderOrModel(model, "unknown");
  if (safe === "unknown") return "unknown";
  if ((provider ?? "").trim().toLowerCase() !== "pi") return safe;

  const slashIdx = safe.lastIndexOf("/");
  let candidate = slashIdx >= 0 ? safe.slice(slashIdx + 1) : safe;

  if (options?.stripLegacyPrefixes) {
    for (const prefix of HISTORICAL_PI_MODEL_PREFIXES) {
      if (candidate.startsWith(prefix) && candidate.length > prefix.length) {
        const rest = candidate.slice(prefix.length);
        // Only strip historical slash-stripped vendor prefixes (e.g. "openaigpt-6.2-sol"),
        // never legitimate hyphenated/namespaced model names like "openai-o3".
        if (/^[a-zA-Z0-9]/.test(rest)) {
          candidate = rest;
          break;
        }
      }
    }
  }

  return candidate || safe;
}
