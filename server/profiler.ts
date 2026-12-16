import { randomUUID } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  accountingTotalsSchema,
  PROFILE_DEFAULT_PAGE_SIZE,
  PROFILE_DEFAULT_WINDOW_DAYS,
  PROFILE_MAX_PAGE_SIZE,
  PROFILE_MAX_TIMELINE_ITEMS,
  PROFILER_RULE_VERSION,
  PROFILER_SCHEMA_VERSION,
  formatHktTimestamp,
  makeMetric,
  profileConsentRpc,
  profileDeleteDataRpc,
  profileCancelRpc,
  profileRpc,
  profileTaskLabelRpc,
} from "../shared/profiler";
import type {
  AccountingTotals,
  AutomationSummary,
  CapabilityEntry,
  CapabilityMap,
  CapabilityStatus,
  ConsumptionSummary,
  MetricRecord,
  ModelConsumption,
  OverviewSummary,
  ProfileQueryInput,
  ProfileRow,
  ProfileScope,
  ProfileSnapshot,
  ProfileView,
  ProfileWarning,
  TurnConsumption,
} from "../shared/profiler";
import { attributeTimeline } from "../shared/profiler-attribution";
import type { CommandEntryInput, TimelineEntryInput } from "../shared/profiler-attribution";
import { detectWaste } from "../shared/profiler-waste";
import { extractAllowlistedTraces, mineAutomationPatterns } from "../shared/profiler-automation";
import { compareWorkflowCohorts } from "../shared/profiler-comparisons";
import { providerId } from "../shared/providers";
import type { SupportedProvider } from "../shared/providers";
import { unwrapSessionId } from "./speed";
import { createProfilerStore } from "./profiler-store";
import type { ProfilerStore } from "./profiler-store";
import { aggregateProfileUnits, readProfileUsage } from "./profile-usage";
import type { ProfileUsageOptions, ProfileUsageResumeState, ProfileUsageUnit } from "../shared/profile-usage";

const PAGE_LIMIT = 200;
const MAX_PAGES = 5;
const MAX_CACHED_SNAPSHOTS = 32;
const SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,200}$/;

/** Native usage reader signature (`server/profile-usage.ts`). */
export type ProfileUsageReader = (
  provider: SupportedProvider,
  sessionId: string,
  signal: AbortSignal,
  options?: ProfileUsageOptions,
) => Promise<unknown>;

export interface ProfilerOptions {
  readUsage?: ProfileUsageReader;
  store?: ProfilerStore;
  now?: () => number;
}

const safeNonNegInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

const safeNonNegFloat = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

function isValidId(value: string | null | undefined): value is string {
  return typeof value === "string" && SAFE_ID_RE.test(value);
}

function resolveSessionId(agent: PaseoAgent | null | undefined, provider: SupportedProvider | null): string | null {
  if (!agent) return null;
  const raw = agent.persistence?.sessionId ?? (agent as unknown as Record<string, unknown>).sessionId;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const trimmed = raw.trim();
  const unwrapped = provider === "devin" || provider === "antigravity" ? unwrapSessionId(trimmed) : trimmed;
  return isValidId(unwrapped) ? unwrapped : null;
}

function resolveWorkspaceId(agent: PaseoAgent | null | undefined, fallbackAgentId: string): string {
  const rec = (agent ?? {}) as unknown as Record<string, unknown>;
  return asString(rec.workspaceId) ?? asString(rec.cwd) ?? fallbackAgentId;
}

function resolveModelName(agent: PaseoAgent | null | undefined): string | null {
  if (!agent) return null;
  const rec = agent as unknown as Record<string, unknown>;
  if (asString(rec.model)) return asString(rec.model);
  if (typeof agent.provider === "string" && agent.provider.includes("/")) {
    return agent.provider.slice(agent.provider.indexOf("/") + 1) || null;
  }
  return null;
}

function emptyAccountingTotals(asOf: string | null, reason: string, provisional = false): AccountingTotals {
  const mk = (unit: "tokens" | "usd") =>
    makeMetric({
      value: null,
      unit,
      source: "native_log",
      scope: "session",
      asOf,
      quality: "unknown",
      coverage: "unavailable",
      reason,
      provisional,
    });
  return {
    input: mk("tokens"),
    cacheRead: mk("tokens"),
    nonReadInput: mk("tokens"),
    cacheWrite: mk("tokens"),
    output: mk("tokens"),
    reasoning: mk("tokens"),
    nonReasoningOutput: mk("tokens"),
    reasoningIncludedInOutput: null,
    totalCostUsd: mk("usd"),
    totalInputPlusOutput: mk("tokens"),
    isPartialSubtotal: false,
    coveredUnits: 0,
    observedUnits: 0,
    missingIntervals: 0,
  };
}

function readRawNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (val === undefined || val === null) continue;
    if (typeof val === "number") return val;
    if (isRecord(val) && typeof val.value === "number") return val.value;
  }
  return null;
}

/**
 * Normalize raw native usage totals into a Measurement-Contract-compliant AccountingTotals object.
 * Rejects negative, fractional, unsafe, or inconsistent values (e.g. cacheRead > input) without
 * losing independent valid fields like output (A05).
 */
