import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatHktTimestamp } from "../shared/profiler";
import type { ProfileSnapshot } from "../shared/profiler";

type ClientAccountingTotals = NonNullable<ProfileSnapshot["consumption"]>["sessionTotals"];
type ClientTurnConsumption = NonNullable<ProfileSnapshot["consumption"]>["byTurn"][number];
import {
  ActionButton,
  BadgeTag,
  MetricRow,
  SectionCard,
  StateBanner,
  coverageText,
  formatMetricValue,
  formatTokenCount,
  themeSuccessColor,
} from "./profiler-components";
import type { ProfilerTheme } from "./profiler-components";

function reasoningDisplay(totals: ClientAccountingTotals): {
  label: string;
  value: string;
  note: string | null;
} {
  const r = totals.reasoning.value;
  const o = totals.output.value;
  if (r === null) {
    return { label: "Reasoning", value: formatMetricValue(totals.reasoning), note: totals.reasoning.reason };
  }
  if (totals.reasoningIncludedInOutput === true && o !== null && r <= o) {
    const nonReasoning = totals.nonReasoningOutput.value ?? (o - r);
    return {
      label: "Reasoning (within output)",
      value: `${formatTokenCount(r)} of ${formatTokenCount(o)}`,
      note: `Non-reasoning output: ${formatTokenCount(nonReasoning)}`,
    };
  }
  return {
    label: "Reasoning",
    value: formatTokenCount(r),
    note: "Overlap with output unknown — shown separately (never stacked above output).",
  };
}

