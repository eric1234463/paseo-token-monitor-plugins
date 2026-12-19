import { useAgent, useRpc } from "@getpaseo/plugin/client";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { contextBreakdownRpc, contextPartLabels } from "../shared/context";
import { PopoverContainer } from "./popover";
import { formatTokenCount, ProfilerProgressBar } from "./profiler-components";

export function useContextBreakdown(agentId: string, hostId: string, enabled = true) {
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

export function BreakdownPopover(props: PluginButtonContentProps & { embedded?: boolean }) {
  const { theme, layout, host, embedded } = props;
  const { colors } = theme;
  const agentId = props.context === "agent" ? props.agentId : "";
  const { data, isPending, isError } = useContextBreakdown(agentId, host.id);
  const parts = data?.parts.filter(row => row.tokens > 0).sort((a, b) => b.tokens - a.tokens) ?? [];
  return (
    <PopoverContainer compact={layout.compact} embedded={embedded}>
      <View style={{ gap: 4 }}>
        <Text style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>Session breakdown</Text>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          Estimated tokens and share of visible session text
        </Text>
        {data?.truncated && (
          <Text style={{ color: colors.statusWarning, fontSize: 12 }}>Partial session · recent messages only</Text>
        )}
        {isError && (
          <Text style={{ color: colors.statusWarning, fontSize: 12 }}>
            {data ? "Refresh unavailable · showing the last reading" : "Breakdown unavailable"}
          </Text>
        )}
      </View>
      {!isError && parts.length === 0 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>
          {isPending ? "Loading session…" : "No visible tokens yet"}
        </Text>
      )}
      {parts.map(({ part, tokens, sharePct }) => {
        const label = contextPartLabels[part];
        const share = sharePct === null ? "N/A" : `${sharePct.toFixed(1)}%`;
        return (
          <View key={part} style={{ gap: 5 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
              <Text style={{ flex: 1, color: colors.foreground, fontSize: 13 }}>{label}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, fontVariant: ["tabular-nums"] }}>
                {formatTokenCount(tokens)}
              </Text>
              <Text style={{ minWidth: 52, textAlign: "right", color: colors.foreground, fontWeight: "600", fontSize: 13, fontVariant: ["tabular-nums"] }}>
                {share}
              </Text>
            </View>
            <ProfilerProgressBar label={label} pct={sharePct} valueText={share} barColor={colors.accent} theme={theme} />
          </View>
        );
      })}
    </PopoverContainer>
  );
}
