import { useAgent, useRpc } from "@getpaseo/plugin/client";
import type { PluginButtonContentProps, PluginButtonIconProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import {
  PROMPT_CACHE_TTL_MS,
  cachePillLabel,
  cacheRemainingMs,
  formatCountdown,
  formatHkt,
  providerId,
  tokenPillLabel,
} from "../shared/usage";
import { providerSpec } from "../shared/providers";
import type { CacheStore } from "./cache";
import { PopoverContainer } from "./popover";
import { formatTtft, speedRpc } from "../shared/speed";
import { ONE_HOUR_CACHE_TTL_MS, cacheTtlRpc } from "../shared/cache";

function useCacheTtl(agentId: string, hostId: string, updatedAtMs: number | null) {
  const provider = useAgent(agentId, (agent) => agent.provider);
  const readTtl = useRpc(cacheTtlRpc);
  // Keyed on the reading time so each new request re-reads the tier it wrote.
  const query = useQuery({
    queryKey: ["token-cache-ttl", hostId, agentId, provider, updatedAtMs],
    queryFn: () => readTtl({ agentId }),
    enabled: Boolean(agentId) && updatedAtMs !== null,
    staleTime: Infinity,
    retry: false,
  });
  return {
    ttlMs: query.data?.ttlMs ?? null,
    isPending: Boolean(agentId) && updatedAtMs !== null && query.isPending,
  };
}

function useSpeed(agentId: string, hostId: string, enabled = true) {
  const provider = useAgent(agentId, (agent) => agent.provider);
  const readSpeed = useRpc(speedRpc);
  return useQuery({
    queryKey: ["token-speed", hostId, agentId, provider],
    queryFn: () => readSpeed({ agentId }),
    enabled: enabled && Boolean(agentId),
    staleTime: 5_000,
    refetchInterval: enabled ? 5_000 : false,
    retry: false,
  });
}

export function UsageIcon(props: PluginButtonIconProps & { onLabel(label: string): void; onCompact?(compact: boolean): void }) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const compact = props.layout.compact;
  // Compact pill shows a static "Usage" trigger; only poll turn speed on desktop.
  const speed = useSpeed(agentId, props.host.id, !compact);
  const label = compact
    ? "Usage"
    : speed.isPending
      ? "Speed…"
      : tokenPillLabel(speed.isError ? null : speed.data?.tokensPerSecond ?? null);
  useEffect(() => props.onLabel(label), [label, props.onLabel]);
  useEffect(() => props.onCompact?.(compact), [compact, props.onCompact]);
  return (
    <Text
      style={{ color: props.color, fontSize: props.size }}
      accessibilityLabel={compact ? "Token usage" : "Average throughput"}
    >
      ↯
    </Text>
  );
}

export function CacheIcon(props: PluginButtonIconProps & { cacheStore: CacheStore; onLabel(label: string): void }) {
  const cacheState = useSyncExternalStore(props.cacheStore.subscribe, props.cacheStore.getSnapshot, props.cacheStore.getSnapshot);
  const ttl = useCacheTtl(props.context === "agent" ? props.agentId : "", props.host.id, cacheState.updatedAtMs);
  const ttlMs = ttl.ttlMs ?? PROMPT_CACHE_TTL_MS;
  const [nowMs, setNowMs] = useState(() => Date.now());
  const remainingMs = cacheState.ratio === null ? null : cacheRemainingMs(cacheState.updatedAtMs, nowMs, ttlMs);
  const ticking = remainingMs !== null && remainingMs > 0;
  useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking, cacheState.updatedAtMs]);
  const label = cachePillLabel(remainingMs);
  useEffect(() => props.onLabel(label), [label, props.onLabel]);
  return <Text style={{ color: props.color, fontSize: props.size }} accessibilityLabel="Prompt cache expiry">◷</Text>;
}