export function normalizeAccountingTotals(
  raw: unknown,
  scope: "session" | "turn",
  asOf: string | null,
  provisional: boolean,
): AccountingTotals {
  const parsed = accountingTotalsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  if (!isRecord(raw)) {
    return emptyAccountingTotals(asOf, "Native accounting totals unavailable.", provisional);
  }

  const rawI = readRawNumber(raw, "input", "inputTokens", "I");
  const rawC = readRawNumber(raw, "cacheRead", "cachedInputTokens", "cacheReadTokens", "C");
  const rawN = readRawNumber(raw, "nonReadInput", "freshInput", "N");
  const rawW = readRawNumber(raw, "cacheWrite", "cacheWriteTokens", "W");
  const rawO = readRawNumber(raw, "output", "outputTokens", "O");
  const rawR = readRawNumber(raw, "reasoning", "reasoningTokens", "reasoningOutputTokens", "R");
  const rawCost = readRawNumber(raw, "totalCostUsd", "costUsd");

  const reasoningIncluded =
    typeof raw.reasoningIncludedInOutput === "boolean"
      ? raw.reasoningIncludedInOutput
      : typeof raw.reasoningIncluded === "boolean"
        ? raw.reasoningIncluded
        : null;

  const coveredUnits = safeNonNegInt(raw.coveredUnits) ?? safeNonNegInt(raw.unitCount) ?? 0;
  const observedUnits = safeNonNegInt(raw.observedUnits) ?? coveredUnits;
  const missingIntervals = safeNonNegInt(raw.missingIntervals) ?? Math.max(0, observedUnits - coveredUnits);
  const isPartialSubtotal = Boolean(raw.isPartialSubtotal) || missingIntervals > 0 || coveredUnits < observedUnits;
  const baseCoverage = isPartialSubtotal ? "partial" : "complete";

  const validI = safeNonNegInt(rawI);
  const validC = safeNonNegInt(rawC);
  const validW = safeNonNegInt(rawW);
  const validO = safeNonNegInt(rawO);
  const validR = safeNonNegInt(rawR);
  const validCost = safeNonNegFloat(rawCost);

  // Check consistency: cacheRead > input invalidates dependent nonReadInput split, never hides output (A05).
  const inconsistentCache = validI !== null && validC !== null && validC > validI;
  let validN = safeNonNegInt(rawN);
  if (inconsistentCache) {
    validN = null;
  } else if (validN === null && validI !== null && validC !== null) {
    validN = validI - validC;
  }

  const cacheFlags = inconsistentCache ? ["inconsistent_cache_exceeds_input"] : [];
  const totalIO = validI !== null && validO !== null && Number.isSafeInteger(validI + validO) ? validI + validO : null;

  // Non-reasoning output O - R only when inclusion is established AND R <= O.
  const canSplitReasoning = reasoningIncluded === true && validO !== null && validR !== null && validR <= validO;
  const nonReasoningVal = canSplitReasoning ? validO! - validR! : null;
  const reasoningFlags = validO !== null && validR !== null && reasoningIncluded === true && validR > validO
    ? ["inconsistent_reasoning_exceeds_output"]
    : [];

  const mkToken = (
    val: number | null,
    quality: "reported" | "derived" | "unknown",
    reason: string | null,
    flags: string[] = [],
  ): MetricRecord =>
    makeMetric({
      value: val,
      unit: "tokens",
      source: "native_log",
      scope,
      asOf,
      quality: val !== null ? quality : "unknown",
      coverage: val !== null ? baseCoverage : "unavailable",
      reason,
      provisional,
      diagnosticFlags: flags,
    });

  return {
    input: mkToken(validI, "reported", validI === null ? "Input tokens unavailable." : null, rawI !== null && validI === null ? ["invalid_input"] : []),
    cacheRead: mkToken(
      inconsistentCache ? null : validC,
      "reported",
      inconsistentCache ? "Cache read exceeds total input." : validC === null ? "Cache read tokens unavailable." : null,
      cacheFlags,
    ),
    nonReadInput: mkToken(
      validN,
      rawN !== null ? "reported" : "derived",
      inconsistentCache ? "Dependent non-read split unavailable because cache read > input." : validN === null ? "Non-read input unavailable." : null,
      cacheFlags,
    ),
    cacheWrite: mkToken(validW, "reported", validW === null ? "Cache write tokens unavailable." : null),
    output: mkToken(validO, "reported", validO === null ? "Output tokens unavailable." : null, rawO !== null && validO === null ? ["invalid_output"] : []),
    reasoning: mkToken(validR, "reported", validR === null ? "Reasoning tokens unavailable." : null, reasoningFlags),
    nonReasoningOutput: mkToken(
      nonReasoningVal,
      "derived",
      canSplitReasoning
        ? null
        : reasoningIncluded === false
          ? "Reasoning is not included in reported output."
          : "Reasoning inclusion in output is not established.",
      reasoningFlags,
    ),
    reasoningIncludedInOutput: reasoningIncluded,
    totalCostUsd: makeMetric({
      value: validCost,
      unit: "usd",
      source: "native_log",
      scope,
      asOf,
      quality: validCost !== null ? "reported" : "unknown",
      coverage: validCost !== null ? baseCoverage : "unavailable",
      reason: validCost === null ? "Reported cost unavailable." : null,
      provisional,
      allowFloat: true,
    }),
    totalInputPlusOutput: mkToken(
      totalIO,
      "derived",
      totalIO === null ? "I + O unavailable because input or output is missing." : null,
    ),
    isPartialSubtotal,
    coveredUnits,
    observedUnits,
    missingIntervals,
  };
}

