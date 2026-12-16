import {
  PROFILE_CONTEXT_PRESSURE_MIN_COMPACTIONS,
  PROFILE_INSTRUCTION_OVERHEAD_THRESHOLD_TOKENS,
  PROFILE_LARGE_RESULT_THRESHOLD_TOKENS,
  PROFILE_REPEATED_GENERATION_MIN_CALLS,
  PROFILE_REPEATED_GENERATION_THRESHOLD_TOKENS,
  PROFILER_RULE_VERSION,
} from "./profiler";
import type {
  ConfidenceLevel,
  ProfileScope,
  WasteFinding,
  WasteSummary,
} from "./profiler";
import type { AttributionResult, InternalSpan } from "./profiler-attribution";

export interface WasteDetectionOptions {
  scope: ProfileScope;
  largeResultThreshold?: number;
  repeatedGenerationThreshold?: number;
  repeatedGenerationMinCalls?: number;
  instructionOverheadThreshold?: number;
  contextPressureMinCompactions?: number;
}

const spanTokenSum = (spanIds: Iterable<string>, spanById: Map<string, InternalSpan>): number => {
  const seen = new Set<string>();
  let total = 0;
  for (const id of spanIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    total += spanById.get(id)?.estimatedTokens ?? 0;
  }
  return total;
};

/**
 * Detect waste candidates in chronological order within the selected scope.
 * Never flags hidden reasoning, high output alone, or unused command catalogs.
 */
