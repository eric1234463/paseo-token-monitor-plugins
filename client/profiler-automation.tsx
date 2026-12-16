import { TextInput } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  AutomationKind,
  AutomationRecommendation,
  DirectionalLabel,
  ProfileConsentInput,
  ProfileDeleteDataInput,
  ProfileSnapshot,
  ProfileTaskLabelInput,
  TaskOutcome,
} from "../shared/profiler";

type ClientComparisonResult = NonNullable<ProfileSnapshot["automation"]>["comparisons"][number];
import {
  ActionButton,
  BadgeTag,
  MetricRow,
  SectionCard,
  StateBanner,
  confidenceText,
  formatMetricValue,
  formatTokenCount,
} from "./profiler-components";
import type { ProfilerTheme } from "./profiler-components";

const kindLabels: Record<AutomationKind, string> = {
  filter: "Filter",
  cli: "CLI helper",
  skill_update: "Skill update",
  review_sequence: "Review sequence",
};

const directionalText: Record<DirectionalLabel, string> = {
  improved: "Improved (observational)",
  regressed: "Regressed",
  neutral: "No material difference",
  insufficient_samples: "Insufficient samples (<5 successes)",
  suppressed: "Comparison suppressed",
};

function RecommendationCard({
  rec,
  expanded,
  onToggle,
  compact,
  theme,
}: {
  rec: AutomationRecommendation;
  expanded: boolean;
  onToggle(): void;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const effectiveKind: AutomationKind = rec.hasStructuredDependency ? rec.kind : "review_sequence";
  return (
    <View
      style={{
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: expanded ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface2,
        gap: 6,
      }}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            {rec.steps.map((s) => s.operation).join(" → ") || rec.signatureKey}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
            {rec.occurrenceCount} occurrence{rec.occurrenceCount === 1 ? "" : "s"} across {rec.distinctSessions} session{rec.distinctSessions === 1 ? "" : "s"} · median {rec.medianCalls} calls
          </Text>
        </View>
        <BadgeTag text={kindLabels[effectiveKind]} tone={effectiveKind === "review_sequence" ? "warning" : "accent"} theme={theme} />
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <BadgeTag
          text={confidenceText(rec.confidence)}
          tone={rec.confidence === "high" ? "success" : rec.confidence === "medium" ? "warning" : "neutral"}
          theme={theme}
        />
        <BadgeTag text={rec.scope === "local_hint" ? "Local hint" : "Recurring"} theme={theme} />
      </View>

      <MetricRow
        label="Repeated span volume"
        value={`${formatTokenCount(rec.repeatedSpanTokens, true)} tokens`}
        compact={compact}
        theme={theme}
      />
      <MetricRow
        label="Argument vs return volume"
        value={`args ${formatTokenCount(rec.argumentTokens, true)} · returns ${formatTokenCount(rec.returnTokens, true)}`}
        note="Reported separately; does not estimate eliminated model requests from tool count alone."
        compact={compact}
        theme={theme}
      />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${expanded ? "Hide" : "Expand"} trace for ${rec.signatureKey}`}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{
          minHeight: 40,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.surface1,
          justifyContent: "center",
          alignItems: "center",
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {expanded ? "Hide trace & safeguards" : "Expand trace & safeguards"}
        </Text>
      </Pressable>

      {expanded ? (
        <View style={{ gap: 6, paddingTop: 4 }}>
          {rec.steps.map((step, idx) => (
            <View key={`${step.signature}-${idx}`} style={{ padding: 6, borderRadius: 4, backgroundColor: theme.colors.surface1, gap: 2 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 11, fontWeight: "600" }}>
                Step {idx + 1}: {step.toolFamily}.{step.operation}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                Slots: {step.slots.join(", ") || "none"} · Result shape: {step.resultShape}
              </Text>
            </View>
          ))}
          {rec.proposedInputSlots.length > 0 ? (
            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
              Proposed input slots: {rec.proposedInputSlots.join(", ")}
            </Text>
          ) : null}
          {rec.minimalResultFields.length > 0 ? (
            <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
              Minimal result fields: {rec.minimalResultFields.join(", ")}
            </Text>
          ) : null}
          {rec.decisionsLeftToModel.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Decisions left to model: {rec.decisionsLeftToModel.join(" · ")}
            </Text>
          ) : null}
          <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
            Safeguards (advisory only — never auto-executed or installed): {rec.reviewChecklist.length > 0 ? rec.reviewChecklist.join(" · ") : "Review permissions, freshness, and error handling before implementing."}
          </Text>
          {rec.missingCoverage.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Missing coverage: {rec.missingCoverage.join(" · ")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ComparisonCard({
  comparison,
  compact,
  theme,
}: {
  comparison: ClientComparisonResult;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const { baseline, candidate } = comparison;
  const suppressed = comparison.directionalLabel === "suppressed" || comparison.endorsementWithheld;
  return (
    <SectionCard
      title={`${comparison.taskClass} · ${comparison.model}`}
      trailing={
        <BadgeTag
          text={directionalText[comparison.directionalLabel]}
          tone={
            comparison.directionalLabel === "improved" && !suppressed
              ? "success"
              : comparison.directionalLabel === "regressed" || suppressed
                ? "warning"
                : "neutral"
          }
          theme={theme}
        />
      }
      theme={theme}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
        {comparison.provider} · scope {comparison.scope} · band {comparison.workloadBand}
      </Text>
      {comparison.suppressionReasons.length > 0 ? (
        <StateBanner
          tone="warning"
          title={comparison.endorsementWithheld ? "Endorsement withheld" : "Comparison note"}
          detail={comparison.suppressionReasons.join(" · ")}
          theme={theme}
        />
      ) : null}
      <MetricRow
        label={`Baseline (${baseline.workflowVersion})`}
        value={`${baseline.successes}/${baseline.attempts} ok · ${formatMetricValue(baseline.tokensPerSuccess)} / success`}
        note={`I ${formatMetricValue(baseline.inputPerSuccess)} · C ${formatMetricValue(baseline.cacheReadPerSuccess)} · N ${formatMetricValue(baseline.nonReadInputPerSuccess)} · O ${formatMetricValue(baseline.outputPerSuccess)} · failures ${baseline.failures} · excluded ${baseline.excludedUnknown + baseline.excludedIncomplete}`}
        compact={compact}
        theme={theme}
      />
      <MetricRow
        label={`Candidate (${candidate.workflowVersion})`}
        value={`${candidate.successes}/${candidate.attempts} ok · ${formatMetricValue(candidate.tokensPerSuccess)} / success`}
        note={`I ${formatMetricValue(candidate.inputPerSuccess)} · C ${formatMetricValue(candidate.cacheReadPerSuccess)} · N ${formatMetricValue(candidate.nonReadInputPerSuccess)} · O ${formatMetricValue(candidate.outputPerSuccess)} · failures ${candidate.failures} · excluded ${candidate.excludedUnknown + candidate.excludedIncomplete}`}
        compact={compact}
        theme={theme}
      />
      <MetricRow
        label="Token reduction"
        value={
          comparison.directionalLabel === "suppressed" || comparison.reductionPct === null
            ? "Unavailable / suppressed"
            : `${comparison.reductionPct.toFixed(1)}%`
        }
        note={comparison.observationalNote}
        compact={compact}
        theme={theme}
      />
    </SectionCard>
  );
}

export function ProfilerAutomationView({
  agentId,
  snapshot,
  isLoading = false,
  onSetConsent,
  onSetTaskLabel,
  onDeleteData,
  actionPending,
  actionMessage,
  actionError,
  compact,
  theme,
}: {
  agentId: string;
  snapshot: ProfileSnapshot | null;
  isLoading?: boolean;
  onSetConsent?(input: ProfileConsentInput): Promise<void>;
  onSetTaskLabel?(input: ProfileTaskLabelInput): Promise<void>;
  onDeleteData?(input: ProfileDeleteDataInput): Promise<void>;
  actionPending?: boolean;
  actionMessage?: string | null;
  actionError?: string | null;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const [rawExpandedTrace, setExpandedTrace] = useState<string | null>(null);
  const [rawTaskClass, setTaskClass] = useState("general");
  const [rawWorkflowVersion, setWorkflowVersion] = useState("v1");
  const [rawOutcome, setOutcome] = useState<TaskOutcome>("success");
  const [childrenText, setChildrenText] = useState("");
  const [rawChecksPassed, setChecksPassed] = useState<boolean>(true);

  const expandedTraceId = typeof rawExpandedTrace === "string" ? rawExpandedTrace : null;
  const taskClass = typeof rawTaskClass === "string" ? rawTaskClass : "general";
  const workflowVersion = typeof rawWorkflowVersion === "string" ? rawWorkflowVersion : "v1";
  const outcome: TaskOutcome = rawOutcome === "failure" || rawOutcome === "unknown" ? rawOutcome : "success";
  const checksPassed = typeof rawChecksPassed === "boolean" ? rawChecksPassed : true;

  const automation = snapshot?.automation;
  if (!automation) {
    return (
      <StateBanner
        tone="info"
        title={isLoading ? "Loading automation discovery" : "Automation discovery unavailable"}
        detail={isLoading
          ? "Checking local hints and workspace opt-in summaries…"
          : snapshot?.capabilities.persistence.reason ?? snapshot?.capabilities.nativeUsage.reason ?? "Automation discovery requires a native profiler snapshot."}
        theme={theme}
      />
    );
  }

  const persistenceBlocked = !automation.persistenceAvailable;

  return (
    <View style={{ gap: 10 }}>
      <SectionCard
        title="Workspace analysis & privacy"
        trailing={
          <BadgeTag
            text={
              persistenceBlocked
                ? "Private storage unavailable"
                : automation.optInEnabled
                  ? "Opted in"
                  : "Memory-only"
            }
            tone={persistenceBlocked ? "warning" : automation.optInEnabled ? "success" : "neutral"}
            theme={theme}
          />
        }
        theme={theme}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {automation.optInEnabled
            ? `Workspace opt-in enabled · rolling ${automation.windowDays}-day window · ${automation.sampledSessionCount} sampled session(s).`
            : "Default is memory-only for the current session. Cross-session discovery is opt-in per workspace."}
          {automation.incompleteHistory ? " Incomplete session histories marked." : ""}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
          Stores only keyed digests, allowlisted read shapes, anonymous task/version IDs, counters and timestamps — never raw paths, prompts, code, arguments, credentials or error bodies.
        </Text>

        {actionError ? <StateBanner tone="danger" title="Action failed" detail={actionError} theme={theme} /> : null}
        {actionMessage ? <StateBanner tone="info" title="Updated" detail={actionMessage} theme={theme} /> : null}

        <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 8 }}>
          {onSetConsent ? (
            <ActionButton
              label={automation.optInEnabled ? "Opt out & delete saved summaries" : "Enable workspace opt-in"}
              tone={automation.optInEnabled ? "danger" : "accent"}
              disabled={Boolean(actionPending) || (persistenceBlocked && !automation.optInEnabled)}
              onPress={() => {
                void onSetConsent({ agentId, optIn: !automation.optInEnabled });
              }}
              theme={theme}
            />
          ) : null}
          {onDeleteData ? (
            <ActionButton
              label="Clear saved analysis"
              tone="danger"
              disabled={Boolean(actionPending) || persistenceBlocked}
              onPress={() => {
                void onDeleteData({ agentId, scope: "workspace" });
              }}
              theme={theme}
            />
          ) : null}
        </View>
      </SectionCard>

      <SectionCard title={`Local session hints (${automation.localHints.length})`} theme={theme}>
        {automation.localHints.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No repeated read chains or large-result filter hints detected in this session.
          </Text>
        ) : (
          automation.localHints.map((hint) => (
            <RecommendationCard
              key={hint.id}
              rec={hint}
              expanded={expandedTraceId === hint.id}
              onToggle={() => setExpandedTrace(expandedTraceId === hint.id ? null : hint.id)}
              compact={compact}
              theme={theme}
            />
          ))
        )}
      </SectionCard>

      <SectionCard title={`Recurring cross-session sequences (${automation.recurringRecommendations.length})`} theme={theme}>
        {!automation.optInEnabled ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Enable workspace opt-in to discover recurring sequences across sessions (≥ 3 occurrences across ≥ 2 sessions).
          </Text>
        ) : automation.recurringRecommendations.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No matching recurring patterns across opted-in sessions yet.
          </Text>
        ) : (
          automation.recurringRecommendations.map((rec) => (
            <RecommendationCard
              key={rec.id}
              rec={rec}
              expanded={expandedTraceId === rec.id}
              onToggle={() => setExpandedTrace(expandedTraceId === rec.id ? null : rec.id)}
              compact={compact}
              theme={theme}
            />
          ))
        )}
      </SectionCard>

      <SectionCard title="Verification of benefits" theme={theme}>
        {onSetTaskLabel ? (
          <View style={{ gap: 8, padding: 8, borderRadius: 6, backgroundColor: theme.colors.surface2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              Label current task version & outcome
            </Text>
            <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Task class</Text>
                <TextInput
                  accessibilityLabel="Task class"
                  value={taskClass}
                  onChangeText={setTaskClass}
                  placeholder="e.g. bugfix"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    padding: 8,
                  }}
                />
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>Workflow version</Text>
                <TextInput
                  accessibilityLabel="Workflow version"
                  value={workflowVersion}
                  onChangeText={setWorkflowVersion}
                  placeholder="e.g. v2"
                  placeholderTextColor={theme.colors.foregroundMuted}
                  style={{
                    color: theme.colors.foreground,
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    padding: 8,
                  }}
                />
              </View>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {(["success", "failure", "unknown"] as const).map((choice) => (
                <ActionButton
                  key={choice}
                  label={choice}
                  selected={outcome === choice}
                  onPress={() => setOutcome(choice)}
                  theme={theme}
                />
              ))}
              <ActionButton
                label={checksPassed ? "Checks: pass" : "Checks: fail"}
                selected={!checksPassed}
                tone={!checksPassed ? "danger" : "default"}
                onPress={() => setChecksPassed((prev) => !prev)}
                theme={theme}
              />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              One sample per session. Relabeling replaces the previous sample.
            </Text>
            <TextInput accessibilityLabel="Child agent IDs" value={childrenText} onChangeText={setChildrenText}
              placeholder="Optional child agent IDs, comma separated" placeholderTextColor={theme.colors.foregroundMuted}
              style={{ color: theme.colors.foreground, backgroundColor: theme.colors.surface1, padding: 8, borderRadius: 6 }} />
            <ActionButton
              label="Save task label"
              tone="accent"
              disabled={Boolean(actionPending) || persistenceBlocked || !taskClass.trim() || !workflowVersion.trim()}
              onPress={() => {
                void onSetTaskLabel({
                  agentId,
                  linkedChildAgentIds: (childrenText || "").split(",").map(s => s.trim()).filter(Boolean),
                  taskClass: taskClass.trim(),
                  workflowVersion: workflowVersion.trim(),
                  outcome,
                  workloadBand: "default",
                  retries: 0,
                  requiredChecksPassed: checksPassed,
                });
              }}
              theme={theme}
            />
          </View>
        ) : null}

        {automation.comparisons.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No matched before/after cohort comparisons recorded yet.
          </Text>
        ) : (
          automation.comparisons.map((comparison) => (
            <ComparisonCard
              key={comparison.id}
              comparison={comparison}
              compact={compact}
              theme={theme}
            />
          ))
        )}
      </SectionCard>
    </View>
  );
}
