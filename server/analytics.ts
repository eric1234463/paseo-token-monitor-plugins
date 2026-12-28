import { createHash } from "node:crypto";
import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext, PluginTurnOutcome } from "@getpaseo/plugin/server";
import {
  ANALYTICS_DETAIL_RETENTION_DAYS,
  analyticsControlRpc,
  analyticsReportRpc,
  analyticsSkillCostsOutputSchema,
  analyticsSkillCostsRpc,
  analyticsStatusRpc,
  canonicalizeModelForProvider,
  hktWeekBounds,
  hktWeekId,
  isValidWeekId,
  latestDueCompletedWeekId,
  previousHktWeekId,
  weeklyReportDueMs,
} from "../shared/analytics";
import type {
  AgentRole,
  AnalyticsControlInput,
  AnalyticsControlOutput,
  AnalyticsSkillCostsInput,
  TurnOutcome,
  WeeklyReportMeta,
} from "../shared/analytics";
import { buildWeeklyReport } from "../shared/analytics-report";
import { extractTurnSkillEvidence } from "../shared/analytics-skills";
import { aggregateContext, contextItemFromRow } from "../shared/context";
import type { ContextItem } from "../shared/context";
import type { ProfileUsageResumeState } from "../shared/profile-usage";
import { attributeTimeline } from "../shared/profiler-attribution";
import type { TimelineEntryInput } from "../shared/profiler-attribution";
import { extractAllowlistedTraces } from "../shared/profiler-automation";
import type { WasteToolCategory } from "../shared/profiler";
import { classifyWasteToolCategory, detectWaste } from "../shared/profiler-waste";
import { providerId } from "../shared/usage";
import { createReconcileCursorState, reconcileLocalProviders } from "./analytics-reconcile";
import type { ProviderRoots } from "./analytics-reconcile";
import { createAnalyticsStore } from "./analytics-store";
import type { AnalyticsStore, AnalyticsStoreOptions } from "./analytics-store";
import { readProfileUsage } from "./profile-usage";
import { unwrapSessionId } from "./speed";

export interface AnalyticsOptions {
  store?: AnalyticsStore;
  storeOptions?: AnalyticsStoreOptions;
  roots?: ProviderRoots;
  now?: () => number;
  reconcileIntervalMs?: number;
  weeklyCheckIntervalMs?: number;
  disableTimers?: boolean;
}

const DEFAULT_RECONCILE_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_WEEKLY_CHECK_INTERVAL_MS = 30 * 1000; // <=60s cheap DB-only check so Mon 09:00 UTC+8 is never missed
const DEFAULT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000; // Regular 90d detail pruning independent of weeklyEnabled
const MAX_PENDING_TASKS = 64;
const MAX_LIVE_CURSORS = 256;
const DAY_MS = 24 * 60 * 60 * 1000;

function resolveAgentRole(agent: Pick<PluginHookAgent, "parentAgentId" | "background">): AgentRole {
  if (agent.background) return "background";
  if (agent.parentAgentId) return "subagent";
  return "parent";
}

function resolveTurnOutcome(outcome: PluginTurnOutcome | undefined): TurnOutcome {
  if (!outcome) return "unknown";
  if (outcome.kind === "completed" || outcome.kind === "failed" || outcome.kind === "canceled") {
    return outcome.kind;
  }
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function normalizeTimelineEntries(items: unknown): TimelineEntryInput[] {
  if (!Array.isArray(items)) return [];
  const entries: TimelineEntryInput[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const raw = items[i];
    if (!isRecord(raw)) continue;
    const item = isRecord(raw.item) ? raw.item : raw;
    const itemId = typeof raw.id === "string" ? raw.id : typeof item.id === "string" ? item.id : `item-${i}`;
    const timestamp =
      typeof raw.timestamp === "string"
        ? raw.timestamp
        : typeof item.timestamp === "string"
          ? item.timestamp
          : undefined;
    const turnId = typeof raw.turnId === "string" ? raw.turnId : typeof item.turnId === "string" ? item.turnId : undefined;
    entries.push({
      id: itemId,
      item,
      timestamp,
      turnId,
    });
  }
  return entries;
}

function resolveSessionIdFromAgent(agent: PaseoAgent | null | undefined, fallbackId: string): string {
  const raw =
    typeof agent?.persistence?.sessionId === "string" && agent.persistence.sessionId
      ? unwrapSessionId(agent.persistence.sessionId)
      : fallbackId;
  return raw || fallbackId;
}

function combineSignals(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  if (a.aborted || b.aborted) {
    controller.abort();
    return { signal: controller.signal, dispose: () => {} };
  }
  const onAbort = () => controller.abort();
  a.addEventListener("abort", onAbort, { once: true });
  b.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      a.removeEventListener("abort", onAbort);
      b.removeEventListener("abort", onAbort);
    },
  };
}

function resolveTrustedWorkspaceId(agent: PaseoAgent | null | undefined, hookWorkspaceId?: string | null): string | null {
  if (typeof agent?.workspaceId === "string" && agent.workspaceId.trim()) return agent.workspaceId.trim();
  if (typeof hookWorkspaceId === "string" && hookWorkspaceId.trim()) return hookWorkspaceId.trim();
  return null;
}

