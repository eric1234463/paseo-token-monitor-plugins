import type { ContextBreakdown } from "../shared/context";
import {
  PROFILER_RULE_VERSION,
  PROFILER_SCHEMA_VERSION,
  formatHktTimestamp,
  makeMetric,
} from "../shared/profiler";
import type {
  CapabilityEntry,
  CategoryTotal,
  MetricRecord,
  ProfileScope,
  ProfileSnapshot,
  ProfileView,
  SkillAttribution,
  SpanCategory,
} from "../shared/profiler";
import type { SpeedReading } from "../shared/speed";
import { providerId } from "../shared/usage";

export function isNativeProfileSnapshot(value: unknown): value is ProfileSnapshot {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.snapshotId === "string" &&
    candidate.schemaVersion === PROFILER_SCHEMA_VERSION &&
    typeof candidate.overview === "object" &&
    candidate.overview !== null &&
    typeof candidate.capabilities === "object" &&
    candidate.capabilities !== null
  );
}

export function isLegacyContextBreakdown(value: unknown): value is ContextBreakdown {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    Array.isArray(candidate.parts) &&
    Array.isArray(candidate.skills) &&
    typeof candidate.estimatedTokens === "number" &&
    typeof candidate.usedSkillsCount === "number"
  );
}

function partToSpanCategory(part: ContextBreakdown["parts"][number]["part"]): { category: SpanCategory; label: string } {
  switch (part) {
    case "user":
      return { category: "user_input", label: "User input" };
    case "assistant":
      return { category: "assistant_unclassified", label: "Assistant replies" };
    case "reasoning":
      return { category: "visible_reasoning", label: "Visible reasoning" };
    case "tools":
      return { category: "tool_other", label: "Tool calls" };
    case "mcp":
      return { category: "tool_mcp", label: "MCP tools" };
    case "tasks":
      return { category: "assistant_progress", label: "Tasks" };
    case "other":
    default:
      return { category: "unattributed", label: "Other" };
  }
}

function unavailableMetric(unit: MetricRecord["unit"], reason: string, scope: MetricRecord["scope"] = "session"): MetricRecord {
  return makeMetric({
    value: null,
    unit,
    source: "unknown",
    scope,
    asOf: null,
    quality: "unknown",
    coverage: "unavailable",
    reason,
  });
}

function unavailableCapability(reason: string): CapabilityEntry {
  return {
    status: "unavailable",
    source: null,
    verified: false,
    provisional: false,
    reason,
  };
}

/**
 * Adapts existing `context.breakdown` and `usage.speed` RPC outputs into a `ProfileSnapshot`
 * while `profiler.query` is unavailable or falling back to legacy RPCs.
 */
