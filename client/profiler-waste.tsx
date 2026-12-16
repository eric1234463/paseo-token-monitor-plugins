import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  ProfileSnapshot,
  SpanRecord,
  WasteFinding,
  WasteRuleId,
} from "../shared/profiler";
import {
  ActionButton,
  BadgeTag,
  MetricRow,
  SectionCard,
  StateBanner,
  confidenceText,
  formatTokenCount,
} from "./profiler-components";
import type { ProfilerTheme } from "./profiler-components";

const ruleLabels: Record<WasteRuleId, string> = {
  duplicate_read: "Duplicate read",
  large_result: "Large result",
  retry_loop: "Retry loop",
  repeated_generation: "Repeated generation",
  instruction_overhead: "Instruction overhead",
  context_pressure: "Context pressure",
};

function confidenceTone(confidence: WasteFinding["confidence"]): "success" | "warning" | "neutral" {
  if (confidence === "high") return "success";
  if (confidence === "medium") return "warning";
  return "neutral";
}

function FindingEventRef({
  label,
  eventId,
  spansById,
  theme,
}: {
  label: string;
  eventId: string;
  spansById: Map<string, SpanRecord>;
  theme: ProfilerTheme;
}) {
  const span = spansById.get(eventId);
  return (
    <View style={{ padding: 8, borderRadius: 6, backgroundColor: theme.colors.surface1, gap: 4 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
          {label}: {span ? span.previewLabel : eventId}
        </Text>
        {span ? (
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {formatTokenCount(span.estimatedTokens, true)} tokens
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {span
          ? `Ref ${span.itemId} · ${span.turnId ? `Turn ${span.turnId}` : `Segment ${span.segmentIndex}`}${span.toolName ? ` · ${span.toolName}` : ""}${span.partial ? " · partial" : ""}`
          : `Local event reference ${eventId} (timeline navigation unavailable)`}
      </Text>
    </View>
  );
}

function WasteFindingCard({
  finding,
  expanded,
  onToggle,
  spansById,
  theme,
}: {
  finding: WasteFinding;
  expanded: boolean;
  onToggle(): void;
  spansById: Map<string, SpanRecord>;
  theme: ProfilerTheme;
}) {
  const affectedLabel = finding.measured && finding.affectedTokens !== null
    ? `${formatTokenCount(finding.affectedTokens, true)} tokens`
    : "Unmeasured";

  return (
    <View
      style={{
        padding: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: expanded ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface2,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>{finding.title}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {ruleLabels[finding.ruleId]} · {finding.matchedCount} match{finding.matchedCount === 1 ? "" : "es"}
            {finding.toolName ? ` · ${finding.toolName}` : ""}
            {finding.skillName ? ` · skill:${finding.skillName}` : ""}
          </Text>
        </View>
        <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
          {affectedLabel}
        </Text>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <BadgeTag text={confidenceText(finding.confidence)} tone={confidenceTone(finding.confidence)} theme={theme} />
        <BadgeTag text={finding.scope === "current_segment" ? "Current segment" : "Scanned history"} theme={theme} />
        {finding.overlapTokens > 0 ? (
          <BadgeTag text={`Overlap ${formatTokenCount(finding.overlapTokens, true)}`} tone="warning" theme={theme} />
        ) : null}
      </View>

      <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>{finding.reason}</Text>
      <Text style={{ color: theme.colors.accent, fontSize: 14, fontWeight: "600" }}>
        Suggested fix: {finding.suggestedAction}
      </Text>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${expanded ? "Hide" : "Open"} evidence for ${finding.title}`}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{
          minHeight: 44,
          paddingHorizontal: 12,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {expanded ? "Hide evidence" : "Open evidence"}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 8 }}>
          {finding.limitations.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Limitations: {finding.limitations.join(" · ")}
            </Text>
          ) : null}
          {finding.firstEventId ? (
            <FindingEventRef label="First event" eventId={finding.firstEventId} spansById={spansById} theme={theme} />
          ) : null}
          {finding.repeatedEventIds.map((eventId, idx) => (
            <FindingEventRef
              key={`${eventId}-${idx}`}
              label={`Repeated #${idx + 1}`}
              eventId={eventId}
              spansById={spansById}
              theme={theme}
            />
          ))}
          {!finding.firstEventId && finding.repeatedEventIds.length === 0 ? (
            finding.evidenceIds.length > 0 ? (
              finding.evidenceIds.map((eventId, idx) => (
                <FindingEventRef
                  key={`${eventId}-${idx}`}
                  label={`Evidence #${idx + 1}`}
                  eventId={eventId}
                  spansById={spansById}
                  theme={theme}
                />
              ))
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                No local event references attached to this finding.
              </Text>
            )
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function ProfilerWasteView({
  snapshot,
  isLoading = false,
  expandedFindingId,
  onToggleFinding,
  compact,
  theme,
}: {
  snapshot: ProfileSnapshot | null;
  isLoading?: boolean;
  expandedFindingId: string | null;
  onToggleFinding(findingId: string | null): void;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const [rawRuleFilter, setRuleFilter] = useState<WasteRuleId | "all">("all");
  const [rawToolFilter, setToolFilter] = useState<string>("all");
  const ruleFilter: WasteRuleId | "all" =
    typeof rawRuleFilter === "string" && (rawRuleFilter === "all" || rawRuleFilter in ruleLabels)
      ? rawRuleFilter
      : "all";
  const toolFilter = typeof rawToolFilter === "string" ? rawToolFilter : "all";

  const waste = snapshot?.waste;
  if (!waste) {
    return (
      <StateBanner
        tone="info"
        title={isLoading ? "Loading waste findings" : "Waste analysis unavailable"}
        detail={isLoading
          ? "Evaluating duplicate reads, large results, retries and overhead…"
          : snapshot?.capabilities.nativeUsage.reason ?? "Waste detection requires a native profiler snapshot."}
        theme={theme}
      />
    );
  }

  const spansById = new Map<string, SpanRecord>();
  for (const row of snapshot?.rows ?? []) {
    if (row.kind === "span") {
      spansById.set(row.span.id, row.span);
      spansById.set(row.span.itemId, row.span);
    }
  }

  const allFindings = [...waste.measuredFindings, ...waste.unmeasuredFindings];
  const presentRules = Array.from(new Set(allFindings.map((f) => f.ruleId)));
  const presentTools = Array.from(new Set(allFindings.map((f) => f.toolName).filter((t): t is string => Boolean(t))));

  const matchesFilter = (finding: WasteFinding) =>
    (ruleFilter === "all" || finding.ruleId === ruleFilter) &&
    (toolFilter === "all" || finding.toolName === toolFilter);

  const measured = waste.measuredFindings.filter(matchesFilter);
  const unmeasured = waste.unmeasuredFindings.filter(matchesFilter);

  return (
    <View style={{ gap: 8 }}>
      <SectionCard
        title="Waste summary"
        trailing={<BadgeTag text={`${waste.totalFindings} finding${waste.totalFindings === 1 ? "" : "s"}`} theme={theme} />}
        theme={theme}
      >
        <MetricRow
          label="Deduplicated affected volume"
          value={waste.headlineUnionTokens > 0 ? `${formatTokenCount(waste.headlineUnionTokens, true)} tokens` : "0 tokens"}
          note={`Rules ${waste.ruleVersion} · Deduplicates overlapping spans across rules; never multiplies by assumed future calls.`}
          compact={compact}
          theme={theme}
          prominent
        />
      </SectionCard>

      {presentRules.length > 0 || presentTools.length > 0 ? (
        <SectionCard title="Filter findings" theme={theme}>
          {presentRules.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                label="All rules"
                selected={ruleFilter === "all"}
                onPress={() => setRuleFilter("all")}
                theme={theme}
              />
              {presentRules.map((rule) => (
                <ActionButton
                  key={rule}
                  label={ruleLabels[rule]}
                  selected={ruleFilter === rule}
                  onPress={() => setRuleFilter(ruleFilter === rule ? "all" : rule)}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}
          {presentTools.length > 0 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionButton
                label="All tools"
                selected={toolFilter === "all"}
                onPress={() => setToolFilter("all")}
                theme={theme}
              />
              {presentTools.map((tool) => (
                <ActionButton
                  key={tool}
                  label={tool}
                  selected={toolFilter === tool}
                  onPress={() => setToolFilter(toolFilter === tool ? "all" : tool)}
                  theme={theme}
                />
              ))}
            </View>
          ) : null}
        </SectionCard>
      ) : null}

      {measured.length === 0 && unmeasured.length === 0 ? (
        <StateBanner
          tone="info"
          title="No matching patterns"
          detail={
            allFindings.length === 0
              ? "No waste patterns flagged in this scope."
              : "No findings match the selected rule or tool filter."
          }
          theme={theme}
        />
      ) : null}

      {measured.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>
            Measured findings ({measured.length})
          </Text>
          {measured.map((finding) => (
            <WasteFindingCard
              key={finding.id}
              finding={finding}
              expanded={expandedFindingId === finding.id}
              onToggle={() => onToggleFinding(expandedFindingId === finding.id ? null : finding.id)}
              spansById={spansById}
              theme={theme}
            />
          ))}
        </View>
      ) : null}

      {unmeasured.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>
            Unmeasured findings ({unmeasured.length})
          </Text>
          {unmeasured.map((finding) => (
            <WasteFindingCard
              key={finding.id}
              finding={finding}
              expanded={expandedFindingId === finding.id}
              onToggle={() => onToggleFinding(expandedFindingId === finding.id ? null : finding.id)}
              spansById={spansById}
              theme={theme}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}
