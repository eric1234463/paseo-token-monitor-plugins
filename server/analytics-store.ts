import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  ANALYTICS_DETAIL_RETENTION_DAYS,
  ANALYTICS_REPORT_RETENTION_DAYS,
  ANALYTICS_SCHEMA_VERSION,
  canonicalizeModelForProvider,
  hktWeekBounds,
  hktWeekId,
  isValidWeekId,
  previousHktWeekId,
  sanitizeProviderOrModel,
} from "../shared/analytics";
import type {
  AgentRole,
  AnalyticsCoverage,
  AnalyticsSource,
  AnalyticsStatus,
  RecordingState,
  TurnOutcome,
  WeeklyReportMeta,
} from "../shared/analytics";
import type {
  WeeklyContextCategoryRow,
  WeeklyContextCompositionSummary,
  WeeklyCoverageSummary,
  WeeklyDispatchSummary,
  WeeklyGroupRow,
  WeeklyReportInput,
  WeeklySessionRow,
  WeeklySkillBucketSummary,
  WeeklySkillCoUse,
  WeeklySkillRow,
  WeeklyTotals,
  WeeklyWasteAggregate,
  WeeklyWasteToolCategoryAggregate,
  WeeklyWorkflowSequence,
} from "../shared/analytics-report";
import { normalizeSkillSlug } from "../shared/analytics-skills";
import { PROFILE_USAGE_PARSER_VERSION } from "../shared/profile-usage";
import type { SkillEvidenceKind, TurnSkillBucket } from "../shared/analytics-skills";
import type { WasteToolCategory } from "../shared/profiler";
import { normalizeWasteToolCategory } from "../shared/profiler-waste";
import type { PersistedTraceSummary, TraceStepSummary } from "../shared/profiler-automation";
import type { SkillCostSummary } from "../shared/skill-costs";
import { computeSkillPerformance, SKILL_TREND_WEEKS } from "../shared/skill-trends";
import type { SkillPerformanceResult, SkillTrend, SkillTrendTurnInput, SkillTrendUnitInput, SkillTrendWeekInput } from "../shared/skill-trends";
import { openSqliteDatabase } from "./sqlite-driver";
import type { SqliteDatabase } from "./sqlite-driver";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AnalyticsStoreOptions {
  directory?: string;
  keyDirectory?: string;
  now?: () => number;
  signal?: AbortSignal;
}

export interface AnalyticsSessionUpsert {
  rawSessionId: string;
  rawWorkspaceId: string | null;
  rawAgentId?: string | null;
  rawParentAgentId?: string | null;
  agentRole: AgentRole;
  isBackground: boolean;
  provider: string;
  model: string;
  sourceKind: "paseo" | "standalone_cli";
  activityMs: number;
  coverage: AnalyticsCoverage;
  provisional: boolean;
  incompleteReason?: string | null;
}

export interface AnalyticsUsageUnitUpsert {
  rawUnitId: string;
  rawSessionId: string;
  rawWorkspaceId: string | null;
  rawTurnId?: string | null;
  /** Optional pseudonymous pre-keyed turn reference (32-hex HMAC) from sanitized checkpoint resume. */
  prekeyedTurnKey?: string | null;
  provider: string;
  model: string;
  timestampMs: number;
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  reportedCostUsd: number | null;
  provisional: boolean;
  source: AnalyticsSource;
  coverage: AnalyticsCoverage;
  diagnosticFlags?: readonly string[];
}

export interface AnalyticsTurnUpsert {
  rawTurnKey: string;
  rawSessionId: string;
  rawWorkspaceId: string | null;
  rawAgentId?: string | null;
  rawParentAgentId?: string | null;
  agentRole: AgentRole;
  provider: string;
  model: string;
  timestampMs: number;
  outcome: TurnOutcome;
  latencyMs: number | null;
  contextWindowUsed: number | null;
  contextWindowMax: number | null;
  compactionCount: number;
  toolCallsCount: number;
  toolErrorsCount: number;
  toolArgTokensEst: number;
  toolResultTokensEst: number;
  duplicateReadCount: number;
  pollingCount: number;
  retryCount: number;
  wasteTokensEst: number;
  repeatedSequenceCount: number;
  skillLabel: string | null;
  skillBucket?: TurnSkillBucket;
  skillLoadTokensEst?: number | null;
  dispatchCreateAgentCount?: number;
  dispatchSendPromptCount?: number;
  dispatchListProfilesCount?: number;
  workflowSteps?: readonly string[];
  ctxUserTokensEst?: number | null;
  ctxAssistantTokensEst?: number | null;
  ctxReasoningTokensEst?: number | null;
  ctxToolsTokensEst?: number | null;
  ctxToolsArgTokensEst?: number | null;
  ctxToolsResultTokensEst?: number | null;
  ctxMcpTokensEst?: number | null;
  ctxMcpArgTokensEst?: number | null;
  ctxMcpResultTokensEst?: number | null;
  ctxTasksOtherTokensEst?: number | null;
  ctxVisibleTotalTokensEst?: number | null;
  workflowLabel: string | null;
  workflowVersion: string | null;
  coverage: AnalyticsCoverage;
  source: AnalyticsSource;
}

export interface AnalyticsTurnSkillUpsert {
  rawObsId: string;
  rawTurnKey: string;
  rawSessionId: string;
  rawWorkspaceId: string | null;
  provider: string;
  timestampMs: number;
  skillSlug: string;
  evidenceKind: SkillEvidenceKind;
  versionFingerprint: string | null;
  loadTokensEst: number | null;
  readCount: number;
  turnBucket: TurnSkillBucket;
}

export interface AnalyticsWasteUpsert {
  rawWasteId: string;
  rawSessionId: string;
  rawWorkspaceId: string | null;
  rawTurnKey?: string | null;
  timestampMs: number;
  ruleId: string;
  toolCategory?: WasteToolCategory | null;
  confidence: string;
  measured: boolean;
  affectedTokensEst: number;
  matchedCount: number;
}

export interface ReconcileCheckpoint {
  sourceKey: string;
  provider: string;
  fileSize: number;
  fileMtimeMs: number;
  byteOffset: number;
  resumeStateJson: string | null;
  lastReconciledAt: number;
  status: string;
}

export interface AnalyticsStorePaths {
  baseDir: string;
  dbPath: string;
  keyDir: string;
  keyPath: string;
  reportsDir: string;
  readinessPath: string;
  activationPath: string;
}

export interface ControlStateRow {
  consentGrantedAt: number | null;
  recordingEnabled: boolean;
  pausedAt: number | null;
  resumedAt: number | null;
  weeklyEnabled: boolean;
  cutoffAt: number | null;
  lastActivityMs: number | null;
  lastReconcileMs: number | null;
  lastError: string | null;
}

function sanitizeIdentifierSlug(value: string | null | undefined): string | null {
  return normalizeSkillSlug(value);
}

function sanitizeShortToken(value: string | null | undefined, maxLen = 80): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  if (!cleaned || !/^[a-z0-9][a-z0-9._:-]{0,79}$/i.test(cleaned)) return null;
  return cleaned.slice(0, maxLen);
}

function sanitizeErrorText(value: unknown): string {
  const raw = value instanceof Error ? value.message : typeof value === "string" ? value : "";
  const lower = raw.toLowerCase();
  if (lower.includes("symlink")) return "symlink_rejected";
  if (lower.includes("sqlite") || lower.includes("database")) return "sqlite_unavailable";
  if (lower.includes("permission") || lower.includes("eacces") || lower.includes("eperm")) return "storage_permission_error";
  if (lower.includes("enoent") || lower.includes("io")) return "storage_io_error";
  if (lower.includes("invalid")) return "invalid_input";
  return "analytics_error";
}

function sanitizeSteps(steps: readonly TraceStepSummary[]): Array<Omit<TraceStepSummary, "eventId">> {
  return steps.slice(0, 120).map((s) => ({
    signature: s.signature.slice(0, 240),
    toolFamily: s.toolFamily.slice(0, 60),
    operation: s.operation.slice(0, 80),
    slots: s.slots.slice(0, 20).map((slot) => slot.slice(0, 60)),
    resultShape: s.resultShape.slice(0, 40),
    argTokens: Math.max(0, Math.floor(s.argTokens)),
    returnTokens: Math.max(0, Math.floor(s.returnTokens)),
    hasStructuredDependency: Boolean(s.hasStructuredDependency),
    sharedSlots: s.sharedSlots.slice(0, 20).map((slot) => slot.slice(0, 40)),
  }));
}