export function createAnalyticsController(signal: AbortSignal, options: AnalyticsOptions = {}) {
  const now = options.now ?? (() => Date.now());
  const store = options.store ?? createAnalyticsStore({ ...(options.storeOptions ?? {}), now, signal });
  // Defense-in-depth test isolation: when a custom store or directory is injected without explicit roots,
  // never fall back to real machine defaultRoots during background/catchup reconciliation.
  const effectiveRoots: ProviderRoots | undefined =
    options.roots !== undefined
      ? options.roots
      : options.store || options.storeOptions?.directory
        ? {}
        : undefined;
  const turnStartTimes = new Map<string, { startedAt: number; turnId: string | null }>();
  // Bounded incremental native log cursors per provider:sessionId so >2 MiB logs advance instead of rescanning from 0.
  const liveUsageCursors = new Map<string, { byteOffset: number; resumeState?: ProfileUsageResumeState }>();
  const setLiveCursor = (key: string, val: { byteOffset: number; resumeState?: ProfileUsageResumeState }) => {
    if (liveUsageCursors.has(key)) liveUsageCursors.delete(key);
    liveUsageCursors.set(key, val);
    while (liveUsageCursors.size > MAX_LIVE_CURSORS) {
      const oldest = liveUsageCursors.keys().next().value;
      if (oldest === undefined) break;
      liveUsageCursors.delete(oldest);
    }
  };
  const reconcileCursorState = createReconcileCursorState();
  let lastPruneMs = 0;

  // Per-recording AbortController: aborted immediately on pause(), deleteAll(), or plugin stop.
  let recordingAbort = new AbortController();
  const resetRecordingAbort = () => {
    recordingAbort.abort();
    recordingAbort = new AbortController();
  };

  let queueChain = Promise.resolve();
  let pendingCount = 0;

  const enqueue = (task: (taskSignal: AbortSignal) => Promise<void>, onOverflow?: () => void): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (pendingCount >= MAX_PENDING_TASKS) {
      onOverflow?.();
      return Promise.resolve();
    }
    const capturedAbort = recordingAbort;
    pendingCount += 1;
    const run = queueChain.then(async () => {
      const combined = combineSignals(signal, capturedAbort.signal);
      try {
        if (combined.signal.aborted) return;
        await task(combined.signal);
      } catch (err) {
        if (!combined.signal.aborted) {
          await store.recordError(err);
        }
      } finally {
        combined.dispose();
        pendingCount = Math.max(0, pendingCount - 1);
      }
    });
    queueChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const generateWeeklyReport = async (weekId: string): Promise<WeeklyReportMeta | null> => {
    if (!isValidWeekId(weekId)) throw new Error(`Invalid weekId: ${weekId}`);
    // Capture expected dirty revision BEFORE querying/building the report so mid-save edits are never masked.
    const { fingerprint: preReadRevision, consentPeriod } = await store.getWeekDataWatermark(weekId);
    const data = await store.queryWeekData(weekId);
    if (!data) return null;
    const built = buildWeeklyReport(data);
    const saved = await store.saveWeeklyReport(
      weekId,
      built.markdown,
      {
        sessionCount: data.totals.sessionCount,
        turnCount: data.totals.turnCount,
        status: built.status,
      },
      preReadRevision,
      consentPeriod,
    );
    await store.pruneRetention(now()).catch(() => {});
    return saved;
  };

  const checkWeeklyCatchup = async (): Promise<WeeklyReportMeta | null> => {
    if (signal.aborted) return null;
    const currentNow = now();
    // Prune 90d detail regularly independent of weeklyEnabled!
    if (currentNow - lastPruneMs >= DEFAULT_PRUNE_INTERVAL_MS) {
      lastPruneMs = currentNow;
      await store.pruneRetention(currentNow).catch(() => {});
    }

    const ctrl = await store.getControlState();
    if (!ctrl.consentGrantedAt || !ctrl.weeklyEnabled) return null;
    const dueWeek = latestDueCompletedWeekId(currentNow, ctrl.consentGrantedAt);
    if (!dueWeek) return null;

    const { startMs } = hktWeekBounds(dueWeek);
    const detailRetentionCutoff = currentNow - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;
    const existing = await store.getWeeklyReportRow(dueWeek);

    // Never overwrite an already-retained older report whose week START precedes the 90d detail retention cutoff.
    if (existing && startMs < detailRetentionCutoff) {
      return null;
    }

    const dueMs = weeklyReportDueMs(dueWeek);
    const needsFirstDuePublish = !existing || existing.generatedAtMs < dueMs;

    // Reconcile local provider logs ONLY on first due publication (not on every 30s poll!).
    if (needsFirstDuePublish && ctrl.recordingEnabled && !recordingAbort.signal.aborted) {
      const combined = combineSignals(signal, recordingAbort.signal);
      try {
        await reconcileLocalProviders(store, combined.signal, {
          roots: effectiveRoots,
          cursorState: reconcileCursorState,
        });
      } catch {
        // Best-effort reconcile before report; do not block report generation.
      } finally {
        combined.dispose();
      }
    }

    const wm = await store.getWeekDataWatermark(dueWeek);
    if (existing) {
      const dataChangedSinceReport = wm.savedFingerprint === null || wm.savedFingerprint !== wm.fingerprint;
      if (!needsFirstDuePublish && !dataChangedSinceReport) {
        return null;
      }
    }

    return generateWeeklyReport(dueWeek);
  };

  const handleTurnBefore = (agent: PluginHookAgent, turnId: string | null) => {
    if (signal.aborted) return;
    turnStartTimes.set(agent.id, { startedAt: now(), turnId });
  };

  const handleTurnAfter = (
    agent: PluginHookAgent,
    turnId: string | null,
    outcome: PluginTurnOutcome | undefined,
    paseo?: PaseoApi,
  ): Promise<void> => {
    const started = turnStartTimes.get(agent.id);
    turnStartTimes.delete(agent.id);
    const finishedAt = now();
    const turnStartMs =
      started && (!turnId || !started.turnId || started.turnId === turnId)
        ? started.startedAt
        : null;
    const latencyMs = turnStartMs !== null ? Math.max(0, finishedAt - turnStartMs) : null;

    return enqueue(async (taskSignal) => {
      const ctrl = await store.getControlState();
      if (!ctrl.consentGrantedAt || !ctrl.recordingEnabled || taskSignal.aborted) return;

      let liveAgent: PaseoAgent | null = null;
      if (paseo?.agents?.ref) {
        try {
          const ref = paseo.agents.ref(agent.id);
          liveAgent = ref.current?.() ?? null;
          if (!liveAgent && typeof ref.refresh === "function") {
            await ref.refresh();
            liveAgent = ref.current?.() ?? null;
          }
        } catch {
          // Best-effort lookup; fall back to hook metadata.
        }
      }
      if (taskSignal.aborted) return;

      const workspaceId = resolveTrustedWorkspaceId(liveAgent, agent.workspaceId);
      if (workspaceId) {
        const wsCheck = await store.isWorkspaceExcluded(workspaceId);
        if (wsCheck.excluded) return;
      }

      const provider = providerId(liveAgent?.provider ?? agent.provider) ?? (liveAgent?.provider || agent.provider || "unknown");
      const model = canonicalizeModelForProvider(provider, liveAgent?.model || "unknown");
      const sessionId = resolveSessionIdFromAgent(liveAgent, agent.id);
      const role = resolveAgentRole(agent);
      const normalizedOutcome = resolveTurnOutcome(outcome);

      // P0 #1: Check full turn interval `[turnStartMs, finishedAt]` against consent/cutoff,
      // disabled intervals, and workspace exclusions. If paused or excluded mid-turn (or start unknown),
      // do NOT persist timeline skill/content/trace/waste/turn metrics!
      const fullTurnEligible = await store.isTurnIntervalEligible(turnStartMs, finishedAt, workspaceId);

      // Read tail timeline ONLY when fullTurnEligible AND turnId is non-null.
      let matchedEntries: TimelineEntryInput[] = [];
      let timelineMatched = false;
      if (fullTurnEligible && turnId && paseo?.agents?.ref) {
        try {
          const ref = paseo.agents.ref(agent.id);
          if (ref.timeline && typeof ref.timeline.refetch === "function") {
            const fetched: unknown = await ref.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
            if (taskSignal.aborted) return;
            const rawItems = isRecord(fetched)
              ? Array.isArray(fetched.entries)
                ? fetched.entries
                : Array.isArray(fetched.items)
                  ? fetched.items
                  : []
              : Array.isArray(fetched)
                ? fetched
                : [];
            const allEntries = normalizeTimelineEntries(rawItems);
            matchedEntries = allEntries.filter((e) => e.turnId === turnId);
            timelineMatched = matchedEntries.length > 0;
          }
        } catch {
          // Timeline read is best-effort; never fail turn capture.
        }
      }
      if (taskSignal.aborted) return;

      let compactionCount = 0;
      let toolCallsCount = 0;
      let toolErrorsCount = 0;
      let toolArgTokensEst = 0;
      let toolResultTokensEst = 0;
      let duplicateReadCount = 0;
      let pollingCount = 0;
      let retryCount = 0;
      let wasteTokensEst = 0;
      let repeatedSequenceCount = 0;
      // Never persist arbitrary workflow/workflowVersion strings from untrusted agent metadata.
      const workflowLabel: string | null = null;
      const workflowVersion: string | null = null;

      const rawTurnKey = turnId ? `${provider}:${sessionId}:${turnId}` : `${provider}:${sessionId}:null:${finishedAt}`;

      // Best-effort lookup of known agent command names to verify leading `/cmd` activations only.
      const knownCommandNames: string[] = [];
      if (fullTurnEligible && timelineMatched && paseo?.agents?.ref) {
        try {
          const ref = paseo.agents.ref(agent.id) as unknown as {
            commands?: () => Promise<Array<{ name?: unknown }>>;
          };
          if (typeof ref.commands === "function") {
            const cmds = await ref.commands();
            if (Array.isArray(cmds)) {
              for (const c of cmds) {
                if (typeof c?.name === "string" && c.name.trim()) knownCommandNames.push(c.name.trim());
              }
            }
          }
        } catch {
          // Commands lookup is best-effort; without it, leading slash text is safely skipped.
        }
      }
      if (taskSignal.aborted) return;

      const fingerprintContent = (content: string) => createHash("sha256").update(content).digest("hex").slice(0, 12);
      const skillEvidence = fullTurnEligible
        ? extractTurnSkillEvidence(
            timelineMatched ? matchedEntries : [],
            {
              metadata: agent.metadata as Record<string, unknown> | undefined,
              knownCommandNames,
              fingerprintFn: fingerprintContent,
            },
          )
        : {
            observations: [],
            bucket: "unassigned" as const,
            primarySkill: null,
            totalSkillLoadTokensEst: 0,
            dispatch: { createAgentCount: 0, sendPromptCount: 0, listProfilesCount: 0 },
            workflowSteps: [],
          };
      const skillLabel = skillEvidence.primarySkill;

      if (fullTurnEligible && skillEvidence.observations.length > 0) {
        await store.upsertTurnSkillObservations(
          skillEvidence.observations.map((obs) => ({
            rawObsId: `${rawTurnKey}:${obs.skillSlug}`,
            rawTurnKey,
            rawSessionId: sessionId,
            rawWorkspaceId: workspaceId,
            provider,
            timestampMs: finishedAt,
            skillSlug: obs.skillSlug,
            evidenceKind: obs.evidenceKind,
            versionFingerprint: obs.versionFingerprint,
            loadTokensEst: obs.loadTokensEst,
            readCount: obs.readCount,
            turnBucket: skillEvidence.bucket,
          })),
        );
      }

      let ctxUserTokensEst: number | null = null;
      let ctxAssistantTokensEst: number | null = null;
      let ctxReasoningTokensEst: number | null = null;
      let ctxToolsTokensEst: number | null = null;
      let ctxToolsArgTokensEst: number | null = null;
      let ctxToolsResultTokensEst: number | null = null;
      let ctxMcpTokensEst: number | null = null;
      let ctxMcpArgTokensEst: number | null = null;
      let ctxMcpResultTokensEst: number | null = null;
      let ctxTasksOtherTokensEst: number | null = null;
      let ctxVisibleTotalTokensEst: number | null = null;

      if (timelineMatched) {
        // Compute disjoint per-category visible estimates via existing aggregateContext helper.
        const contextItems: ContextItem[] = [];
        for (const entry of matchedEntries) {
          const item = entry.item;
          if (!isRecord(item)) continue;
          contextItems.push(contextItemFromRow(item));
        }
        const ctxAgg = aggregateContext(contextItems);
        const byPart = new Map(ctxAgg.parts.map((p) => [p.part, p]));
        ctxUserTokensEst = byPart.get("user")?.tokens ?? 0;
        ctxAssistantTokensEst = byPart.get("assistant")?.tokens ?? 0;
        ctxReasoningTokensEst = byPart.get("reasoning")?.tokens ?? 0;
        ctxToolsTokensEst = byPart.get("tools")?.tokens ?? 0;
        ctxToolsArgTokensEst = byPart.get("tools")?.inputTokens ?? 0;
        ctxToolsResultTokensEst = byPart.get("tools")?.outputTokens ?? 0;
        ctxMcpTokensEst = byPart.get("mcp")?.tokens ?? 0;
        ctxMcpArgTokensEst = byPart.get("mcp")?.inputTokens ?? 0;
        ctxMcpResultTokensEst = byPart.get("mcp")?.outputTokens ?? 0;
        ctxTasksOtherTokensEst = (byPart.get("tasks")?.tokens ?? 0) + (byPart.get("other")?.tokens ?? 0);
        ctxVisibleTotalTokensEst = ctxAgg.estimatedTokens;

        const usedTokens =
          typeof liveAgent?.lastUsage?.contextWindowUsedTokens === "number"
            ? liveAgent.lastUsage.contextWindowUsedTokens
            : null;
        const attribution = attributeTimeline(matchedEntries, {
          scope: "current_segment",
          usedTokens,
          alignedSnapshot: true,
        });
        compactionCount = attribution.coverage.compactionsCount;
        const toolNameCounts = new Map<string, number>();
        const toolNameCategories = new Map<string, WasteToolCategory>();
        for (const span of attribution.scopedSpans) {
          if (span.spanRole === "tool_arg") {
            toolCallsCount += 1;
            toolArgTokensEst += span.estimatedTokens;
            if (span.toolName && /status|poll|wait|check|list/i.test(span.toolName)) {
              toolNameCounts.set(span.toolName, (toolNameCounts.get(span.toolName) ?? 0) + 1);
              const cat = classifyWasteToolCategory(
                span.toolName,
                span.transport === "mcp" || span.category === "tool_mcp",
              );
              const prevCat = toolNameCategories.get(span.toolName);
              toolNameCategories.set(
                span.toolName,
                prevCat === undefined || prevCat === cat ? cat : "unknown",
              );
            }
          } else if (span.spanRole === "tool_result") {
            toolResultTokensEst += span.estimatedTokens;
            if (span.isError) toolErrorsCount += 1;
          }
        }
        let pollingCategory: WasteToolCategory | null = null;
        for (const [toolName, count] of toolNameCounts.entries()) {
          if (count >= 3) {
            pollingCount += count - 2;
            const cat = toolNameCategories.get(toolName) ?? "unknown";
            pollingCategory =
              pollingCategory === null || pollingCategory === cat ? cat : "unknown";
          }
        }

        const waste = detectWaste(attribution, { scope: "current_segment" });
        wasteTokensEst = waste.headlineUnionTokens;
        const wasteToSave = [];
        for (const f of [...waste.measuredFindings, ...waste.unmeasuredFindings]) {
          if (f.ruleId === "duplicate_read") duplicateReadCount += f.matchedCount;
          // Count retries strictly from explicit retry_loop rule, never generic turn/tool failure.
          if (f.ruleId === "retry_loop") retryCount += f.matchedCount;
          wasteToSave.push({
            rawWasteId: `${rawTurnKey}:${f.id}`,
            rawSessionId: `${provider}:${sessionId}`,
            rawWorkspaceId: workspaceId,
            rawTurnKey,
            timestampMs: finishedAt,
            ruleId: f.ruleId,
            toolCategory: f.toolCategory ?? "unknown",
            confidence: f.confidence,
            measured: f.measured,
            affectedTokensEst: f.affectedTokens ?? 0,
            matchedCount: f.matchedCount,
          });
        }
        if (pollingCount > 0) {
          wasteToSave.push({
            rawWasteId: `${rawTurnKey}:polling`,
            rawSessionId: `${provider}:${sessionId}`,
            rawWorkspaceId: workspaceId,
            rawTurnKey,
            timestampMs: finishedAt,
            ruleId: "polling",
            toolCategory: pollingCategory ?? "unknown",
            confidence: "medium",
            measured: false,
            affectedTokensEst: 0,
            matchedCount: pollingCount,
          });
        }
        if (wasteToSave.length > 0) {
          await store.upsertWasteRecords(wasteToSave);
        }

        const extracted = extractAllowlistedTraces(
          attribution.scopedSpans,
          workspaceId ?? `standalone:${provider}`,
          `${provider}:${sessionId}`,
          new Date(finishedAt).toISOString(),
        );
        const flatSteps = extracted.flatMap((t) => t.steps);
        if (flatSteps.length > 0) {
          // Count consecutive repeated tool signatures inside the turn
          for (let i = 1; i < flatSteps.length; i += 1) {
            if (flatSteps[i].signature === flatSteps[i - 1].signature) {
              repeatedSequenceCount += 1;
            }
          }
          await store.upsertTraceSummary(
            rawTurnKey,
            provider,
            sessionId,
            workspaceId,
            finishedAt,
            flatSteps,
          );
        }
      }

      // Attempt bounded native provider usage read for exact per-unit accounting (deduped by unit.id).
      let nativeUnitsWritten = 0;
      let provisional = false;
      let coverage: "complete" | "partial" = timelineMatched ? "complete" : "partial";
      let incompleteReason: string | null = timelineMatched ? null : turnId ? "timeline_moved_on" : "null_turn_id";

      const supported = providerId(provider);
      const allowLiveNativeRead =
        Boolean(supported) &&
        !taskSignal.aborted &&
        (effectiveRoots === undefined || Boolean(effectiveRoots[supported!]));
      if (allowLiveNativeRead && supported) {
        try {
          const cursorKey = `${supported}:${sessionId}`;
          const priorCursor = liveUsageCursors.get(cursorKey);
          const usage = await readProfileUsage(supported, sessionId, taskSignal, {
            roots: effectiveRoots,
            strictRoots: effectiveRoots !== undefined,
            maxBytes: 2 * 1024 * 1024,
            byteOffset: priorCursor?.byteOffset ?? 0,
            resumeState: priorCursor?.resumeState,
          });
          if (usage.resumeState || usage.nextByteOffset !== null) {
            setLiveCursor(cursorKey, {
              byteOffset: usage.nextByteOffset ?? usage.resumeState?.offset ?? 0,
              resumeState: usage.resumeState,
            });
          }
          provisional = usage.provisional;
          // Re-check workspace exclusion right before committing in case exclusion happened during in-flight read.
          if (workspaceId && (await store.isWorkspaceExcluded(workspaceId)).excluded) {
            return;
          }
          const newMissing = usage.newMissingIntervals ?? 0;
          const unitIsPartial = (u: (typeof usage.units)[number]) =>
            usage.truncated ||
            u.input === null ||
            u.output === null ||
            u.diagnosticFlags.some(
              (f) =>
                f === "missing_interval_in_turn" ||
                f === "gap_after_reset" ||
                f === "resumed_session_prior_history_excluded" ||
                f === "inconsistent_cache_exceeds_input" ||
                f.startsWith("non_monotone_") ||
                f.startsWith("missing_baseline_"),
            );
          if (newMissing > 0) {
            await store.recordCoverageGap("native_usage_gap", newMissing, finishedAt);
          }
          if (usage.units.length > 0) {
            nativeUnitsWritten = await store.upsertUsageUnits(
              usage.units.map((u) => ({
                rawUnitId: u.id,
                rawSessionId: sessionId,
                rawWorkspaceId: workspaceId,
                // Never associate untagged or inferred historical units to the latest hook turnId.
                rawTurnId: u.turnId && !u.turnInferred ? u.turnId : null,
                prekeyedTurnKey: !u.turnId && u.turnKey && !u.turnInferred ? u.turnKey : null,
                provider: u.provider,
                model: canonicalizeModelForProvider(u.provider, u.model || model),
                timestampMs: u.timestamp,
                inputTokens: u.input,
                cacheReadTokens: u.cacheRead,
                cacheWriteTokens: u.cacheWrite,
                nonReadInputTokens: u.nonReadInput,
                outputTokens: u.output,
                reasoningTokens: u.reasoning,
                reportedCostUsd: u.totalCostUsd,
                provisional: u.provisional,
                source: "provider_reconcile" as const,
                coverage: unitIsPartial(u) ? ("partial" as const) : ("complete" as const),
                diagnosticFlags: u.diagnosticFlags,
              })),
            );
          }
          if (usage.truncated || newMissing > 0) {
            coverage = "partial";
            incompleteReason = usage.truncated ? "native_log_truncated" : "native_usage_gap";
          }
        } catch {
          // Native log may not be flushed yet; reconciliation will pick it up cleanly.
        }
      }

      // Final in-flight exclusion guard before persisting session/turn.
      if (workspaceId && (await store.isWorkspaceExcluded(workspaceId)).excluded) {
        return;
      }

      // If full turn interval was ineligible (paused/excluded mid-turn or unknown start),
      // skip persisting turn timeline metrics; only record partial session metadata if native units were eligible.
      if (!fullTurnEligible) {
        if (nativeUnitsWritten > 0) {
          await store.upsertSession({
            rawSessionId: sessionId,
            rawWorkspaceId: workspaceId,
            rawAgentId: agent.id,
            rawParentAgentId: agent.parentAgentId,
            agentRole: role,
            isBackground: agent.background,
            provider,
            model,
            sourceKind: "paseo",
            activityMs: finishedAt,
            coverage: "partial",
            provisional,
            incompleteReason: "turn_interval_ineligible",
          });
        }
        return;
      }

      // Keep turn-level context window snapshot separate from additive native usage_units.
      // Never write liveAgent.lastUsage into usage_units (avoids stale/cumulative double counting).
      const lastUsage = liveAgent?.lastUsage ?? null;
      // A delayed provider flush is a pending session reading. The turn's own
      // timeline and parser coverage still apply when those counters arrive.
      const turnCoverage = coverage;
      if (nativeUnitsWritten === 0) {
        coverage = "partial";
        incompleteReason = incompleteReason ?? "native_log_pending";
      }

      await store.upsertSession({
        rawSessionId: sessionId,
        rawWorkspaceId: workspaceId,
        rawAgentId: agent.id,
        rawParentAgentId: agent.parentAgentId,
        agentRole: role,
        isBackground: agent.background,
        provider,
        model,
        sourceKind: "paseo",
        activityMs: finishedAt,
        coverage,
        provisional,
        incompleteReason,
      });

      await store.upsertTurn({
        rawTurnKey,
        rawSessionId: sessionId,
        rawWorkspaceId: workspaceId,
        rawAgentId: agent.id,
        rawParentAgentId: agent.parentAgentId,
        agentRole: role,
        provider,
        model,
        timestampMs: finishedAt,
        outcome: normalizedOutcome,
        latencyMs,
        contextWindowUsed: typeof lastUsage?.contextWindowUsedTokens === "number" ? lastUsage.contextWindowUsedTokens : null,
        contextWindowMax: typeof lastUsage?.contextWindowMaxTokens === "number" ? lastUsage.contextWindowMaxTokens : null,
        compactionCount,
        toolCallsCount,
        toolErrorsCount,
        toolArgTokensEst,
        toolResultTokensEst,
        duplicateReadCount,
        pollingCount,
        retryCount,
        wasteTokensEst,
        repeatedSequenceCount,
        skillLabel,
        skillBucket: skillEvidence.bucket,
        skillLoadTokensEst: skillEvidence.totalSkillLoadTokensEst,
        dispatchCreateAgentCount: skillEvidence.dispatch.createAgentCount,
        dispatchSendPromptCount: skillEvidence.dispatch.sendPromptCount,
        dispatchListProfilesCount: skillEvidence.dispatch.listProfilesCount,
        workflowSteps: skillEvidence.workflowSteps,
        ctxUserTokensEst,
        ctxAssistantTokensEst,
        ctxReasoningTokensEst,
        ctxToolsTokensEst,
        ctxToolsArgTokensEst,
        ctxToolsResultTokensEst,
        ctxMcpTokensEst,
        ctxMcpArgTokensEst,
        ctxMcpResultTokensEst,
        ctxTasksOtherTokensEst,
        ctxVisibleTotalTokensEst,
        workflowLabel,
        workflowVersion,
        coverage: turnCoverage,
        source: "live_hook",
      });
    }, () => {
      void store.recordCoverageGap("queue_overflow", 1, finishedAt).catch(() => {});
    });
  };

  const resolveAgentWorkspace = async (agentId: string, paseo: PaseoApi): Promise<string> => {
    const ref = paseo.agents.ref(agentId);
    let current = ref.current?.() ?? null;
    if (!current && typeof ref.refresh === "function") {
      await ref.refresh();
      current = ref.current?.() ?? null;
    }
    const ws = resolveTrustedWorkspaceId(current);
    if (!ws) throw new Error("Unable to resolve workspace for this agent.");
    return ws;
  };

  const getStatus = async (input: { agentId?: string }, { paseo }: { paseo: PaseoApi }) => {
    let rawWs: string | null = null;
    if (input.agentId && paseo?.agents) {
      try {
        rawWs = await resolveAgentWorkspace(input.agentId, paseo);
      } catch {
        rawWs = null;
      }
    }
    return store.getStatus(rawWs);
  };

  const handleControl = async (
    input: AnalyticsControlInput,
    { paseo }: { paseo: PaseoApi },
  ): Promise<AnalyticsControlOutput> => {
    let rawWsForStatus: string | null = null;
    if (input.agentId && paseo?.agents) {
      try {
        rawWsForStatus = await resolveAgentWorkspace(input.agentId, paseo);
      } catch {
        rawWsForStatus = null;
      }
    }

    if (input.action === "enable_consent") {
      const weekly = typeof input.weeklyEnabled === "boolean" ? input.weeklyEnabled : true;
      await store.grantConsent(weekly);
      const status = await store.getStatus(rawWsForStatus);
      const message =
        status.recordingState === "paused"
          ? "Recording remains paused; use Resume to restart recording."
          : "Automatic recording enabled.";
      return { ok: true, action: input.action, message, status };
    }

    if (input.action === "pause") {
      resetRecordingAbort();
      await store.pause();
      const status = await store.getStatus(rawWsForStatus);
      return { ok: true, action: input.action, message: "Automatic recording paused immediately.", status };
    }

    if (input.action === "resume") {
      await store.resume();
      const status = await store.getStatus(rawWsForStatus);
      return { ok: true, action: input.action, message: "Automatic recording resumed (disabled periods are not backfilled).", status };
    }

    if (input.action === "set_weekly") {
      const enabled = Boolean(input.weeklyEnabled);
      await store.setWeeklyEnabled(enabled);
      const status = await store.getStatus(rawWsForStatus);
      return {
        ok: true,
        action: input.action,
        message: enabled ? "Weekly report generation enabled." : "Weekly report generation disabled.",
        status,
      };
    }

    if (input.action === "exclude_workspace") {
      if (!input.agentId) throw new Error("agentId is required to exclude a workspace.");
      const wsId = await resolveAgentWorkspace(input.agentId, paseo);
      await store.excludeWorkspace(wsId);
      const status = await store.getStatus(wsId);
      return { ok: true, action: input.action, message: "Workspace excluded from automatic recording.", status };
    }

    if (input.action === "include_workspace") {
      if (!input.agentId) throw new Error("agentId is required to re-include a workspace.");
      const wsId = await resolveAgentWorkspace(input.agentId, paseo);
      await store.includeWorkspace(wsId);
      const status = await store.getStatus(wsId);
      return { ok: true, action: input.action, message: "Workspace re-included for future recording.", status };
    }

    if (input.action === "delete_all") {
      if (input.confirm !== true) {
        const status = await store.getStatus(rawWsForStatus);
        return {
          ok: false,
          action: input.action,
          message: "Explicit confirmation is required to delete analytics data.",
          status,
        };
      }
      resetRecordingAbort();
      liveUsageCursors.clear();
      reconcileCursorState.clear();
      const deleted = await store.deleteAllData();
      const status = await store.getStatus(rawWsForStatus);
      if (!deleted.ok) {
        return {
          ok: false,
          action: input.action,
          message: deleted.error ?? "Analytics data deletion encountered storage errors; retry after resolving.",
          deletedRows: deleted.deletedRows,
          deletedReports: deleted.deletedReports,
          rotatedKey: deleted.rotatedKey,
          status,
        };
      }
      return {
        ok: true,
        action: input.action,
        message: "All analytics data and owned YYYY-Www.md reports deleted; analytics key rotated and workspace exclusions preserved. Re-enabling requires new consent.",
        deletedRows: deleted.deletedRows,
        deletedReports: deleted.deletedReports,
        rotatedKey: deleted.rotatedKey,
        status,
      };
    }

    if (input.action === "generate_weekly") {
      const ctrl = await store.getControlState();
      if (!ctrl.consentGrantedAt) {
        const status = await store.getStatus(rawWsForStatus);
        return { ok: false, action: input.action, message: "Enable recording consent before generating reports.", status };
      }
      const targetWeek = input.weekId ?? latestDueCompletedWeekId(now(), ctrl.consentGrantedAt);
      if (!targetWeek) {
        const status = await store.getStatus(rawWsForStatus);
        return { ok: false, action: input.action, message: "No completed eligible HKT week available yet.", status };
      }
      if (!isValidWeekId(targetWeek)) {
        const status = await store.getStatus(rawWsForStatus);
        return { ok: false, action: input.action, message: "Invalid weekId format (expected YYYY-Www).", status };
      }
      const currentNow = now();
      const { startMs, endMs } = hktWeekBounds(targetWeek);
      if (endMs > currentNow) {
        const status = await store.getStatus(rawWsForStatus);
        return { ok: false, action: input.action, message: "Cannot generate report for current or future week.", status };
      }
      const detailRetentionCutoff = currentNow - ANALYTICS_DETAIL_RETENTION_DAYS * DAY_MS;
      if (startMs < detailRetentionCutoff && (await store.hasWeeklyReport(targetWeek))) {
        const status = await store.getStatus(rawWsForStatus);
        return { ok: false, action: input.action, message: "Cannot overwrite retained report after 90-day detail expiration.", status };
      }
      if (ctrl.recordingEnabled && !recordingAbort.signal.aborted) {
        const combined = combineSignals(signal, recordingAbort.signal);
        try {
          await reconcileLocalProviders(store, combined.signal, {
            roots: effectiveRoots,
            cursorState: reconcileCursorState,
          });
        } catch {
          // Best-effort reconcile before manual report.
        } finally {
          combined.dispose();
        }
      }
      const generated = await generateWeeklyReport(targetWeek);
      const status = await store.getStatus(rawWsForStatus);
      return {
        ok: Boolean(generated),
        action: input.action,
        message: generated ? `Generated weekly report for ${generated.weekId}.` : "Report generation skipped.",
        generatedReport: generated,
        status,
      };
    }

    if (input.action === "reconcile_now") {
      await queueChain;
      const combined = combineSignals(signal, recordingAbort.signal);
      let res;
      try {
        res = await reconcileLocalProviders(store, combined.signal, {
          roots: effectiveRoots,
          cursorState: reconcileCursorState,
        });
      } finally {
        combined.dispose();
      }
      const status = await store.getStatus(rawWsForStatus);
      return {
        ok: true,
        action: input.action,
        message: `Reconciled ${res.unitsWritten} unit(s) across ${res.filesScanned} file(s).`,
        reconciledUnits: res.unitsWritten,
        status,
      };
    }

    const status = await store.getStatus(rawWsForStatus);
    return { ok: false, action: input.action, message: "Unsupported action.", status };
  };

  const handleReport = async (input: { weekId?: string }) => {
    if (input.weekId && !isValidWeekId(input.weekId)) {
      throw new Error("Invalid weekId format (expected YYYY-Www).");
    }
    return store.readWeeklyReport(input.weekId);
  };

  const handleSkillCosts = async ({ period }: AnalyticsSkillCostsInput) => {
    const ctrl = await store.getControlState();
    if (!ctrl.consentGrantedAt) throw new Error("Recording consent required.");
    const current = hktWeekId(now());
    const weekId = period === "previous" ? previousHktWeekId(current) : current;
    const { summary, trends } = await store.querySkillPerformance(weekId);
    return analyticsSkillCostsOutputSchema.parse({ weekId, ...summary, trends });
  };

  const runBackgroundReconcile = () =>
    enqueue(async (taskSignal) => {
      await reconcileLocalProviders(store, taskSignal, {
        roots: effectiveRoots,
        cursorState: reconcileCursorState,
      });
    });

  const startup = async () => {
    await store.initialize();
    await store.pruneRetention(now()).catch(() => {});
    const ctrl = await store.getControlState();
    if (ctrl.consentGrantedAt && ctrl.recordingEnabled && !signal.aborted && !recordingAbort.signal.aborted) {
      const combined = combineSignals(signal, recordingAbort.signal);
      try {
        await reconcileLocalProviders(store, combined.signal, {
          roots: effectiveRoots,
          cursorState: reconcileCursorState,
        });
      } catch {
        // Best-effort startup reconcile.
      } finally {
        combined.dispose();
      }
    }
    await checkWeeklyCatchup().catch((err) => store.recordError(err));
  };

  const flush = async () => {
    await queueChain;
  };

  const stop = () => {
    recordingAbort.abort();
    liveUsageCursors.clear();
    reconcileCursorState.clear();
    store.close();
  };

  return {
    store,
    startup,
    handleTurnBefore,
    handleTurnAfter,
    getStatus,
    handleControl,
    handleReport,
    handleSkillCosts,
    generateWeeklyReport,
    checkWeeklyCatchup,
    runBackgroundReconcile,
    flush,
    stop,
  };
}