export function detectWaste(
  attributionResult: AttributionResult,
  options: WasteDetectionOptions,
): WasteSummary {
  const largeThreshold = options.largeResultThreshold ?? PROFILE_LARGE_RESULT_THRESHOLD_TOKENS;
  const repeatGenThreshold = options.repeatedGenerationThreshold ?? PROFILE_REPEATED_GENERATION_THRESHOLD_TOKENS;
  const repeatGenMinCalls = options.repeatedGenerationMinCalls ?? PROFILE_REPEATED_GENERATION_MIN_CALLS;
  const instOverheadThreshold = options.instructionOverheadThreshold ?? PROFILE_INSTRUCTION_OVERHEAD_THRESHOLD_TOKENS;
  const compactionThreshold = options.contextPressureMinCompactions ?? PROFILE_CONTEXT_PRESSURE_MIN_COMPACTIONS;

  const spans = attributionResult.scopedSpans;
  const allSpans = attributionResult.allSpans;
  const spanById = new Map<string, InternalSpan>();
  for (const s of allSpans) spanById.set(s.id, s);

  const measuredFindings: WasteFinding[] = [];
  const unmeasuredFindings: WasteFinding[] = [];
  const totalScopedTokens = attributionResult.attribution.totalEstimatedTokens;

  // ---------------------------------------------------------------------------
  // 1. Duplicate read (resets on compaction or intervening possible mutation)
  // ---------------------------------------------------------------------------
  type ReadGroup = {
    first: InternalSpan;
    repeats: InternalSpan[];
    segmentIndex: number;
    resourceKey: string;
    rangeKey: string;
    contentDigest: string;
    skillName: string | null;
    toolName: string | null;
  };
  const activeReads = new Map<string, ReadGroup>();
  const completedDuplicateGroups: ReadGroup[] = [];

  const flushReads = (predicate?: (group: ReadGroup) => boolean) => {
    for (const [key, group] of [...activeReads.entries()]) {
      if (predicate && !predicate(group)) continue;
      if (group.repeats.length > 0) completedDuplicateGroups.push(group);
      activeReads.delete(key);
    }
  };

  let lastSegment = spans.length > 0 ? spans[0].segmentIndex : 0;
  for (const span of spans) {
    if (span.segmentIndex !== lastSegment) {
      flushReads();
      lastSegment = span.segmentIndex;
    }

    // Intervening possible mutation invalidates prior read baselines for that resource (or all if shell/unknown).
    if (span.spanRole === "tool_arg" && span.isMutation) {
      if (span.resourceKey) {
        flushReads((g) => g.resourceKey === span.resourceKey);
      } else {
        flushReads();
      }
      continue;
    }

    const isReadResult =
      span.spanRole === "tool_result" &&
      (span.category === "tool_file" || span.category === "tool_skill_body") &&
      span.resourceKey !== null &&
      !span.partial &&
      !span.isError &&
      span.estimatedTokens > 0 &&
      (span.toolDetailKind === "read" || span.category === "tool_skill_body");

    if (!isReadResult) continue;

    const range = span.rangeKey ?? "full";
    const key = `${span.segmentIndex}|${span.resourceKey}|${range}|${span.contentDigest}`;
    const existing = activeReads.get(key);
    if (existing) {
      existing.repeats.push(span);
    } else {
      activeReads.set(key, {
        first: span,
        repeats: [],
        segmentIndex: span.segmentIndex,
        resourceKey: span.resourceKey!,
        rangeKey: range,
        contentDigest: span.contentDigest,
        skillName: span.skillName,
        toolName: span.toolName,
      });
    }
  }
  flushReads();

  for (let i = 0; i < completedDuplicateGroups.length; i++) {
    const group = completedDuplicateGroups[i];
    const affectedSpanIds = group.repeats.map((s) => s.id);
    const affectedTokens = spanTokenSum(affectedSpanIds, spanById);
    const evidenceIds = [group.first.itemId, ...group.repeats.map((s) => s.itemId)];
    const label = group.skillName ? `skill ${group.skillName}` : group.toolName ?? "read";
    measuredFindings.push({
      id: `duplicate_read:${group.segmentIndex}:${i}`,
      ruleId: "duplicate_read",
      ruleVersion: PROFILER_RULE_VERSION,
      scope: options.scope,
      confidence: "high",
      measured: true,
      affectedTokens,
      overlapTokens: 0,
      matchedCount: group.repeats.length,
      evidenceIds,
      affectedSpanIds,
      firstEventId: group.first.itemId,
      repeatedEventIds: group.repeats.map((s) => s.itemId),
      toolName: group.toolName,
      skillName: group.skillName,
      turnId: group.repeats[0]?.turnId ?? group.first.turnId,
      title: group.skillName ? `Duplicate skill read (${group.skillName})` : `Duplicate read (${label})`,
      reason: `Complete identical result (${group.rangeKey}) observed ${group.repeats.length + 1} times in segment ${group.segmentIndex} without intervening mutation.`,
      limitations: ["Token volume is estimated from visible text; cache hit impact is not assumed."],
      suggestedAction: group.skillName
        ? "Reuse the already-loaded skill instructions within the same segment instead of re-reading SKILL.md."
        : "Reuse the prior read or request only changed line ranges.",
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Large result (>= 4,096 estimated tokens)
  // ---------------------------------------------------------------------------
  const largeGroups = new Map<string, InternalSpan[]>();
  for (const span of spans) {
    if (span.spanRole !== "tool_result") continue;
    if (span.estimatedTokens < largeThreshold) continue;
    const key = `${span.toolName ?? "unknown"}|${span.resourceKey ?? span.operationKey ?? span.id}`;
    const list = largeGroups.get(key) ?? [];
    list.push(span);
    largeGroups.set(key, list);
  }

  let largeIdx = 0;
  for (const list of largeGroups.values()) {
    const affectedSpanIds = list.map((s) => s.id);
    const affectedTokens = spanTokenSum(affectedSpanIds, spanById);
    const anyPartial = list.some((s) => s.partial);
    const first = list[0];
    const sharePct = totalScopedTokens > 0 ? Math.round((affectedTokens / totalScopedTokens) * 1000) / 10 : null;
    const limitations = ["Estimated via ceil(UTF-16 / 4); no assumed dollar or token savings."];
    if (anyPartial) {
      limitations.push("One or more results were truncated; size is a lower-bound observation.");
    }
    measuredFindings.push({
      id: `large_result:${largeIdx++}`,
      ruleId: "large_result",
      ruleVersion: PROFILER_RULE_VERSION,
      scope: options.scope,
      confidence: anyPartial ? "low" : "medium",
      measured: true,
      affectedTokens,
      overlapTokens: 0,
      matchedCount: list.length,
      evidenceIds: list.map((s) => s.itemId),
      affectedSpanIds,
      firstEventId: first.itemId,
      repeatedEventIds: list.slice(1).map((s) => s.itemId),
      toolName: first.toolName,
      skillName: first.skillName,
      turnId: first.turnId,
      title: `Large tool result (${first.toolName ?? "tool"})`,
      reason: `${list.length} result(s) reached >= ${largeThreshold} estimated tokens (${affectedTokens} total${sharePct !== null ? `, ${sharePct}% of visible segment` : ""}).`,
      limitations,
      suggestedAction: "Project required fields, filter before returning, or aggregate locally before sending to the model.",
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Retry loop (>= 2 consecutive failures of same operation + error class in one turn)
  // ---------------------------------------------------------------------------
  type CallEntry = {
    itemId: string;
    turnId: string;
    operationKey: string;
    toolName: string | null;
    errorClass: string | null;
    isError: boolean;
    isCanceled: boolean;
    isPollOrApproval: boolean;
    spanIds: string[];
  };
  const callsByItem = new Map<string, CallEntry>();
  const orderedCalls: CallEntry[] = [];
  for (const span of spans) {
    if (span.spanRole !== "tool_arg" && span.spanRole !== "tool_result") continue;
    let entry = callsByItem.get(span.itemId);
    if (!entry) {
      entry = {
        itemId: span.itemId,
        turnId: span.turnId ?? "__unknown_turn__",
        operationKey: span.operationKey ?? "unknown",
        toolName: span.toolName,
        errorClass: span.errorClass,
        isError: span.isError,
        isCanceled: span.isCanceled,
        isPollOrApproval: span.isPollOrApproval,
        spanIds: [],
      };
      callsByItem.set(span.itemId, entry);
      orderedCalls.push(entry);
    }
    entry.spanIds.push(span.id);
    if (span.isError) entry.isError = true;
    if (span.errorClass && !entry.errorClass) entry.errorClass = span.errorClass;
    if (span.isCanceled) entry.isCanceled = true;
    if (span.isPollOrApproval) entry.isPollOrApproval = true;
  }

  let retryIdx = 0;
  let i = 0;
  while (i < orderedCalls.length) {
    const startCall = orderedCalls[i];
    if (startCall.turnId === "__unknown_turn__" || !startCall.isError || !startCall.errorClass || startCall.isCanceled || startCall.isPollOrApproval) {
      i += 1;
      continue;
    }
    const run: CallEntry[] = [startCall];
    let j = i + 1;
    while (j < orderedCalls.length) {
      const next = orderedCalls[j];
      if (next.isCanceled || next.isPollOrApproval) {
        // Exempt polls/approvals/cancellations do not extend a retry loop.
        break;
      }
      if (
        next.isError &&
        next.turnId === startCall.turnId &&
        next.operationKey === startCall.operationKey &&
        next.errorClass === startCall.errorClass
      ) {
        run.push(next);
        j += 1;
      } else {
        break;
      }
    }
    if (run.length >= 2) {
      // Check if eventually recovered in the same turn with the same operation.
      let recovered = false;
      for (let k = j; k < orderedCalls.length; k++) {
        const later = orderedCalls[k];
        if (later.turnId !== startCall.turnId) break;
        if (later.operationKey === startCall.operationKey && !later.isError && !later.isCanceled) {
          recovered = true;
          break;
        }
      }
      const affectedSpanIds = run.flatMap((c) => c.spanIds);
      const affectedTokens = spanTokenSum(affectedSpanIds, spanById);
      const confidence: ConfidenceLevel = startCall.errorClass !== "tool_error" ? "high" : "medium";
      measuredFindings.push({
        id: `retry_loop:${retryIdx++}`,
        ruleId: "retry_loop",
        ruleVersion: PROFILER_RULE_VERSION,
        scope: options.scope,
        confidence,
        measured: true,
        affectedTokens,
        overlapTokens: 0,
        matchedCount: run.length,
        evidenceIds: run.map((c) => c.itemId),
        affectedSpanIds,
        firstEventId: run[0].itemId,
        repeatedEventIds: run.slice(1).map((c) => c.itemId),
        toolName: startCall.toolName,
        skillName: null,
        turnId: startCall.turnId === "__unknown_turn__" ? null : startCall.turnId,
        title: `Retry loop (${startCall.toolName ?? "tool"}: ${startCall.errorClass})`,
        reason: `${run.length} consecutive failures of ${startCall.operationKey} with error class "${startCall.errorClass}"${recovered ? " (eventually recovered)" : " (no recovery observed)"}.`,
        limitations: ["Excludes cancellations, approval waits, polls and known backoff."],
        suggestedAction: "Validate inputs before invoking or wrap repeated calls in a bounded retry helper.",
      });
    }
    i = j;
  }

  // ---------------------------------------------------------------------------
  // 4. Repeated generation (same complete tool arguments >= 256 tokens in >= 3 distinct calls)
  // ---------------------------------------------------------------------------
  const argGroups = new Map<string, InternalSpan[]>();
  for (const span of spans) {
    if (span.spanRole !== "tool_arg" || span.partial) continue;
    if (span.estimatedTokens < repeatGenThreshold) continue;
    const key = `${span.toolName ?? "unknown"}|${span.contentDigest}`;
    const list = argGroups.get(key) ?? [];
    list.push(span);
    argGroups.set(key, list);
  }

  let repeatGenIdx = 0;
  for (const list of argGroups.values()) {
    // Distinct calls only
    const distinct: InternalSpan[] = [];
    const seenItems = new Set<string>();
    for (const s of list) {
      if (seenItems.has(s.itemId)) continue;
      seenItems.add(s.itemId);
      distinct.push(s);
    }
    if (distinct.length < repeatGenMinCalls) continue;
    const subsequent = distinct.slice(1);
    const affectedSpanIds = subsequent.map((s) => s.id);
    const affectedTokens = spanTokenSum(affectedSpanIds, spanById);
    measuredFindings.push({
      id: `repeated_generation:${repeatGenIdx++}`,
      ruleId: "repeated_generation",
      ruleVersion: PROFILER_RULE_VERSION,
      scope: options.scope,
      confidence: "high",
      measured: true,
      affectedTokens,
      overlapTokens: 0,
      matchedCount: subsequent.length,
      evidenceIds: distinct.map((s) => s.itemId),
      affectedSpanIds,
      firstEventId: distinct[0].itemId,
      repeatedEventIds: subsequent.map((s) => s.itemId),
      toolName: distinct[0].toolName,
      skillName: distinct[0].skillName,
      turnId: subsequent[0]?.turnId ?? null,
      title: `Repeated argument generation (${distinct[0].toolName ?? "tool"})`,
      reason: `Identical tool arguments (>= ${repeatGenThreshold} tokens) generated across ${distinct.length} distinct calls; ${subsequent.length} subsequent call(s) counted.`,
      limitations: ["Counts subsequent argument spans only; status messages are excluded."],
      suggestedAction: "Extract repeated arguments into a parameterized helper or local script.",
    });
  }

  // ---------------------------------------------------------------------------
  // 5. Instruction overhead (identical proven injected blocks >= 256 tokens under distinct origins in one request)
  // ---------------------------------------------------------------------------
  const instGroups = new Map<string, InternalSpan[]>();
  for (const span of spans) {
    if (span.spanRole !== "instruction" || !span.requestId || span.partial) continue;
    if (span.estimatedTokens < instOverheadThreshold) continue;
    const reqKey = `${span.requestId}|${span.contentDigest}`;
    const list = instGroups.get(reqKey) ?? [];
    list.push(span);
    instGroups.set(reqKey, list);
  }

  let instIdx = 0;
  for (const list of instGroups.values()) {
    const byOrigin = new Map<string, InternalSpan>();
    for (const s of list) {
      const origin = s.origin ?? s.category;
      if (!byOrigin.has(origin)) byOrigin.set(origin, s);
    }
    if (byOrigin.size < 2) continue;
    const distinctOriginSpans = [...byOrigin.values()];
    const first = distinctOriginSpans[0];
    const repeats = distinctOriginSpans.slice(1);
    const affectedSpanIds = repeats.map((s) => s.id);
    const affectedTokens = spanTokenSum(affectedSpanIds, spanById);
    const origins = distinctOriginSpans.map((s) => s.origin ?? s.category).join(", ");
    measuredFindings.push({
      id: `instruction_overhead:${instIdx++}`,
      ruleId: "instruction_overhead",
      ruleVersion: PROFILER_RULE_VERSION,
      scope: options.scope,
      confidence: "high",
      measured: true,
      affectedTokens,
      overlapTokens: 0,
      matchedCount: repeats.length,
      evidenceIds: distinctOriginSpans.map((s) => s.itemId),
      affectedSpanIds,
      firstEventId: first.itemId,
      repeatedEventIds: repeats.map((s) => s.itemId),
      toolName: null,
      skillName: first.skillName,
      turnId: first.turnId,
      title: `Duplicate injected instruction block`,
      reason: `Identical proven instruction block (>= ${instOverheadThreshold} tokens) injected under distinct origins (${origins}) in the same request.`,
      limitations: ["Only proven injected blocks are checked; unused command catalogs and required checks are never flagged."],
      suggestedAction: "Consolidate duplicate instruction sources only after verifying precedence rules.",
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Context pressure (>= 2 successful compactions in one task, unmeasured)
  // ---------------------------------------------------------------------------
  if (attributionResult.attribution.compaction.count >= compactionThreshold) {
    const preCompactionSpans = [...allSpans]
      .filter((s) => s.segmentIndex < attributionResult.attribution.compaction.currentSegmentIndex)
      .sort((a, b) => b.estimatedTokens - a.estimatedTokens)
      .slice(0, 5);
    const limitations = ["Unmeasured context pressure signal; no causal attribution or savings estimate."];
    if (attributionResult.coverage.truncated) {
      limitations.push("Earlier segments were truncated by the 1,000-item scan cap.");
    }
    if (attributionResult.attribution.compaction.missingSummary) {
      limitations.push("Compaction replacement summary was not present in the canonical timeline.");
    }
    unmeasuredFindings.push({
      id: `context_pressure:0`,
      ruleId: "context_pressure",
      ruleVersion: PROFILER_RULE_VERSION,
      scope: options.scope,
      confidence: attributionResult.coverage.truncated ? "low" : "medium",
      measured: false,
      affectedTokens: null,
      overlapTokens: 0,
      matchedCount: attributionResult.attribution.compaction.count,
      evidenceIds: preCompactionSpans.map((s) => s.itemId),
      affectedSpanIds: [],
      firstEventId: preCompactionSpans[0]?.itemId ?? null,
      repeatedEventIds: preCompactionSpans.slice(1).map((s) => s.itemId),
      toolName: null,
      skillName: null,
      turnId: null,
      title: `Context pressure (${attributionResult.attribution.compaction.count} compactions)`,
      reason: `Observed ${attributionResult.attribution.compaction.count} successful compactions in this task.`,
      limitations,
      suggestedAction: "Inspect the largest pre-compaction spans to see whether filtering or smaller task splits reduce compaction churn.",
    });
  }

  // ---------------------------------------------------------------------------
  // Rank measured findings & compute deduplicated headline union + per-row overlap
  // ---------------------------------------------------------------------------
  measuredFindings.sort(
    (a, b) =>
      (b.affectedTokens ?? 0) - (a.affectedTokens ?? 0) ||
      b.matchedCount - a.matchedCount ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.id.localeCompare(b.id),
  );

  const coveredSpanIds = new Set<string>();
  for (const finding of measuredFindings) {
    let overlap = 0;
    const seenInFinding = new Set<string>();
    for (const spanId of finding.affectedSpanIds) {
      if (seenInFinding.has(spanId)) continue;
      seenInFinding.add(spanId);
      if (coveredSpanIds.has(spanId)) {
        overlap += spanById.get(spanId)?.estimatedTokens ?? 0;
      } else {
        coveredSpanIds.add(spanId);
      }
    }
    finding.overlapTokens = overlap;
  }

  const headlineUnionTokens = spanTokenSum(coveredSpanIds, spanById);

  return {
    ruleVersion: PROFILER_RULE_VERSION,
    headlineUnionTokens,
    measuredFindings,
    unmeasuredFindings,
    totalFindings: measuredFindings.length + unmeasuredFindings.length,
  };
}