function AccountingCard({
  title,
  totals,
  provisional,
  compact,
  theme,
}: {
  title: string;
  totals: ClientAccountingTotals;
  provisional?: boolean;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const rInfo = reasoningDisplay(totals);
  const wVal = totals.cacheWrite.value;
  return (
    <SectionCard
      title={title}
      trailing={
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {provisional ? <BadgeTag text="Provisional" tone="warning" theme={theme} /> : null}
          {totals.isPartialSubtotal ? (
            <BadgeTag
              text={`Known subtotal (${totals.coveredUnits}/${totals.observedUnits})`}
              tone="warning"
              theme={theme}
            />
          ) : null}
        </View>
      }
      theme={theme}
    >
      {totals.isPartialSubtotal ? (
        <StateBanner
          tone="warning"
          title="Known subtotal"
          detail={`Covered ${totals.coveredUnits} of ${totals.observedUnits} units${totals.missingIntervals > 0 ? ` · ${totals.missingIntervals} missing interval(s)` : ""}.`}
          theme={theme}
        />
      ) : null}
      <MetricRow
        label="Combined (input + output)"
        value={formatMetricValue(totals.totalInputPlusOutput)}
        compact={compact}
        theme={theme}
        prominent
      />
      <MetricRow
        label="Total input"
        value={formatMetricValue(totals.input)}
        note={`Fresh input: ${formatMetricValue(totals.nonReadInput)} · Cached read: ${formatMetricValue(totals.cacheRead)}`}
        compact={compact}
        theme={theme}
        prominent
      />
      <MetricRow label="Output" value={formatMetricValue(totals.output)} compact={compact} theme={theme} prominent />
      {wVal !== null ? (
        <MetricRow
          label="Cache writes"
          value={formatTokenCount(wVal, totals.cacheWrite.quality === "estimated")}
          note={totals.cacheWrite.reason ?? "Shown separately; never added twice to total."}
          compact={compact}
          theme={theme}
        />
      ) : null}
      {totals.reasoning.value !== null || totals.reasoning.reason ? (
        <MetricRow label={rInfo.label} value={rInfo.value} note={rInfo.note} compact={compact} theme={theme} />
      ) : null}
      {totals.totalCostUsd.value !== null ? (
        <MetricRow
          label="Reported cost"
          value={formatMetricValue(totals.totalCostUsd)}
          note={`Scope: ${totals.totalCostUsd.scope} (separate from token reduction)`}
          compact={compact}
          theme={theme}
        />
      ) : null}
    </SectionCard>
  );
}

function TurnBarRow({
  turn,
  maxTokens,
  selected,
  onSelect,
  theme,
}: {
  turn: ClientTurnConsumption;
  maxTokens: number;
  selected: boolean;
  onSelect(): void;
  theme: ProfilerTheme;
}) {
  const nVal = turn.totals.nonReadInput.value ?? 0;
  const cVal = turn.totals.cacheRead.value ?? 0;
  const iKnown = turn.totals.nonReadInput.value !== null && turn.totals.cacheRead.value !== null;
  const oVal = turn.totals.output.value;
  const rInfo = reasoningDisplay(turn.totals);
  const inputWidthPct = maxTokens > 0 && iKnown ? Math.min(100, ((nVal + cVal) / maxTokens) * 100) : 0;
  const nSharePct = nVal + cVal > 0 ? (nVal / (nVal + cVal)) * 100 : 0;
  const cSharePct = nVal + cVal > 0 ? (cVal / (nVal + cVal)) * 100 : 0;
  const outputWidthPct = maxTokens > 0 && oVal !== null ? Math.min(100, (oVal / maxTokens) * 100) : 0;
  const reasoningWithinO =
    turn.totals.reasoningIncludedInOutput === true &&
    oVal !== null &&
    oVal > 0 &&
    turn.totals.reasoning.value !== null &&
    turn.totals.reasoning.value <= oVal;
  const rInsidePct = reasoningWithinO ? (turn.totals.reasoning.value! / oVal!) * 100 : 0;

  const summaryA11y = `${turn.label}: Fresh input ${formatMetricValue(turn.totals.nonReadInput)}, Cached read ${formatMetricValue(turn.totals.cacheRead)}, Output ${formatMetricValue(turn.totals.output)}, ${rInfo.label} ${rInfo.value}`;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={summaryA11y}
      accessibilityState={{ selected }}
      onPress={onSelect}
      style={{
        minHeight: 44,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface2,
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
          {turn.label}
          {turn.inferred ? " (inferred)" : ""}
        </Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          In {formatMetricValue(turn.totals.input)} · Out {formatMetricValue(turn.totals.output)}
        </Text>
      </View>

      {/* Stacked Fresh + Cached input bar */}
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          Input: Fresh {formatMetricValue(turn.totals.nonReadInput)} + Cached {formatMetricValue(turn.totals.cacheRead)}
        </Text>
        <View style={{ height: 8, borderRadius: 4, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
          {iKnown && inputWidthPct > 0 ? (
            <View style={{ height: 8, width: `${inputWidthPct}%`, flexDirection: "row" }}>
              {nSharePct > 0 ? <View style={{ height: 8, width: `${nSharePct}%`, backgroundColor: theme.colors.accent }} /> : null}
              {cSharePct > 0 ? <View style={{ height: 8, width: `${cSharePct}%`, backgroundColor: themeSuccessColor(theme) }} /> : null}
            </View>
          ) : null}
        </View>
      </View>

      {/* Separate Output bar — NEVER stacks Reasoning above Output */}
      <View style={{ gap: 4 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          Output: {formatMetricValue(turn.totals.output)}
          {reasoningWithinO ? ` (includes ${formatTokenCount(turn.totals.reasoning.value)} reasoning)` : ""}
        </Text>
        <View style={{ height: 8, borderRadius: 4, backgroundColor: theme.colors.surface1, overflow: "hidden" }}>
          {oVal !== null && outputWidthPct > 0 ? (
            <View style={{ height: 8, width: `${outputWidthPct}%`, backgroundColor: theme.colors.statusWarning, flexDirection: "row" }}>
              {reasoningWithinO && rInsidePct > 0 ? (
                <View style={{ height: 8, width: `${rInsidePct}%`, backgroundColor: theme.colors.statusDanger }} />
              ) : null}
            </View>
          ) : null}
        </View>
      </View>

      {turn.totals.reasoning.value !== null && !reasoningWithinO ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {rInfo.label}: {rInfo.value}
        </Text>
      ) : null}
    </Pressable>
  );
}

export function ProfilerConsumptionView({
  snapshot,
  isLoading = false,
  selectedModel,
  onSelectModel,
  selectedTurnId,
  onSelectTurn,
  onLoadMore,
  isLoadingMore,
  compact,
  theme,
}: {
  snapshot: ProfileSnapshot | null;
  isLoading?: boolean;
  selectedModel: string | null;
  onSelectModel(model: string | null): void;
  selectedTurnId: string | null;
  onSelectTurn(turnId: string | null): void;
  onLoadMore?(): void;
  isLoadingMore?: boolean;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const [rawShowDetails, setShowDetails] = useState(false);
  const showDetails = Boolean(rawShowDetails);

  const consumption = snapshot?.consumption;
  if (!consumption) {
    return (
      <StateBanner
        tone="info"
        title={isLoading ? "Loading consumption" : "Consumption unavailable"}
        detail={isLoading
          ? "Reading session accounting and per-turn totals…"
          : snapshot?.capabilities.nativeUsage.reason ?? "No consumption ledger is available for this snapshot."}
        theme={theme}
      />
    );
  }

  const activeModel = selectedModel
    ? consumption.byModel.find((entry) => entry.model === selectedModel) ?? null
    : null;
  const activeTotals = activeModel ? activeModel.totals : consumption.sessionTotals;
  const activeTurns = consumption.byTurn;
  const selectedTurn = selectedTurnId
    ? activeTurns.find((turn) => turn.turnId === selectedTurnId) ?? null
    : null;

  const maxTurnTokens = Math.max(
    1,
    ...activeTurns.map((turn) =>
      Math.max(
        (turn.totals.nonReadInput.value ?? 0) + (turn.totals.cacheRead.value ?? 0),
        turn.totals.output.value ?? 0
      )
    )
  );

  return (
    <View style={{ gap: 8 }}>
      {consumption.warnings.map((w, idx) => (
        <StateBanner
          key={`${w.code}-${idx}`}
          tone={w.severity === "error" ? "danger" : w.severity === "warning" ? "warning" : "info"}
          title={w.code}
          detail={w.message}
          theme={theme}
        />
      ))}

      {consumption.byModel.length > 0 || selectedModel !== null ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>Filter by model</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <ActionButton
              label="All models"
              selected={selectedModel === null}
              onPress={() => onSelectModel(null)}
              theme={theme}
            />
            {consumption.byModel.map((entry) => (
              <ActionButton
                key={entry.model}
                label={entry.provisional ? `${entry.model} (Provisional)` : entry.model}
                selected={selectedModel === entry.model}
                onPress={() => onSelectModel(selectedModel === entry.model ? null : entry.model)}
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}

      <AccountingCard
        title={activeModel ? `Model totals · ${activeModel.model}` : "Session totals"}
        totals={activeTotals}
        provisional={activeModel ? activeModel.provisional : consumption.provisional}
        compact={compact}
        theme={theme}
      />

      {consumption.unassignedSubtotal ? (
        <AccountingCard
          title="Unassigned subtotal"
          totals={consumption.unassignedSubtotal}
          provisional={consumption.provisional}
          compact={compact}
          theme={theme}
        />
      ) : null}

      <SectionCard title="Per-turn breakdown" theme={theme}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Fresh + cached input compared with output. Reasoning is never stacked above output.
        </Text>
        {activeTurns.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
            No completed turn records available for this selection.
          </Text>
        ) : (
          <View style={{ gap: 8 }}>
            {activeTurns.map((turn, idx) => (
              <TurnBarRow
                key={turn.turnId ?? `turn-${idx}`}
                turn={turn}
                maxTokens={maxTurnTokens}
                selected={Boolean(turn.turnId && turn.turnId === selectedTurnId)}
                onSelect={() => onSelectTurn(turn.turnId && turn.turnId === selectedTurnId ? null : turn.turnId)}
                theme={theme}
              />
            ))}
          </View>
        )}
        {snapshot?.nextCursor && onLoadMore ? (
          <ActionButton
            label={isLoadingMore ? "Loading more turns…" : "Load more turns"}
            disabled={isLoadingMore}
            onPress={onLoadMore}
            theme={theme}
          />
        ) : null}
      </SectionCard>

      {selectedTurn ? (
        <SectionCard title={`Turn details · ${selectedTurn.label}`} theme={theme}>
          <MetricRow
            label="Turn boundary"
            value={selectedTurn.inferred ? "Inferred interval" : "Explicit turn ID"}
            compact={compact}
            theme={theme}
          />
          <MetricRow
            label="Started (UTC+8)"
            value={selectedTurn.startedAt ? formatHktTimestamp(selectedTurn.startedAt) : "Not provided"}
            compact={compact}
            theme={theme}
          />
          <MetricRow
            label="Ended (UTC+8)"
            value={selectedTurn.endedAt ? formatHktTimestamp(selectedTurn.endedAt) : "Not provided"}
            compact={compact}
            theme={theme}
          />
          <MetricRow
            label="Source units"
            value={`${selectedTurn.totals.coveredUnits} / ${selectedTurn.totals.observedUnits}`}
            compact={compact}
            theme={theme}
          />
          <MetricRow
            label="Turn output"
            value={formatMetricValue(selectedTurn.totals.output)}
            compact={compact}
            theme={theme}
            prominent
          />
        </SectionCard>
      ) : null}

      <SectionCard
        title="Accounting & output details"
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <BadgeTag
              text={consumption.verified ? "Verified" : consumption.provisional ? "Provisional" : coverageText(consumption.sourceStatus === "available" ? "complete" : consumption.sourceStatus === "partial" ? "partial" : "unavailable")}
              tone={consumption.provisional ? "warning" : consumption.verified ? "success" : "neutral"}
              theme={theme}
            />
            <ActionButton
              label={showDetails ? "Hide details" : "Details"}
              accessibilityLabel={showDetails ? "Hide accounting details" : "Show accounting details"}
              onPress={() => setShowDetails((prev) => !prev)}
              theme={theme}
            />
          </View>
        }
        theme={theme}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {consumption.unitCount} source unit{consumption.unitCount === 1 ? "" : "s"} · {consumption.sourceStatus}
          {consumption.parserVersion ? ` · parser ${consumption.parserVersion}` : ""}
        </Text>
        {showDetails ? (
          <View style={{ gap: 8, paddingTop: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Visible output estimate (~4 chars/token; never an invented split of native output).
            </Text>
            {snapshot?.capabilities.timeline.status === "unavailable" || snapshot?.capabilities.timeline.status === "denied" ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Unavailable ({snapshot.capabilities.timeline.reason ?? "timeline unavailable"}).
              </Text>
            ) : (
              <>
                <MetricRow
                  label="Generated tool arguments"
                  value={formatTokenCount(consumption.visibleOutputEstimate.toolArgumentsTokens, true)}
                  compact={compact}
                  theme={theme}
                />
                <MetricRow
                  label="Assistant replies"
                  value={formatTokenCount(consumption.visibleOutputEstimate.assistantRepliesTokens, true)}
                  compact={compact}
                  theme={theme}
                />
                <MetricRow
                  label="Visible reasoning"
                  value={formatTokenCount(consumption.visibleOutputEstimate.reasoningTokens, true)}
                  compact={compact}
                  theme={theme}
                />
              </>
            )}
          </View>
        ) : null}
      </SectionCard>
    </View>
  );
}