function CacheExpiry({ cacheStore, theme, agentId, hostId }: { cacheStore: CacheStore; theme: PluginButtonContentProps["theme"]; agentId: string; hostId: string }) {
  const state = useSyncExternalStore(cacheStore.subscribe, cacheStore.getSnapshot, cacheStore.getSnapshot);
  const ttl = useCacheTtl(agentId, hostId, state.updatedAtMs);
  const ttlMs = ttl.ttlMs ?? PROMPT_CACHE_TTL_MS;
  const ttlWord = ttlMs === ONE_HOUR_CACHE_TTL_MS ? "1-hour" : "5-min";
  const [nowMs, setNowMs] = useState(() => Date.now());
  const remainingMs = state.ratio === null ? null : cacheRemainingMs(state.updatedAtMs, nowMs, ttlMs);
  const ticking = state.ratio !== null && remainingMs !== null && remainingMs > 0;
  useEffect(() => {
    if (!ticking) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [ticking, state.updatedAtMs]);

  const cardStyle = {
    gap: 8,
    padding: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  };

  if (state.ratio === null || remainingMs === null || state.updatedAtMs === null) {
    return (
      <View style={cardStyle}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>Idle expiry</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 16, fontWeight: "600" }}>Not available</Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          No cache reading yet. Send a message to establish prompt cache.
        </Text>
      </View>
    );
  }
  const expired = remainingMs <= 0;
  const pct = expired ? 0 : Math.max(0, Math.min(100, remainingMs / ttlMs * 100));
  const color = expired ? theme.colors.statusDanger : remainingMs < 60_000 ? theme.colors.statusWarning : theme.colors.accent;
  const ttlSource = ttl.isPending ? "checking TTL…" : ttl.ttlMs === null ? "heuristic" : "from session log";
  return (
    <View style={cardStyle}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>Idle expiry</Text>
        <Text style={{ color, fontSize: 18, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
          {expired ? "Expired" : formatCountdown(remainingMs)}
        </Text>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel="Prompt cache expiry"
        accessibilityValue={expired ? { text: "Expired" } : { min: 0, max: ttlMs / 1000, now: Math.ceil(remainingMs / 1000), text: `Expires in ${formatCountdown(remainingMs)}` }}
        style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}
      >
        {expired ? null : <View style={{ height: 6, width: `${pct}%`, backgroundColor: color }} />}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {expired
          ? `Idle past the ${ttlWord} TTL — next request starts fresh. Last activity ${formatHkt(new Date(state.updatedAtMs).toISOString())}.`
          : `Last activity ${formatHkt(new Date(state.updatedAtMs).toISOString())} · ${ttlWord} idle TTL (${ttlSource}).`}
      </Text>
    </View>
  );
}

