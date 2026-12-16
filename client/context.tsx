import { useAgent, useRpc } from "@getpaseo/plugin/client";
import type { PluginButtonContentProps, PluginButtonIconProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { contextBreakdownRpc, contextPillLabel } from "../shared/context";
import {
  PROFILE_DEFAULT_PAGE_SIZE,
  profileConsentRpc,
  profileDeleteDataRpc,
  profileCancelRpc,
  profileRpc,
  profileTaskLabelRpc,
  profileViews,
} from "../shared/profiler";
import type {
  ProfileConsentInput,
  ProfileDeleteDataInput,
  ProfileScope,
  ProfileSnapshot,
  ProfileTaskLabelInput,
  ProfileView,
  WasteFinding,
} from "../shared/profiler";

type ClientProfileRow = ProfileSnapshot["rows"][number];
type ClientTurnConsumption = NonNullable<ProfileSnapshot["consumption"]>["byTurn"][number];
import { speedRpc } from "../shared/speed";
import { formatHkt } from "../shared/usage";
import { PopoverContainer } from "./popover";
import {
  adaptContextToProfileSnapshot,
  isLegacyContextBreakdown,
  isNativeProfileSnapshot,
} from "./profiler-adapter";
import { ProfilerAutomationView } from "./profiler-automation";
import { BadgeTag, DiagnosticBanners, coverageText } from "./profiler-components";
import { ProfilerConsumptionView } from "./profiler-consumption";
import { ProfilerContextView } from "./profiler-context";
import { ProfilerOverviewView } from "./profiler-overview";
import { ProfilerWasteView } from "./profiler-waste";

function useContextBreakdown(agentId: string, hostId: string, enabled = true) {
  const provider = useAgent(agentId, (agent) => agent.provider);
  const read = useRpc(contextBreakdownRpc);
  return useQuery({
    queryKey: ["token-context", hostId, agentId, provider],
    queryFn: ({ signal }) => {
      if (signal?.aborted) throw new Error("Cancelled");
      return read({ agentId });
    },
    enabled: Boolean(agentId) && enabled,
    staleTime: 10_000,
    refetchInterval: 15_000,
    retry: false,
  });
}

function useSpeedFallback(agentId: string, hostId: string, enabled: boolean) {
  const provider = useAgent(agentId, (agent) => agent.provider);
  const read = useRpc(speedRpc);
  return useQuery({
    queryKey: ["token-speed", hostId, agentId, provider],
    queryFn: ({ signal }) => {
      if (signal?.aborted) throw new Error("Cancelled");
      return read({ agentId });
    },
    enabled: Boolean(agentId) && enabled,
    staleTime: 5_000,
    retry: false,
  });
}

export function ContextIcon(props: PluginButtonIconProps & { onLabel(label: string): void }) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const { data } = useContextBreakdown(agentId, props.host.id);
  const label = data ? contextPillLabel(data.usedTokens, data.maxTokens, data.estimatedTokens) : "Context…";
  useEffect(() => props.onLabel(label), [label, props.onLabel]);
  return <Text style={{ color: props.color, fontSize: props.size }} accessibilityLabel="Context window breakdown">▦</Text>;
}

const VIEW_TABS: Array<{ id: ProfileView; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "context", label: "Context" },
  { id: "consumption", label: "Consumption" },
  { id: "waste", label: "Waste" },
  { id: "automation", label: "Automation" },
];

function mergeProfilePages(
  base: ProfileSnapshot | null,
  extraTurns: ClientTurnConsumption[],
  extraRows: ClientProfileRow[]
): ProfileSnapshot | null {
  if (!base) return null;
  if (extraTurns.length === 0 && extraRows.length === 0) return base;
  const seenTurnIds = new Set<string>();
  const turns: ClientTurnConsumption[] = [];
  for (const turn of [...(base.consumption?.byTurn ?? []), ...extraTurns]) {
    const key = turn.turnId ?? `${turn.label}:${turn.startedAt ?? ""}`;
    if (seenTurnIds.has(key)) continue;
    seenTurnIds.add(key);
    turns.push(turn);
  }
  const seenRows = new Set<string>();
  const rows: ClientProfileRow[] = [];
  for (const row of [...base.rows, ...extraRows]) {
    const key =
      row.kind === "span"
        ? `span:${row.span.id}`
        : row.kind === "turn"
          ? `turn:${row.turn.turnId ?? row.turn.label}`
          : row.kind === "finding"
            ? `finding:${row.finding.id}`
            : `rec:${row.recommendation.id}`;
    if (seenRows.has(key)) continue;
    seenRows.add(key);
    rows.push(row);
  }
  return {
    ...base,
    consumption: base.consumption ? { ...base.consumption, byTurn: turns } : undefined,
    rows,
  };
}