function normalizeConsumption(
  rawUsage: unknown,
  provider: SupportedProvider | null,
  asOf: string,
  visibleOutputEstimate: ConsumptionSummary["visibleOutputEstimate"],
  initialWarnings: ProfileWarning[],
): { consumption: ConsumptionSummary; capability: CapabilityEntry } {
  const warnings = [...initialWarnings];

  if (!provider) {
    const empty = emptyAccountingTotals(asOf, "Provider is not supported for native usage profiling.");
    return {
      consumption: {
        sessionTotals: empty,
        unassignedSubtotal: null,
        byModel: [],
        byTurn: [],
        visibleOutputEstimate,
        sourceStatus: "unsupported",
        parserVersion: null,
        verified: false,
        provisional: false,
        unitCount: 0,
        warnings,
      },
      capability: {
        status: "unsupported",
        source: null,
        verified: false,
        provisional: false,
        reason: "Unsupported provider.",
      },
    };
  }

  if (!isRecord(rawUsage)) {
    const empty = emptyAccountingTotals(asOf, "Native usage adapter unavailable or returned no data.");
    return {
      consumption: {
        sessionTotals: empty,
        unassignedSubtotal: null,
        byModel: [],
        byTurn: [],
        visibleOutputEstimate,
        sourceStatus: "unavailable",
        parserVersion: null,
        verified: false,
        provisional: false,
        unitCount: 0,
        warnings,
      },
      capability: {
        status: "unavailable",
        source: `native:${provider}`,
        verified: false,
        provisional: false,
        reason: "Native usage data unavailable.",
      },
    };
  }

  const rawStatus = asString(rawUsage.status);
  const sourceStatus: CapabilityStatus =
    rawStatus === "available" ||
    rawStatus === "partial" ||
    rawStatus === "unavailable" ||
    rawStatus === "unsupported" ||
    rawStatus === "denied"
      ? rawStatus
      : "available";

  const verified = Boolean(rawUsage.verified);
  const provisional = Boolean(rawUsage.provisional);
  const parserVersion = asString(rawUsage.parserVersion);
  const unitCount = safeNonNegInt(rawUsage.unitCount) ?? (Array.isArray(rawUsage.units) ? rawUsage.units.length : 0);

  if (Array.isArray(rawUsage.warnings)) {
    for (const w of rawUsage.warnings) {
      if (typeof w === "string") {
        warnings.push({ code: "native_warning", severity: "warning", message: w, scope: "consumption" });
      } else if (isRecord(w) && typeof w.message === "string") {
        warnings.push({
          code: asString(w.code) ?? "native_warning",
          severity: w.severity === "error" || w.severity === "info" ? w.severity : "warning",
          message: w.message,
          scope: "consumption",
        });
      }
    }
  }

  const sessionTotals = normalizeAccountingTotals(
    rawUsage.sessionTotals ?? rawUsage.totals ?? rawUsage,
    "session",
    asOf,
    provisional,
  );

  const unassignedSubtotal = rawUsage.unassignedSubtotal ?? rawUsage.unassigned
    ? normalizeAccountingTotals(rawUsage.unassignedSubtotal ?? rawUsage.unassigned, "session", asOf, provisional)
    : null;

  const rawModels = Array.isArray(rawUsage.byModel)
    ? rawUsage.byModel
    : Array.isArray(rawUsage.models)
      ? rawUsage.models
      : [];
  const byModel: ModelConsumption[] = [];
  for (const entry of rawModels) {
    if (!isRecord(entry)) continue;
    const model = asString(entry.model) ?? "unknown";
    const modelProvisional = typeof entry.provisional === "boolean" ? entry.provisional : provisional;
    byModel.push({
      model,
      totals: normalizeAccountingTotals(entry.totals ?? entry, "session", asOf, modelProvisional),
      provisional: modelProvisional,
    });
  }

  const rawTurns = Array.isArray(rawUsage.byTurn)
    ? rawUsage.byTurn
    : Array.isArray(rawUsage.turns)
      ? rawUsage.turns
      : [];
  const byTurn: TurnConsumption[] = [];
  for (let i = 0; i < rawTurns.length; i++) {
    const entry = rawTurns[i];
    if (!isRecord(entry)) continue;
    const turnId = asString(entry.turnId);
    byTurn.push({
      turnId,
      label: asString(entry.label) ?? (turnId ? `Turn ${turnId}` : `Turn ${i + 1}`),
      inferred: Boolean(entry.inferred),
      startedAt: asString(entry.startedAt),
      endedAt: asString(entry.endedAt),
      totals: normalizeAccountingTotals(entry.totals ?? entry, "turn", asOf, provisional),
    });
  }

  return {
    consumption: {
      sessionTotals,
      unassignedSubtotal,
      byModel,
      byTurn,
      visibleOutputEstimate,
      sourceStatus,
      parserVersion,
      verified,
      provisional,
      unitCount,
      warnings,
    },
    capability: {
      status: sourceStatus,
      source: `native:${provider}`,
      verified,
      provisional,
      reason: asString(rawUsage.reason),
    },
  };
}

// Keep the filters on the server. A full UUID and model can exceed the SDK cursor limit.
function encodeCursor(snapshotId: string, offset: number): string {
  return snapshotId + "." + offset;
}

interface CachedSnapshot {
  view: ProfileView;
  model?: string;
  turnId?: string;
  snapshotId: string;
  agentId: string;
  scope: ProfileScope;
  createdAt: number;
  base: Omit<ProfileSnapshot, "view" | "rows" | "nextCursor" | "totalRows">;
  rowsByView: Record<ProfileView, ProfileRow[]>;
}