export function CachePopover({ theme, layout, host, cacheStore, embedded = false, ...context }: PluginButtonContentProps & { cacheStore: CacheStore; embedded?: boolean }) {
  const agentId = context.context === "agent" ? context.agentId : "";
  const provider = useAgent(agentId, (agent) => agent.provider);
  const id = provider ? providerId(provider) : null;
  const cache = useSyncExternalStore(cacheStore.subscribe, cacheStore.getSnapshot, cacheStore.getSnapshot).ratio;
  const providerLabel = id ? providerSpec(id).label : "Provider";
  return (
    <PopoverContainer compact={layout.compact} embedded={embedded}>
      {!embedded ? (
        <View style={{ gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 18, fontWeight: "600" }}>Prompt cache</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {providerLabel} · This chat · {host.label}
          </Text>
        </View>
      ) : null}
      <View
        style={{
          gap: 8,
          padding: 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>Cache hit ratio</Text>
          <Text
            style={{
              color: cache === null ? theme.colors.foregroundMuted : theme.colors.foreground,
              fontSize: 20,
              fontWeight: "700",
              fontVariant: ["tabular-nums"],
            }}
          >
            {cache === null ? "Not provided" : `${Math.round(cache)}%`}
          </Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Latest reported usage in this chat.{id === "claude" ? " Cache reads / (fresh input + cache reads); excludes cache writes." : id === "antigravity" || id === "pi" ? " Cache reads / (fresh input + cache reads)." : id === "codex" || id === "devin" ? " Cached input / total input tokens." : " Cache token semantics are not provided for this provider."}
        </Text>
      </View>
      <CacheExpiry cacheStore={cacheStore} theme={theme} agentId={agentId} hostId={host.id} />
    </PopoverContainer>
  );
}

export function UsagePopover({ theme, layout, host, embedded = false, ...context }: PluginButtonContentProps & { embedded?: boolean }) {
  const agentId = context.context === "agent" ? context.agentId : "";
  const provider = useAgent(agentId, (agent) => agent.provider);
  const id = provider ? providerId(provider) : null;
  const speed = useSpeed(agentId, host.id, true);
  const providerLabel = id ? providerSpec(id).label : "Provider";
  const speedRate = speed.isError ? null : speed.data?.tokensPerSecond ?? null;
  const speedTtft = speed.isError ? null : speed.data?.ttftMs ?? null;

  return (
    <PopoverContainer compact={layout.compact} embedded={embedded}>
      <View style={{ gap: 2 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 18 }}>
          {providerLabel} speed
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          This chat · {host.label}
        </Text>
      </View>
      <View style={{ gap: 8 }}>
        {speed.isPending ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Loading turn speed…</Text>
        ) : null}
        {speed.isError ? (
          <View
            accessibilityRole="alert"
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.statusWarning, fontSize: 14 }}>
              Could not refresh turn speed.
            </Text>
          </View>
        ) : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <View
            style={{
              flexGrow: 1,
              flexBasis: 130,
              gap: 4,
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>Avg throughput</Text>
            <Text
              style={{
                color: speedRate === null ? theme.colors.foregroundMuted : theme.colors.foreground,
                fontSize: 18,
                fontWeight: "700",
                fontVariant: ["tabular-nums"],
              }}
            >
              {speedRate === null ? "—" : `${speedRate.toFixed(1)} tok/s`}
            </Text>
          </View>
          <View
            style={{
              flexGrow: 1,
              flexBasis: 130,
              gap: 4,
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>First token (TTFT)</Text>
            <Text
              style={{
                color: speedTtft === null ? theme.colors.foregroundMuted : theme.colors.foreground,
                fontSize: 18,
                fontWeight: "700",
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatTtft(speedTtft)}
            </Text>
          </View>
        </View>
        {!speed.isPending && !speed.isError ? (
          <View
            style={{
              gap: 6,
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 14 }}>
              {speed.data?.completedAt
                ? `Last completed turn · ${speed.data.outputTokens?.toLocaleString()} output tokens · ${((speed.data.elapsedMs ?? 0) / 1000).toFixed(1)}s`
                : speed.data?.status === "running"
                  ? (speed.data.ttftMs != null
                    ? "First token received; throughput available after this turn completes."
                    : "Turn running. Throughput available after this turn completes.")
                  : speed.data?.status === "unavailable"
                    ? "This turn did not complete or matching token usage is unavailable."
                    : "No completed turn with matching token usage and duration yet."}
            </Text>
            {speed.data?.completedAt ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Completed {formatHkt(speed.data.completedAt)}
              </Text>
            ) : null}
            {speed.data?.status === "running" && speed.data.completedAt ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                New turn running; showing the last completed turn until it finishes.
              </Text>
            ) : null}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Output tokens / full turn time (including tool and permission waits). TTFT measures turn start to first model output.
            </Text>
          </View>
        ) : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexGrow: 1, flexShrink: 1 }}>
          Updates every 5s while open
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Refresh turn speed"
          disabled={speed.isFetching}
          onPress={() => { void speed.refetch(); }}
          style={{
            minHeight: 44,
            paddingHorizontal: 14,
            justifyContent: "center",
            alignItems: "center",
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            opacity: speed.isFetching ? 0.65 : 1,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {speed.isFetching ? "Refreshing…" : "Refresh"}
          </Text>
        </Pressable>
      </View>
    </PopoverContainer>
  );
}