function nonNegIntOrNull(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function nonNegFloatOrNull(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

const OWNED_WEEKLY_REPORT_FILE_RE = /^\d{4}-W(0[1-9]|[1-4]\d|5[0-3])\.md$/;

export function isOwnedWeeklyReportFileName(name: string): boolean {
  return OWNED_WEEKLY_REPORT_FILE_RE.test(name);
}

function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS control_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  consent_granted_at INTEGER,
  recording_enabled INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER,
  resumed_at INTEGER,
  weekly_enabled INTEGER NOT NULL DEFAULT 0,
  cutoff_at INTEGER,
  last_activity_ms INTEGER,
  last_reconcile_ms INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS disabled_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER
);

CREATE TABLE IF NOT EXISTS excluded_workspaces (
  workspace_key TEXT PRIMARY KEY,
  excluded_at INTEGER NOT NULL,
  reincluded_at INTEGER
);

CREATE TABLE IF NOT EXISTS excluded_workspace_intervals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_key TEXT NOT NULL,
  excluded_at INTEGER NOT NULL,
  reincluded_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_excl_intervals_ws ON excluded_workspace_intervals(workspace_key, excluded_at);
CREATE INDEX IF NOT EXISTS idx_excl_intervals_ts ON excluded_workspace_intervals(excluded_at, reincluded_at);

CREATE TABLE IF NOT EXISTS coverage_gaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp_ms INTEGER NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_coverage_gaps_ts ON coverage_gaps(timestamp_ms);

CREATE TABLE IF NOT EXISTS sessions (
  session_key TEXT PRIMARY KEY,
  workspace_key TEXT NOT NULL,
  exclusion_workspace_key TEXT,
  agent_key TEXT,
  parent_agent_key TEXT,
  agent_role TEXT NOT NULL DEFAULT 'unknown',
  is_background INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  source_kind TEXT NOT NULL DEFAULT 'paseo',
  first_activity_ms INTEGER NOT NULL,
  last_activity_ms INTEGER NOT NULL,
  coverage TEXT NOT NULL DEFAULT 'partial',
  provisional INTEGER NOT NULL DEFAULT 0,
  incomplete_reason TEXT
);

CREATE TABLE IF NOT EXISTS usage_units (
  unit_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  turn_key TEXT,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  input_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  non_read_input_tokens INTEGER,
  output_tokens INTEGER,
  reasoning_tokens INTEGER,
  reported_cost_usd REAL,
  provisional INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  coverage TEXT NOT NULL DEFAULT 'complete',
  diagnostic_flags_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_usage_units_ts ON usage_units(timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_usage_units_session ON usage_units(session_key);
CREATE INDEX IF NOT EXISTS idx_usage_units_turn ON usage_units(turn_key) WHERE turn_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_usage_units_ws ON usage_units(workspace_key);

CREATE TABLE IF NOT EXISTS turns (
  turn_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  agent_key TEXT,
  parent_agent_key TEXT,
  agent_role TEXT NOT NULL DEFAULT 'unknown',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER,
  context_window_used INTEGER,
  context_window_max INTEGER,
  compaction_count INTEGER NOT NULL DEFAULT 0,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  tool_errors_count INTEGER NOT NULL DEFAULT 0,
  tool_arg_tokens_est INTEGER NOT NULL DEFAULT 0,
  tool_result_tokens_est INTEGER NOT NULL DEFAULT 0,
  duplicate_read_count INTEGER NOT NULL DEFAULT 0,
  polling_count INTEGER NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  waste_tokens_est INTEGER NOT NULL DEFAULT 0,
  repeated_sequence_count INTEGER NOT NULL DEFAULT 0,
  skill_label TEXT,
  skill_bucket TEXT NOT NULL DEFAULT 'unassigned',
  skill_load_tokens_est INTEGER NOT NULL DEFAULT 0,
  dispatch_create_agent_count INTEGER NOT NULL DEFAULT 0,
  dispatch_send_prompt_count INTEGER NOT NULL DEFAULT 0,
  dispatch_list_profiles_count INTEGER NOT NULL DEFAULT 0,
  workflow_steps_json TEXT NOT NULL DEFAULT '[]',
  ctx_user_tokens_est INTEGER,
  ctx_assistant_tokens_est INTEGER,
  ctx_reasoning_tokens_est INTEGER,
  ctx_tools_tokens_est INTEGER,
  ctx_tools_arg_tokens_est INTEGER,
  ctx_tools_result_tokens_est INTEGER,
  ctx_mcp_tokens_est INTEGER,
  ctx_mcp_arg_tokens_est INTEGER,
  ctx_mcp_result_tokens_est INTEGER,
  ctx_tasks_other_tokens_est INTEGER,
  ctx_visible_total_tokens_est INTEGER,
  workflow_label TEXT,
  workflow_version TEXT,
  coverage TEXT NOT NULL DEFAULT 'partial',
  source TEXT NOT NULL DEFAULT 'live_hook'
);

CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_key);

CREATE TABLE IF NOT EXISTS turn_skill_observations (
  obs_key TEXT PRIMARY KEY,
  turn_key TEXT NOT NULL,
  session_key TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  skill_slug TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  version_fingerprint TEXT,
  load_tokens_est INTEGER,
  read_count INTEGER NOT NULL DEFAULT 0,
  turn_bucket TEXT NOT NULL DEFAULT 'unassigned'
);

CREATE INDEX IF NOT EXISTS idx_turn_skill_ts ON turn_skill_observations(timestamp_ms);
CREATE INDEX IF NOT EXISTS idx_turn_skill_slug ON turn_skill_observations(skill_slug);

CREATE TABLE IF NOT EXISTS waste_records (
  waste_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  turn_key TEXT,
  timestamp_ms INTEGER NOT NULL,
  rule_id TEXT NOT NULL,
  tool_category TEXT,
  confidence TEXT NOT NULL,
  measured INTEGER NOT NULL DEFAULT 1,
  affected_tokens_est INTEGER NOT NULL DEFAULT 0,
  matched_count INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_waste_ts ON waste_records(timestamp_ms);

CREATE TABLE IF NOT EXISTS trace_summaries (
  trace_key TEXT PRIMARY KEY,
  session_key TEXT NOT NULL,
  workspace_key TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL,
  steps_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_trace_ts ON trace_summaries(timestamp_ms);

CREATE TABLE IF NOT EXISTS reconcile_checkpoints (
  source_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  file_mtime_ms INTEGER NOT NULL,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  resume_state_json TEXT,
  last_reconciled_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok'
);

CREATE TABLE IF NOT EXISTS weekly_reports (
  week_id TEXT PRIMARY KEY,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  generated_at INTEGER NOT NULL,
  file_name TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  session_count INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready'
);
`;

export function createAnalyticsStore(options: AnalyticsStoreOptions = {}) {
  const baseDir = resolve(options.directory ?? join(homedir(), ".local", "share", "paseo-token-monitor-plugins"));
  const keyDir = resolve(options.keyDirectory ?? join(baseDir, ".keys"));
  const dbPath = join(baseDir, "analytics.sqlite");
  const keyPath = join(keyDir, "analytics-hmac.key");
  const exclusionKeyPath = join(keyDir, "exclusion-hmac.key");
  const reportsDir = join(baseDir, "reports");
  const readinessPath = join(reportsDir, "latest.json");
  const activationPath = join(baseDir, "consent.json");
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;

  const paths: AnalyticsStorePaths = {
    baseDir,
    dbPath,
    keyDir,
    keyPath,
    reportsDir,
    readinessPath,
    activationPath,
  };

  let db: SqliteDatabase | null = null;
  let hmacKey: Buffer | null = null;
  let exclusionHmacKey: Buffer | null = null;
  let storageAvailable = true;
  let storageRuntime: string | null = null;
  let initError: string | null = null;
  let closed = false;

  const assertNotSymlink = async (target: string): Promise<void> => {
    try {
      const st = await lstat(target);
      if (st.isSymbolicLink()) {
        throw new Error("Refusing to access symlinked analytics path.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  };

  const safeChmod = async (target: string, mode: number): Promise<void> => {
    try {
      await chmod(target, mode);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
  };

  const atomicWritePrivate = async (targetPath: string, content: string | Buffer): Promise<void> => {
    await assertNotSymlink(targetPath);
    const tmp = `${targetPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, content, { mode: 0o600, signal });
      await safeChmod(tmp, 0o600);
      await rename(tmp, targetPath);
      await safeChmod(targetPath, 0o600);
    } finally {
      await rm(tmp, { force: true }).catch(() => {});
    }
  };

  const ensureKey = async (rotate = false): Promise<Buffer> => {
    if (hmacKey && !rotate) return hmacKey;
    await assertNotSymlink(baseDir);
    await assertNotSymlink(keyDir);
    await assertNotSymlink(keyPath);
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    await safeChmod(baseDir, 0o700);
    await mkdir(keyDir, { recursive: true, mode: 0o700 });
    await safeChmod(keyDir, 0o700);

    if (!rotate) {
      try {
        const existing = await readFile(keyPath);
        if (existing.length >= 32) {
          await safeChmod(keyPath, 0o600);
          hmacKey = existing;
          return hmacKey;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
    }

    const fresh = randomBytes(32);
    await atomicWritePrivate(keyPath, fresh);
    hmacKey = fresh;
    return hmacKey;
  };

  const ensureExclusionKey = async (): Promise<Buffer> => {
    if (exclusionHmacKey) return exclusionHmacKey;
    await assertNotSymlink(baseDir);
    await assertNotSymlink(keyDir);
    await assertNotSymlink(exclusionKeyPath);
    await mkdir(baseDir, { recursive: true, mode: 0o700 });
    await safeChmod(baseDir, 0o700);
    await mkdir(keyDir, { recursive: true, mode: 0o700 });
    await safeChmod(keyDir, 0o700);

    try {
      const existing = await readFile(exclusionKeyPath);
      if (existing.length >= 32) {
        await safeChmod(exclusionKeyPath, 0o600);
        exclusionHmacKey = existing;
        return exclusionHmacKey;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }

    const fresh = randomBytes(32);
    await atomicWritePrivate(exclusionKeyPath, fresh);
    exclusionHmacKey = fresh;
    return exclusionHmacKey;
  };

  const keyedId = (namespace: string, raw: string): string => {
    if (!hmacKey) throw new Error("Analytics HMAC key not initialized.");
    return createHmac("sha256", hmacKey).update(`${namespace}:${raw}`).digest("hex").slice(0, 32);
  };

  const exclusionWorkspaceKey = (rawWorkspaceId: string): string => {
    if (!exclusionHmacKey) throw new Error("Exclusion HMAC key not initialized.");
    return createHmac("sha256", exclusionHmacKey).update(`excl_workspace:${rawWorkspaceId}`).digest("hex").slice(0, 32);
  };

  const ensureOpen = async (createIfMissing = false): Promise<SqliteDatabase | null> => {
    if (closed) return null;
    if (db) return db;
    if (!storageAvailable) return null;

    try {
      await assertNotSymlink(baseDir);
      await assertNotSymlink(dbPath);
      await assertNotSymlink(`${dbPath}-wal`);
      await assertNotSymlink(`${dbPath}-shm`);

      let exists = false;
      try {
        const st = await lstat(dbPath);
        if (st.isSymbolicLink()) throw new Error("Refusing to open symlinked analytics database.");
        if (!st.isFile()) throw new Error("Invalid analytics database path.");
        exists = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }

      if (!exists && !createIfMissing) {
        return null;
      }

      await mkdir(baseDir, { recursive: true, mode: 0o700 });
      await safeChmod(baseDir, 0o700);
      await ensureKey(false);
      await ensureExclusionKey();

      const opened = await openSqliteDatabase(dbPath);
      opened.exec("PRAGMA journal_mode = WAL;");
      opened.exec("PRAGMA busy_timeout = 5000;");
      opened.exec("PRAGMA foreign_keys = ON;");
      opened.exec(SCHEMA_SQL);
      // Idempotent v1 -> v2 -> v3 column upgrades for pre-existing databases.
      for (const colSql of [
        "ALTER TABLE turns ADD COLUMN skill_bucket TEXT NOT NULL DEFAULT 'unassigned'",
        "ALTER TABLE turns ADD COLUMN skill_load_tokens_est INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE turns ADD COLUMN dispatch_create_agent_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE turns ADD COLUMN dispatch_send_prompt_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE turns ADD COLUMN dispatch_list_profiles_count INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE turns ADD COLUMN workflow_steps_json TEXT NOT NULL DEFAULT '[]'",
        "ALTER TABLE turns ADD COLUMN ctx_user_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_assistant_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_reasoning_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_tools_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_tools_arg_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_tools_result_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_mcp_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_mcp_arg_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_mcp_result_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_tasks_other_tokens_est INTEGER",
        "ALTER TABLE turns ADD COLUMN ctx_visible_total_tokens_est INTEGER",
        "ALTER TABLE sessions ADD COLUMN exclusion_workspace_key TEXT",
        "ALTER TABLE waste_records ADD COLUMN tool_category TEXT",
      ]) {
        try {
          opened.exec(colSql);
        } catch {
          // Column already exists.
        }
      }
      opened.exec(`PRAGMA user_version = ${ANALYTICS_SCHEMA_VERSION};`);

      opened.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES ('schema_version', ?)").run(String(ANALYTICS_SCHEMA_VERSION));
      opened.prepare("INSERT OR IGNORE INTO control_state(id, recording_enabled, weekly_enabled) VALUES (1, 0, 0)").run();

      // Immediately clean any persisted plaintext/untrusted checkpoint rows on DB open
      // (without waiting for the next file scan).
      cleanupUnsafeCheckpointsSync(opened);

      await safeChmod(dbPath, 0o600);
      await safeChmod(`${dbPath}-wal`, 0o600);
      await safeChmod(`${dbPath}-shm`, 0o600);

      db = opened;
      storageRuntime = opened.runtime;
      storageAvailable = true;
      initError = null;
      return db;
    } catch (error) {
      storageAvailable = false;
      initError = sanitizeErrorText(error);
      return null;
    }
  };

  const readControlRow = (conn: SqliteDatabase): ControlStateRow => {
    const row = conn
      .prepare(
        `SELECT consent_granted_at, recording_enabled, paused_at, resumed_at, weekly_enabled,
                cutoff_at, last_activity_ms, last_reconcile_ms, last_error
         FROM control_state WHERE id = 1`,
      )
      .get<{
        consent_granted_at: number | null;
        recording_enabled: number;
        paused_at: number | null;
        resumed_at: number | null;
        weekly_enabled: number;
        cutoff_at: number | null;
        last_activity_ms: number | null;
        last_reconcile_ms: number | null;
        last_error: string | null;
      }>();
    if (!row) {
      return {
        consentGrantedAt: null,
        recordingEnabled: false,
        pausedAt: null,
        resumedAt: null,
        weeklyEnabled: false,
        cutoffAt: null,
        lastActivityMs: null,
        lastReconcileMs: null,
        lastError: null,
      };
    }
    return {
      consentGrantedAt: row.consent_granted_at ?? null,
      recordingEnabled: row.recording_enabled === 1,
      pausedAt: row.paused_at ?? null,
      resumedAt: row.resumed_at ?? null,
      weeklyEnabled: row.weekly_enabled === 1,
      cutoffAt: row.cutoff_at ?? null,
      lastActivityMs: row.last_activity_ms ?? null,
      lastReconcileMs: row.last_reconcile_ms ?? null,
      lastError: row.last_error ?? null,
    };
  };

  // Keep Markdown, the index and the saved revision in the same publication.
  // A failed write must not block subsequent controls or catch-up attempts.
  let publicationTail = Promise.resolve();
  // A new opt-in can occur in the same millisecond as deletion. In-flight
  // reports need a distinct identity for the consent under which they were read.
  let consentPeriod = 0;
  const serializePublication = <T>(publish: () => Promise<T>): Promise<T> => {
    const result = publicationTail.then(publish);
    publicationTail = result.then(() => {}, () => {});
    return result;
  };

  const writeReadinessIndex = (conn: SqliteDatabase) =>
    serializePublication(() => publishReadinessIndex(conn));

  const publishReadinessIndex = async (conn: SqliteDatabase): Promise<void> => {
    const ctrl = readControlRow(conn);
    const latest = listWeeklyReportsSync(conn)[0] ?? null;
    const recordingState: RecordingState = !storageAvailable
      ? "unavailable"
      : !ctrl.consentGrantedAt
        ? "disabled"
        : ctrl.recordingEnabled
          ? "active"
          : "paused";

    await assertNotSymlink(reportsDir);
    await mkdir(reportsDir, { recursive: true, mode: 0o700 });
    await safeChmod(reportsDir, 0o700);
    const payload = {
      schemaVersion: ANALYTICS_SCHEMA_VERSION,
      updatedAt: new Date(now()).toISOString(),
      consentGranted: ctrl.consentGrantedAt !== null,
      recordingState,
      weeklyEnabled: ctrl.weeklyEnabled,
      latestWeekId: latest?.weekId ?? null,
      latestReportPath: latest?.filePath ?? null,
      latestGeneratedAt: latest?.generatedAt ?? null,
      latestStatus: latest?.status ?? null,
      latestContentSha256: latest?.contentSha256 ?? null,
      readyForAiReview: Boolean(ctrl.weeklyEnabled && latest && latest.status !== "empty"),
    };
    await atomicWritePrivate(readinessPath, `${JSON.stringify(payload, null, 2)}\n`);
  };

  const listWeeklyReportsSync = (conn: SqliteDatabase): WeeklyReportMeta[] => {
    const rows = conn
      .prepare(
        `SELECT week_id, start_ms, end_ms, generated_at, file_name, content_sha256, session_count, turn_count, status
         FROM weekly_reports ORDER BY start_ms DESC LIMIT 52`,
      )
      .all<{
        week_id: string;
        start_ms: number;
        end_ms: number;
        generated_at: number;
        file_name: string;
        content_sha256: string;
        session_count: number;
        turn_count: number;
        status: "ready" | "partial" | "empty";
      }>();
    return rows.map((r) => ({
      weekId: r.week_id,
      startMs: r.start_ms,
      endMs: r.end_ms,
      generatedAt: new Date(r.generated_at).toISOString(),
      fileName: r.file_name,
      filePath: join(reportsDir, r.file_name),
      contentSha256: r.content_sha256,
      sessionCount: r.session_count,
      turnCount: r.turn_count,
      status: r.status,
    }));
  };

  /**
   * Check optional explicit local activation file (`consent.json`).
   * Preserves privacy-off default when absent; enables one-time consent when explicitly written.
   */
  const initialize = async (): Promise<void> => {
    const existing = await ensureOpen(false);
    if (existing) {
      await writeReadinessIndex(existing).catch(() => {});
      return;
    }
    try {
      await assertNotSymlink(baseDir);
      await assertNotSymlink(activationPath);
      const raw = await readFile(activationPath, "utf8");
      const parsed = JSON.parse(raw) as { consent?: unknown; weeklyEnabled?: unknown };
      if (parsed && parsed.consent === true) {
        const weekly = typeof parsed.weeklyEnabled === "boolean" ? parsed.weeklyEnabled : true;
        await grantConsent(weekly);
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT") {
        // Invalid activation file does not crash plugin; stays disabled.
      }
    }
  };

  const grantConsent = (weeklyEnabled = true) =>
    serializePublication(() => applyConsent(weeklyEnabled));

  const applyConsent = async (weeklyEnabled: boolean): Promise<ControlStateRow> => {
    const conn = await ensureOpen(true);
    if (!conn) throw new Error(initError ?? "Analytics storage unavailable.");
    const current = readControlRow(conn);
    const ts = now();
    const hasOpenPause = Boolean(
      conn.prepare("SELECT 1 AS hit FROM disabled_intervals WHERE end_ms IS NULL LIMIT 1").get<{ hit: number }>(),
    );
    // Stale enable_consent after pause must remain paused until an explicit resume;
    // never mark recording active while a disabled interval is still open.
    if (current.consentGrantedAt !== null && (!current.recordingEnabled || hasOpenPause)) {
      conn
        .prepare(
          `UPDATE control_state
           SET recording_enabled = 0, paused_at = COALESCE(paused_at, ?), weekly_enabled = ?
           WHERE id = 1`,
        )
        .run(ts, weeklyEnabled ? 1 : 0);
      await publishReadinessIndex(conn);
      return readControlRow(conn);
    }
    const consentAt = current.consentGrantedAt ?? ts;
    const nextCutoff = Math.max(current.cutoffAt ?? 0, consentAt);
    conn
      .prepare(
        `UPDATE control_state
         SET consent_granted_at = ?, recording_enabled = 1, paused_at = NULL, resumed_at = ?,
             weekly_enabled = ?, cutoff_at = ?, last_error = NULL
         WHERE id = 1`,
      )
      .run(consentAt, ts, weeklyEnabled ? 1 : 0, nextCutoff);
    await publishReadinessIndex(conn);
    return readControlRow(conn);
  };

  const pause = async (): Promise<ControlStateRow> => {
    const conn = await ensureOpen(false);
    if (!conn) {
      return {
        consentGrantedAt: null,
        recordingEnabled: false,
        pausedAt: null,
        resumedAt: null,
        weeklyEnabled: false,
        cutoffAt: null,
        lastActivityMs: null,
        lastReconcileMs: null,
        lastError: initError,
      };
    }
    const current = readControlRow(conn);
    if (current.recordingEnabled) {
      const ts = now();
      conn.prepare("UPDATE control_state SET recording_enabled = 0, paused_at = ? WHERE id = 1").run(ts);
      conn.prepare("INSERT INTO disabled_intervals(start_ms, end_ms) VALUES (?, NULL)").run(ts);
      await writeReadinessIndex(conn);
    }
    return readControlRow(conn);
  };

  const resume = async (): Promise<ControlStateRow> => {
    const conn = await ensureOpen(false);
    if (!conn) throw new Error("Analytics consent has not been enabled yet.");
    const current = readControlRow(conn);
    if (!current.consentGrantedAt) throw new Error("Analytics consent has not been enabled yet.");
    const ts = now();
    conn.prepare("UPDATE disabled_intervals SET end_ms = ? WHERE end_ms IS NULL").run(ts);
    conn.prepare("UPDATE control_state SET recording_enabled = 1, paused_at = NULL, resumed_at = ?, last_error = NULL WHERE id = 1").run(ts);
    await writeReadinessIndex(conn);
    return readControlRow(conn);
  };

  const setWeeklyEnabled = async (enabled: boolean): Promise<ControlStateRow> => {
    const conn = await ensureOpen(false);
    if (!conn) throw new Error("Enable analytics recording before toggling weekly reports.");
    conn.prepare("UPDATE control_state SET weekly_enabled = ? WHERE id = 1").run(enabled ? 1 : 0);
    await writeReadinessIndex(conn);
    return readControlRow(conn);
  };

  const recordError = async (err: unknown): Promise<void> => {
    const msg = sanitizeErrorText(err);
    initError = msg;
    const conn = db;
    if (conn) {
      try {
        conn.prepare("UPDATE control_state SET last_error = ? WHERE id = 1").run(msg);
      } catch {
        // Ignore secondary write failure.
      }
    }
  };

  const excludeWorkspace = async (rawWorkspaceId: string): Promise<{ workspaceKey: string }> => {
    const conn = await ensureOpen(true);
    if (!conn) throw new Error(initError ?? "Analytics storage unavailable.");
    const exclKey = exclusionWorkspaceKey(rawWorkspaceId);
    const ts = now();
    // Append a new open interval if not already actively excluded (preserves ALL past intervals!).
    const active = conn
      .prepare("SELECT id FROM excluded_workspace_intervals WHERE workspace_key = ? AND reincluded_at IS NULL LIMIT 1")
      .get<{ id: number }>(exclKey);
    if (!active) {
      conn
        .prepare("INSERT INTO excluded_workspace_intervals(workspace_key, excluded_at, reincluded_at) VALUES (?, ?, NULL)")
        .run(exclKey, ts);
      bumpWeekRevisionSync(conn, ts);
    }
    // Exclusion is prospective: do NOT delete previously authorized historical weekly reports.
    return { workspaceKey: exclKey };
  };

  const includeWorkspace = async (rawWorkspaceId: string): Promise<{ workspaceKey: string }> => {
    const conn = await ensureOpen(false);
    if (!conn) throw new Error("Analytics storage not initialized.");
    const exclKey = exclusionWorkspaceKey(rawWorkspaceId);
    const ts = now();
    const updated = conn
      .prepare("UPDATE excluded_workspace_intervals SET reincluded_at = ? WHERE workspace_key = ? AND reincluded_at IS NULL")
      .run(ts, exclKey);
    if (updated.changes) bumpWeekRevisionSync(conn, ts);
    return { workspaceKey: exclKey };
  };

  const isWorkspaceExcluded = async (rawWorkspaceId: string): Promise<{ excluded: boolean; workspaceKey: string | null }> => {
    const conn = await ensureOpen(false);
    if (!conn) return { excluded: false, workspaceKey: null };
    const exclKey = exclusionWorkspaceKey(rawWorkspaceId);
    const row = conn
      .prepare("SELECT 1 AS hit FROM excluded_workspace_intervals WHERE workspace_key = ? AND reincluded_at IS NULL LIMIT 1")
      .get<{ hit: number }>(exclKey);
    return { excluded: Boolean(row), workspaceKey: exclKey };
  };

  const excludedWorkspacesInWeek = (conn: SqliteDatabase, startMs: number, endMs: number): number =>
    conn.prepare(
      `SELECT COUNT(DISTINCT workspace_key) AS cnt FROM excluded_workspace_intervals
       WHERE excluded_at < ? AND (reincluded_at IS NULL OR (reincluded_at > ? AND reincluded_at > excluded_at))`,
    ).get<{ cnt: number }>(endMs, startMs)?.cnt ?? 0;

  const bumpWeekRevisionSync = (conn: SqliteDatabase, tsMs: number): void => {
    const wk = hktWeekId(tsMs);
    conn
      .prepare(
        `INSERT INTO schema_meta(key, value) VALUES (?, '1')
         ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
      )
      .run(`week_rev:${wk}`);
  };

  const trendWeekIds = (endWeekId: string, count = SKILL_TREND_WEEKS): string[] => {
    const out: string[] = [endWeekId];
    let cur = endWeekId;
    for (let i = 1; i < count; i++) {
      cur = previousHktWeekId(cur);
      out.push(cur);
    }
    out.reverse();
    return out;
  };

  const getWeekRevisionSync = (conn: SqliteDatabase, weekId: string): string => {
    const stmt = conn.prepare("SELECT value FROM schema_meta WHERE key = ?");
    // Track revisions across all 6 consecutive trend weeks so late old corrections trigger rebuilds.
    return trendWeekIds(weekId, SKILL_TREND_WEEKS)
      .map((wk) => stmt.get<{ value: string }>(`week_rev:${wk}`)?.value ?? "0")
      .join(":");
  };

  const recordCoverageGap = async (kind: string, count = 1, timestampMs = now()): Promise<void> => {
    const conn = await ensureOpen(false);
    if (!conn) return;
    conn
      .prepare("INSERT INTO coverage_gaps(timestamp_ms, kind, count) VALUES (?, ?, ?)")
      .run(Math.floor(timestampMs), sanitizeProviderOrModel(kind, "gap"), Math.max(1, Math.floor(count)));
    bumpWeekRevisionSync(conn, timestampMs);
  };

  const getControlState = async (): Promise<ControlStateRow> => {
    const conn = await ensureOpen(false);
    if (!conn) {
      return {
        consentGrantedAt: null,
        recordingEnabled: false,
        pausedAt: null,
        resumedAt: null,
        weeklyEnabled: false,
        cutoffAt: null,
        lastActivityMs: null,
        lastReconcileMs: null,
        lastError: initError,
      };
    }
    return readControlRow(conn);
  };

  const hasWorkspaceExclusionAtSync = (conn: SqliteDatabase, tsMs: number): boolean => {
    const hit = conn
      .prepare(
        `SELECT 1 AS hit FROM excluded_workspace_intervals
         WHERE excluded_at <= ? AND (reincluded_at IS NULL OR reincluded_at > ?)
         LIMIT 1`,
      )
      .get<{ hit: number }>(tsMs, tsMs);
    return Boolean(hit);
  };

  const hasAnyWorkspaceExclusions = async (): Promise<boolean> => {
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const hit = conn
      .prepare("SELECT 1 AS hit FROM excluded_workspace_intervals WHERE reincluded_at IS NULL LIMIT 1")
      .get<{ hit: number }>();
    return Boolean(hit);
  };

  /**
   * Resolve effective workspace key & exclusion key for a session/record:
   * - If rawWorkspaceId is provided, use it directly (most specific).
   * - If rawWorkspaceId is null (standalone CLI), check if `sessions` already maps this session_key
   *   to a known Paseo workspace so known eligible sessions keep syncing and never demote!
   */
  const resolveWorkspaceForWriteSync = (
    conn: SqliteDatabase,
    sessionKey: string,
    provider: string,
    rawWorkspaceId: string | null,
  ): { wsKey: string; exclKey: string | null; isUnmapped: boolean } => {
    if (rawWorkspaceId) {
      return {
        wsKey: keyedId("workspace", rawWorkspaceId),
        exclKey: exclusionWorkspaceKey(rawWorkspaceId),
        isUnmapped: false,
      };
    }
    const mapped = conn
      .prepare("SELECT workspace_key, exclusion_workspace_key, source_kind FROM sessions WHERE session_key = ?")
      .get<{ workspace_key: string; exclusion_workspace_key: string | null; source_kind: string }>(sessionKey);
    if (mapped && mapped.source_kind === "paseo" && mapped.workspace_key) {
      return {
        wsKey: mapped.workspace_key,
        exclKey: mapped.exclusion_workspace_key,
        isUnmapped: false,
      };
    }
    return {
      wsKey: keyedId("workspace", `standalone:${provider}`),
      exclKey: null,
      isUnmapped: true,
    };
  };

  /**
   * Check whether a timestamp is eligible for recording:
   * - consent must be granted and recording enabled
   * - tsMs >= max(consentGrantedAt, cutoffAt) (no pre-consent or pre-delete historical replay)
   * - tsMs must NOT fall inside any paused/disabled interval
   * - mapped workspace must NOT fall inside ANY of its exclusion intervals (active or historical)
   * - unmapped standalone records fail closed ONLY when tsMs falls inside ANY active/historical exclusion interval
   */
  const isTimestampEligibleSync = (
    conn: SqliteDatabase,
    tsMs: number,
    exclKey?: string | null,
    isUnmappedWorkspace = false,
  ): boolean => {
    const ctrl = readControlRow(conn);
    if (!ctrl.consentGrantedAt || !ctrl.recordingEnabled) return false;
    // Enforce 90-day detail retention cutoff at every write boundary (prevents 91d data re-entry after checkpoint expiry).
    const retentionCutoff = now() - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;
    const effectiveCutoff = Math.max(ctrl.consentGrantedAt, ctrl.cutoffAt ?? 0, retentionCutoff);
    if (tsMs < effectiveCutoff) return false;

    const hitDisabled = conn
      .prepare("SELECT 1 AS hit FROM disabled_intervals WHERE start_ms <= ? AND (end_ms IS NULL OR end_ms > ?) LIMIT 1")
      .get<{ hit: number }>(tsMs, tsMs);
    if (hitDisabled) return false;

    if (isUnmappedWorkspace) {
      if (hasWorkspaceExclusionAtSync(conn, tsMs)) {
        conn
          .prepare("INSERT INTO coverage_gaps(timestamp_ms, kind, count) VALUES (?, 'unmapped_exclusion_skip', 1)")
          .run(Math.floor(tsMs));
        bumpWeekRevisionSync(conn, tsMs);
        return false;
      }
      return true;
    }

    if (exclKey) {
      const hitWs = conn
        .prepare(
          `SELECT 1 AS hit FROM excluded_workspace_intervals
           WHERE workspace_key = ? AND excluded_at <= ? AND (reincluded_at IS NULL OR reincluded_at > ?)
           LIMIT 1`,
        )
        .get<{ hit: number }>(exclKey, tsMs, tsMs);
      if (hitWs) return false;
    }
    return true;
  };

  /**
   * Check whether a full turn interval `[startMs, endMs]` is eligible for persisting
   * timeline-derived skill/content/trace/waste/turn metrics:
   * - Requires known `startMs` (`startMs !== null && startMs <= endMs`)
   * - Requires `startMs >= max(consentGrantedAt, cutoffAt)`
   * - Must NOT intersect ANY `disabled_intervals` (paused mid-turn then resumed before end -> ineligible!)
   * - Must NOT intersect ANY `excluded_workspace_intervals` for this workspace (or any workspace if unmapped)
   */
  const isTurnIntervalEligible = async (
    startMs: number | null,
    endMs: number,
    rawWorkspaceId: string | null,
  ): Promise<boolean> => {
    if (startMs === null || !Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
      return false;
    }
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const ctrl = readControlRow(conn);
    if (!ctrl.consentGrantedAt || !ctrl.recordingEnabled) return false;
    const effectiveCutoff = Math.max(ctrl.consentGrantedAt, ctrl.cutoffAt ?? 0);
    if (startMs < effectiveCutoff) return false;

    const hitDisabled = conn
      .prepare("SELECT 1 AS hit FROM disabled_intervals WHERE start_ms < ? AND (end_ms IS NULL OR end_ms > ?) LIMIT 1")
      .get<{ hit: number }>(endMs, startMs);
    if (hitDisabled) return false;

    if (rawWorkspaceId) {
      const exclKey = exclusionWorkspaceKey(rawWorkspaceId);
      const hitWs = conn
        .prepare(
          `SELECT 1 AS hit FROM excluded_workspace_intervals
           WHERE workspace_key = ? AND excluded_at < ? AND (reincluded_at IS NULL OR reincluded_at > ?)
           LIMIT 1`,
        )
        .get<{ hit: number }>(exclKey, endMs, startMs);
      if (hitWs) return false;
    } else {
      const hitAnyWs = conn
        .prepare(
          `SELECT 1 AS hit FROM excluded_workspace_intervals
           WHERE excluded_at < ? AND (reincluded_at IS NULL OR reincluded_at > ?)
           LIMIT 1`,
        )
        .get<{ hit: number }>(endMs, startMs);
      if (hitAnyWs) return false;
    }

    return true;
  };

  const upsertSession = async (input: AnalyticsSessionUpsert): Promise<boolean> => {
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const sessionKey = keyedId("session", `${input.provider}:${input.rawSessionId}`);
    const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, input.provider, input.rawWorkspaceId);
    if (!isTimestampEligibleSync(conn, input.activityMs, resolved.exclKey, resolved.isUnmapped)) return false;

    const agentKey = input.rawAgentId ? keyedId("agent", input.rawAgentId) : null;
    const parentKey = input.rawParentAgentId ? keyedId("agent", input.rawParentAgentId) : null;

    conn
      .prepare(
        `INSERT INTO sessions(
          session_key, workspace_key, exclusion_workspace_key, agent_key, parent_agent_key, agent_role, is_background,
          provider, model, source_kind, first_activity_ms, last_activity_ms, coverage, provisional, incomplete_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          workspace_key = CASE WHEN sessions.source_kind = 'standalone_cli' AND excluded.source_kind = 'paseo' THEN excluded.workspace_key ELSE sessions.workspace_key END,
          exclusion_workspace_key = CASE WHEN sessions.source_kind = 'standalone_cli' AND excluded.source_kind = 'paseo' THEN excluded.exclusion_workspace_key ELSE COALESCE(sessions.exclusion_workspace_key, excluded.exclusion_workspace_key) END,
          agent_key = COALESCE(excluded.agent_key, sessions.agent_key),
          parent_agent_key = COALESCE(excluded.parent_agent_key, sessions.parent_agent_key),
          agent_role = CASE WHEN sessions.agent_role = 'unknown' OR (sessions.agent_role = 'standalone_cli' AND excluded.source_kind = 'paseo') THEN excluded.agent_role ELSE sessions.agent_role END,
          is_background = MAX(sessions.is_background, excluded.is_background),
          model = CASE WHEN excluded.model != 'unknown' THEN excluded.model ELSE sessions.model END,
          source_kind = CASE WHEN excluded.source_kind = 'paseo' THEN 'paseo' ELSE sessions.source_kind END,
          first_activity_ms = MIN(sessions.first_activity_ms, excluded.first_activity_ms),
          last_activity_ms = MAX(sessions.last_activity_ms, excluded.last_activity_ms),
          coverage = CASE WHEN sessions.coverage != 'complete' THEN sessions.coverage ELSE excluded.coverage END,
          provisional = MAX(sessions.provisional, excluded.provisional),
          incomplete_reason = COALESCE(excluded.incomplete_reason, sessions.incomplete_reason)`,
      )
      .run(
        sessionKey,
        resolved.wsKey,
        resolved.exclKey,
        agentKey,
        parentKey,
        input.agentRole,
        input.isBackground ? 1 : 0,
        sanitizeProviderOrModel(input.provider, "unknown"),
        sanitizeProviderOrModel(input.model, "unknown"),
        input.sourceKind,
        Math.floor(input.activityMs),
        Math.floor(input.activityMs),
        input.coverage,
        input.provisional ? 1 : 0,
        sanitizeShortToken(input.incompleteReason, 120),
      );

    // Upgrade any previously ingested standalone usage_units for this session to the more specific Paseo workspace_key.
    if (input.sourceKind === "paseo" && input.rawWorkspaceId) {
      const standaloneWsKey = keyedId("workspace", `standalone:${input.provider}`);
      conn
        .prepare("UPDATE usage_units SET workspace_key = ? WHERE session_key = ? AND workspace_key = ?")
        .run(resolved.wsKey, sessionKey, standaloneWsKey);
    }

    conn.prepare("UPDATE control_state SET last_activity_ms = MAX(COALESCE(last_activity_ms, 0), ?) WHERE id = 1").run(Math.floor(input.activityMs));
    bumpWeekRevisionSync(conn, input.activityMs);
    return true;
  };

  const upsertUsageUnits = async (units: readonly AnalyticsUsageUnitUpsert[]): Promise<number> => {
    if (units.length === 0) return 0;
    const conn = await ensureOpen(false);
    if (!conn) return 0;

    const stmt = conn.prepare(
      `INSERT INTO usage_units(
        unit_key, session_key, workspace_key, turn_key, provider, model, timestamp_ms,
        input_tokens, cache_read_tokens, cache_write_tokens, non_read_input_tokens,
        output_tokens, reasoning_tokens, reported_cost_usd, provisional, source, coverage, diagnostic_flags_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(unit_key) DO UPDATE SET
        workspace_key = CASE WHEN excluded.workspace_key != usage_units.workspace_key AND excluded.workspace_key != ? THEN excluded.workspace_key ELSE usage_units.workspace_key END,
        turn_key = CASE WHEN excluded.provider = 'codex' THEN excluded.turn_key
                        ELSE COALESCE(excluded.turn_key, usage_units.turn_key) END,
        model = CASE WHEN excluded.model != 'unknown' THEN excluded.model ELSE usage_units.model END,
        timestamp_ms = excluded.timestamp_ms,
        input_tokens = COALESCE(excluded.input_tokens, usage_units.input_tokens),
        cache_read_tokens = COALESCE(excluded.cache_read_tokens, usage_units.cache_read_tokens),
        cache_write_tokens = COALESCE(excluded.cache_write_tokens, usage_units.cache_write_tokens),
        non_read_input_tokens = COALESCE(excluded.non_read_input_tokens, usage_units.non_read_input_tokens),
        output_tokens = COALESCE(excluded.output_tokens, usage_units.output_tokens),
        reasoning_tokens = COALESCE(excluded.reasoning_tokens, usage_units.reasoning_tokens),
        reported_cost_usd = COALESCE(excluded.reported_cost_usd, usage_units.reported_cost_usd),
        provisional = CASE WHEN excluded.source = 'provider_reconcile' THEN excluded.provisional ELSE usage_units.provisional END,
        source = CASE WHEN excluded.source = 'provider_reconcile' THEN 'provider_reconcile' ELSE usage_units.source END,
        coverage = CASE WHEN usage_units.coverage != 'complete' THEN usage_units.coverage ELSE excluded.coverage END,
        diagnostic_flags_json = excluded.diagnostic_flags_json`,
    );

    let written = 0;
    let maxTs = 0;
    // A new or corrected exact link can change whether a different week's turn
    // is a full cost sample. Batch revision bumps for those affected turns.
    const linkedTurns = new Set<string>();
    const priorLink = conn.prepare("SELECT turn_key, timestamp_ms FROM usage_units WHERE unit_key = ?");
    const linkedEnd = conn.prepare("SELECT timestamp_ms FROM turns WHERE turn_key = ?");
    conn.exec("BEGIN");
    try {
      for (const u of units) {
        // Reject live_hook fallback units from the additive usage ledger: only native provider
        // records belong in usage_units so delayed reconciliation never double-counts lastUsage.
        if (u.source === "live_hook") continue;
        const sessionKey = keyedId("session", `${u.provider}:${u.rawSessionId}`);
        const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, u.provider, u.rawWorkspaceId);
        if (!isTimestampEligibleSync(conn, u.timestampMs, resolved.exclKey, resolved.isUnmapped)) continue;
        const unitKey = keyedId("unit", u.rawUnitId);
        const standaloneWsKey = keyedId("workspace", `standalone:${u.provider}`);
        const turnKey = u.rawTurnId
          ? keyedId("turn", `${u.provider}:${u.rawSessionId}:${u.rawTurnId}`)
          : u.prekeyedTurnKey && /^[a-f0-9]{32}$/.test(u.prekeyedTurnKey)
            ? u.prekeyedTurnKey
            : null;
        const priorRow = priorLink.get<{ turn_key: string | null; timestamp_ms: number }>(unitKey);
        const priorKey = priorRow?.turn_key ?? null;
        if (priorKey !== turnKey) {
          if (priorKey) linkedTurns.add(priorKey);
          if (turnKey) linkedTurns.add(turnKey);
        }
        const nextTs = Math.floor(u.timestampMs);
        const flags = (u.diagnosticFlags ?? []).slice(0, 12).map((f) => sanitizeProviderOrModel(f, "flag"));
        stmt.run(
          unitKey,
          sessionKey,
          resolved.wsKey,
          turnKey,
          sanitizeProviderOrModel(u.provider, "unknown"),
          sanitizeProviderOrModel(u.model, "unknown"),
          nextTs,
          nonNegIntOrNull(u.inputTokens),
          nonNegIntOrNull(u.cacheReadTokens),
          nonNegIntOrNull(u.cacheWriteTokens),
          nonNegIntOrNull(u.nonReadInputTokens),
          nonNegIntOrNull(u.outputTokens),
          nonNegIntOrNull(u.reasoningTokens),
          nonNegFloatOrNull(u.reportedCostUsd),
          u.provisional ? 1 : 0,
          u.source,
          u.coverage,
          JSON.stringify(flags),
          standaloneWsKey,
        );
        written += 1;
        if (priorRow && priorRow.timestamp_ms !== nextTs) {
          bumpWeekRevisionSync(conn, priorRow.timestamp_ms);
        }
        bumpWeekRevisionSync(conn, nextTs);
        if (nextTs > maxTs) maxTs = nextTs;
      }
      for (const key of linkedTurns) {
        const linked = linkedEnd.get<{ timestamp_ms: number }>(key);
        if (linked) bumpWeekRevisionSync(conn, linked.timestamp_ms);
      }
      if (maxTs > 0) {
        conn.prepare("UPDATE control_state SET last_activity_ms = MAX(COALESCE(last_activity_ms, 0), ?) WHERE id = 1").run(maxTs);
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return written;
  };

  const upsertTurn = async (input: AnalyticsTurnUpsert): Promise<boolean> => {
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const sessionKey = keyedId("session", `${input.provider}:${input.rawSessionId}`);
    const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, input.provider, input.rawWorkspaceId);
    if (!isTimestampEligibleSync(conn, input.timestampMs, resolved.exclKey, resolved.isUnmapped)) return false;

    const wsKey = resolved.wsKey;
    const turnKey = keyedId("turn", input.rawTurnKey);
    const oldInterval = conn.prepare("SELECT timestamp_ms, latency_ms FROM turns WHERE turn_key = ?")
      .get<{ timestamp_ms: number; latency_ms: number | null }>(turnKey);
    const agentKey = input.rawAgentId ? keyedId("agent", input.rawAgentId) : null;
    const parentKey = input.rawParentAgentId ? keyedId("agent", input.rawParentAgentId) : null;
    const safeSteps = (input.workflowSteps ?? [])
      .slice(0, 12)
      .map((s) => sanitizeProviderOrModel(s, "step"));

    conn
      .prepare(
        `INSERT INTO turns(
          turn_key, session_key, workspace_key, agent_key, parent_agent_key, agent_role,
          provider, model, timestamp_ms, outcome, latency_ms, context_window_used, context_window_max,
          compaction_count, tool_calls_count, tool_errors_count, tool_arg_tokens_est, tool_result_tokens_est,
          duplicate_read_count, polling_count, retry_count, waste_tokens_est, repeated_sequence_count,
          skill_label, skill_bucket, skill_load_tokens_est,
          dispatch_create_agent_count, dispatch_send_prompt_count, dispatch_list_profiles_count,
          workflow_steps_json,
          ctx_user_tokens_est, ctx_assistant_tokens_est, ctx_reasoning_tokens_est,
          ctx_tools_tokens_est, ctx_tools_arg_tokens_est, ctx_tools_result_tokens_est,
          ctx_mcp_tokens_est, ctx_mcp_arg_tokens_est, ctx_mcp_result_tokens_est,
          ctx_tasks_other_tokens_est, ctx_visible_total_tokens_est,
          workflow_label, workflow_version, coverage, source
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(turn_key) DO UPDATE SET
          outcome = CASE WHEN excluded.outcome != 'unknown' THEN excluded.outcome ELSE turns.outcome END,
          latency_ms = COALESCE(excluded.latency_ms, turns.latency_ms),
          context_window_used = COALESCE(excluded.context_window_used, turns.context_window_used),
          context_window_max = COALESCE(excluded.context_window_max, turns.context_window_max),
          compaction_count = MAX(turns.compaction_count, excluded.compaction_count),
          tool_calls_count = MAX(turns.tool_calls_count, excluded.tool_calls_count),
          tool_errors_count = MAX(turns.tool_errors_count, excluded.tool_errors_count),
          tool_arg_tokens_est = MAX(turns.tool_arg_tokens_est, excluded.tool_arg_tokens_est),
          tool_result_tokens_est = MAX(turns.tool_result_tokens_est, excluded.tool_result_tokens_est),
          duplicate_read_count = MAX(turns.duplicate_read_count, excluded.duplicate_read_count),
          polling_count = MAX(turns.polling_count, excluded.polling_count),
          retry_count = MAX(turns.retry_count, excluded.retry_count),
          waste_tokens_est = MAX(turns.waste_tokens_est, excluded.waste_tokens_est),
          repeated_sequence_count = MAX(turns.repeated_sequence_count, excluded.repeated_sequence_count),
          skill_label = COALESCE(excluded.skill_label, turns.skill_label),
          skill_bucket = CASE WHEN excluded.skill_bucket != 'unassigned' THEN excluded.skill_bucket ELSE turns.skill_bucket END,
          skill_load_tokens_est = MAX(turns.skill_load_tokens_est, excluded.skill_load_tokens_est),
          dispatch_create_agent_count = MAX(turns.dispatch_create_agent_count, excluded.dispatch_create_agent_count),
          dispatch_send_prompt_count = MAX(turns.dispatch_send_prompt_count, excluded.dispatch_send_prompt_count),
          dispatch_list_profiles_count = MAX(turns.dispatch_list_profiles_count, excluded.dispatch_list_profiles_count),
          workflow_steps_json = CASE WHEN excluded.workflow_steps_json != '[]' THEN excluded.workflow_steps_json ELSE turns.workflow_steps_json END,
          ctx_user_tokens_est = COALESCE(excluded.ctx_user_tokens_est, turns.ctx_user_tokens_est),
          ctx_assistant_tokens_est = COALESCE(excluded.ctx_assistant_tokens_est, turns.ctx_assistant_tokens_est),
          ctx_reasoning_tokens_est = COALESCE(excluded.ctx_reasoning_tokens_est, turns.ctx_reasoning_tokens_est),
          ctx_tools_tokens_est = COALESCE(excluded.ctx_tools_tokens_est, turns.ctx_tools_tokens_est),
          ctx_tools_arg_tokens_est = COALESCE(excluded.ctx_tools_arg_tokens_est, turns.ctx_tools_arg_tokens_est),
          ctx_tools_result_tokens_est = COALESCE(excluded.ctx_tools_result_tokens_est, turns.ctx_tools_result_tokens_est),
          ctx_mcp_tokens_est = COALESCE(excluded.ctx_mcp_tokens_est, turns.ctx_mcp_tokens_est),
          ctx_mcp_arg_tokens_est = COALESCE(excluded.ctx_mcp_arg_tokens_est, turns.ctx_mcp_arg_tokens_est),
          ctx_mcp_result_tokens_est = COALESCE(excluded.ctx_mcp_result_tokens_est, turns.ctx_mcp_result_tokens_est),
          ctx_tasks_other_tokens_est = COALESCE(excluded.ctx_tasks_other_tokens_est, turns.ctx_tasks_other_tokens_est),
          ctx_visible_total_tokens_est = COALESCE(excluded.ctx_visible_total_tokens_est, turns.ctx_visible_total_tokens_est),
          workflow_label = COALESCE(excluded.workflow_label, turns.workflow_label),
          workflow_version = COALESCE(excluded.workflow_version, turns.workflow_version),
          coverage = CASE WHEN turns.coverage != 'complete' THEN turns.coverage ELSE excluded.coverage END`,
      )
      .run(
        turnKey,
        sessionKey,
        wsKey,
        agentKey,
        parentKey,
        input.agentRole,
        sanitizeProviderOrModel(input.provider, "unknown"),
        sanitizeProviderOrModel(input.model, "unknown"),
        Math.floor(input.timestampMs),
        input.outcome,
        nonNegIntOrNull(input.latencyMs),
        nonNegIntOrNull(input.contextWindowUsed),
        nonNegIntOrNull(input.contextWindowMax),
        Math.max(0, Math.floor(input.compactionCount)),
        Math.max(0, Math.floor(input.toolCallsCount)),
        Math.max(0, Math.floor(input.toolErrorsCount)),
        Math.max(0, Math.floor(input.toolArgTokensEst)),
        Math.max(0, Math.floor(input.toolResultTokensEst)),
        Math.max(0, Math.floor(input.duplicateReadCount)),
        Math.max(0, Math.floor(input.pollingCount)),
        Math.max(0, Math.floor(input.retryCount)),
        Math.max(0, Math.floor(input.wasteTokensEst)),
        Math.max(0, Math.floor(input.repeatedSequenceCount)),
        sanitizeIdentifierSlug(input.skillLabel),
        input.skillBucket ?? "unassigned",
        Math.max(0, Math.floor(input.skillLoadTokensEst ?? 0)),
        Math.max(0, Math.floor(input.dispatchCreateAgentCount ?? 0)),
        Math.max(0, Math.floor(input.dispatchSendPromptCount ?? 0)),
        Math.max(0, Math.floor(input.dispatchListProfilesCount ?? 0)),
        JSON.stringify(safeSteps),
        nonNegIntOrNull(input.ctxUserTokensEst),
        nonNegIntOrNull(input.ctxAssistantTokensEst),
        nonNegIntOrNull(input.ctxReasoningTokensEst),
        nonNegIntOrNull(input.ctxToolsTokensEst),
        nonNegIntOrNull(input.ctxToolsArgTokensEst),
        nonNegIntOrNull(input.ctxToolsResultTokensEst),
        nonNegIntOrNull(input.ctxMcpTokensEst),
        nonNegIntOrNull(input.ctxMcpArgTokensEst),
        nonNegIntOrNull(input.ctxMcpResultTokensEst),
        nonNegIntOrNull(input.ctxTasksOtherTokensEst),
        nonNegIntOrNull(input.ctxVisibleTotalTokensEst),
        null,
        null,
        input.coverage,
        input.source,
      );

    conn.prepare("UPDATE control_state SET last_activity_ms = MAX(COALESCE(last_activity_ms, 0), ?) WHERE id = 1").run(Math.floor(input.timestampMs));
    // Late long turns can make a previously unique match ambiguous in an earlier report.
    // Cover the original interval too if a corrected duration removes a competitor.
    const affectedWeeks = new Set<string>();
    const markInterval = (end: number, duration: number | null) => {
      const start = Math.max(end - (duration ?? 0), now() - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS);
      affectedWeeks.add(hktWeekId(end));
      for (let cursor = hktWeekBounds(hktWeekId(end)).startMs - 1; cursor > start; cursor -= 7 * DAY_MS) {
        affectedWeeks.add(hktWeekId(cursor));
      }
    };
    markInterval(input.timestampMs, nonNegIntOrNull(input.latencyMs));
    if (oldInterval) markInterval(oldInterval.timestamp_ms, oldInterval.latency_ms);
    // An exact ID also supersedes a window match when provider and hook clocks disagree.
    for (const row of conn.prepare("SELECT timestamp_ms FROM usage_units WHERE turn_key = ? AND session_key = ?")
      .all<{ timestamp_ms: number }>(turnKey, sessionKey)) {
      affectedWeeks.add(hktWeekId(row.timestamp_ms));
    }
    for (const week of affectedWeeks) bumpWeekRevisionSync(conn, hktWeekBounds(week).startMs);
    return true;
  };

  const upsertTurnSkillObservations = async (records: readonly AnalyticsTurnSkillUpsert[]): Promise<number> => {
    if (records.length === 0) return 0;
    const conn = await ensureOpen(false);
    if (!conn) return 0;
    const stmt = conn.prepare(
      `INSERT INTO turn_skill_observations(
        obs_key, turn_key, session_key, workspace_key, timestamp_ms,
        skill_slug, evidence_kind, version_fingerprint, load_tokens_est, read_count, turn_bucket
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(obs_key) DO UPDATE SET
        evidence_kind = excluded.evidence_kind,
        version_fingerprint = excluded.version_fingerprint,
        load_tokens_est = excluded.load_tokens_est,
        read_count = MAX(turn_skill_observations.read_count, excluded.read_count),
        turn_bucket = excluded.turn_bucket`,
    );
    let written = 0;
    conn.exec("BEGIN");
    try {
      for (const r of records) {
        const sessionKey = keyedId("session", `${r.provider}:${r.rawSessionId}`);
        const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, r.provider, r.rawWorkspaceId);
        if (!isTimestampEligibleSync(conn, r.timestampMs, resolved.exclKey, resolved.isUnmapped)) continue;
        stmt.run(
          keyedId("skill_obs", r.rawObsId),
          keyedId("turn", r.rawTurnKey),
          sessionKey,
          resolved.wsKey,
          Math.floor(r.timestampMs),
          sanitizeProviderOrModel(r.skillSlug, "unknown"),
          r.evidenceKind,
          sanitizeShortToken(r.versionFingerprint, 32),
          nonNegIntOrNull(r.loadTokensEst),
          Math.max(0, Math.floor(r.readCount)),
          r.turnBucket,
        );
        bumpWeekRevisionSync(conn, r.timestampMs);
        written += 1;
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return written;
  };

  const upsertWasteRecords = async (records: readonly AnalyticsWasteUpsert[]): Promise<number> => {
    if (records.length === 0) return 0;
    const conn = await ensureOpen(false);
    if (!conn) return 0;
    const stmt = conn.prepare(
      `INSERT INTO waste_records(
        waste_key, session_key, workspace_key, turn_key, timestamp_ms,
        rule_id, tool_category, confidence, measured, affected_tokens_est, matched_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(waste_key) DO UPDATE SET
        affected_tokens_est = MAX(waste_records.affected_tokens_est, excluded.affected_tokens_est),
        matched_count = MAX(waste_records.matched_count, excluded.matched_count),
        tool_category = CASE
          WHEN excluded.tool_category IS NOT NULL AND excluded.tool_category != 'unknown' THEN excluded.tool_category
          ELSE COALESCE(waste_records.tool_category, 'unknown')
        END`,
    );
    let written = 0;
    conn.exec("BEGIN");
    try {
      for (const r of records) {
        const sessionKey = keyedId("session", r.rawSessionId);
        const provider = r.rawSessionId.includes(":") ? r.rawSessionId.split(":")[0] : "unknown";
        const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, provider, r.rawWorkspaceId);
        if (!isTimestampEligibleSync(conn, r.timestampMs, resolved.exclKey, resolved.isUnmapped)) continue;
        stmt.run(
          keyedId("waste", r.rawWasteId),
          sessionKey,
          resolved.wsKey,
          r.rawTurnKey ? keyedId("turn", r.rawTurnKey) : null,
          Math.floor(r.timestampMs),
          sanitizeProviderOrModel(r.ruleId, "unknown"),
          normalizeWasteToolCategory(r.toolCategory),
          sanitizeProviderOrModel(r.confidence, "low"),
          r.measured ? 1 : 0,
          Math.max(0, Math.floor(r.affectedTokensEst)),
          Math.max(0, Math.floor(r.matchedCount)),
        );
        bumpWeekRevisionSync(conn, r.timestampMs);
        written += 1;
      }
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }
    return written;
  };

  const upsertTraceSummary = async (
    rawTraceId: string,
    provider: string,
    rawSessionId: string,
    rawWorkspaceId: string | null,
    timestampMs: number,
    steps: readonly TraceStepSummary[],
  ): Promise<boolean> => {
    if (steps.length === 0) return false;
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const sessionKey = keyedId("session", `${provider}:${rawSessionId}`);
    const resolved = resolveWorkspaceForWriteSync(conn, sessionKey, provider, rawWorkspaceId);
    if (!isTimestampEligibleSync(conn, timestampMs, resolved.exclKey, resolved.isUnmapped)) return false;
    const sanitized = sanitizeSteps(steps);
    conn
      .prepare(
        `INSERT OR REPLACE INTO trace_summaries(trace_key, session_key, workspace_key, timestamp_ms, steps_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        keyedId("trace", rawTraceId),
        sessionKey,
        resolved.wsKey,
        Math.floor(timestampMs),
        JSON.stringify(sanitized),
      );
    bumpWeekRevisionSync(conn, timestampMs);
    return true;
  };

  const CHECKPOINT_TOP_KEYS = new Set([
    "fileGen",
    "boundaryDigest",
    "size",
    "modified",
    "offset",
    "skippingLine",
    "oversize",
    "lineSeq",
    "codex",
    "antigravity",
  ]);
  const CHECKPOINT_CODEX_KEYS = new Set([
    "model",
    "parserVersion",
    "currentTurnId",
    "currentTurnKey",
    "awaitingTurnContext",
    "turnHasGap",
    "previous",
    "missingIntervals",
  ]);
  const CHECKPOINT_PREV_KEYS = new Set(["input", "cached", "output", "reasoning", "cacheWrite"]);
  const HEX32_RE = /^[a-f0-9]{32}$/;

  const isTrustedPersistedCheckpointJson = (provider: string, json: string | null): boolean => {
    if (!json) return true;
    try {
      const parsed = JSON.parse(json) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      for (const k of Object.keys(parsed)) {
        if (!CHECKPOINT_TOP_KEYS.has(k)) return false;
      }
      if (parsed.codex !== undefined) {
        if (!parsed.codex || typeof parsed.codex !== "object" || Array.isArray(parsed.codex)) return false;
        const c = parsed.codex as Record<string, unknown>;
        for (const k of Object.keys(c)) {
          if (!CHECKPOINT_CODEX_KEYS.has(k)) return false;
        }
        // Never allow persisted plaintext currentTurnId or outdated Codex parserVersion.
        if (c.currentTurnId !== null && c.currentTurnId !== undefined) return false;
        if (c.currentTurnKey !== null && c.currentTurnKey !== undefined) {
          if (typeof c.currentTurnKey !== "string" || !HEX32_RE.test(c.currentTurnKey)) return false;
        }
        if (provider === "codex" && c.parserVersion !== PROFILE_USAGE_PARSER_VERSION) return false;
        if (c.previous !== undefined) {
          if (!c.previous || typeof c.previous !== "object" || Array.isArray(c.previous)) return false;
          for (const k of Object.keys(c.previous as Record<string, unknown>)) {
            if (!CHECKPOINT_PREV_KEYS.has(k)) return false;
          }
        }
      } else if (provider === "codex") {
        return false;
      }
      if (parsed.antigravity !== undefined) {
        if (!parsed.antigravity || typeof parsed.antigravity !== "object" || Array.isArray(parsed.antigravity)) return false;
        for (const k of Object.keys(parsed.antigravity as Record<string, unknown>)) {
          if (k !== "lastModel") return false;
        }
      }
      return true;
    } catch {
      return false;
    }
  };

  const cleanupUnsafeCheckpointsSync = (conn: SqliteDatabase): void => {
    const rows = conn
      .prepare("SELECT source_key, provider, resume_state_json FROM reconcile_checkpoints WHERE resume_state_json IS NOT NULL")
      .all<{ source_key: string; provider: string; resume_state_json: string }>();
    const del = conn.prepare("DELETE FROM reconcile_checkpoints WHERE source_key = ?");
    for (const r of rows) {
      if (!isTrustedPersistedCheckpointJson(r.provider, r.resume_state_json)) {
        del.run(r.source_key);
      }
    }
  };

  const sanitizeCheckpointResumeStateJson = (
    provider: string,
    rawSessionId: string | null | undefined,
    resumeStateJson: string | null,
  ): string | null => {
    if (!resumeStateJson) return null;
    try {
      const parsed = JSON.parse(resumeStateJson) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const out: Record<string, unknown> = {
        fileGen: typeof parsed.fileGen === "string" ? parsed.fileGen.slice(0, 80) : "",
        boundaryDigest: typeof parsed.boundaryDigest === "string" && /^[a-f0-9]{0,64}$/i.test(parsed.boundaryDigest) ? parsed.boundaryDigest : "",
        size: typeof parsed.size === "number" && Number.isFinite(parsed.size) ? Math.max(0, Math.floor(parsed.size)) : 0,
        modified: typeof parsed.modified === "number" && Number.isFinite(parsed.modified) ? Math.max(0, Math.floor(parsed.modified)) : 0,
        offset: typeof parsed.offset === "number" && Number.isFinite(parsed.offset) ? Math.max(0, Math.floor(parsed.offset)) : 0,
        skippingLine: Boolean(parsed.skippingLine),
        oversize: typeof parsed.oversize === "number" && Number.isFinite(parsed.oversize) ? Math.max(0, Math.floor(parsed.oversize)) : 0,
        lineSeq: typeof parsed.lineSeq === "number" && Number.isFinite(parsed.lineSeq) ? Math.max(0, Math.floor(parsed.lineSeq)) : 0,
      };
      if (parsed.codex && typeof parsed.codex === "object" && !Array.isArray(parsed.codex)) {
        const c = parsed.codex as Record<string, unknown>;
        const parserVersion = typeof c.parserVersion === "string" ? c.parserVersion.slice(0, 40) : undefined;
        let currentTurnKey: string | null = null;
        if (
          typeof c.currentTurnId === "string" &&
          c.currentTurnId.length > 0 &&
          rawSessionId &&
          parserVersion === PROFILE_USAGE_PARSER_VERSION
        ) {
          currentTurnKey = keyedId("turn", `${provider}:${rawSessionId}:${c.currentTurnId}`);
        } else if (typeof c.currentTurnKey === "string" && HEX32_RE.test(c.currentTurnKey)) {
          currentTurnKey = c.currentTurnKey;
        }
        let previous: Record<string, number | null> | undefined;
        if (c.previous && typeof c.previous === "object" && !Array.isArray(c.previous)) {
          const p = c.previous as Record<string, unknown>;
          previous = {
            input: nonNegIntOrNull(typeof p.input === "number" ? p.input : null),
            cached: nonNegIntOrNull(typeof p.cached === "number" ? p.cached : null),
            output: nonNegIntOrNull(typeof p.output === "number" ? p.output : null),
            reasoning: nonNegIntOrNull(typeof p.reasoning === "number" ? p.reasoning : null),
            cacheWrite: nonNegIntOrNull(typeof p.cacheWrite === "number" ? p.cacheWrite : null),
          };
        }
        out.codex = {
          model: sanitizeProviderOrModel(typeof c.model === "string" ? c.model : null, "unknown"),
          ...(parserVersion ? { parserVersion } : {}),
          currentTurnId: null,
          ...(currentTurnKey ? { currentTurnKey } : {}),
          awaitingTurnContext: Boolean(c.awaitingTurnContext),
          ...(c.turnHasGap ? { turnHasGap: true } : {}),
          ...(previous ? { previous } : {}),
          missingIntervals:
            typeof c.missingIntervals === "number" && Number.isFinite(c.missingIntervals)
              ? Math.max(0, Math.floor(c.missingIntervals))
              : 0,
        };
      }
      if (parsed.antigravity && typeof parsed.antigravity === "object" && !Array.isArray(parsed.antigravity)) {
        const a = parsed.antigravity as Record<string, unknown>;
        out.antigravity = {
          lastModel: sanitizeProviderOrModel(typeof a.lastModel === "string" ? a.lastModel : null, "unknown"),
        };
      }
      return JSON.stringify(out);
    } catch {
      return null;
    }
  };

  const getCheckpoint = async (provider: string, rawSourceId: string): Promise<ReconcileCheckpoint | null> => {
    const conn = await ensureOpen(false);
    if (!conn) return null;
    const sourceKey = keyedId("source", `${provider}:${rawSourceId}`);
    const row = conn
      .prepare(
        `SELECT source_key, provider, file_size, file_mtime_ms, byte_offset, resume_state_json, last_reconciled_at, status
         FROM reconcile_checkpoints WHERE source_key = ?`,
      )
      .get<{
        source_key: string;
        provider: string;
        file_size: number;
        file_mtime_ms: number;
        byte_offset: number;
        resume_state_json: string | null;
        last_reconciled_at: number;
        status: string;
      }>(sourceKey);
    if (!row) return null;
    // Reject any untrusted/plaintext or legacy-version checkpoint and force clean reparse.
    if (!isTrustedPersistedCheckpointJson(provider, row.resume_state_json)) {
      return null;
    }
    return {
      sourceKey: row.source_key,
      provider: row.provider,
      fileSize: row.file_size,
      fileMtimeMs: row.file_mtime_ms,
      byteOffset: row.byte_offset,
      resumeStateJson: row.resume_state_json,
      lastReconciledAt: row.last_reconciled_at,
      status: row.status,
    };
  };

  const saveCheckpoint = async (
    provider: string,
    rawSourceId: string,
    data: {
      fileSize: number;
      fileMtimeMs: number;
      byteOffset: number;
      resumeStateJson: string | null;
      status: string;
      rawSessionId?: string | null;
    },
  ): Promise<void> => {
    const conn = await ensureOpen(false);
    if (!conn) return;
    const sourceKey = keyedId("source", `${provider}:${rawSourceId}`);
    const ts = now();
    const safeResumeJson = sanitizeCheckpointResumeStateJson(provider, data.rawSessionId, data.resumeStateJson);
    conn
      .prepare(
        `INSERT OR REPLACE INTO reconcile_checkpoints(
          source_key, provider, file_size, file_mtime_ms, byte_offset, resume_state_json, last_reconciled_at, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceKey,
        sanitizeProviderOrModel(provider, "unknown"),
        Math.max(0, Math.floor(data.fileSize)),
        Math.max(0, Math.floor(data.fileMtimeMs)),
        Math.max(0, Math.floor(data.byteOffset)),
        safeResumeJson,
        ts,
        sanitizeProviderOrModel(data.status, "ok"),
      );
    conn.prepare("UPDATE control_state SET last_reconcile_ms = ? WHERE id = 1").run(ts);
  };

  const queryTotalsForRange = (conn: SqliteDatabase, startMs: number, endMs: number): WeeklyTotals => {
    const unitAgg = conn
      .prepare(
        `SELECT
          COUNT(*) AS unit_count,
          SUM(CASE WHEN provisional = 1 THEN 1 ELSE 0 END) AS provisional_count,
          SUM(input_tokens) AS input_sum,
          SUM(cache_read_tokens) AS cache_read_sum,
          SUM(cache_write_tokens) AS cache_write_sum,
          SUM(non_read_input_tokens) AS non_read_sum,
          SUM(output_tokens) AS output_sum,
          SUM(reasoning_tokens) AS reasoning_sum,
          SUM(reported_cost_usd) AS cost_sum
         FROM usage_units
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND source != 'live_hook'
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)`,
      )
      .get<{
        unit_count: number;
        provisional_count: number | null;
        input_sum: number | null;
        cache_read_sum: number | null;
        cache_write_sum: number | null;
        non_read_sum: number | null;
        output_sum: number | null;
        reasoning_sum: number | null;
        cost_sum: number | null;
      }>(startMs, endMs);

    const turnAgg = conn
      .prepare(
        `SELECT
          COUNT(*) AS turn_count,
          SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS completed_turns,
          SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed_turns,
          SUM(CASE WHEN outcome = 'canceled' THEN 1 ELSE 0 END) AS canceled_turns,
          SUM(CASE WHEN outcome = 'unknown' THEN 1 ELSE 0 END) AS unknown_turns,
          SUM(waste_tokens_est) AS waste_sum,
          SUM(tool_calls_count) AS tool_calls,
          SUM(tool_errors_count) AS tool_errors,
          SUM(compaction_count) AS compactions,
          SUM(duplicate_read_count) AS dup_reads,
          SUM(polling_count) AS polling,
          SUM(retry_count) AS retries,
          SUM(repeated_sequence_count) AS repeated_seq
         FROM turns
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)`,
      )
      .get<{
        turn_count: number;
        completed_turns: number | null;
        failed_turns: number | null;
        canceled_turns: number | null;
        unknown_turns: number | null;
        waste_sum: number | null;
        tool_calls: number | null;
        tool_errors: number | null;
        compactions: number | null;
        dup_reads: number | null;
        polling: number | null;
        retries: number | null;
        repeated_seq: number | null;
      }>(startMs, endMs);

    const sessRow = conn
      .prepare(
        `SELECT COUNT(DISTINCT session_key) AS cnt FROM (
           SELECT session_key FROM usage_units
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
           UNION
           SELECT session_key FROM turns
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         )`,
      )
      .get<{ cnt: number }>(startMs, endMs, startMs, endMs);

    return {
      inputTokens: unitAgg?.input_sum ?? null,
      cacheReadTokens: unitAgg?.cache_read_sum ?? null,
      cacheWriteTokens: unitAgg?.cache_write_sum ?? null,
      nonReadInputTokens: unitAgg?.non_read_sum ?? null,
      outputTokens: unitAgg?.output_sum ?? null,
      reasoningTokens: unitAgg?.reasoning_sum ?? null,
      reportedCostUsd: unitAgg?.cost_sum ?? null,
      sessionCount: sessRow?.cnt ?? 0,
      turnCount: turnAgg?.turn_count ?? 0,
      completedTurns: turnAgg?.completed_turns ?? 0,
      failedTurns: turnAgg?.failed_turns ?? 0,
      canceledTurns: turnAgg?.canceled_turns ?? 0,
      unknownTurns: turnAgg?.unknown_turns ?? 0,
      unitCount: unitAgg?.unit_count ?? 0,
      provisionalUnitCount: unitAgg?.provisional_count ?? 0,
      wasteTokensEst: turnAgg?.waste_sum ?? 0,
      toolCallsCount: turnAgg?.tool_calls ?? 0,
      toolErrorsCount: turnAgg?.tool_errors ?? 0,
      compactionCount: turnAgg?.compactions ?? 0,
      duplicateReadCount: turnAgg?.dup_reads ?? 0,
      pollingCount: turnAgg?.polling ?? 0,
      retryCount: turnAgg?.retries ?? 0,
      repeatedSequenceCount: turnAgg?.repeated_seq ?? 0,
    };
  };

  const querySkillPerformanceSync = (
    conn: SqliteDatabase,
    endWeekId: string,
    currentNow = now(),
  ): SkillPerformanceResult => {
    const ctrl = readControlRow(conn);
    if (!ctrl.consentGrantedAt) {
      return {
        summary: { rows: [], totalUnits: 0, unmatchedUnits: 0, ambiguousUnits: 0, sharedUnits: 0, unassignedUnits: 0 },
        trends: [],
      };
    }

    const weekIds = trendWeekIds(endWeekId, SKILL_TREND_WEEKS);
    const bounds = weekIds.map((id) => ({ weekId: id, ...hktWeekBounds(id) }));
    const horizonStartMs = bounds[0].startMs;
    const horizonEndMs = bounds[bounds.length - 1].endMs;
    const detailRetentionCutoff = currentNow - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;

    // 1. All eligible native usage units across the 6-week horizon (excluding live_hook)
    const unitRows = conn
      .prepare(
        `SELECT provider, model, session_key, turn_key, timestamp_ms,
                input_tokens, non_read_input_tokens, output_tokens, reported_cost_usd, provisional, coverage, source
         FROM usage_units
         WHERE source != 'live_hook' AND timestamp_ms >= ? AND timestamp_ms < ?`,
      )
      .all<{
        provider: string;
        model: string;
        session_key: string;
        turn_key: string | null;
        timestamp_ms: number;
        input_tokens: number | null;
        non_read_input_tokens: number | null;
        output_tokens: number | null;
        reported_cost_usd: number | null;
        provisional: number;
        coverage: string;
        source: string;
      }>(horizonStartMs, horizonEndMs);

    // 2. All turns overlapping the 6-week horizon + any exact foreign turn referenced by horizon units
    const turnRows = conn
      .prepare(
        `SELECT turn_key, provider, model, session_key, timestamp_ms, latency_ms, outcome, coverage, skill_bucket, skill_label,
                CASE WHEN skill_bucket = 'single_skill' THEN (
                  SELECT MIN(u.timestamp_ms) FROM usage_units u
                  WHERE u.turn_key = t.turn_key AND u.session_key = t.session_key AND u.provider = t.provider AND u.source != 'live_hook'
                ) END AS first_exact_ms,
                CASE WHEN skill_bucket = 'single_skill' THEN (
                  SELECT MAX(u.timestamp_ms) FROM usage_units u
                  WHERE u.turn_key = t.turn_key AND u.session_key = t.session_key AND u.provider = t.provider AND u.source != 'live_hook'
                ) END AS last_exact_ms
         FROM turns t
         WHERE (
                 timestamp_ms >= ?
                 AND (
                   timestamp_ms < ?
                   OR (latency_ms IS NOT NULL AND latency_ms > 0 AND (timestamp_ms - latency_ms) < ?)
                 )
               )
            OR turn_key IN (
              SELECT DISTINCT turn_key FROM usage_units
              WHERE source != 'live_hook' AND turn_key IS NOT NULL AND timestamp_ms >= ? AND timestamp_ms < ?
            )`,
      )
      .all<{
        turn_key: string;
        provider: string;
        model: string;
        session_key: string;
        timestamp_ms: number;
        latency_ms: number | null;
        first_exact_ms: number | null;
        last_exact_ms: number | null;
        outcome: string;
        coverage: string;
        skill_bucket: "single_skill" | "shared" | "unassigned";
        skill_label: string | null;
      }>(horizonStartMs, horizonEndMs, horizonEndMs, horizonStartMs, horizonEndMs);

    // 3. Matching observed SKILL.md 12-hex fingerprints per (turn_key, skill_slug)
    const fpRows = conn
      .prepare(
        `SELECT turn_key, skill_slug, version_fingerprint
         FROM turn_skill_observations
         WHERE timestamp_ms >= ? AND timestamp_ms < ? AND version_fingerprint IS NOT NULL`,
      )
      .all<{ turn_key: string; skill_slug: string; version_fingerprint: string }>(horizonStartMs, horizonEndMs);
    const fpsByTurnSkill = new Map<string, string[]>();
    for (const r of fpRows) {
      const k = `${r.turn_key}\0${r.skill_slug}`;
      let list = fpsByTurnSkill.get(k);
      if (!list) fpsByTurnSkill.set(k, (list = []));
      list.push(r.version_fingerprint);
    }

    // 4. Disabled intervals & coverage gaps for honest per-week partialWeek flags
    const disabledRows = conn
      .prepare("SELECT start_ms, end_ms FROM disabled_intervals WHERE start_ms < ? AND (end_ms IS NULL OR end_ms > ?)")
      .all<{ start_ms: number; end_ms: number | null }>(horizonEndMs, horizonStartMs);
    const gapRows = conn
      .prepare("SELECT timestamp_ms FROM coverage_gaps WHERE timestamp_ms >= ? AND timestamp_ms < ?")
      .all<{ timestamp_ms: number }>(horizonStartMs, horizonEndMs);

    const allTurnByKey = new Map(turnRows.map((t) => [t.turn_key, t]));

    const weekInputs: SkillTrendWeekInput[] = bounds.map(({ weekId, startMs, endMs }) => {
      const wUnits: SkillTrendUnitInput[] = [];
      const referencedKeys = new Set<string>();
      for (const u of unitRows) {
        if (u.timestamp_ms >= startMs && u.timestamp_ms < endMs) {
          wUnits.push({
            provider: u.provider,
            model: u.model,
            sessionKey: u.session_key,
            turnKey: u.turn_key,
            timestampMs: u.timestamp_ms,
            inputTokens: u.input_tokens,
            nonReadInputTokens: u.non_read_input_tokens,
            outputTokens: u.output_tokens,
            reportedCostUsd: u.reported_cost_usd,
            provisional: u.provisional === 1,
            coverage: u.coverage,
            source: u.source,
          });
          if (u.turn_key) referencedKeys.add(u.turn_key);
        }
      }

      const wTurns: SkillTrendTurnInput[] = [];
      const includedTurnKeys = new Set<string>();
      const pushTurn = (t: (typeof turnRows)[number]) => {
        if (includedTurnKeys.has(t.turn_key)) return;
        includedTurnKeys.add(t.turn_key);
        const foreignWeek = t.timestamp_ms < startMs || t.timestamp_ms >= endMs;
        wTurns.push({
          turnKey: t.turn_key,
          provider: t.provider,
          model: t.model,
          sessionKey: t.session_key,
          endMs: t.timestamp_ms,
          latencyMs: t.latency_ms,
          outcome: t.outcome,
          coverage: t.coverage,
          skillBucket: t.skill_bucket,
          skillLabel: t.skill_label,
          foreignWeek,
          hasForeignUsage: (t.first_exact_ms !== null && t.first_exact_ms < startMs) ||
            (t.last_exact_ms !== null && t.last_exact_ms >= endMs),
          fingerprints: !foreignWeek && t.skill_label ? fpsByTurnSkill.get(`${t.turn_key}\0${t.skill_label}`) : undefined,
        });
      };

      for (const t of turnRows) {
        const overlapsWeek =
          t.timestamp_ms >= startMs &&
          (t.timestamp_ms < endMs ||
            (typeof t.latency_ms === "number" && t.latency_ms > 0 && t.timestamp_ms - t.latency_ms < endMs));
        if (overlapsWeek) pushTurn(t);
      }
      for (const tk of referencedKeys) {
        const refTurn = allTurnByKey.get(tk);
        if (refTurn) pushTurn(refTurn);
      }

      const hasDisabled = disabledRows.some((d) => d.start_ms < endMs && (d.end_ms === null || d.end_ms > startMs));
      const hasGap = gapRows.some((g) => g.timestamp_ms >= startMs && g.timestamp_ms < endMs);
      // Weeks partially or fully before consent are incomplete.
      const beforeOrMidConsent = Boolean(ctrl.consentGrantedAt && ctrl.consentGrantedAt > startMs);
      const partialWeek =
        endMs > currentNow ||
        startMs < detailRetentionCutoff ||
        hasDisabled ||
        hasGap ||
        excludedWorkspacesInWeek(conn, startMs, endMs) > 0 ||
        beforeOrMidConsent;

      return { weekId, startMs, partialWeek, units: wUnits, turns: wTurns };
    });

    return computeSkillPerformance(weekInputs);
  };

  const querySkillPerformance = async (weekId: string): Promise<SkillPerformanceResult> => {
    if (!isValidWeekId(weekId)) throw new Error(`Invalid weekId: ${weekId}`);
    const conn = await ensureOpen(false);
    if (!conn) {
      return {
        summary: { rows: [], totalUnits: 0, unmatchedUnits: 0, ambiguousUnits: 0, sharedUnits: 0, unassignedUnits: 0 },
        trends: [],
      };
    }
    return querySkillPerformanceSync(conn, weekId, now());
  };

  const querySkillCosts = async (weekId: string): Promise<SkillCostSummary> => {
    return (await querySkillPerformance(weekId)).summary;
  };

  const querySkillTrends = async (weekId: string): Promise<SkillTrend[]> => {
    return (await querySkillPerformance(weekId)).trends;
  };

  const queryWeekData = async (weekId: string): Promise<WeeklyReportInput | null> => {
    const conn = await ensureOpen(false);
    if (!conn) return null;
    const { startMs, endMs } = hktWeekBounds(weekId);
    const prevWeekId = previousHktWeekId(weekId);
    const prevBounds = hktWeekBounds(prevWeekId);

    const totals = queryTotalsForRange(conn, startMs, endMs);
    const prevTotalsRaw = queryTotalsForRange(conn, prevBounds.startMs, prevBounds.endMs);
    const previousTotals = prevTotalsRaw.sessionCount > 0 || prevTotalsRaw.unitCount > 0 ? prevTotalsRaw : null;

    // Sessions in week (combining units + turns + sessions metadata)
    const sessionKeys = conn
      .prepare(
        `SELECT DISTINCT session_key FROM (
           SELECT session_key FROM usage_units
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
           UNION
           SELECT session_key FROM turns
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         ) ORDER BY session_key ASC`,
      )
      .all<{ session_key: string }>(startMs, endMs, startMs, endMs);

    const sessions: WeeklySessionRow[] = [];
    for (const { session_key: sk } of sessionKeys) {
      const meta = conn
        .prepare(
          `SELECT workspace_key, parent_agent_key, agent_role, is_background, provider, model, source_kind, coverage, provisional, incomplete_reason
           FROM sessions WHERE session_key = ?`,
        )
        .get<{
          workspace_key: string;
          parent_agent_key: string | null;
          agent_role: AgentRole;
          is_background: number;
          provider: string;
          model: string;
          source_kind: string;
          coverage: AnalyticsCoverage;
          provisional: number;
          incomplete_reason: string | null;
        }>(sk);

      const u = conn
        .prepare(
          `SELECT COUNT(*) AS cnt, MAX(provisional) AS prov, MIN(workspace_key) AS ws, MIN(provider) AS prov_name, MIN(model) AS model_name,
                  SUM(input_tokens) AS inp, SUM(cache_read_tokens) AS cr, SUM(non_read_input_tokens) AS nr,
                  SUM(output_tokens) AS outp, SUM(reported_cost_usd) AS cost
           FROM usage_units WHERE session_key = ? AND timestamp_ms >= ? AND timestamp_ms < ?`,
        )
        .get<{
          cnt: number;
          prov: number | null;
          ws: string | null;
          prov_name: string | null;
          model_name: string | null;
          inp: number | null;
          cr: number | null;
          nr: number | null;
          outp: number | null;
          cost: number | null;
        }>(sk, startMs, endMs);

      const t = conn
        .prepare(
          `SELECT COUNT(*) AS cnt, MIN(workspace_key) AS ws, MIN(provider) AS prov_name, MIN(model) AS model_name,
                  SUM(CASE WHEN outcome = 'completed' THEN 1 ELSE 0 END) AS ok_cnt,
                  SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS fail_cnt,
                  SUM(CASE WHEN outcome = 'canceled' THEN 1 ELSE 0 END) AS cancel_cnt,
                  SUM(waste_tokens_est) AS waste
           FROM turns WHERE session_key = ? AND timestamp_ms >= ? AND timestamp_ms < ?`,
        )
        .get<{
          cnt: number;
          ws: string | null;
          prov_name: string | null;
          model_name: string | null;
          ok_cnt: number | null;
          fail_cnt: number | null;
          cancel_cnt: number | null;
          waste: number | null;
        }>(sk, startMs, endMs);

      sessions.push({
        sessionKey: sk,
        workspaceKey: meta?.workspace_key ?? u?.ws ?? t?.ws ?? "unknown",
        parentAgentKey: meta?.parent_agent_key ?? null,
        agentRole: meta?.agent_role ?? "unknown",
        isBackground: Boolean(meta?.is_background),
        provider: meta?.provider ?? u?.prov_name ?? t?.prov_name ?? "unknown",
        model: meta?.model ?? u?.model_name ?? t?.model_name ?? "unknown",
        sourceKind: meta?.source_kind ?? "paseo",
        turnCount: t?.cnt ?? 0,
        completedTurns: t?.ok_cnt ?? 0,
        failedTurns: t?.fail_cnt ?? 0,
        canceledTurns: t?.cancel_cnt ?? 0,
        inputTokens: u?.inp ?? null,
        cacheReadTokens: u?.cr ?? null,
        nonReadInputTokens: u?.nr ?? null,
        outputTokens: u?.outp ?? null,
        reportedCostUsd: u?.cost ?? null,
        wasteTokensEst: t?.waste ?? 0,
        coverage: meta?.coverage ?? ((u?.cnt ?? 0) > 0 ? "complete" : "partial"),
        provisional: Boolean(meta?.provisional || u?.prov),
        incompleteReason: meta?.incomplete_reason ?? null,
      });
    }

    // Groupings
    const groupBy = (
      keyFn: (s: WeeklySessionRow) => string,
      labelFn: (s: WeeklySessionRow) => string,
      roleFn?: (s: WeeklySessionRow) => AgentRole | undefined,
    ): WeeklyGroupRow[] => {
      const map = new Map<string, WeeklyGroupRow & { provSessions: number }>();
      const addNull = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));
      for (const s of sessions) {
        const key = keyFn(s);
        const existing = map.get(key);
        if (!existing) {
          map.set(key, {
            key,
            label: labelFn(s),
            provider: s.provider,
            model: s.model,
            role: roleFn ? roleFn(s) : undefined,
            sessionCount: 1,
            turnCount: s.turnCount,
            inputTokens: s.inputTokens,
            cacheReadTokens: s.cacheReadTokens,
            nonReadInputTokens: s.nonReadInputTokens,
            outputTokens: s.outputTokens,
            reportedCostUsd: s.reportedCostUsd,
            wasteTokensEst: s.wasteTokensEst,
            provisionalSharePct: s.provisional ? 100 : 0,
            provSessions: s.provisional ? 1 : 0,
          });
        } else {
          existing.sessionCount += 1;
          existing.turnCount += s.turnCount;
          existing.inputTokens = addNull(existing.inputTokens, s.inputTokens);
          existing.cacheReadTokens = addNull(existing.cacheReadTokens, s.cacheReadTokens);
          existing.nonReadInputTokens = addNull(existing.nonReadInputTokens, s.nonReadInputTokens);
          existing.outputTokens = addNull(existing.outputTokens, s.outputTokens);
          existing.reportedCostUsd = addNull(existing.reportedCostUsd, s.reportedCostUsd);
          existing.wasteTokensEst += s.wasteTokensEst;
          if (s.provisional) existing.provSessions += 1;
          existing.provisionalSharePct = (existing.provSessions / existing.sessionCount) * 100;
        }
      }
      return [...map.values()]
        .map(({ provSessions: _p, ...row }) => row)
        .sort((a, b) => (b.inputTokens ?? -1) - (a.inputTokens ?? -1) || a.label.localeCompare(b.label));
    };

    // Group byProviderModel directly from native usage_units and turns (never from sessions.model)
    // so multi-model sessions are split accurately and historical weeks stay immune to future switches.
    const pmMap = new Map<
      string,
      {
        provider: string;
        model: string;
        sessions: Set<string>;
        turnCount: number;
        inputTokens: number | null;
        cacheReadTokens: number | null;
        nonReadInputTokens: number | null;
        outputTokens: number | null;
        reportedCostUsd: number | null;
        wasteTokensEst: number;
        unitCount: number;
        provisionalUnits: number;
      }
    >();
    const ensurePm = (provider: string, model: string) => {
      const key = `${provider}/${model}`;
      let entry = pmMap.get(key);
      if (!entry) {
        entry = {
          provider,
          model,
          sessions: new Set<string>(),
          turnCount: 0,
          inputTokens: null,
          cacheReadTokens: null,
          nonReadInputTokens: null,
          outputTokens: null,
          reportedCostUsd: null,
          wasteTokensEst: 0,
          unitCount: 0,
          provisionalUnits: 0,
        };
        pmMap.set(key, entry);
      }
      return entry;
    };

    const pmUnitRows = conn
      .prepare(
        `SELECT provider, model,
                COUNT(*) AS unit_count,
                SUM(CASE WHEN provisional = 1 THEN 1 ELSE 0 END) AS prov_units,
                SUM(input_tokens) AS inp,
                SUM(cache_read_tokens) AS cr,
                SUM(non_read_input_tokens) AS nr,
                SUM(output_tokens) AS outp,
                SUM(reported_cost_usd) AS cost
         FROM usage_units
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND source != 'live_hook'
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         GROUP BY provider, model`,
      )
      .all<{
        provider: string;
        model: string;
        unit_count: number;
        prov_units: number | null;
        inp: number | null;
        cr: number | null;
        nr: number | null;
        outp: number | null;
        cost: number | null;
      }>(startMs, endMs);
    const addNullable = (a: number | null, b: number | null): number | null =>
      a === null && b === null ? null : (a ?? 0) + (b ?? 0);
    const canonicalPmModel = (provider: string, model: string): string =>
      canonicalizeModelForProvider(provider, model, { stripLegacyPrefixes: true });

    for (const r of pmUnitRows) {
      const e = ensurePm(r.provider, canonicalPmModel(r.provider, r.model));
      e.unitCount += r.unit_count;
      e.provisionalUnits += r.prov_units ?? 0;
      e.inputTokens = addNullable(e.inputTokens, r.inp ?? null);
      e.cacheReadTokens = addNullable(e.cacheReadTokens, r.cr ?? null);
      e.nonReadInputTokens = addNullable(e.nonReadInputTokens, r.nr ?? null);
      e.outputTokens = addNullable(e.outputTokens, r.outp ?? null);
      e.reportedCostUsd = addNullable(e.reportedCostUsd, r.cost ?? null);
    }

    const pmTurnRows = conn
      .prepare(
        `SELECT provider, model,
                COUNT(*) AS turn_count,
                SUM(waste_tokens_est) AS waste_sum
         FROM turns
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         GROUP BY provider, model`,
      )
      .all<{ provider: string; model: string; turn_count: number; waste_sum: number | null }>(startMs, endMs);
    for (const r of pmTurnRows) {
      const e = ensurePm(r.provider, canonicalPmModel(r.provider, r.model));
      e.turnCount += r.turn_count;
      e.wasteTokensEst += r.waste_sum ?? 0;
    }

    const pmSessionRows = conn
      .prepare(
        `SELECT DISTINCT provider, model, session_key FROM (
           SELECT provider, model, session_key FROM usage_units
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND source != 'live_hook'
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
           UNION
           SELECT provider, model, session_key FROM turns
           WHERE timestamp_ms >= ? AND timestamp_ms < ?
             AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         )`,
      )
      .all<{ provider: string; model: string; session_key: string }>(startMs, endMs, startMs, endMs);
    for (const r of pmSessionRows) {
      ensurePm(r.provider, canonicalPmModel(r.provider, r.model)).sessions.add(r.session_key);
    }

    const sessionProvisionalByKey = new Map(sessions.map((s) => [s.sessionKey, s.provisional]));
    const byProviderModel: WeeklyGroupRow[] = [...pmMap.entries()]
      .map(([key, e]) => {
        let provisionalSharePct = 0;
        if (e.unitCount > 0) {
          provisionalSharePct = (e.provisionalUnits / e.unitCount) * 100;
        } else if (e.sessions.size > 0) {
          let provSessions = 0;
          for (const sk of e.sessions) {
            if (sessionProvisionalByKey.get(sk)) provSessions += 1;
          }
          provisionalSharePct = (provSessions / e.sessions.size) * 100;
        }
        return {
          key,
          label: key,
          provider: e.provider,
          model: e.model,
          sessionCount: e.sessions.size,
          turnCount: e.turnCount,
          inputTokens: e.inputTokens,
          cacheReadTokens: e.cacheReadTokens,
          nonReadInputTokens: e.nonReadInputTokens,
          outputTokens: e.outputTokens,
          reportedCostUsd: e.reportedCostUsd,
          wasteTokensEst: e.wasteTokensEst,
          provisionalSharePct,
        };
      })
      .sort((a, b) => (b.inputTokens ?? -1) - (a.inputTokens ?? -1) || a.label.localeCompare(b.label));
    const byWorkspace = groupBy(
      (s) => s.workspaceKey,
      (s) => s.workspaceKey,
    );
    const byRole = groupBy(
      (s) => s.agentRole,
      (s) => s.agentRole,
      (s) => s.agentRole,
    );

    // Waste aggregates
    const wasteRows = conn
      .prepare(
        `SELECT rule_id, measured,
                COUNT(DISTINCT session_key) AS affected_sessions,
                COUNT(DISTINCT COALESCE(turn_key, waste_key)) AS affected_turns,
                SUM(matched_count) AS matched_sum,
                SUM(affected_tokens_est) AS tokens_sum
         FROM waste_records
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         GROUP BY rule_id, measured
         ORDER BY tokens_sum DESC, rule_id ASC`,
      )
      .all<{
        rule_id: string;
        measured: number;
        affected_sessions: number;
        affected_turns: number;
        matched_sum: number;
        tokens_sum: number;
      }>(startMs, endMs);

    const waste: WeeklyWasteAggregate[] = wasteRows.map((w) => ({
      ruleId: w.rule_id,
      measured: w.measured === 1,
      affectedSessions: w.affected_sessions,
      affectedTurns: w.affected_turns,
      matchedCount: w.matched_sum ?? 0,
      estimatedTokens: w.tokens_sum ?? 0,
    }));

    const wasteCatRows = conn
      .prepare(
        `SELECT rule_id,
                COALESCE(tool_category, 'unknown') AS tool_category,
                measured,
                COUNT(DISTINCT session_key) AS affected_sessions,
                COUNT(DISTINCT COALESCE(turn_key, waste_key)) AS affected_turns,
                SUM(matched_count) AS matched_sum,
                SUM(affected_tokens_est) AS tokens_sum
         FROM waste_records
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         GROUP BY rule_id, COALESCE(tool_category, 'unknown'), measured
         ORDER BY CASE WHEN measured = 1 THEN 0 ELSE 1 END ASC,
                  tokens_sum DESC,
                  matched_sum DESC,
                  rule_id ASC,
                  tool_category ASC`,
      )
      .all<{
        rule_id: string;
        tool_category: string;
        measured: number;
        affected_sessions: number;
        affected_turns: number;
        matched_sum: number;
        tokens_sum: number;
      }>(startMs, endMs);

    const wasteByToolCategory: WeeklyWasteToolCategoryAggregate[] = wasteCatRows.map((w) => ({
      ruleId: w.rule_id,
      toolCategory: normalizeWasteToolCategory(w.tool_category),
      measured: w.measured === 1,
      affectedSessions: w.affected_sessions,
      affectedTurns: w.affected_turns,
      matchedCount: w.matched_sum ?? 0,
      affectedTokensEst: w.measured === 1 ? (w.tokens_sum ?? 0) : null,
    }));

    // Traces for automation mining
    const traceRows = conn
      .prepare(
        `SELECT session_key, workspace_key, timestamp_ms, steps_json
         FROM trace_summaries
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         ORDER BY timestamp_ms ASC LIMIT 400`,
      )
      .all<{ session_key: string; workspace_key: string; timestamp_ms: number; steps_json: string }>(startMs, endMs);

    const traces: PersistedTraceSummary[] = [];
    for (const tr of traceRows) {
      try {
        const steps = JSON.parse(tr.steps_json) as Array<Omit<TraceStepSummary, "eventId">>;
        if (Array.isArray(steps) && steps.length > 0) {
          traces.push({
            workspaceKey: tr.workspace_key,
            sessionKey: tr.session_key,
            recordedAt: new Date(tr.timestamp_ms).toISOString(),
            steps,
          });
        }
      } catch {
        // Ignore malformed trace row.
      }
    }

    // Disabled intervals overlapping this week
    const disabledRows = conn
      .prepare("SELECT start_ms, end_ms FROM disabled_intervals WHERE start_ms < ? AND (end_ms IS NULL OR end_ms > ?)")
      .all<{ start_ms: number; end_ms: number | null }>(endMs, startMs);
    let disabledMs = 0;
    for (const d of disabledRows) {
      const s = Math.max(d.start_ms, startMs);
      const e = Math.min(d.end_ms ?? now(), endMs);
      if (e > s) disabledMs += e - s;
    }

    const excludedWsCount = excludedWorkspacesInWeek(conn, startMs, endMs);

    const gapRows = conn
      .prepare("SELECT kind, SUM(count) AS total FROM coverage_gaps WHERE timestamp_ms >= ? AND timestamp_ms < ? GROUP BY kind")
      .all<{ kind: string; total: number }>(startMs, endMs);
    let queueOverflowCount = 0;
    let unmappedSkippedCount = 0;
    let oversizeFilesCount = 0;
    let nativeUsageGapCount = 0;
    for (const g of gapRows) {
      if (g.kind === "queue_overflow") queueOverflowCount += g.total;
      else if (g.kind === "unmapped_exclusion_skip") unmappedSkippedCount += g.total;
      else if (g.kind === "oversize_native_file") oversizeFilesCount += g.total;
      else if (g.kind === "native_usage_gap") nativeUsageGapCount += g.total;
    }

    const ctrl = readControlRow(conn);
    const activatedMidWeek = Boolean(ctrl.consentGrantedAt && ctrl.consentGrantedAt > startMs && ctrl.consentGrantedAt < endMs);
    const cutoffNotes: string[] = [];
    if (activatedMidWeek && ctrl.consentGrantedAt) {
      cutoffNotes.push(`Recording activated mid-week at ${new Date(ctrl.consentGrantedAt).toISOString()}; pre-consent activity excluded.`);
    }
    if (excludedWsCount > 0) {
      cutoffNotes.push("Unmapped standalone CLI records fail closed during active/historical workspace exclusion intervals.");
    }
    if (unmappedSkippedCount > 0) {
      cutoffNotes.push(`${unmappedSkippedCount} unmapped standalone CLI record(s) skipped due to overlapping workspace exclusion interval(s).`);
    }
    if (queueOverflowCount > 0) {
      cutoffNotes.push(`${queueOverflowCount} live turn(s) dropped due to bounded background queue overflow (coverage partial).`);
    }
    if (oversizeFilesCount > 0) {
      cutoffNotes.push(`${oversizeFilesCount} oversized native log file(s) skipped to stay within bounded read cap (coverage partial).`);
    }
    if (nativeUsageGapCount > 0) {
      cutoffNotes.push(`${nativeUsageGapCount} native usage counter gap(s) observed (coverage partial).`);
    }

    // Per-turn aligned native usage map (only units with explicit non-null turn_key)
    const alignedByTurn = new Map<string, { inp: number | null; nr: number | null; outp: number | null }>();
    const alignedRows = conn
      .prepare(
        `SELECT turn_key, SUM(input_tokens) AS inp, SUM(non_read_input_tokens) AS nr, SUM(output_tokens) AS outp
         FROM usage_units
         WHERE turn_key IS NOT NULL AND source != 'live_hook' AND timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)
         GROUP BY turn_key`,
      )
      .all<{ turn_key: string; inp: number | null; nr: number | null; outp: number | null }>(startMs, endMs);
    for (const r of alignedRows) {
      alignedByTurn.set(r.turn_key, { inp: r.inp, nr: r.nr, outp: r.outp });
    }

    const turnRows = conn
      .prepare(
        `SELECT turn_key, agent_key, parent_agent_key, latency_ms, compaction_count,
                tool_errors_count, duplicate_read_count, retry_count,
                skill_bucket, skill_load_tokens_est,
                dispatch_create_agent_count, dispatch_send_prompt_count,
                dispatch_list_profiles_count, workflow_steps_json,
                ctx_user_tokens_est, ctx_assistant_tokens_est, ctx_reasoning_tokens_est,
                ctx_tools_tokens_est, ctx_tools_arg_tokens_est, ctx_tools_result_tokens_est,
                ctx_mcp_tokens_est, ctx_mcp_arg_tokens_est, ctx_mcp_result_tokens_est,
                ctx_tasks_other_tokens_est, ctx_visible_total_tokens_est
         FROM turns
         WHERE timestamp_ms >= ? AND timestamp_ms < ?
           AND workspace_key NOT IN (SELECT workspace_key FROM excluded_workspaces WHERE reincluded_at IS NULL)`,
      )
      .all<{
        turn_key: string;
        agent_key: string | null;
        parent_agent_key: string | null;
        latency_ms: number | null;
        compaction_count: number;
        tool_errors_count: number;
        duplicate_read_count: number;
        retry_count: number;
        skill_bucket: TurnSkillBucket;
        skill_load_tokens_est: number;
        dispatch_create_agent_count: number;
        dispatch_send_prompt_count: number;
        dispatch_list_profiles_count: number;
        workflow_steps_json: string;
        ctx_user_tokens_est: number | null;
        ctx_assistant_tokens_est: number | null;
        ctx_reasoning_tokens_est: number | null;
        ctx_tools_tokens_est: number | null;
        ctx_tools_arg_tokens_est: number | null;
        ctx_tools_result_tokens_est: number | null;
        ctx_mcp_tokens_est: number | null;
        ctx_mcp_arg_tokens_est: number | null;
        ctx_mcp_result_tokens_est: number | null;
        ctx_tasks_other_tokens_est: number | null;
        ctx_visible_total_tokens_est: number | null;
      }>(startMs, endMs);

    const turnByKey = new Map(turnRows.map((t) => [t.turn_key, t]));

    const skillBuckets: WeeklySkillBucketSummary = {
      singleSkillTurns: 0,
      sharedTurns: 0,
      unassignedTurns: 0,
      sharedAlignedInputTokens: null,
      sharedAlignedNonReadTokens: null,
      sharedAlignedOutputTokens: null,
      unassignedAlignedInputTokens: null,
      unassignedAlignedNonReadTokens: null,
      unassignedAlignedOutputTokens: null,
    };

    const workflowMap = new Map<string, { turns: number; latencies: number[] }>();
    let createAgentCalls = 0;
    let sendPromptCalls = 0;
    let listProfilesCalls = 0;
    let compactionsCount = 0;
    const childTurnCounts = new Map<string, number>();

    let observedCtxTurns = 0;
    let missingCtxTurns = 0;
    let ctxTotalSum = 0;
    let ctxUserSum = 0;
    let ctxAssistantSum = 0;
    let ctxReasoningSum = 0;
    let ctxToolsSum = 0;
    let ctxToolsArgSum = 0;
    let ctxToolsResultSum = 0;
    let ctxMcpSum = 0;
    let ctxMcpArgSum = 0;
    let ctxMcpResultSum = 0;
    let ctxTasksOtherSum = 0;
    let skillLoadSeparateSum = 0;

    for (const tr of turnRows) {
      skillLoadSeparateSum += tr.skill_load_tokens_est;
      if (tr.ctx_visible_total_tokens_est !== null) {
        observedCtxTurns += 1;
        ctxTotalSum += tr.ctx_visible_total_tokens_est;
        ctxUserSum += tr.ctx_user_tokens_est ?? 0;
        ctxAssistantSum += tr.ctx_assistant_tokens_est ?? 0;
        ctxReasoningSum += tr.ctx_reasoning_tokens_est ?? 0;
        ctxToolsSum += tr.ctx_tools_tokens_est ?? 0;
        ctxToolsArgSum += tr.ctx_tools_arg_tokens_est ?? 0;
        ctxToolsResultSum += tr.ctx_tools_result_tokens_est ?? 0;
        ctxMcpSum += tr.ctx_mcp_tokens_est ?? 0;
        ctxMcpArgSum += tr.ctx_mcp_arg_tokens_est ?? 0;
        ctxMcpResultSum += tr.ctx_mcp_result_tokens_est ?? 0;
        ctxTasksOtherSum += tr.ctx_tasks_other_tokens_est ?? 0;
      } else {
        missingCtxTurns += 1;
      }
      createAgentCalls += tr.dispatch_create_agent_count;
      sendPromptCalls += tr.dispatch_send_prompt_count;
      listProfilesCalls += tr.dispatch_list_profiles_count;
      compactionsCount += tr.compaction_count;
      if (tr.parent_agent_key && tr.agent_key) {
        childTurnCounts.set(tr.agent_key, (childTurnCounts.get(tr.agent_key) ?? 0) + 1);
      }

      const aligned = alignedByTurn.get(tr.turn_key);
      if (tr.skill_bucket === "single_skill") {
        skillBuckets.singleSkillTurns += 1;
      } else if (tr.skill_bucket === "shared") {
        skillBuckets.sharedTurns += 1;
        if (aligned) {
          skillBuckets.sharedAlignedInputTokens = addNullable(skillBuckets.sharedAlignedInputTokens, aligned.inp);
          skillBuckets.sharedAlignedNonReadTokens = addNullable(skillBuckets.sharedAlignedNonReadTokens, aligned.nr);
          skillBuckets.sharedAlignedOutputTokens = addNullable(skillBuckets.sharedAlignedOutputTokens, aligned.outp);
        }
      } else {
        skillBuckets.unassignedTurns += 1;
        if (aligned) {
          skillBuckets.unassignedAlignedInputTokens = addNullable(skillBuckets.unassignedAlignedInputTokens, aligned.inp);
          skillBuckets.unassignedAlignedNonReadTokens = addNullable(skillBuckets.unassignedAlignedNonReadTokens, aligned.nr);
          skillBuckets.unassignedAlignedOutputTokens = addNullable(skillBuckets.unassignedAlignedOutputTokens, aligned.outp);
        }
      }

      try {
        const steps = JSON.parse(tr.workflow_steps_json) as string[];
        if (Array.isArray(steps) && steps.length >= 2) {
          const seq = steps.join(" -> ");
          const existing = workflowMap.get(seq) ?? { turns: 0, latencies: [] };
          existing.turns += 1;
          if (typeof tr.latency_ms === "number") existing.latencies.push(tr.latency_ms);
          workflowMap.set(seq, existing);
        }
      } catch {
        // Ignore malformed steps JSON.
      }
    }

    // Include unmapped/orphan/no-turn native units (turn_key IS NULL or turn_key absent from turns) in unassigned totals!
    const unmappedNative = conn
      .prepare(
        `SELECT SUM(input_tokens) AS inp, SUM(non_read_input_tokens) AS nr, SUM(output_tokens) AS outp
         FROM usage_units
         WHERE source != 'live_hook' AND timestamp_ms >= ? AND timestamp_ms < ?
           AND (turn_key IS NULL OR turn_key NOT IN (SELECT turn_key FROM turns WHERE timestamp_ms >= ? AND timestamp_ms < ?))`,
      )
      .get<{ inp: number | null; nr: number | null; outp: number | null }>(startMs, endMs, startMs, endMs);
    if (unmappedNative) {
      skillBuckets.unassignedAlignedInputTokens = addNullable(skillBuckets.unassignedAlignedInputTokens, unmappedNative.inp);
      skillBuckets.unassignedAlignedNonReadTokens = addNullable(skillBuckets.unassignedAlignedNonReadTokens, unmappedNative.nr);
      skillBuckets.unassignedAlignedOutputTokens = addNullable(skillBuckets.unassignedAlignedOutputTokens, unmappedNative.outp);
    }

    const workflowSequences: WeeklyWorkflowSequence[] = [...workflowMap.entries()]
      .map(([sequence, data]) => ({
        sequence,
        turns: data.turns,
        medianLatencyMs: medianOf(data.latencies),
      }))
      .sort((a, b) => b.turns - a.turns || a.sequence.localeCompare(b.sequence))
      .slice(0, 8);

    // Per-skill observations aggregation
    const skillObsRows = conn
      .prepare(
        `SELECT turn_key, skill_slug, evidence_kind, version_fingerprint, load_tokens_est, read_count, turn_bucket
         FROM turn_skill_observations
         WHERE timestamp_ms >= ? AND timestamp_ms < ?`,
      )
      .all<{
        turn_key: string;
        skill_slug: string;
        evidence_kind: SkillEvidenceKind;
        version_fingerprint: string | null;
        load_tokens_est: number | null;
        read_count: number;
        turn_bucket: TurnSkillBucket;
      }>(startMs, endMs);

    const skillAcc = new Map<
      string,
      {
        explicit: number;
        read: number;
        listed: number;
        singleTurns: number;
        sharedTurns: number;
        fps: Set<string>;
        loadTokens: number | null;
        alignedInputs: number[];
        alignedNonReads: number[];
        alignedOutputs: number[];
        latencies: number[];
        toolErrors: number;
        dupReads: number;
        retryLoops: number;
      }
    >();
    const sharedSkillsByTurn = new Map<string, Set<string>>();

    for (const obs of skillObsRows) {
      let acc = skillAcc.get(obs.skill_slug);
      if (!acc) {
        acc = {
          explicit: 0,
          read: 0,
          listed: 0,
          singleTurns: 0,
          sharedTurns: 0,
          fps: new Set<string>(),
          loadTokens: 0,
          alignedInputs: [],
          alignedNonReads: [],
          alignedOutputs: [],
          latencies: [],
          toolErrors: 0,
          dupReads: 0,
          retryLoops: 0,
        };
        skillAcc.set(obs.skill_slug, acc);
      }
      // Activation + read on the same turn counts BOTH explicitActivationTurns and skillMdReadTurns (no overlap in single/shared turn counts).
      if (obs.evidence_kind === "explicit_activation") {
        acc.explicit += 1;
        if (obs.read_count > 0) acc.read += 1;
      } else if (obs.evidence_kind === "skill_md_read") {
        acc.read += 1;
      } else {
        acc.listed += 1;
      }

      if (obs.version_fingerprint) acc.fps.add(obs.version_fingerprint);
      if (obs.load_tokens_est === null && (obs.read_count > 0 || obs.evidence_kind === "skill_md_read")) {
        acc.loadTokens = null;
      } else if (acc.loadTokens !== null && obs.load_tokens_est !== null) {
        acc.loadTokens += obs.load_tokens_est;
      }

      if (obs.evidence_kind !== "listed_or_mentioned") {
        const turn = turnByKey.get(obs.turn_key);
        if (obs.turn_bucket === "single_skill") {
          acc.singleTurns += 1;
          const aligned = alignedByTurn.get(obs.turn_key);
          if (aligned) {
            if (aligned.inp !== null) acc.alignedInputs.push(aligned.inp);
            if (aligned.nr !== null) acc.alignedNonReads.push(aligned.nr);
            if (aligned.outp !== null) acc.alignedOutputs.push(aligned.outp);
          }
          if (turn) {
            if (typeof turn.latency_ms === "number") acc.latencies.push(turn.latency_ms);
            acc.toolErrors += turn.tool_errors_count;
            acc.dupReads += turn.duplicate_read_count;
            acc.retryLoops += turn.retry_count;
          }
        } else if (obs.turn_bucket === "shared") {
          acc.sharedTurns += 1;
          let set = sharedSkillsByTurn.get(obs.turn_key);
          if (!set) {
            set = new Set<string>();
            sharedSkillsByTurn.set(obs.turn_key, set);
          }
          set.add(obs.skill_slug);
        }
      }
    }

    const skills: WeeklySkillRow[] = [...skillAcc.entries()]
      .map(([skillSlug, acc]) => ({
        skillSlug,
        explicitActivationTurns: acc.explicit,
        skillMdReadTurns: acc.read,
        listedOrMentionedTurns: acc.listed,
        singleSkillTurns: acc.singleTurns,
        sharedTurns: acc.sharedTurns,
        versionFingerprints: [...acc.fps].sort(),
        estimatedLoadTokens: acc.loadTokens,
        alignedSingleSkillTurns: acc.alignedInputs.length,
        medianAlignedInputTokens: medianOf(acc.alignedInputs),
        medianAlignedNonReadTokens: medianOf(acc.alignedNonReads),
        medianAlignedOutputTokens: medianOf(acc.alignedOutputs),
        medianLatencyMs: medianOf(acc.latencies),
        toolErrorsCount: acc.toolErrors,
        duplicateReadCount: acc.dupReads,
        retryLoopCount: acc.retryLoops,
      }))
      .sort(
        (a, b) =>
          b.explicitActivationTurns + b.skillMdReadTurns - (a.explicitActivationTurns + a.skillMdReadTurns) ||
          a.skillSlug.localeCompare(b.skillSlug),
      );

    const coUseCounts = new Map<string, number>();
    for (const set of sharedSkillsByTurn.values()) {
      const sorted = [...set].sort();
      for (let i = 0; i < sorted.length; i += 1) {
        for (let j = i + 1; j < sorted.length; j += 1) {
          const pair = `${sorted[i]} + ${sorted[j]}`;
          coUseCounts.set(pair, (coUseCounts.get(pair) ?? 0) + 1);
        }
      }
    }
    const skillCoUse: WeeklySkillCoUse[] = [...coUseCounts.entries()]
      .map(([pair, turns]) => ({ pair, turns }))
      .sort((a, b) => b.turns - a.turns || a.pair.localeCompare(b.pair));

    const totalDispatch = createAgentCalls + sendPromptCalls;
    const activeChildAgentsCount = childTurnCounts.size;
    let singleTurnChildAgentsCount = 0;
    for (const cnt of childTurnCounts.values()) {
      if (cnt === 1) singleTurnChildAgentsCount += 1;
    }
    const dispatch: WeeklyDispatchSummary = {
      createAgentCalls,
      sendPromptCalls,
      followUpSharePct: totalDispatch > 0 ? (sendPromptCalls / totalDispatch) * 100 : null,
      listProfilesCalls,
      compactionsCount,
      activeChildAgentsCount,
      singleTurnChildAgentsCount,
      coverageNote:
        turnRows.length === 0
          ? "No live turn observations recorded in this week."
          : `Observed across ${turnRows.length} recorded turn(s); standalone CLI turns without Paseo timeline do not emit Paseo dispatch calls.`,
    };

    const nullCounterRow = conn
      .prepare(
        `SELECT
           SUM(CASE WHEN input_tokens IS NULL THEN 1 ELSE 0 END) AS missing_in,
           SUM(CASE WHEN cache_read_tokens IS NULL THEN 1 ELSE 0 END) AS missing_cr,
           SUM(CASE WHEN output_tokens IS NULL THEN 1 ELSE 0 END) AS missing_out,
           SUM(CASE WHEN reported_cost_usd IS NULL THEN 1 ELSE 0 END) AS missing_cost
         FROM usage_units
         WHERE source != 'live_hook' AND timestamp_ms >= ? AND timestamp_ms < ?`,
      )
      .get<{ missing_in: number | null; missing_cr: number | null; missing_out: number | null; missing_cost: number | null }>(startMs, endMs);

    const incompleteSessionCount = sessions.filter((s) => s.coverage !== "complete" || s.incompleteReason !== null).length;
    const covFor = (val: number | null, missingCount: number): AnalyticsCoverage =>
      val === null
        ? "unavailable"
        : missingCount > 0 || incompleteSessionCount > 0 || totals.provisionalUnitCount > 0
          ? "partial"
          : "complete";

    const coverage: WeeklyCoverageSummary = {
      inputCoverage: covFor(totals.inputTokens, nullCounterRow?.missing_in ?? 0),
      cacheCoverage: covFor(totals.cacheReadTokens, nullCounterRow?.missing_cr ?? 0),
      outputCoverage: covFor(totals.outputTokens, nullCounterRow?.missing_out ?? 0),
      costCoverage: totals.reportedCostUsd === null ? "unavailable" : covFor(totals.reportedCostUsd, nullCounterRow?.missing_cost ?? 0),
      turnCoverage: totals.turnCount === 0 ? "unavailable" : incompleteSessionCount > 0 || queueOverflowCount > 0 ? "partial" : "complete",
      disabledIntervalCount: disabledRows.length,
      disabledMinutesInWeek: Math.round(disabledMs / 60_000),
      excludedWorkspaceCount: excludedWsCount,
      incompleteSessionCount,
      hasCoverageGaps:
        excludedWsCount > 0 ||
        queueOverflowCount > 0 ||
        unmappedSkippedCount > 0 ||
        oversizeFilesCount > 0 ||
        nativeUsageGapCount > 0 ||
        activatedMidWeek,
      unsupportedProviders: [],
      cutoffNotes,
    };

    const shareOf = (v: number) => (ctxTotalSum > 0 ? (v / ctxTotalSum) * 100 : null);
    const contextCategories: WeeklyContextCategoryRow[] = observedCtxTurns === 0
      ? []
      : ([
          { category: "user" as const, label: "User messages", estimatedTokens: ctxUserSum, sharePct: shareOf(ctxUserSum), argTokensEst: null, resultTokensEst: null },
          { category: "assistant" as const, label: "Assistant replies", estimatedTokens: ctxAssistantSum, sharePct: shareOf(ctxAssistantSum), argTokensEst: null, resultTokensEst: null },
          { category: "reasoning" as const, label: "Visible reasoning", estimatedTokens: ctxReasoningSum, sharePct: shareOf(ctxReasoningSum), argTokensEst: null, resultTokensEst: null },
          { category: "tools" as const, label: "Tool calls", estimatedTokens: ctxToolsSum, sharePct: shareOf(ctxToolsSum), argTokensEst: ctxToolsArgSum, resultTokensEst: ctxToolsResultSum },
          { category: "mcp" as const, label: "MCP tools", estimatedTokens: ctxMcpSum, sharePct: shareOf(ctxMcpSum), argTokensEst: ctxMcpArgSum, resultTokensEst: ctxMcpResultSum },
          { category: "tasks_other" as const, label: "Tasks & other", estimatedTokens: ctxTasksOtherSum, sharePct: shareOf(ctxTasksOtherSum), argTokensEst: null, resultTokensEst: null },
        ])
          .filter((c) => c.estimatedTokens > 0)
          .sort((a, b) => b.estimatedTokens - a.estimatedTokens || a.label.localeCompare(b.label));

    const contextComposition: WeeklyContextCompositionSummary = {
      observedTurnsCount: observedCtxTurns,
      missingTimelineTurnsCount: missingCtxTurns,
      totalVisibleTokensEst: observedCtxTurns > 0 ? ctxTotalSum : null,
      // Older stores require an integer on turns. The nullable observations preserve missing reads.
      skillLoadTokensEstSeparate: skills.some(s => s.estimatedLoadTokens === null) ? null : skillLoadSeparateSum,
      categories: contextCategories,
    };

    const { summary: skillCosts, trends: skillTrends } = querySkillPerformanceSync(conn, weekId, now());

    return {
      weekId,
      generatedAtMs: now(),
      totals,
      previousWeekId: prevWeekId,
      previousTotals,
      coverage,
      byProviderModel,
      byWorkspace,
      byRole,
      waste,
      wasteByToolCategory,
      traces,
      sessions,
      skills,
      skillBuckets,
      skillCoUse,
      workflowSequences,
      dispatch,
      contextComposition,
      skillCosts,
      skillTrends,
    };
  };

  const publishWeeklyReport = async (
    weekId: string,
    markdown: string,
    meta: { sessionCount: number; turnCount: number; status: "ready" | "partial" | "empty" },
    expectedRevision?: string,
  ): Promise<WeeklyReportMeta> => {
    if (!isValidWeekId(weekId)) throw new Error(`Invalid weekId: ${weekId}`);
    const conn = await ensureOpen(true);
    if (!conn) throw new Error(initError ?? "Analytics storage unavailable.");
    if (!readControlRow(conn).consentGrantedAt) throw new Error("Recording consent is required to save a report.");

    const { startMs, endMs } = hktWeekBounds(weekId);
    const currentNow = now();
    const detailRetentionCutoff = currentNow - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;
    // Write-boundary guard: never overwrite an already-retained report whose week START is before the 90d retention cutoff.
    const existingReport = conn
      .prepare("SELECT week_id FROM weekly_reports WHERE week_id = ?")
      .get<{ week_id: string }>(weekId);
    if (existingReport && startMs < detailRetentionCutoff) {
      throw new Error("Cannot overwrite retained report whose week start precedes 90-day detail retention.");
    }

    // Capture revision BEFORE async file write if caller did not pass an explicit pre-read revision.
    const revToStamp = expectedRevision ?? getWeekRevisionSync(conn, weekId);

    const fileName = `${weekId}.md`;
    const filePath = join(reportsDir, fileName);
    if (dirname(resolve(filePath)) !== resolve(reportsDir)) {
      throw new Error("Invalid report path.");
    }

    await assertNotSymlink(baseDir);
    await assertNotSymlink(reportsDir);
    await mkdir(reportsDir, { recursive: true, mode: 0o700 });
    await safeChmod(reportsDir, 0o700);
    // Clear even an identical revision before touching Markdown. If either file
    // fails to publish, catch-up must retry without waiting for unrelated usage.
    const revisionKey = `week_saved_rev:${weekId}`;
    conn.prepare("DELETE FROM schema_meta WHERE key = ?").run(revisionKey);
    await atomicWritePrivate(filePath, markdown);

    const sha256 = createHash("sha256").update(markdown).digest("hex");
    const generatedAt = currentNow;
    conn
      .prepare(
        `INSERT OR REPLACE INTO weekly_reports(
          week_id, start_ms, end_ms, generated_at, file_name, content_sha256, session_count, turn_count, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(weekId, startMs, endMs, generatedAt, fileName, sha256, meta.sessionCount, meta.turnCount, meta.status);

    await publishReadinessIndex(conn);
    conn.prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)").run(revisionKey, revToStamp);
    return {
      weekId,
      startMs,
      endMs,
      generatedAt: new Date(generatedAt).toISOString(),
      fileName,
      filePath,
      contentSha256: sha256,
      sessionCount: meta.sessionCount,
      turnCount: meta.turnCount,
      status: meta.status,
    };
  };

  const saveWeeklyReport = (
    weekId: string,
    markdown: string,
    meta: Parameters<typeof publishWeeklyReport>[2],
    expectedRevision?: string,
    expectedPeriod = consentPeriod,
  ) => serializePublication(() => {
    if (expectedPeriod !== consentPeriod) throw new Error("Recording consent changed during report generation.");
    return publishWeeklyReport(weekId, markdown, meta, expectedRevision);
  });

  const hasWeeklyReport = async (weekId: string): Promise<boolean> => {
    const conn = await ensureOpen(false);
    if (!conn) return false;
    const row = conn.prepare("SELECT 1 AS ok FROM weekly_reports WHERE week_id = ?").get<{ ok: number }>(weekId);
    return Boolean(row);
  };

  const getWeeklyReportRow = async (
    weekId: string,
  ): Promise<{ weekId: string; generatedAtMs: number; status: "ready" | "partial" | "empty"; contentSha256: string } | null> => {
    const conn = await ensureOpen(false);
    if (!conn) return null;
    const row = conn
      .prepare("SELECT week_id, generated_at, status, content_sha256 FROM weekly_reports WHERE week_id = ?")
      .get<{ week_id: string; generated_at: number; status: "ready" | "partial" | "empty"; content_sha256: string }>(weekId);
    if (!row) return null;
    return { weekId: row.week_id, generatedAtMs: row.generated_at, status: row.status, contentSha256: row.content_sha256 };
  };

  const getWeekDataWatermark = async (
    weekId: string,
  ): Promise<{ fingerprint: string; savedFingerprint: string | null; consentPeriod: number }> => {
    const conn = await ensureOpen(false);
    if (!conn) return { fingerprint: "0:0", savedFingerprint: null, consentPeriod };
    const fingerprint = getWeekRevisionSync(conn, weekId);
    const saved = conn
      .prepare("SELECT value FROM schema_meta WHERE key = ?")
      .get<{ value: string }>(`week_saved_rev:${weekId}`)?.value ?? null;
    return { fingerprint, savedFingerprint: saved, consentPeriod };
  };

  const readWeeklyReport = async (weekId?: string): Promise<{ found: boolean; meta: WeeklyReportMeta | null; markdown: string | null }> => {
    const conn = await ensureOpen(false);
    if (!conn) return { found: false, meta: null, markdown: null };
    const reports = listWeeklyReportsSync(conn);
    const target = weekId ? reports.find((r) => r.weekId === weekId) ?? null : reports[0] ?? null;
    if (!target) return { found: false, meta: null, markdown: null };
    try {
      await assertNotSymlink(target.filePath);
      const markdown = await readFile(target.filePath, "utf8");
      return { found: true, meta: target, markdown };
    } catch {
      return { found: false, meta: target, markdown: null };
    }
  };

  const pruneRetention = async (nowMs = now()): Promise<{ prunedDetailRows: number; prunedReports: number }> => {
    const conn = await ensureOpen(false);
    if (!conn) return { prunedDetailRows: 0, prunedReports: 0 };
    const detailCutoff = nowMs - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;
    const reportCutoff = nowMs - ANALYTICS_REPORT_RETENTION_DAYS * DAY_MS;

    let prunedDetailRows = 0;
    conn.exec("BEGIN");
    try {
      prunedDetailRows += conn.prepare("DELETE FROM usage_units WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM turns WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM turn_skill_observations WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM waste_records WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM trace_summaries WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM coverage_gaps WHERE timestamp_ms < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM reconcile_checkpoints WHERE last_reconciled_at < ?").run(detailCutoff).changes;
      prunedDetailRows += conn.prepare("DELETE FROM sessions WHERE last_activity_ms < ?").run(detailCutoff).changes;
      conn.exec("COMMIT");
    } catch (error) {
      conn.exec("ROLLBACK");
      throw error;
    }

    const expiredReports = conn
      .prepare("SELECT week_id, file_name FROM weekly_reports WHERE end_ms < ?")
      .all<{ week_id: string; file_name: string }>(reportCutoff);
    let prunedReports = 0;
    for (const r of expiredReports) {
      if (!isOwnedWeeklyReportFileName(r.file_name)) continue;
      const target = join(reportsDir, r.file_name);
      if (dirname(resolve(target)) !== resolve(reportsDir)) continue;
      try {
        await assertNotSymlink(reportsDir);
        await rm(target, { force: true });
      } catch (error) {
        // Keep the row so the next retention pass can retry the file.
        await recordError(error);
        continue;
      }
      prunedReports += conn.prepare("DELETE FROM weekly_reports WHERE week_id = ?").run(r.week_id).changes;
    }
    if (prunedReports > 0) {
      await writeReadinessIndex(conn).catch(() => {});
    }
    return { prunedDetailRows, prunedReports };
  };

  const deleteAllData = async (): Promise<{
    ok: boolean;
    deletedRows: number;
    deletedReports: number;
    rotatedKey: boolean;
    error: string | null;
  }> => {
    let deletedRows = 0;
    let deletedReports = 0;
    const errors: string[] = [];
    const conn = await ensureOpen(false);
    // A failed open is different from a fresh install. Keep the key and reports
    // intact until we can actually remove the existing database rows.
    if (!conn && (closed || !storageAvailable)) {
      return {
        ok: false, deletedRows, deletedReports, rotatedKey: false,
        error: "Cannot open the analytics database. Check local storage and reload before retrying.",
      };
    }
    if (conn) {
      const deleteTs = now();
      conn.exec("BEGIN");
      try {
        // Preserve excluded_workspace_intervals (and exclusion-hmac.key) across data deletion!
        for (const table of [
          "usage_units",
          "turns",
          "turn_skill_observations",
          "waste_records",
          "trace_summaries",
          "sessions",
          "reconcile_checkpoints",
          "disabled_intervals",
          "coverage_gaps",
          "weekly_reports",
        ]) {
          deletedRows += conn.prepare(`DELETE FROM ${table}`).run().changes;
        }
        conn.prepare("DELETE FROM schema_meta WHERE key LIKE 'week_rev:%' OR key LIKE 'week_saved_rev:%'").run();
        // Require fresh explicit consent after data deletion & key rotation, and advance cutoff_at
        // so previously active log files can never replay historical pre-delete activity.
        conn
          .prepare(
            `UPDATE control_state
             SET consent_granted_at = NULL, recording_enabled = 0, weekly_enabled = 0,
                 paused_at = NULL, resumed_at = NULL, cutoff_at = MAX(COALESCE(cutoff_at, 0), ?),
                 last_activity_ms = NULL, last_reconcile_ms = NULL, last_error = NULL
             WHERE id = 1`,
          )
          .run(deleteTs);
        conn.exec("COMMIT");
      } catch (error) {
        conn.exec("ROLLBACK");
        throw error;
      }
    }

    consentPeriod++;
    // Delete ONLY owned YYYY-Www.md weekly reports and latest.json; never touch other .md files.
    let reportsReadable = true;
    try {
      await assertNotSymlink(reportsDir);
      const entries = await readdir(reportsDir);
      for (const entry of entries) {
        if (isOwnedWeeklyReportFileName(entry) || entry === "latest.json") {
          const full = join(reportsDir, entry);
          try {
            await rm(full, { force: true });
            if (isOwnedWeeklyReportFileName(entry)) deletedReports += 1;
          } catch (err) {
            errors.push(
              isOwnedWeeklyReportFileName(entry)
                ? `Failed to remove owned weekly report (${sanitizeErrorText(err)}).`
                : `Failed to remove weekly readiness index (${sanitizeErrorText(err)}).`,
            );
          }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        reportsReadable = false;
        errors.push(`Failed to scan weekly reports directory (${sanitizeErrorText(err)}).`);
      }
    }

    let rotatedKey = false;
    try {
      await ensureKey(true);
      rotatedKey = true;
    } catch (err) {
      rotatedKey = false;
      errors.push(`Failed to rotate analytics key (${sanitizeErrorText(err)}).`);
    }

    if (conn && reportsReadable) {
      try {
        await publishReadinessIndex(conn);
      } catch (err) {
        errors.push(`Failed to update weekly readiness index (${sanitizeErrorText(err)}).`);
      }
    }

    const error = errors.length > 0 ? errors.join(" ") : null;
    if (error) {
      await recordError(error);
    } else {
      initError = null;
    }
    return {
      ok: errors.length === 0 && rotatedKey,
      deletedRows,
      deletedReports,
      rotatedKey,
      error,
    };
  };

  const getStatus = async (rawWorkspaceId?: string | null): Promise<AnalyticsStatus> => {
    const conn = await ensureOpen(false);
    if (!conn) {
      return {
        schemaVersion: ANALYTICS_SCHEMA_VERSION,
        storageAvailable,
        storageRuntime,
        dbPath,
        reportsDir,
        readinessPath,
        consentGranted: false,
        consentGrantedAt: null,
        recordingState: storageAvailable ? "disabled" : "unavailable",
        recordingEnabled: false,
        weeklyEnabled: false,
        pausedAt: null,
        resumedAt: null,
        lastActivityAt: null,
        lastReconcileAt: null,
        lastError: initError,
        counts: {
          sessions: 0,
          turns: 0,
          usageUnits: 0,
          excludedWorkspaces: 0,
          reports: 0,
          dbBytes: null,
        },
        workspaceStatus: rawWorkspaceId ? { resolved: true, excluded: false, workspaceKey: null } : null,
        latestReport: null,
        recentReports: [],
      };
    }

    const ctrl = readControlRow(conn);
    const recordingState: RecordingState = !ctrl.consentGrantedAt
      ? "disabled"
      : ctrl.recordingEnabled
        ? "active"
        : "paused";

    const countTable = (sql: string) => conn.prepare(sql).get<{ cnt: number }>()?.cnt ?? 0;
    const recentReports = listWeeklyReportsSync(conn);
    let dbBytes: number | null = null;
    try {
      dbBytes = (await stat(dbPath)).size;
    } catch {
      dbBytes = null;
    }

    let workspaceStatus: AnalyticsStatus["workspaceStatus"] = null;
    if (rawWorkspaceId) {
      const ws = await isWorkspaceExcluded(rawWorkspaceId);
      workspaceStatus = { resolved: true, excluded: ws.excluded, workspaceKey: ws.workspaceKey };
    }

    return {
      schemaVersion: ANALYTICS_SCHEMA_VERSION,
      storageAvailable: true,
      storageRuntime,
      dbPath,
      reportsDir,
      readinessPath,
      consentGranted: ctrl.consentGrantedAt !== null,
      consentGrantedAt: ctrl.consentGrantedAt ? new Date(ctrl.consentGrantedAt).toISOString() : null,
      recordingState,
      recordingEnabled: ctrl.recordingEnabled,
      weeklyEnabled: ctrl.weeklyEnabled,
      pausedAt: ctrl.pausedAt ? new Date(ctrl.pausedAt).toISOString() : null,
      resumedAt: ctrl.resumedAt ? new Date(ctrl.resumedAt).toISOString() : null,
      lastActivityAt: ctrl.lastActivityMs ? new Date(ctrl.lastActivityMs).toISOString() : null,
      lastReconcileAt: ctrl.lastReconcileMs ? new Date(ctrl.lastReconcileMs).toISOString() : null,
      lastError: ctrl.lastError ?? initError,
      counts: {
        sessions: countTable("SELECT COUNT(*) AS cnt FROM sessions"),
        turns: countTable("SELECT COUNT(*) AS cnt FROM turns"),
        usageUnits: countTable("SELECT COUNT(*) AS cnt FROM usage_units"),
        excludedWorkspaces: countTable("SELECT COUNT(DISTINCT workspace_key) AS cnt FROM excluded_workspace_intervals WHERE reincluded_at IS NULL"),
        reports: recentReports.length,
        dbBytes,
      },
      workspaceStatus,
      latestReport: recentReports[0] ?? null,
      recentReports: recentReports.slice(0, 12),
    };
  };

  const close = () => {
    closed = true;
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors.
      }
      db = null;
    }
  };

  return {
    paths,
    initialize,
    grantConsent,
    pause,
    resume,
    setWeeklyEnabled,
    recordError,
    excludeWorkspace,
    includeWorkspace,
    isWorkspaceExcluded,
    hasAnyWorkspaceExclusions,
    isTurnIntervalEligible,
    recordCoverageGap,
    getControlState,
    upsertSession,
    upsertUsageUnits,
    upsertTurn,
    upsertTurnSkillObservations,
    upsertWasteRecords,
    upsertTraceSummary,
    getCheckpoint,
    saveCheckpoint,
    querySkillCosts,
    querySkillPerformance,
    querySkillTrends,
    queryWeekData,
    saveWeeklyReport,
    hasWeeklyReport,
    getWeeklyReportRow,
    getWeekDataWatermark,
    readWeeklyReport,
    pruneRetention,
    deleteAllData: () => serializePublication(deleteAllData),
    getStatus,
    close,
  };
}

export type AnalyticsStore = ReturnType<typeof createAnalyticsStore>;