export function registerAnalytics(
  server: PluginServerContext,
  signal: AbortSignal,
  options: AnalyticsOptions = {},
): () => void {
  const controller = createAnalyticsController(signal, options);

  server.handle(analyticsStatusRpc, controller.getStatus);
  server.handle(analyticsControlRpc, controller.handleControl);
  server.handle(analyticsReportRpc, controller.handleReport);
  server.handle(analyticsSkillCostsRpc, controller.handleSkillCosts);

  const releaseHooks: Array<() => void> = [];
  if (typeof server.addHook === "function") {
    releaseHooks.push(
      server.addHook("agent.turn.before", async ({ agent, turnId }) => {
        controller.handleTurnBefore(agent, turnId);
      }),
      server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
        void controller.handleTurnAfter(agent, turnId, outcome, context?.paseo);
      }),
    );
  } else if (typeof server.on === "function") {
    releaseHooks.push(
      server.on("agent.turn_started", ({ agent, turnId }) => {
        controller.handleTurnBefore(agent, turnId);
      }),
      server.on("agent.turn_ended", ({ agent, turnId, outcome }, context) => {
        void controller.handleTurnAfter(agent, turnId, outcome, context?.paseo);
      }),
    );
  }

  void controller.startup().catch(() => {});

  let reconcileTimer: ReturnType<typeof setInterval> | null = null;
  let weeklyTimer: ReturnType<typeof setInterval> | null = null;
  let alignedWeeklyTimeout: ReturnType<typeof setTimeout> | null = null;
  const nowFn = options.now ?? (() => Date.now());

  const scheduleClockAlignedWeekly = () => {
    if (signal.aborted || options.disableTimers) return;
    if (alignedWeeklyTimeout) clearTimeout(alignedWeeklyTimeout);
    const currentNow = nowFn();
    const nextDue = weeklyReportDueMs(hktWeekId(currentNow));
    const delayMs = nextDue - currentNow;
    // Schedule an exact clock-aligned trigger when the next Monday 09:00 UTC+8 is within 24h.
    if (delayMs > 0 && delayMs <= 24 * 60 * 60 * 1000) {
      alignedWeeklyTimeout = setTimeout(() => {
        if (signal.aborted) return;
        void controller.checkWeeklyCatchup().catch(() => {});
      }, delayMs + 50);
      alignedWeeklyTimeout.unref?.();
    }
  };

  if (!options.disableTimers) {
    reconcileTimer = setInterval(() => {
      if (signal.aborted) return;
      void controller.runBackgroundReconcile();
    }, options.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS);
    reconcileTimer.unref?.();

    weeklyTimer = setInterval(() => {
      if (signal.aborted) return;
      void controller.checkWeeklyCatchup().catch(() => {});
      scheduleClockAlignedWeekly();
    }, options.weeklyCheckIntervalMs ?? DEFAULT_WEEKLY_CHECK_INTERVAL_MS);
    weeklyTimer.unref?.();
    scheduleClockAlignedWeekly();
  }

  return () => {
    if (reconcileTimer) clearInterval(reconcileTimer);
    if (weeklyTimer) clearInterval(weeklyTimer);
    if (alignedWeeklyTimeout) clearTimeout(alignedWeeklyTimeout);
    for (const stopHook of releaseHooks) stopHook();
    controller.stop();
  };
}
