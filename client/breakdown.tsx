import { useAgent, useRpc } from "@getpaseo/plugin/client";
import type { PluginButtonContentProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { contextBreakdownRpc, contextPartLabels } from "../shared/context";
import type { ContextBreakdown, SessionSkill } from "../shared/context";
import { PopoverContainer } from "./popover";
import { formatTokenCount, ProfilerProgressBar } from "./profiler-components";

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function skillSignals(skill: SessionSkill) {
  const signals = [];
  if (skill.commands) signals.push(count(skill.commands, "command"));
  if (skill.invocations) signals.push(count(skill.invocations, "invocation"));
  if (!signals.length) signals.push("Read only");
  if (skill.reads) signals.push(count(skill.reads, "read"));
  return signals.join(" · ");
}

function SessionActivity({ data, theme }: { data: ContextBreakdown; theme: PluginButtonContentProps["theme"] }) {
  const activity = data.activity;
  if (!activity) return null; // Older hosts provide category totals only.
  const { skills, skillCount, topCalls, mcpServers, mcpServerCount } = activity;
  const mcp = data.parts.find(p => p.part === "mcp");
  const { colors } = theme;
  const section = { gap: 9, paddingTop: 12, borderTopWidth: 1, borderTopColor: colors.border };
  const heading = { color: colors.foreground, fontSize: 14, fontWeight: "600" } as const;
  const nameStyle = { flex: 1, minWidth: 0, color: colors.foreground, fontSize: 13 };
  const muted = { color: colors.foregroundMuted, fontSize: 12 };
  const row = { flexDirection: "row", gap: 8, alignItems: "baseline" } as const;
  const numberStyle = { textAlign: "right", color: colors.foreground, fontSize: 13 } as const;
  const callTable = (rows: typeof topCalls, label: string) => (
    <View style={{ gap: 7 }}>
      <View style={row}>
        <Text style={[muted, { flex: 1 }]}>{label}</Text>
        <Text style={muted}>Calls</Text>
        <Text style={[muted, { width: 74, textAlign: "right" }]}>Est. tokens</Text>
      </View>
      {rows.map((r, index) => (
        <View key={index} style={row}>
          <Text style={nameStyle} numberOfLines={2} ellipsizeMode="middle" accessibilityLabel={r.name}>
            {label === "Tool" ? r.name.replace(/^mcp__(.+?)__/i, "$1 / ") : r.name}
          </Text>
          <Text style={[numberStyle, { fontVariant: ["tabular-nums"] }]}>{r.calls}</Text>
          <Text style={[numberStyle, { width: 74, fontVariant: ["tabular-nums"] }]}>{formatTokenCount(r.tokens)}</Text>
        </View>
      ))}
    </View>
  );
  return (
    <>
      <View style={section}>
        <Text style={heading}>Skill activity</Text>
        {!data.skillsAvailable && <Text style={muted}>Skill commands unavailable · showing observed tools and reads</Text>}
        {!skills.length && <Text style={muted}>No skill triggers or reads observed</Text>}
        {skills.map(skill => (
          <View key={skill.name} style={{ gap: 3 }}>
            <View style={row}>
              <Text style={nameStyle} numberOfLines={2}>{skill.name}</Text>
              {skill.reads > 0 && (
                <Text style={[muted, { fontVariant: ["tabular-nums"] }]}>
                  Load {skill.loadTokens === null ? "N/A" : formatTokenCount(skill.loadTokens, true)}
                </Text>
              )}
            </View>
            <Text style={[muted, { fontVariant: ["tabular-nums"] }]}>{skillSignals(skill)}</Text>
          </View>
        ))}
        {skillCount > skills.length && <Text style={muted}>Showing {skills.length} of {skillCount} skills</Text>}
        {skills.length > 0 && <Text style={muted}>Load estimates cover SKILL.md text only.</Text>}
      </View>
      <View style={section}>
        <Text style={heading}>Top 5 tools</Text>
        {topCalls.length ? callTable(topCalls, "Tool") : <Text style={muted}>No tool calls observed</Text>}
      </View>
      <View style={section}>
        <Text style={heading}>MCP usage</Text>
        {mcp?.items ? (
          <>
            <Text style={[muted, { fontVariant: ["tabular-nums"] }]}>
              {count(mcp.items, "call")} · {formatTokenCount(mcp.inputTokens, true)} in · {formatTokenCount(mcp.outputTokens, true)} out
            </Text>
            {callTable(mcpServers, "Server")}
            {mcpServerCount > mcpServers.length && <Text style={muted}>Showing {mcpServers.length} of {mcpServerCount} servers</Text>}
            <Text style={muted}>MCP calls also count toward the tool ranking.</Text>
          </>
        ) : <Text style={muted}>No MCP calls observed</Text>}
      </View>
    </>
  );
}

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
      {data && <SessionActivity data={data} theme={theme} />}
    </PopoverContainer>
  );
}