type CachedProfileEntry = {
  key: string;
  snapshot: ProfileSnapshot;
};

type ScopedSpansCache = {
  key: string;
  snapshotId: string;
  compactionsCount: number;
  rows: ClientProfileRow[];
};

const EMPTY_SPANS_CACHE: ScopedSpansCache = {
  key: "",
  snapshotId: "",
  compactionsCount: -1,
  rows: [],
};

function ProfilerBody({
  agentId,
  theme,
  layout,
  host,
}: {
  agentId: string;
  theme: PluginButtonContentProps["theme"];
  layout: PluginButtonContentProps["layout"];
  host: PluginButtonContentProps["host"];
}) {
  const providerSelection = useAgent(agentId, (agent) => agent.provider);
  const modelSelection = useAgent(agentId, (agent) => agent.model);
  const turnSignal = useAgent(agentId, (agent) => `${agent.status}:${agent.lastActivityAt}`);

  const [rawTrackedAgent, setTrackedAgent] = useState(agentId);
  const [rawView, setView] = useState<ProfileView | null>(null);
  const [rawScope, setScope] = useState<ProfileScope>("current_segment");
  const [rawSelectedModel, setSelectedModel] = useState<string | null>(null);
  const [rawSelectedTurnId, setSelectedTurnId] = useState<string | null>(null);
  const [rawExpandedFindingId, setExpandedFindingId] = useState<string | null>(null);
  const [rawCursor, setCursor] = useState<string | null>(null);
  const [rawExtraTurns, setExtraTurns] = useState<ClientTurnConsumption[]>([]);
  const [rawExtraRows, setExtraRows] = useState<ClientProfileRow[]>([]);
  const [rawPrevTurnSignal, setPrevTurnSignal] = useState<string | null>(null);
  const [rawActionPending, setActionPending] = useState(false);
  const [rawActionMessage, setActionMessage] = useState<string | null>(null);
  const [rawActionError, setActionError] = useState<string | null>(null);
  const [rawCachedEntry, setCachedEntry] = useState<CachedProfileEntry | null>(null);
  const [rawKnownSpans, setKnownSpans] = useState<ScopedSpansCache>(EMPTY_SPANS_CACHE);

  const trackedAgent = typeof rawTrackedAgent === "string" ? rawTrackedAgent : agentId;
  const scope: ProfileScope = rawScope === "scanned_history" ? "scanned_history" : "current_segment";
  const selectedModel = typeof rawSelectedModel === "string" ? rawSelectedModel : null;
  const selectedTurnId = typeof rawSelectedTurnId === "string" ? rawSelectedTurnId : null;
  const expandedFindingId = typeof rawExpandedFindingId === "string" ? rawExpandedFindingId : null;
  const cursor = typeof rawCursor === "string" ? rawCursor : null;
  const extraTurns = Array.isArray(rawExtraTurns) ? rawExtraTurns : [];
  const extraRows = Array.isArray(rawExtraRows) ? rawExtraRows : [];
  const prevTurnSignal = typeof rawPrevTurnSignal === "string" ? rawPrevTurnSignal : null;
  const actionPending = typeof rawActionPending === "boolean" ? rawActionPending : false;
  const actionMessage = typeof rawActionMessage === "string" ? rawActionMessage : null;
  const actionError = typeof rawActionError === "string" ? rawActionError : null;

  const readProfile = useRpc(profileRpc);
  const cancelProfile = useRpc(profileCancelRpc);
  const setConsentRpc = useRpc(profileConsentRpc);
  const setTaskLabelRpc = useRpc(profileTaskLabelRpc);
  const deleteDataRpc = useRpc(profileDeleteDataRpc);

  const requestedView: ProfileView =
    typeof rawView === "string" && (profileViews as readonly string[]).includes(rawView)
      ? rawView
      : "overview";
  const queryScopeKey = `${agentId}|${requestedView}|${scope}|${selectedModel ?? ""}|${selectedTurnId ?? ""}`;
  const spansScopeKey = `${agentId}|${scope}|${selectedModel ?? ""}|${selectedTurnId ?? ""}`;

  const cachedNative =
    rawCachedEntry &&
    typeof rawCachedEntry === "object" &&
    rawCachedEntry.key === queryScopeKey &&
    isNativeProfileSnapshot(rawCachedEntry.snapshot) &&
    rawCachedEntry.snapshot.agentId === agentId
      ? rawCachedEntry.snapshot
      : null;

  const effectiveCursor = trackedAgent === agentId ? cursor : null;

  const profileQuery = useQuery({
    queryKey: ["token-profiler", host.id, agentId, providerSelection, requestedView, scope, selectedModel, selectedTurnId, effectiveCursor],
    queryFn: async ({ signal }) => {
      if (signal?.aborted) throw new Error("Cancelled");
      const requestKey = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2);
      const cancel = () => { void cancelProfile({ agentId, requestKey }).catch(() => {}); };
      signal?.addEventListener?.("abort", cancel, { once: true });
      try {
        const result = await readProfile({
          agentId, requestKey, view: requestedView, scope,
          model: selectedModel ?? undefined,
          turnId: selectedTurnId ?? undefined,
          cursor: effectiveCursor ?? undefined,
          pageSize: PROFILE_DEFAULT_PAGE_SIZE,
        });
        if (signal?.aborted) throw new Error("Cancelled");
        return result;
      } finally {
        signal?.removeEventListener?.("abort", cancel);
      }
    },
    enabled: Boolean(agentId),
    staleTime: 10_000,
    retry: false,
  });

  // Guard against stale responses from a different agent, scope, view, or filter.
  const freshNativeSnapshot =
    isNativeProfileSnapshot(profileQuery.data) &&
    profileQuery.data.agentId === agentId &&
    profileQuery.data.view === requestedView &&
    profileQuery.data.scope === scope
      ? profileQuery.data
      : null;
  const nativeSnapshot = freshNativeSnapshot ?? cachedNative;
  const hasNativeProfile = nativeSnapshot !== null;
  // Wait for initial query settlement unless profileRpc errored/returned non-native data.
  const shouldFallback = !hasNativeProfile && !profileQuery.isPending;

  const legacyContextQuery = useContextBreakdown(agentId, host.id, shouldFallback);
  const speedQuery = useSpeedFallback(agentId, host.id, shouldFallback);

  const legacyBreakdown = isLegacyContextBreakdown(legacyContextQuery.data) ? legacyContextQuery.data : null;
  const legacySpeed =
    speedQuery.data && typeof (speedQuery.data as { status?: unknown }).status === "string"
      ? speedQuery.data
      : null;

  useEffect(() => {
    let cancelled = false;
    if (cancelled || !freshNativeSnapshot || freshNativeSnapshot.agentId !== agentId) return;
    setCachedEntry({ key: queryScopeKey, snapshot: freshNativeSnapshot });

    const spanRows = freshNativeSnapshot.rows.filter((row) => row.kind === "span");
    const nextCompactions = freshNativeSnapshot.coverage.compactionsCount;
    setKnownSpans((prev) => {
      const prevValid = prev && typeof prev === "object" && Array.isArray(prev.rows) ? prev : EMPTY_SPANS_CACHE;
      // Clear cached spans immediately if scope/filter/compaction changed.
      const sameScopeAndCompaction =
        prevValid.key === spansScopeKey &&
        (prevValid.compactionsCount === -1 || prevValid.compactionsCount === nextCompactions);

      if (freshNativeSnapshot.view === "context") {
        if (!cursor || !sameScopeAndCompaction || prevValid.snapshotId !== freshNativeSnapshot.snapshotId) {
          return {
            key: spansScopeKey,
            snapshotId: freshNativeSnapshot.snapshotId,
            compactionsCount: nextCompactions,
            rows: spanRows,
          };
        }
        const seen = new Set(prevValid.rows.map((r) => (r.kind === "span" ? r.span.id : "")));
        const additions = spanRows.filter((r) => r.kind === "span" && !seen.has(r.span.id));
        return additions.length > 0
          ? { ...prevValid, rows: [...prevValid.rows, ...additions] }
          : prevValid;
      }

      if (!sameScopeAndCompaction) {
        return EMPTY_SPANS_CACHE;
      }
      if (spanRows.length > 0 && prevValid.snapshotId === freshNativeSnapshot.snapshotId) {
        const seen = new Set(prevValid.rows.map((r) => (r.kind === "span" ? r.span.id : "")));
        const additions = spanRows.filter((r) => r.kind === "span" && !seen.has(r.span.id));
        return additions.length > 0
          ? { ...prevValid, rows: [...prevValid.rows, ...additions] }
          : prevValid;
      }
      return prevValid;
    });
    return () => {
      cancelled = true;
    };
  }, [freshNativeSnapshot, agentId, queryScopeKey, spansScopeKey, cursor]);

  // Reset all drill-downs when switching agents.
  useEffect(() => {
    if (trackedAgent !== agentId) {
      setTrackedAgent(agentId);
      setCachedEntry(null);
      setKnownSpans(EMPTY_SPANS_CACHE);
      setView(null);
      setScope("current_segment");
      setSelectedModel(null);
      setSelectedTurnId(null);
      setExpandedFindingId(null);
      setCursor(null);
      setExtraTurns([]);
      setExtraRows([]);
      setActionMessage(null);
      setActionError(null);
    }
  }, [agentId, trackedAgent]);

  // Append newly loaded cursor pages only for the active agent & snapshot.
  useEffect(() => {
    if (!cursor || !freshNativeSnapshot || freshNativeSnapshot.agentId !== agentId) return;
    if (freshNativeSnapshot.consumption?.byTurn.length) {
      setExtraTurns((prev) => [...(Array.isArray(prev) ? prev : []), ...freshNativeSnapshot.consumption!.byTurn]);
    }
    if (freshNativeSnapshot.rows.length) {
      setExtraRows((prev) => [...(Array.isArray(prev) ? prev : []), ...freshNativeSnapshot.rows]);
    }
  }, [cursor, freshNativeSnapshot, agentId]);

  // Refresh on turn completion while popover stays open, clearing prior segment span cache.
  useEffect(() => {
    if (!turnSignal || trackedAgent !== agentId) return;
    if (prevTurnSignal !== null && prevTurnSignal !== turnSignal && !turnSignal.startsWith("running:")) {
      setKnownSpans(EMPTY_SPANS_CACHE);
      setCursor(null);
      setExtraTurns([]);
      setExtraRows([]);
      void profileQuery.refetch();
      if (!hasNativeProfile) {
        void legacyContextQuery.refetch();
        void speedQuery.refetch();
      }
    }
    if (prevTurnSignal !== turnSignal) setPrevTurnSignal(turnSignal);
  }, [turnSignal, prevTurnSignal, hasNativeProfile]);

  const activeView: ProfileView =
    typeof rawView === "string" && (profileViews as readonly string[]).includes(rawView)
      ? rawView
      : hasNativeProfile
        ? "overview"
        : "context";

  const baseSnapshot: ProfileSnapshot | null = nativeSnapshot
    ?? (legacyBreakdown || !profileQuery.isPending
      ? adaptContextToProfileSnapshot({
          agentId,
          providerSelection: typeof providerSelection === "string" ? providerSelection : null,
          model: typeof modelSelection === "string" ? modelSelection : null,
          breakdown: legacyBreakdown,
          speed: legacySpeed,
          view: activeView,
          scope,
        })
      : null);

  const validKnownSpans =
    rawKnownSpans &&
    typeof rawKnownSpans === "object" &&
    Array.isArray(rawKnownSpans.rows) &&
    rawKnownSpans.key === spansScopeKey &&
    (!baseSnapshot ||
      rawKnownSpans.compactionsCount === -1 ||
      rawKnownSpans.compactionsCount === baseSnapshot.coverage.compactionsCount)
      ? rawKnownSpans.rows
      : [];

  const snapshot = mergeProfilePages(baseSnapshot, extraTurns, [...extraRows, ...validKnownSpans]);

  const handleRefresh = () => {
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
    setKnownSpans(EMPTY_SPANS_CACHE);
    void profileQuery.refetch();
    if (!hasNativeProfile) {
      void legacyContextQuery.refetch();
      void speedQuery.refetch();
    }
  };

  const handleSelectView = (nextView: ProfileView) => {
    setView(nextView);
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
  };

  const handleScopeChange = (nextScope: ProfileScope) => {
    setScope(nextScope);
    setKnownSpans(EMPTY_SPANS_CACHE);
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
  };

  const handleModelSelect = (nextModel: string | null) => {
    setSelectedModel(nextModel);
    setSelectedTurnId(null);
    setKnownSpans(EMPTY_SPANS_CACHE);
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
  };

  const handleTurnSelect = (nextTurnId: string | null) => {
    setSelectedTurnId(nextTurnId);
    setKnownSpans(EMPTY_SPANS_CACHE);
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
  };

  const handleInspectFinding = (finding: WasteFinding) => {
    setExpandedFindingId(finding.id);
    setView("waste");
    setCursor(null);
    setExtraTurns([]);
    setExtraRows([]);
  };

  const handleSetConsent = async (input: ProfileConsentInput) => {
    setActionPending(true);
    setActionMessage(null);
    setActionError(null);
    try {
      const res = await setConsentRpc(input);
      if (input.optIn) {
        setActionMessage(res.optInEnabled ? "Workspace opt-in enabled." : "Workspace persistence unavailable.");
      } else {
        setActionMessage(`Opted out and cleared ${res.deletedSummaries} saved summary record(s).`);
      }
      await profileQuery.refetch();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update consent.");
    } finally {
      setActionPending(false);
    }
  };

  const handleSetTaskLabel = async (input: ProfileTaskLabelInput) => {
    setActionPending(true);
    setActionMessage(null);
    setActionError(null);
    try {
      const res = await setTaskLabelRpc(input);
      if (res.saved) {
        setActionMessage(`Labeled task ${input.taskClass} (${input.workflowVersion}) as ${input.outcome}.`);
      } else {
        setActionError(res.reason ?? "Could not save task label.");
      }
      await profileQuery.refetch();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not save task label.");
    } finally {
      setActionPending(false);
    }
  };

  const handleDeleteData = async (input: ProfileDeleteDataInput) => {
    setActionPending(true);
    setActionMessage(null);
    setActionError(null);
    try {
      const res = await deleteDataRpc(input);
      setActionMessage(
        res.deleted
          ? `Cleared ${res.clearedRecords} saved record(s)${res.rotatedKey ? " and rotated key" : ""}.`
          : "No stored summaries to delete."
      );
      await profileQuery.refetch();
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not delete saved analysis.");
    } finally {
      setActionPending(false);
    }
  };

  const isPending = profileQuery.isPending && !snapshot;
  const isFetching = profileQuery.isFetching || (!hasNativeProfile && legacyContextQuery.isFetching);
  // Keep query errors visible even when a cached snapshot is displayed; only suppress profileQuery errors
  // when fallback legacy data succeeded without a native snapshot.
  const nativeRefreshFailed = hasNativeProfile && profileQuery.isError;
  const fallbackFailed = !hasNativeProfile && legacyContextQuery.isError;
  const isError = nativeRefreshFailed || fallbackFailed;
  const readErrorMessage = (err: unknown): string | null => {
    if (err instanceof Error && err.message) return err.message;
    if (typeof err === "object" && err !== null && typeof (err as { message?: unknown }).message === "string") {
      return (err as { message: string }).message;
    }
    return null;
  };
  const errorMessage =
    nativeRefreshFailed
      ? readErrorMessage(profileQuery.error)
      : fallbackFailed
        ? readErrorMessage(legacyContextQuery.error)
        : null;
  const isStale = Boolean(snapshot?.overview.window.stale || nativeRefreshFailed);

  const displayModel = snapshot?.overview.model ?? (typeof modelSelection === "string" ? modelSelection : null);
  const displayCoverage = snapshot ? coverageText(snapshot.coverage.status) : null;

  return (
    <View style={{ gap: 8 }}>
      {/* Header */}
      <View style={{ gap: 4 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "700", fontSize: 18 }}>
            Context & Profiler
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {isStale ? <BadgeTag text="Stale" tone="warning" theme={theme} /> : null}
            {displayCoverage ? (
              <BadgeTag
                text={displayCoverage}
                tone={snapshot!.coverage.status === "complete" ? "success" : snapshot!.coverage.status === "partial" ? "warning" : "neutral"}
                theme={theme}
              />
            ) : isPending ? (
              <BadgeTag text="Loading…" theme={theme} />
            ) : null}
          </View>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          This chat · {host.label}
          {displayModel ? ` · ${displayModel}` : ""}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Scope: {scope === "current_segment" ? "Current segment" : "Scanned history"}
        </Text>
      </View>

      {/* Wrapping view selector under header — all 5 subviews visible without sideways scrolling */}
      <View
        accessibilityRole="tablist"
        accessibilityLabel="Profiler views"
        style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}
      >
        {VIEW_TABS.map((tab) => {
          const selected = activeView === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityLabel={`${tab.label} view`}
              accessibilityState={{ selected }}
              aria-selected={selected}
              onPress={() => handleSelectView(tab.id)}
              style={{
                minHeight: 44,
                flexGrow: 1,
                paddingHorizontal: 7,
                paddingVertical: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: selected ? theme.colors.accent : theme.colors.border,
                backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                justifyContent: "center",
                alignItems: "center",
              }}
            >
              <Text
                style={{
                  color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: 14,
                  fontWeight: "600",
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <DiagnosticBanners snapshot={snapshot} isPending={isPending} isError={isError} errorMessage={errorMessage} theme={theme} />
      {nativeRefreshFailed && effectiveCursor ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Reset pagination to first page"
          onPress={handleRefresh}
          style={{
            minHeight: 44,
            paddingHorizontal: 12,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            justifyContent: "center",
            alignItems: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            Reset pagination
          </Text>
        </Pressable>
      ) : null}

      {activeView === "overview" && snapshot ? (
        <ProfilerOverviewView
          snapshot={snapshot}
          compact={layout.compact}
          onInspectFinding={handleInspectFinding}
          theme={theme}
        />
      ) : null}

      {activeView === "context" ? (
        <ProfilerContextView
          snapshot={snapshot}
          isLoading={profileQuery.isFetching}
          legacyBreakdown={legacyBreakdown}
          isNativeProfile={hasNativeProfile}
          scope={scope}
          onScopeChange={handleScopeChange}
          onLoadMore={
            snapshot?.nextCursor
              ? () => {
                  setCursor(snapshot.nextCursor);
                }
              : undefined
          }
          isLoadingMore={Boolean(cursor) && profileQuery.isFetching}
          compact={layout.compact}
          theme={theme}
        />
      ) : null}

      {activeView === "consumption" ? (
        <ProfilerConsumptionView
          snapshot={snapshot}
          isLoading={profileQuery.isFetching}
          selectedModel={selectedModel}
          onSelectModel={handleModelSelect}
          selectedTurnId={selectedTurnId}
          onSelectTurn={handleTurnSelect}
          onLoadMore={
            snapshot?.nextCursor
              ? () => {
                  setCursor(snapshot.nextCursor);
                }
              : undefined
          }
          isLoadingMore={Boolean(cursor) && profileQuery.isFetching}
          compact={layout.compact}
          theme={theme}
        />
      ) : null}

      {activeView === "waste" ? (
        <ProfilerWasteView
          key={`${agentId}:${scope}`}
          snapshot={snapshot}
          isLoading={profileQuery.isFetching}
          expandedFindingId={expandedFindingId}
          onToggleFinding={setExpandedFindingId}
          compact={layout.compact}
          theme={theme}
        />
      ) : null}

      {activeView === "automation" ? (
        <ProfilerAutomationView
          agentId={agentId}
          snapshot={snapshot}
          isLoading={profileQuery.isFetching}
          onSetConsent={hasNativeProfile ? handleSetConsent : undefined}
          onSetTaskLabel={hasNativeProfile ? handleSetTaskLabel : undefined}
          onDeleteData={hasNativeProfile ? handleDeleteData : undefined}
          actionPending={actionPending}
          actionMessage={actionMessage}
          actionError={actionError}
          compact={layout.compact}
          theme={theme}
        />
      ) : null}

      {/* Footer: UTC+8 timestamp & Refresh */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}>
          {snapshot
            ? `Updated ${formatHkt(snapshot.asOf)}`
            : legacyBreakdown
              ? `Updated ${formatHkt(legacyBreakdown.fetchedAt)}`
              : "Breakdown by content part"}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh context profiler"
          disabled={isFetching}
          onPress={handleRefresh}
          style={{
            minHeight: 44,
            paddingHorizontal: 12,
            justifyContent: "center",
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {isFetching ? "Refreshing…" : "Refresh"}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function ContextPopover({
  theme,
  layout,
  host,
  embedded = false,
  ...context
}: PluginButtonContentProps & { embedded?: boolean }) {
  const agentId = context.context === "agent" ? context.agentId : "";
  const provider = useAgent(agentId, (agent) => agent.provider);
  return (
    <PopoverContainer compact={layout.compact} embedded={embedded}>
      <ProfilerBody key={`${host.id}:${agentId}:${provider}`} agentId={agentId} theme={theme} layout={layout} host={host} />
    </PopoverContainer>
  );
}