export function adaptContextToProfileSnapshot(params: {
  agentId: string;
  providerSelection: string | null;
  model: string | null;
  breakdown?: ContextBreakdown | null;
  speed?: SpeedReading | null;
  view?: ProfileView;
  scope?: ProfileScope;
}): ProfileSnapshot {
  const { agentId, providerSelection, model, breakdown, speed } = params;
  const view = params.view ?? "overview";
  const scope = params.scope ?? "current_segment";
  const provider = providerSelection ? providerId(providerSelection) : null;
  const asOf = breakdown?.fetchedAt ?? speed?.completedAt ?? new Date().toISOString();
  const asOfHkt = formatHktTimestamp(asOf);

  const usedRaw = breakdown?.usedTokens ?? null;
  const maxRaw = breakdown?.maxTokens ?? null;
  const maxValid = maxRaw !== null && maxRaw > 0 ? maxRaw : null;
  const utilizationRaw = usedRaw !== null && maxValid !== null ? Math.min(100, (usedRaw / maxValid) * 100) : null;

  const categories: CategoryTotal[] = (breakdown?.parts ?? [])
    .filter((part) => part.tokens > 0)
    .map((part) => {
      const mapped = partToSpanCategory(part.part);
      const matchingTools = (breakdown?.topTools ?? [])
        .filter((tool) => {
          const isMcp = tool.name.toLowerCase().startsWith("mcp__") || tool.name.toLowerCase().startsWith("mcp-");
          return part.part === "mcp" ? isMcp : part.part === "tools" ? !isMcp : false;
        })
        .map((tool) => ({
          name: tool.name,
          transport: (part.part === "mcp" ? "mcp" : "builtin") as "mcp" | "builtin",
          tokens: tool.tokens,
          spanCount: tool.calls,
          sharePct: tool.sharePct,
          eventIds: [],
        }));
      return {
        category: mapped.category,
        label: mapped.label,
        tokens: part.tokens,
        spanCount: part.items,
        sharePct: part.sharePct,
        partialCount: 0,
        tools: matchingTools,
        eventIds: [],
      };
    });

  const skills: SkillAttribution[] = (breakdown?.skills ?? []).map((skill) => ({
    name: skill.name,
    available: breakdown?.skillsAvailable ?? false,
    invoked: skill.signals.toolCall || skill.signals.slashMention,
    read: skill.signals.read || skill.reads > 0,
    injected: false,
    metadataTokens: skill.metadataTokens,
    readBodyTokens: skill.contentTokens,
    injectedBodyTokens: null,
    readCount: skill.reads,
    transport: null,
  }));

  const fallbackReason = "Native session profiler RPC is not connected; showing timeline and live RPC fallback.";
  const unmeasuredReads = breakdown?.unmeasuredSkillReads ?? 0;

  return {
    snapshotId: `interim-${agentId || "none"}-${asOf}`,
    schemaVersion: PROFILER_SCHEMA_VERSION,
    ruleVersion: PROFILER_RULE_VERSION,
    agentId,
    view,
    scope,
    asOf,
    asOfHkt,
    capabilities: {
      window: usedRaw !== null
        ? { status: "available", source: "acp_usage", verified: true, provisional: false, reason: null }
        : unavailableCapability("Provider did not report window occupancy."),
      nativeUsage: provider === null
        ? { status: "unsupported", source: null, verified: false, provisional: false, reason: "Unsupported or unknown provider." }
        : unavailableCapability(fallbackReason),
      timeline: breakdown
        ? { status: breakdown.truncated ? "partial" : "available", source: "timeline", verified: false, provisional: false, reason: breakdown.truncated ? `Latest ${breakdown.itemCount} items scanned.` : null }
        : unavailableCapability("Timeline breakdown unavailable."),
      commands: breakdown?.skillsAvailable
        ? { status: "available", source: "commands", verified: false, provisional: false, reason: null }
        : unavailableCapability("Command metadata unavailable."),
      persistence: { status: "unavailable", source: null, verified: false, provisional: false, reason: "Workspace persistence requires native profiler backend." },
    },
    coverage: {
      status: breakdown ? (breakdown.truncated ? "partial" : "complete") : "unavailable",
      scannedItems: breakdown?.itemCount ?? 0,
      maxItems: 1_000,
      truncated: breakdown?.truncated ?? false,
      missingSummary: false,
      unknownBoundary: true,
      incompletePages: false,
      compactionsCount: 0,
    },
    warnings: [],
    overview: {
      window: {
        used: makeMetric({
          value: usedRaw,
          unit: "tokens",
          source: usedRaw !== null ? "acp_usage" : "unknown",
          scope: "window",
          asOf: breakdown?.fetchedAt ?? null,
          quality: usedRaw !== null ? "reported" : "unknown",
          coverage: usedRaw !== null ? "complete" : "unavailable",
          reason: usedRaw !== null ? null : "Provider did not report window usage.",
        }),
        max: makeMetric({
          value: maxValid,
          unit: "tokens",
          source: maxValid !== null ? "acp_usage" : "unknown",
          scope: "window",
          asOf: breakdown?.fetchedAt ?? null,
          quality: maxValid !== null ? "reported" : "unknown",
          coverage: maxValid !== null ? "complete" : "unavailable",
          reason: maxValid !== null ? null : "Window maximum not provided.",
        }),
        utilizationPct: makeMetric({
          value: utilizationRaw,
          unit: "percent",
          source: utilizationRaw !== null ? "derived" : "unknown",
          scope: "window",
          asOf: breakdown?.fetchedAt ?? null,
          quality: utilizationRaw !== null ? "derived" : "unknown",
          coverage: utilizationRaw !== null ? "complete" : "unavailable",
          reason: utilizationRaw !== null ? null : "Requires positive reported window max.",
        }),
        stale: false,
        staleReason: null,
        visibleEstimateFallback: breakdown
          ? makeMetric({
              value: breakdown.estimatedTokens,
              unit: "tokens",
              source: "timeline",
              scope: "segment",
              asOf: breakdown.fetchedAt,
              quality: "estimated",
              coverage: breakdown.truncated ? "partial" : "complete",
            })
          : null,
        asOf: breakdown?.fetchedAt ?? null,
      },
      lastTurnOutput: makeMetric({
        value: typeof speed?.outputTokens === "number" && Number.isSafeInteger(speed.outputTokens) && speed.outputTokens >= 0
          ? speed.outputTokens
          : null,
        unit: "tokens",
        source: speed?.completedAt ? "native_log" : "unknown",
        scope: "turn",
        asOf: speed?.completedAt ?? null,
        quality: speed?.completedAt ? "reported" : "unknown",
        coverage: speed?.completedAt ? "complete" : "unavailable",
        reason: speed?.status === "running"
          ? "Turn running; showing last completed turn when available."
          : speed?.completedAt
            ? null
            : "No completed turn output reported.",
      }),
      sessionOutput: unavailableMetric("tokens", fallbackReason, "session"),
      topFinding: null,
      model,
      provider,
      asOf,
      asOfHkt,
    },
    context: breakdown
      ? {
          scope,
          totalEstimatedTokens: breakdown.estimatedTokens,
          catalogEstimatedTokens: breakdown.skillMetadataTokens,
          reportedMinusVisible: {
            value: null,
            aligned: false,
            negativeWarning: false,
            reason: breakdown.truncated
              ? "Hidden on truncated scan."
              : usedRaw === null || maxValid === null
                ? "Requires aligned reported window usage."
                : "Alignment and compaction boundary unknown in legacy fallback.",
          },
          skippedBinaryCount: 0,
          skippedModalityCount: 0,
          partialSpanCount: unmeasuredReads,
          unknownResultCount: unmeasuredReads,
          categories,
          skills,
          compaction: {
            count: 0,
            failedCount: 0,
            pendingCount: 0,
            currentSegmentIndex: 0,
            missingSummary: false,
            unknownBoundary: true,
          },
          heuristicNote:
            "Fallback estimate from context.breakdown (~4 chars/token; part rows cap each item at 20,000 chars). Native profiler expands full attribution and compaction segmentation.",
        }
      : undefined,
    rows: [],
    nextCursor: null,
    totalRows: 0,
  };
}
