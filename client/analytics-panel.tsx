import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  analyticsControlRpc,
  analyticsReportRpc,
  analyticsStatusRpc,
  formatHktDateTime,
} from "../shared/analytics";
import type { AnalyticsControlInput, AnalyticsStatus, RecordingState } from "../shared/analytics";
import { providerId } from "../shared/usage";
import { ProfilerBody } from "./context";
import { SkillCostsPanel } from "./skill-costs";

type Theme = PluginSurfaceProps["theme"];

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "N/A";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatIsoHkt(iso: string | null): string {
  if (!iso) return "Never";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? formatHktDateTime(ms) : "Unknown";
}

function stateBadgeStyle(state: RecordingState, theme: Theme): { label: string; color: string } {
  if (state === "active") return { label: "Recording", color: theme.colors.statusSuccess };
  if (state === "paused") return { label: "Paused", color: theme.colors.statusWarning };
  if (state === "unavailable") return { label: "Unavailable", color: theme.colors.statusDanger };
  return { label: "Off", color: theme.colors.foregroundMuted };
}

export function AnalyticsHistoryCard({
  theme,
  compact,
  hostId,
  invalidationEpoch = 0,
}: {
  theme: Theme;
  compact: boolean;
  hostId: string;
  invalidationEpoch?: number;
}) {
  const queryClient = useQueryClient();
  const readStatus = useRpc(analyticsStatusRpc);
  const sendControl = useRpc(analyticsControlRpc);
  const readReport = useRpc(analyticsReportRpc);

  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [showCosts, setShowCosts] = useState(false);

  const statusQuery = useQuery({
    queryKey: ["token-analytics-status", hostId],
    queryFn: () => readStatus({}),
    staleTime: 15_000,
    retry: false,
  });

  const status = statusQuery.data ?? null;

  useEffect(() => {
    if (invalidationEpoch > 0) {
      setShowReport(false);
      setShowCosts(false);
      void queryClient.invalidateQueries({ queryKey: ["token-analytics-status", hostId] });
      void queryClient.invalidateQueries({ queryKey: ["token-analytics-report", hostId] });
    }
  }, [invalidationEpoch, hostId, queryClient]);

  const reportQuery = useQuery({
    queryKey: ["token-analytics-report", hostId, status?.latestReport?.weekId ?? "latest", status?.latestReport?.contentSha256 ?? "none"],
    queryFn: () => readReport({ weekId: status?.latestReport?.weekId }),
    enabled: showReport && Boolean(status?.latestReport),
    staleTime: 30_000,
    retry: false,
  });

  const runAction = async (input: AnalyticsControlInput) => {
    setBusy(true);
    setMessage(null);
    setErrorMsg(null);
    try {
      const res = await sendControl(input);
      queryClient.setQueryData(["token-analytics-status", hostId], res.status);
      setMessage(res.message);
      if (input.action === "delete_all") {
        setConfirmDelete(false);
        setShowReport(false);
        setShowCosts(false);
        queryClient.removeQueries({ queryKey: ["token-skill-costs", hostId] });
        void queryClient.removeQueries({ queryKey: ["token-analytics-report", hostId] });
        void queryClient.invalidateQueries({ queryKey: ["token-analytics-status", hostId] });
      }
      if (input.action === "generate_weekly") {
        void queryClient.invalidateQueries({ queryKey: ["token-analytics-report", hostId] });
      }
      if (input.action === "reconcile_now") {
        void queryClient.invalidateQueries({ queryKey: ["token-skill-costs", hostId] });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Analytics action failed.");
    } finally {
      setBusy(false);
    }
  };

  if (statusQuery.isError && !status) {
    return null;
  }

  const badge = stateBadgeStyle(status?.recordingState ?? "disabled", theme);

  const actionBtn = (
    label: string,
    onPress: () => void,
    opts?: { primary?: boolean; danger?: boolean; disabled?: boolean },
  ) => (
    <Pressable
      key={label}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={busy || opts?.disabled}
      onPress={onPress}
      style={{
        minHeight: 44,
        paddingHorizontal: 12,
        justifyContent: "center",
        borderRadius: 6,
        borderWidth: 1,
        borderColor: opts?.danger
          ? theme.colors.statusDanger
          : opts?.primary
            ? theme.colors.accent
            : theme.colors.border,
        backgroundColor: opts?.primary ? theme.colors.accent : theme.colors.surface2,
        opacity: busy || opts?.disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: opts?.danger
            ? theme.colors.statusDanger
            : opts?.primary
              ? theme.colors.accentForeground
              : theme.colors.foreground,
          fontSize: 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View
      style={{
        padding: compact ? 12 : 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      }}
    >
      {/* Top summary row */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: compact ? "flex-start" : "center",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            Automatic Recording & Weekly Review
          </Text>
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: badge.color,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: badge.color, fontSize: 11, fontWeight: "600" }}>{badge.label}</Text>
          </View>
          {status?.consentGranted ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {status.counts.sessions} sess · {status.counts.turns} turns · {status.counts.usageUnits} units
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
          {status && !status.consentGranted && status.storageAvailable
            ? actionBtn("Enable recording", () => void runAction({ action: "enable_consent", weeklyEnabled: true }), {
                primary: true,
              })
            : null}
          {status?.recordingState === "active"
            ? actionBtn("Pause", () => void runAction({ action: "pause" }))
            : null}
          {status?.recordingState === "paused"
            ? actionBtn("Resume", () => void runAction({ action: "resume" }), { primary: true })
            : null}
          {status?.consentGranted
            ? actionBtn(
                status.weeklyEnabled ? "Weekly: On" : "Weekly: Off",
                () => void runAction({ action: "set_weekly", weeklyEnabled: !status.weeklyEnabled }),
              )
            : null}
          {actionBtn(expanded ? "Hide details" : "Details", () => setExpanded((prev) => !prev))}
          {status?.consentGranted
            ? actionBtn(showCosts ? "Hide skill costs" : "Skill costs", () => setShowCosts((prev) => !prev))
            : null}
        </View>
      </View>

      {showCosts && status?.consentGranted ? (
        <SkillCostsPanel key={hostId} theme={theme} hostId={hostId} />
      ) : null}

      {!status?.consentGranted && status?.storageAvailable ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Private machine-local SQLite analytics is off by default. Enable one-time consent to record allowlisted aggregates (HMAC IDs only; no raw prompts, code, or paths) and generate Monday 09:00 HKT weekly reports.
        </Text>
      ) : null}

      {message ? <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>{message}</Text> : null}
      {errorMsg || status?.lastError ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {errorMsg ?? status?.lastError}
        </Text>
      ) : null}

      {expanded && status ? (
        <View style={{ gap: 10, paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
          <View style={{ gap: 4 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              Last activity: {formatIsoHkt(status.lastActivityAt)} · Last reconcile: {formatIsoHkt(status.lastReconcileAt)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              Storage: {formatBytes(status.counts.dbBytes)} ({status.storageRuntime ?? "unavailable"}) · Excluded workspaces: {status.counts.excludedWorkspaces} · Reports: {status.counts.reports}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              DB: {status.dbPath}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              Reports: {status.reportsDir}
            </Text>
          </View>

          {/* Weekly report status & preview */}
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                Latest weekly report: {status.latestReport ? `${status.latestReport.weekId} (${status.latestReport.status})` : "None yet"}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {status.consentGranted
                  ? actionBtn("Reconcile now", () => void runAction({ action: "reconcile_now" }))
                  : null}
                {status.consentGranted
                  ? actionBtn("Generate report", () => void runAction({ action: "generate_weekly" }))
                  : null}
                {status.latestReport
                  ? actionBtn(showReport ? "Hide report" : "View report", () => setShowReport((p) => !p))
                  : null}
              </View>
            </View>
            {status.latestReport ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                {status.latestReport.filePath} · Generated {formatIsoHkt(status.latestReport.generatedAt)}
              </Text>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
                Generated automatically Monday 09:00 UTC+8 (with catchup on restart) for completed HKT weeks.
              </Text>
            )}

            {showReport ? (
              <ScrollView
                style={{
                  maxHeight: 260,
                  padding: 8,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 11 }}>
                  {reportQuery.isFetching
                    ? "Loading report…"
                    : reportQuery.data?.markdown ?? "Report file unavailable."}
                </Text>
              </ScrollView>
            ) : null}
          </View>

          {/* Delete analytics data with two-step confirmation */}
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            {!confirmDelete ? (
              actionBtn("Delete analytics data…", () => setConfirmDelete(true), { danger: true })
            ) : (
              <>
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12, fontWeight: "600" }}>
                  Delete all SQLite records and owned YYYY-Www.md reports, rotate analytics key, preserve workspace exclusions, and require new consent?
                </Text>
                {actionBtn("Confirm delete", () => void runAction({ action: "delete_all", confirm: true }), {
                  danger: true,
                })}
                {actionBtn("Cancel", () => setConfirmDelete(false))}
              </>
            )}
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function AnalyticsWorkspaceControl({
  agentId,
  theme,
  hostId,
  onInvalidated,
}: {
  agentId: string;
  theme: Theme;
  hostId: string;
  onInvalidated?: () => void;
}) {
  const queryClient = useQueryClient();
  const readStatus = useRpc(analyticsStatusRpc);
  const sendControl = useRpc(analyticsControlRpc);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: ["token-analytics-status", hostId, agentId],
    queryFn: () => readStatus({ agentId }),
    enabled: Boolean(agentId),
    staleTime: 0,
    retry: false,
  });

  if (statusQuery.isPending && !statusQuery.data) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        Checking workspace recording status…
      </Text>
    );
  }

  if (statusQuery.isError && !statusQuery.data) {
    return (
      <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
        Could not load workspace recording status.
      </Text>
    );
  }

  const status = statusQuery.data;
  if (!status || !status.storageAvailable) return null;

  const badge = stateBadgeStyle(status.recordingState, theme);
  const resolved = status.workspaceStatus?.resolved === true;
  const wsExcluded = resolved && status.workspaceStatus?.excluded === true;

  const toggleWorkspace = async () => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await sendControl({
        action: wsExcluded ? "include_workspace" : "exclude_workspace",
        agentId,
      });
      queryClient.setQueryData<AnalyticsStatus>(["token-analytics-status", hostId, agentId], res.status);
      void queryClient.invalidateQueries({ queryKey: ["token-analytics-status", hostId] });
      void queryClient.removeQueries({ queryKey: ["token-analytics-report", hostId] });
      queryClient.removeQueries({ queryKey: ["token-skill-costs", hostId] });
      onInvalidated?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not update workspace exclusion.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={{ gap: 6 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          paddingVertical: 6,
          paddingHorizontal: 8,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Auto-recording:
          </Text>
          <Text style={{ color: badge.color, fontSize: 12, fontWeight: "600" }}>
            {badge.label}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            · {resolved ? (wsExcluded ? "Workspace excluded" : "Workspace included") : "Workspace unresolved"}
          </Text>
        </View>

        {resolved ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={wsExcluded ? "Re-include workspace in recording" : "Exclude workspace from recording"}
            disabled={busy || statusQuery.isFetching}
            onPress={() => void toggleWorkspace()}
            style={{
              minHeight: 44,
              justifyContent: "center",
              paddingHorizontal: 10,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              opacity: busy || statusQuery.isFetching ? 0.5 : 1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              {wsExcluded ? "Re-include workspace" : "Exclude workspace"}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {actionError ? (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
          {actionError}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Global sidebar section hosting a collapsed-by-default SDK-backed agent/workspace selector,
 * workspace recording exclusion control, and a collapsed on-demand ProfilerBody
 * (Overview / Context / Consumption / Waste / Automation opt-in & clear).
 */
export function AgentProfilerAndWorkspaceSection({
  theme,
  layout,
  host,
  onInvalidated,
}: {
  theme: Theme;
  layout: PluginSurfaceProps["layout"];
  host: PluginSurfaceProps["host"];
  onInvalidated?: () => void;
}) {
  const paseo = usePaseo();
  const [selectorOpen, setSelectorOpen] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [profilerOpen, setProfilerOpen] = useState(false);

  const agentsQuery = useQuery({
    queryKey: ["token-sidebar-agents", host.id],
    queryFn: async ({ signal }) => {
      const result = await paseo.agents.list({ scope: "active", signal });
      return result.entries
        .map((entry) => entry.agent)
        .filter((agent) => Boolean(agent.workspaceId) && !agent.archivedAt && Boolean(providerId(agent.provider)));
    },
    enabled: selectorOpen || Boolean(selectedAgentId),
    staleTime: 15_000,
    retry: false,
  });

  const agents = agentsQuery.data ?? [];
  const selectedAgent = agents.find((a) => a.id === selectedAgentId) ?? null;

  return (
    <View
      style={{
        padding: layout.compact ? 12 : 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 10,
      }}
    >
      <View
        style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "flex-start" : "center",
          gap: 8,
        }}
      >
        <View style={{ gap: 2, flex: layout.compact ? undefined : 1 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700" }}>
            Workspace Exclusion & Agent Profiler
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {selectedAgent
              ? `Selected: ${selectedAgent.provider.split("/")[0]} · ${selectedAgent.title?.trim().slice(0, 32) || selectedAgent.id.slice(0, 8)}`
              : "Manage workspace exclusions or inspect an agent's Context & Automation profiler."}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={selectorOpen ? "Collapse agent selector" : "Choose agent or workspace"}
            onPress={() => setSelectorOpen((prev) => !prev)}
            style={{
              minHeight: 44,
              paddingHorizontal: 12,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: selectorOpen ? theme.colors.accent : theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
              {selectorOpen ? "▾ Hide agents" : "▸ Choose agent"}
            </Text>
          </Pressable>
          {selectorOpen ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Refresh active agents"
              disabled={agentsQuery.isFetching}
              onPress={() => { void agentsQuery.refetch(); }}
              style={{
                minHeight: 44,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                opacity: agentsQuery.isFetching ? 0.5 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {agentsQuery.isFetching ? "Refreshing…" : "Refresh"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {selectorOpen ? (
        agentsQuery.isPending ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Loading active agents…</Text>
        ) : agentsQuery.isError ? (
          <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            Could not load active agents ({agentsQuery.error instanceof Error ? agentsQuery.error.message : "API error"}).
          </Text>
        ) : agents.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            No active supported agents found on this host.
          </Text>
        ) : (
          <ScrollView
            style={{
              maxHeight: 160,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
            contentContainerStyle={{ padding: 8, flexDirection: "row", flexWrap: "wrap", gap: 6 }}
          >
            {agents.map((agent) => {
              const active = selectedAgent?.id === agent.id;
              const label = agent.title?.trim()
                ? `${agent.provider.split("/")[0]} · ${agent.title.trim().slice(0, 32)}`
                : `${agent.provider.split("/")[0]} · ${agent.id.slice(0, 8)}`;
              return (
                <Pressable
                  key={agent.id}
                  accessibilityRole="button"
                  accessibilityLabel={`Select agent ${label}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => {
                    if (active) {
                      setSelectedAgentId(null);
                      setProfilerOpen(false);
                    } else {
                      setSelectedAgentId(agent.id);
                    }
                  }}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                    backgroundColor: active ? theme.colors.accent : theme.colors.surface2,
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accentForeground : theme.colors.foreground,
                      fontSize: 12,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        )
      ) : null}

      {selectedAgent ? (
        <View style={{ gap: 10, paddingTop: 6, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
          <AnalyticsWorkspaceControl
            key={`${host.id}:${selectedAgent.id}`}
            agentId={selectedAgent.id}
            theme={theme}
            hostId={host.id}
            onInvalidated={onInvalidated}
          />

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={profilerOpen ? "Collapse agent profiler" : "Open agent context and token profiler"}
            onPress={() => setProfilerOpen((prev) => !prev)}
            style={{
              minHeight: 44,
              paddingHorizontal: 12,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: profilerOpen ? theme.colors.accent : theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              {profilerOpen
                ? "▾ Hide Context Breakdown & Profiler"
                : "▸ Open Context Breakdown & Profiler (Context · Overview · Consumption · Waste · Automation)"}
            </Text>
          </Pressable>

          {profilerOpen ? (
            <View
              style={{
                padding: layout.compact ? 10 : 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <ProfilerBody
                key={`${host.id}:${selectedAgent.id}:${selectedAgent.provider}`}
                agentId={selectedAgent.id}
                theme={theme}
                layout={layout}
                host={host}
                initialView="context"
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