export function createProfileHandlers(signal: AbortSignal, options: ProfilerOptions = {}) {
  const store = options.store ?? createProfilerStore({ signal });
  const now = options.now ?? (() => Date.now());
  const snapshotCache = new Map<string, CachedSnapshot>();
  const nativeResumeCache = new Map<
    string,
    { nextByteOffset: number; resumeState?: ProfileUsageResumeState; units: ProfileUsageUnit[] }
  >();
  // Track lastUsage across turns to detect stale window snapshots.
  const staleWindowByAgent = new Map<string, boolean>();
  const lastUsageBeforeTurn = new Map<string, PaseoAgent["lastUsage"] | null>();

  const pruneSnapshots = () => {
    const cutoff = now() - SNAPSHOT_TTL_MS;
    for (const [id, entry] of snapshotCache.entries()) {
      if (entry.createdAt < cutoff) snapshotCache.delete(id);
    }
    while (snapshotCache.size > MAX_CACHED_SNAPSHOTS) {
      const oldest = snapshotCache.keys().next().value;
      if (!oldest) break;
      snapshotCache.delete(oldest);
    }
  };

  const checkAborted = () => {
    if (signal.aborted) throw new Error("Profiler request cancelled.");
  };

  const buildRowsForView = (
    view: ProfileView,
    allRows: ProfileRow[],
    modelFilter?: string,
    turnFilter?: string,
  ): ProfileRow[] => {
    return allRows.filter((row) => {
      if (turnFilter) {
        if (row.kind === "span" && row.span.turnId !== turnFilter) return false;
        if (row.kind === "turn" && row.turn.turnId !== turnFilter) return false;
        if (row.kind === "finding" && row.finding.turnId !== turnFilter) return false;
      }
      if (modelFilter && view === "consumption") {
        // Consumption turn rows don't always carry a single model; keep when turn matches.
        return true;
      }
      return true;
    });
  };

  const active = new Map<string, AbortController>();
  const cancel = ({ agentId, requestKey }: { agentId: string; requestKey: string }) => {
    const controller = active.get(JSON.stringify([agentId, requestKey]));
    controller?.abort();
    return Boolean(controller);
  };
  const query = async (input: ProfileQueryInput, context: { paseo: PaseoApi }) => {
    if (!input.requestKey) return runQuery(input, context, signal);
    const key = JSON.stringify([input.agentId, input.requestKey]);
    if (active.has(key)) throw new Error("Duplicate profiler request.");
    const controller = new AbortController();
    checkAborted();
    active.set(key, controller);
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await runQuery(input, context, controller.signal);
    } finally {
      signal.removeEventListener("abort", abort);
      active.delete(key);
    }
  };

  const runQuery = async (
    input: ProfileQueryInput,
    { paseo }: { paseo: PaseoApi },
    signal: AbortSignal,
  ): Promise<ProfileSnapshot> => {
    const checkAborted = () => {
      if (signal.aborted) throw new Error("Profiler request cancelled.");
    };
    checkAborted();
    if (!isValidId(input.agentId)) {
      throw new Error("Invalid agent ID.");
    }
    const view: ProfileView = input.view ?? "overview";
    const scope: ProfileScope = input.scope ?? "current_segment";
    const pageSize = Math.min(Math.max(1, input.pageSize ?? PROFILE_DEFAULT_PAGE_SIZE), PROFILE_MAX_PAGE_SIZE);

    pruneSnapshots();

    // 1. Cursor path: validate binding to snapshot, agentId, view, scope, model, turnId.
    if (input.cursor) {
      const match = /^([a-f0-9-]{36})\.([1-9][0-9]{0,8})$/.exec(input.cursor);
      if (!match) throw new Error("Invalid profiler cursor.");
      const cached = snapshotCache.get(match[1]);
      const offset = Number(match[2]);
      if (!cached) throw new Error("Profiler cursor has expired.");
      if (cached.agentId !== input.agentId || cached.scope !== scope || cached.view !== view ||
          cached.model !== input.model || cached.turnId !== input.turnId) {
        throw new Error("Profiler cursor does not match the requested agent or scope.");
      }
      const filtered = buildRowsForView(view, cached.rowsByView[view], input.model, input.turnId);
      const pageRows = filtered.slice(offset, offset + pageSize);
      const nextOffset = offset + pageRows.length;
      const nextCursor =
        nextOffset < filtered.length
          ? encodeCursor(cached.snapshotId, nextOffset)
          : null;
      return {
        ...cached.base,
        view,
        rows: pageRows,
        nextCursor,
        totalRows: filtered.length,
      };
    }

    // 2. Fresh snapshot path.
    const ref = paseo.agents.ref(input.agentId);
    await ref.refresh();
    checkAborted();

    const agent = ref.current();
    const asOfDate = new Date(now());
    const asOf = asOfDate.toISOString();
    const asOfHkt = formatHktTimestamp(asOfDate);
    const provider = agent?.provider ? providerId(agent.provider) : null;
    const model = resolveModelName(agent);
    const workspaceId = resolveWorkspaceId(agent, input.agentId);
    const warnings: ProfileWarning[] = [];

    // Resolve and validate sessionId BEFORE any native read (A12).
    const rawSessionId = agent?.persistence?.sessionId ?? (agent as unknown as Record<string, unknown> | null)?.sessionId;
    const sessionId = resolveSessionId(agent, provider);
    if (typeof rawSessionId === "string" && rawSessionId.trim().length > 0 && !sessionId) {
      warnings.push({
        code: "invalid_session_id",
        severity: "error",
        message: "Rejected invalid session identifier before native log access.",
        scope: "consumption",
      });
    }

    // Scan canonical timeline (up to 1,000 items across 5 pages), reversed into chronological order.
    const pages: TimelineEntryInput[][] = [];
    let truncated = false;
    let incompletePages = false;
    let timelineStatus: CapabilityStatus = "available";
    let timelineReason: string | null = null;
    try {
      let page = await ref.timeline.refetch({ direction: "tail", limit: PAGE_LIMIT, projection: "canonical" });
      for (let seen = 0; seen < MAX_PAGES; seen++) {
        checkAborted();
        const pageItems: TimelineEntryInput[] = [];
        for (const entry of page.entries ?? []) {
          const rec = entry as unknown as Record<string, unknown>;
          const item = rec.item;
          if (!isRecord(item)) continue;
          pageItems.push({
            id: asString(rec.id) ?? asString(rec.cursor) ?? undefined,
            turnId: asString(rec.turnId) ?? asString(item.turnId),
            timestamp: typeof rec.timestamp === "string" || typeof rec.timestamp === "number" ? rec.timestamp : null,
            item,
          });
        }
        pages.push(pageItems);
        if (!page.hasOlder || !page.startCursor) break;
        if (seen === MAX_PAGES - 1) {
          truncated = true;
          break;
        }
        page = await ref.timeline.refetch({
          direction: "before",
          cursor: page.startCursor,
          limit: PAGE_LIMIT,
          projection: "canonical",
        });
      }
    } catch (error) {
      if (signal.aborted) throw error;
      incompletePages = true;
      timelineStatus = pages.length > 0 ? "partial" : "unavailable";
      timelineReason = "Failed to read full canonical timeline.";
      warnings.push({
        code: "timeline_incomplete",
        severity: "warning",
        message: timelineReason,
        scope: "context",
      });
    }

    const chronologicalEntries = [...pages].reverse().flat();

    // Read available commands() metadata (never proves injection).
    let commands: CommandEntryInput[] = [];
    let commandsAvailable = false;
    let commandsReason: string | null = null;
    try {
      const listed = await ref.commands();
      checkAborted();
      if (!listed?.error && Array.isArray(listed?.commands)) {
        commands = listed.commands as CommandEntryInput[];
        commandsAvailable = true;
      } else {
        commandsReason = "Command catalog returned an error or empty list.";
      }
    } catch (error) {
      if (signal.aborted) throw error;
      commandsAvailable = false;
      commandsReason = "Command catalog unavailable.";
    }

    // Window occupancy from ref.current().lastUsage (never add output to occupancy).
    const usage = agent?.lastUsage ?? null;
    const usedTokens = safeNonNegInt(usage?.contextWindowUsedTokens);
    const maxRaw = safeNonNegInt(usage?.contextWindowMaxTokens);
    const maxTokens = maxRaw !== null && maxRaw > 0 ? maxRaw : null;
    const stale = staleWindowByAgent.get(input.agentId) ?? false;

    const attributionResult = attributeTimeline(chronologicalEntries, {
      scope,
      usedTokens,
      alignedSnapshot: !stale && !truncated && !incompletePages && usedTokens !== null,
      truncated,
      incompletePages,
      commands,
      commandsAvailable,
    });

    const waste = detectWaste(attributionResult, { scope });

    // Read native usage from the provider adapter (only when provider & validated sessionId exist).
    let rawNativeUsage: unknown = null;
    const nativeWarnings: ProfileWarning[] = [];
    if (provider && sessionId) {
      const reader = options.readUsage ?? readProfileUsage;
      if (reader) {
        const resumeKey = `${provider}:${sessionId}`;
        const pendingResume = nativeResumeCache.get(resumeKey);
        const readOpts: ProfileUsageOptions | undefined = pendingResume
          ? {
              byteOffset: pendingResume.nextByteOffset,
              resumeState: pendingResume.resumeState,
              priorUnits: pendingResume.units,
            }
          : undefined;
        try {
          rawNativeUsage = readOpts
            ? await reader(provider, sessionId, signal, readOpts)
            : await reader(provider, sessionId, signal);
          checkAborted();
          if (
            isRecord(rawNativeUsage) &&
            isRecord(rawNativeUsage.resumeState) &&
            typeof rawNativeUsage.resumeState.offset === "number" &&
            Array.isArray(rawNativeUsage.units)
          ) {
            nativeResumeCache.set(resumeKey, {
              nextByteOffset: rawNativeUsage.resumeState.offset,
              resumeState: rawNativeUsage.resumeState as unknown as ProfileUsageResumeState,
              units: rawNativeUsage.units as ProfileUsageUnit[],
            });
            while (nativeResumeCache.size > MAX_CACHED_SNAPSHOTS) {
              const oldest = nativeResumeCache.keys().next().value;
              if (!oldest) break;
              nativeResumeCache.delete(oldest);
            }
          } else {
            nativeResumeCache.delete(resumeKey);
          }
        } catch (error) {
          if (signal.aborted) throw error;
          nativeResumeCache.delete(resumeKey);
          nativeWarnings.push({
            code: "native_read_failed",
            severity: "warning",
            message: "Native usage log could not be read.",
            scope: "consumption",
          });
          rawNativeUsage = { status: "denied", reason: "Native usage log read failed or denied." };
        }
      } else {
        rawNativeUsage = { status: "unavailable", reason: "Native usage adapter not installed." };
      }
    } else if (provider && !sessionId) {
      rawNativeUsage = {
        status: typeof rawSessionId === "string" && rawSessionId.trim() ? "denied" : "unavailable",
        reason: typeof rawSessionId === "string" && rawSessionId.trim()
          ? "Invalid session ID rejected before native read."
          : "No active native session ID on agent.",
      };
    }

    const nativeTruncated = Boolean(isRecord(rawNativeUsage) && rawNativeUsage.truncated === true);

    const { consumption, capability: nativeCapability } = normalizeConsumption(
      rawNativeUsage,
      provider,
      asOf,
      attributionResult.visibleOutputEstimate,
      nativeWarnings,
    );

    // Filter consumption by model/turn if requested — recompute totals & turns from native units (M6).
    let filteredConsumption: ConsumptionSummary;
    if (input.model) {
      const filteredModels = consumption.byModel.filter((m) => m.model === input.model);
      if (provider && sessionId && isRecord(rawNativeUsage) && Array.isArray(rawNativeUsage.units)) {
        const modelUnits = (rawNativeUsage.units as ProfileUsageUnit[]).filter(
          (u) => isRecord(u) && u.model === input.model,
        );
        const reagg = aggregateProfileUnits(provider, sessionId, modelUnits, {
          asOf,
          missingIntervals: consumption.sessionTotals.missingIntervals,
          warnings: [],
          truncated: nativeTruncated,
        });
        filteredConsumption = {
          ...consumption,
          sessionTotals: reagg.sessionTotals,
          unassignedSubtotal: reagg.unassignedSubtotal,
          byModel: filteredModels,
          byTurn: input.turnId ? reagg.byTurn.filter((t) => t.turnId === input.turnId) : reagg.byTurn,
          unitCount: reagg.unitCount,
        };
      } else {
        const matched = filteredModels[0];
        filteredConsumption = {
          ...consumption,
          sessionTotals: matched
            ? matched.totals
            : emptyAccountingTotals(asOf, `No native usage recorded for model ${input.model}.`, consumption.provisional),
          unassignedSubtotal: null,
          byModel: filteredModels,
          byTurn: matched
            ? input.turnId
              ? consumption.byTurn.filter((t) => t.turnId === input.turnId)
              : consumption.byTurn
            : [],
          unitCount: matched ? matched.totals.observedUnits : 0,
        };
      }
    } else {
      filteredConsumption = {
        ...consumption,
        byTurn: input.turnId ? consumption.byTurn.filter((t) => t.turnId === input.turnId) : consumption.byTurn,
      };
    }

    // Phase 2: Automation discovery, opt-in persistence, and cohort comparisons.
    const persistenceAvailable = await store.isPersistenceAvailable();
    const optInEnabled = persistenceAvailable ? await store.isOptIn(workspaceId) : false;
    const wsKey = await store.keyForWorkspace(workspaceId);
    const sessKey = await store.keyForSession(sessionId ?? input.agentId);

    const currentTraces = extractAllowlistedTraces(attributionResult.allSpans, wsKey, sessKey, asOf);
    checkAborted();
    if (optInEnabled && currentTraces.length > 0) {
      await store.recordTraces(workspaceId, sessionId ?? input.agentId, currentTraces);
    }

    const persistedTraces = optInEnabled ? await store.getTraces(workspaceId) : [];
    // Merge current session traces (with eventIds) + other sessions' persisted traces.
    const combinedTraces = [
      ...persistedTraces.filter((t) => t.sessionKey !== sessKey),
      ...currentTraces,
    ];

    const mined = mineAutomationPatterns(combinedTraces, {
      workspaceKey: wsKey,
      currentSessionKey: sessKey,
      optInEnabled,
      windowDays: PROFILE_DEFAULT_WINDOW_DAYS,
      incompleteHistory: truncated || incompletePages,
    });

    const taskLabels = optInEnabled ? await store.getTaskLabels(workspaceId) : [];
    const samples = optInEnabled ? await store.getSamples(workspaceId) : [];
    const comparisons = optInEnabled ? compareWorkflowCohorts(samples) : [];

    const automation: AutomationSummary = {
      optInEnabled,
      persistenceAvailable,
      windowDays: PROFILE_DEFAULT_WINDOW_DAYS,
      sampledSessionCount: mined.sampledSessionCount,
      incompleteHistory: mined.incompleteHistory,
      localHints: mined.localHints,
      recurringRecommendations: mined.recurringRecommendations,
      comparisons,
      taskLabels,
    };

    // Overview summary (window used/max, lastTurnOutput, sessionOutput on separate lines).
    const utilizationPctVal =
      usedTokens !== null && maxTokens !== null ? Math.round((usedTokens / maxTokens) * 1000) / 10 : null;

    // Do not publish an early truncated turn as the latest completed turn (H1).
    const latestTurnOutput = !nativeTruncated ? filteredConsumption.byTurn.at(-1)?.totals.output ?? null : null;
    const acpOutRaw = safeNonNegInt(usage?.outputTokens);
    const lastTurnOutput: MetricRecord =
      latestTurnOutput && latestTurnOutput.value !== null
        ? latestTurnOutput
        : makeMetric({
            value: !stale ? acpOutRaw : null,
            unit: "tokens",
            source: !stale && acpOutRaw !== null ? "acp_usage" : "unknown",
            scope: "unknown",
            asOf,
            quality: !stale && acpOutRaw !== null ? "reported" : "unknown",
            coverage: !stale && acpOutRaw !== null ? "partial" : "unavailable",
            reason: nativeTruncated
              ? "Native log truncated before the tail; falling back to latest ACP output with unknown turn scope."
              : stale
                ? "Last ACP usage snapshot is stale."
                : acpOutRaw !== null
                  ? "Latest reported ACP output with unknown turn scope."
                  : "Last completed turn output unavailable.",
          });

    const sessionOutput: MetricRecord =
      filteredConsumption.sessionTotals.output.value !== null
        ? filteredConsumption.sessionTotals.output
        : makeMetric({
            value: null,
            unit: "tokens",
            source: "native_log",
            scope: "session",
            asOf,
            quality: "unknown",
            coverage: "unavailable",
            reason: "Native session output unavailable; ACP snapshots are never summed.",
          });

    const overview: OverviewSummary = {
      window: {
        used: makeMetric({
          value: usedTokens,
          unit: "tokens",
          source: usedTokens !== null ? "acp_usage" : "unknown",
          scope: "window",
          asOf,
          quality: usedTokens !== null ? "reported" : "unknown",
          coverage: usedTokens !== null ? "complete" : "unavailable",
          reason: usedTokens === null ? "Reported window occupancy unavailable." : null,
        }),
        max: makeMetric({
          value: maxTokens,
          unit: "tokens",
          source: maxTokens !== null ? "acp_usage" : "unknown",
          scope: "window",
          asOf,
          quality: maxTokens !== null ? "reported" : "unknown",
          coverage: maxTokens !== null ? "complete" : "unavailable",
          reason: maxTokens === null ? "Positive context window maximum unavailable." : null,
        }),
        utilizationPct: makeMetric({
          value: utilizationPctVal,
          unit: "percent",
          source: utilizationPctVal !== null ? "derived" : "unknown",
          scope: "window",
          asOf,
          quality: utilizationPctVal !== null ? "derived" : "unknown",
          coverage: utilizationPctVal !== null ? "complete" : "unavailable",
          reason: utilizationPctVal === null ? "Requires reported occupancy and positive window maximum." : null,
          allowFloat: true,
        }),
        stale,
        staleReason: stale ? "Window usage did not update after the latest completed turn." : null,
        visibleEstimateFallback:
          usedTokens === null
            ? makeMetric({
                value: attributionResult.attribution.totalEstimatedTokens,
                unit: "tokens",
                source: "timeline",
                scope: scope === "current_segment" ? "segment" : "history",
                asOf,
                quality: "estimated",
                coverage: attributionResult.coverage.status,
                reason: "Visible text estimate (~); no utilization percentage without reported window capacity.",
              })
            : null,
        asOf,
      },
      lastTurnOutput,
      sessionOutput,
      topFinding: waste.measuredFindings[0] ?? waste.unmeasuredFindings[0] ?? null,
      model,
      provider,
      asOf,
      asOfHkt,
    };

    const capabilities: CapabilityMap = {
      window: {
        status: usedTokens !== null ? "available" : "unavailable",
        source: "acp_usage",
        verified: usedTokens !== null,
        provisional: false,
        reason: usedTokens === null ? "No reported window occupancy." : null,
      },
      nativeUsage: nativeCapability,
      timeline: {
        status: timelineStatus,
        source: "canonical_timeline",
        verified: timelineStatus === "available",
        provisional: false,
        reason: timelineReason,
      },
      commands: {
        status: commandsAvailable ? "available" : "unavailable",
        source: "commands",
        verified: commandsAvailable,
        provisional: false,
        reason: commandsReason,
      },
      persistence: {
        status: persistenceAvailable ? (optInEnabled ? "available" : "partial") : "unavailable",
        source: "private_store",
        verified: persistenceAvailable,
        provisional: false,
        reason: !persistenceAvailable
          ? "Private local storage unavailable; running memory-only."
          : optInEnabled
            ? null
            : "Memory-only until workspace opts in.",
      },
    };

    const allWarnings = [...warnings, ...filteredConsumption.warnings];

    const spanRows: ProfileRow[] = attributionResult.scopedSpans.map((s) => ({
      kind: "span",
      span: {
        id: s.id,
        itemId: s.itemId,
        turnId: s.turnId,
        segmentIndex: s.segmentIndex,
        category: s.category,
        origin: s.origin,
        transport: s.transport,
        toolName: s.toolName,
        skillName: s.skillName,
        charCount: s.charCount,
        estimatedTokens: s.estimatedTokens,
        partial: s.partial,
        clipped: s.clipped,
        isError: s.isError,
        status: s.status,
        previewLabel: s.previewLabel,
      },
    }));

    const turnRows: ProfileRow[] = filteredConsumption.byTurn.map((turn) => ({ kind: "turn", turn }));
    const findingRows: ProfileRow[] = [
      ...waste.measuredFindings,
      ...waste.unmeasuredFindings,
    ].map((finding) => ({ kind: "finding", finding }));
    const recRows: ProfileRow[] = [
      ...automation.recurringRecommendations,
      ...automation.localHints,
    ].map((recommendation) => ({ kind: "recommendation", recommendation }));

    const rowsByView: Record<ProfileView, ProfileRow[]> = {
      overview: findingRows.slice(0, 5),
      context: spanRows,
      consumption: turnRows,
      waste: findingRows,
      automation: recRows,
    };

    const snapshotId = randomUUID();
    const base: CachedSnapshot["base"] = {
      snapshotId,
      schemaVersion: PROFILER_SCHEMA_VERSION,
      ruleVersion: PROFILER_RULE_VERSION,
      agentId: input.agentId,
      scope,
      asOf,
      asOfHkt,
      capabilities,
      coverage: {
        ...attributionResult.coverage,
        observedUnits: filteredConsumption.sessionTotals.observedUnits,
        coveredUnits: filteredConsumption.sessionTotals.coveredUnits,
        missingIntervals: filteredConsumption.sessionTotals.missingIntervals,
      },
      warnings: allWarnings,
      overview,
      context: attributionResult.attribution,
      consumption: filteredConsumption,
      waste,
      automation,
    };

    snapshotCache.set(snapshotId, {
      view, model: input.model, turnId: input.turnId,
      snapshotId,
      agentId: input.agentId,
      scope,
      createdAt: now(),
      base,
      rowsByView,
    });

    const filtered = buildRowsForView(view, rowsByView[view], input.model, input.turnId);
    const pageRows = filtered.slice(0, pageSize);
    const nextCursor =
      pageRows.length < filtered.length
        ? encodeCursor(snapshotId, pageRows.length)
        : null;

    return {
      ...base,
      view,
      rows: pageRows,
      nextCursor,
      totalRows: filtered.length,
    };
  };

  const setConsent = async (
    input: { agentId: string; optIn: boolean },
    { paseo }: { paseo: PaseoApi },
  ) => {
    checkAborted();
    if (!isValidId(input.agentId)) throw new Error("Invalid agent ID.");
    const ref = paseo.agents.ref(input.agentId);
    await ref.refresh();
    checkAborted();
    const workspaceId = resolveWorkspaceId(ref.current(), input.agentId);
    const result = await store.setConsent(workspaceId, input.optIn);
    snapshotCache.clear();
    return result;
  };

  const setTaskLabel = async (
    input: {
      agentId: string;
      taskClass: string;
      workflowVersion: string;
      outcome: "success" | "failure" | "unknown";
      workloadBand?: string;
      elapsedMs?: number | null;
      retries?: number;
      requiredChecksPassed?: boolean | null;
      linkedChildSessionIds?: string[];
      linkedChildAgentIds?: string[];
    },
    { paseo }: { paseo: PaseoApi },
  ) => {
    checkAborted();
    if (!isValidId(input.agentId)) throw new Error("Invalid agent ID.");
    const linked = input.linkedChildSessionIds ?? [];
    if (linked.length) {
      return { saved: false, label: null, reason: "Cannot verify child membership from session IDs. Label each session separately." };
    }
    const ref = paseo.agents.ref(input.agentId);
    await ref.refresh();
    checkAborted();
    const agent = ref.current();
    const provider = agent?.provider ? providerId(agent.provider) : null;
    const model = resolveModelName(agent) ?? "unknown";
    const workspaceId = resolveWorkspaceId(agent, input.agentId);
    const sessionId = resolveSessionId(agent, provider) ?? input.agentId;
    const updatedAt = new Date(now()).toISOString();

    // Optionally capture current native accounting totals for cohort comparison.
    let rawNativeUsage: unknown = null;
    if (provider && resolveSessionId(agent, provider)) {
      const reader = options.readUsage ?? readProfileUsage;
      if (reader) {
        try {
          rawNativeUsage = await reader(provider, resolveSessionId(agent, provider)!, signal);
        } catch {
          rawNativeUsage = null;
        }
      }
    }
    const normalized = rawNativeUsage
      ? normalizeConsumption(rawNativeUsage, provider, updatedAt, {
          toolArgumentsTokens: 0,
          assistantRepliesTokens: 0,
          reasoningTokens: 0,
          totalTokens: 0,
        }, [])
      : null;
    // Resolve only explicitly selected children on this host. Never trust a submitted session ID.
    const records = normalized ? [normalized.consumption] : [];
    const childAgents = input.linkedChildAgentIds ?? [];
    const providers = new Set([provider ?? "unknown"]);
    const models = new Set([model]);
    for (const childId of childAgents) {
      const invalid = { saved: false, label: null, reason: "Child must be a unique local child of this agent in the same workspace." };
      if (!agent?.workspaceId || !isValidId(childId) || childId === input.agentId) return invalid;
      const childRef = paseo.agents.ref(childId);
      await childRef.refresh();
      checkAborted();
      const child = childRef.current();
      if (!child || child.id !== childId || child.workspaceId !== agent.workspaceId ||
          child.labels?.["paseo.parent-agent-id"] !== agent.id || child.labels?.["paseo.parent-server-id"]) return invalid;
      const source = providerId(child.provider);
      const childSession = resolveSessionId(child, source);
      if (!source || !childSession || childSession === sessionId || linked.includes(childSession)) return invalid;
      linked.push(childSession);
      providers.add(source);
      models.add(resolveModelName(child) ?? "unknown");
      const raw = await (options.readUsage ?? readProfileUsage)(source, childSession, signal);
      records.push(normalizeConsumption(raw, source, updatedAt, {
        toolArgumentsTokens: 0, assistantRepliesTokens: 0, reasoningTokens: 0, totalTokens: 0,
      }, []).consumption);
    }
    const taskScope = linked.length ? "session_with_children" : "session";
    const total = (key: "input" | "output" | "cacheRead" | "nonReadInput" | "totalCostUsd") => {
      if (records.length !== linked.length + 1) return null;
      let sum = 0;
      for (const record of records) {
        const value = record.sessionTotals[key].value;
        if (value === null) return null;
        sum += value;
      }
      return (key === "totalCostUsd" ? Number.isFinite(sum) : Number.isSafeInteger(sum)) ? sum : null;
    };
    const accountingComplete = total("input") !== null && total("output") !== null &&
      records.every(r => !r.sessionTotals.isPartialSubtotal && r.sourceStatus === "available");

    return store.saveTaskLabel(
      workspaceId,
      sessionId,
      {
        id: randomUUID(),
        taskClass: input.taskClass,
        workflowVersion: input.workflowVersion,
        outcome: input.outcome,
        workloadBand: input.workloadBand ?? "default",
        provider: [...providers].sort().join("+"),
        model: [...models].sort().join("+"),
        scope: taskScope,
        elapsedMs: input.elapsedMs ?? null,
        retries: input.retries ?? 0,
        requiredChecksPassed: input.requiredChecksPassed ?? null,
        linkedChildSessionKeys: linked,
        updatedAt,
      },
      {
        taskClass: input.taskClass,
        workflowVersion: input.workflowVersion,
        outcome: input.outcome,
        workloadBand: input.workloadBand ?? "default",
        provider: [...providers].sort().join("+"),
        model: [...models].sort().join("+"),
        scope: taskScope,
        accountingComplete,
        provisional: records.some(r => r.provisional || !r.verified),
        inputTokens: total("input"),
        cacheReadTokens: total("cacheRead"),
        nonReadInputTokens: total("nonReadInput"),
        outputTokens: total("output"),
        totalCostUsd: total("totalCostUsd"),
        costScope: total("totalCostUsd") !== null ? taskScope : null,
        elapsedMs: input.elapsedMs ?? null,
        retries: input.retries ?? 0,
        requiredChecksPassed: input.requiredChecksPassed ?? null,
        recordedAt: updatedAt,
      },
    );
  };

  const deleteData = async (
    input: { agentId: string; scope?: "workspace" | "all" },
    { paseo }: { paseo: PaseoApi },
  ) => {
    checkAborted();
    if (!isValidId(input.agentId)) throw new Error("Invalid agent ID.");
    const ref = paseo.agents.ref(input.agentId);
    await ref.refresh();
    checkAborted();
    const workspaceId = resolveWorkspaceId(ref.current(), input.agentId);
    const result = await store.deleteData(workspaceId, input.scope ?? "workspace");
    snapshotCache.clear();
    return result;
  };

  return {
    query,
    cancel,
    setConsent,
    setTaskLabel,
    deleteData,
    markTurnStarted(agentId: string, usage: PaseoAgent["lastUsage"] | null) {
      lastUsageBeforeTurn.set(agentId, usage);
    },
    markTurnEnded(agentId: string, usage: PaseoAgent["lastUsage"] | null) {
      const before = lastUsageBeforeTurn.get(agentId);
      const unchanged =
        Boolean(before && usage) &&
        before?.contextWindowUsedTokens === usage?.contextWindowUsedTokens &&
        before?.inputTokens === usage?.inputTokens &&
        before?.outputTokens === usage?.outputTokens;
      staleWindowByAgent.set(agentId, unchanged);
      lastUsageBeforeTurn.delete(agentId);
    },
  };
}

export function registerProfiler(
  server: PluginServerContext,
  signal: AbortSignal,
  options: ProfilerOptions = {},
) {
  const handlers = createProfileHandlers(signal, options);
  server.handle(profileRpc, handlers.query);
  server.handle(profileCancelRpc, async input => handlers.cancel(input));
  server.handle(profileConsentRpc, handlers.setConsent);
  server.handle(profileTaskLabelRpc, handlers.setTaskLabel);
  server.handle(profileDeleteDataRpc, handlers.deleteData);

  const release = [
    server.on("agent.turn_started", ({ agent }, context?: { paseo?: PaseoApi }) => {
      if (signal.aborted) return;
      const usage = context?.paseo?.agents?.ref(agent.id)?.current()?.lastUsage ?? null;
      handlers.markTurnStarted(agent.id, usage);
    }),
    server.on("agent.turn_ended", ({ agent, outcome }, context?: { paseo?: PaseoApi }) => {
      if (signal.aborted || outcome.kind !== "completed") return;
      const usage = context?.paseo?.agents?.ref(agent.id)?.current()?.lastUsage ?? null;
      handlers.markTurnEnded(agent.id, usage);
    }),
  ];

  return () => {
    for (const stop of release) stop();
  };
}
