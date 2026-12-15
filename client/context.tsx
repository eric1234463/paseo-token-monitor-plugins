import { useRpc } from "@getpaseo/plugin/client";
import type { PluginButtonContentProps, PluginButtonIconProps } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { contextBreakdownRpc, contextPartLabels, contextPillLabel } from "../shared/context";
import type { ContextBreakdown } from "../shared/context";
import { formatHkt } from "../shared/usage";
import { PopoverContainer } from "./popover";

function useContextBreakdown(agentId: string, hostId: string) {
  const read = useRpc(contextBreakdownRpc);
  return useQuery({
    queryKey: ["token-context", hostId, agentId],
    queryFn: () => read({ agentId }),
    enabled: Boolean(agentId), staleTime: 10_000, refetchInterval: 15_000, retry: false,
  });
}

export function ContextIcon(props: PluginButtonIconProps & { onLabel(label: string): void }) {
  const agentId = props.context === "agent" ? props.agentId : "";
  const { data } = useContextBreakdown(agentId, props.host.id);
  const label = data ? contextPillLabel(data.usedTokens, data.maxTokens, data.estimatedTokens) : "Context…";
  useEffect(() => props.onLabel(label), [label, props.onLabel]);
  return <Text style={{ color: props.color, fontSize: props.size }} accessibilityLabel="Context window breakdown">▦</Text>;
}

function PartRow({ part, theme }: { part: ContextBreakdown["parts"][number]; theme: PluginButtonContentProps["theme"] }) {
  const share = part.sharePct;
  const color = share !== null && share >= 50 ? theme.colors.statusWarning : theme.colors.accent;
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{contextPartLabels[part.part]}</Text>
        <Text style={{ color: theme.colors.foreground, fontVariant: ["tabular-nums"] }}>
          {share === null ? "—" : `${share.toFixed(1)}%`}
        </Text>
      </View>
      <View accessibilityRole="progressbar" accessibilityLabel={`${contextPartLabels[part.part]} share`}
        accessibilityValue={share === null ? { text: "No content" } : { min: 0, max: 100, now: share, text: `${share.toFixed(1)}% of context` }}
        style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
        {share === null || share <= 0 ? null : <View style={{ height: 6, width: `${share}%`, backgroundColor: color }} />}
      </View>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        ~{part.tokens.toLocaleString("en-US")} tokens · {part.items} item{part.items === 1 ? "" : "s"}{part.inputTokens !== null && part.outputTokens !== null
          ? ` · in ~${part.inputTokens.toLocaleString("en-US")} / out ~${part.outputTokens.toLocaleString("en-US")}` : ""}
      </Text>
    </View>
  );
}

const MAX_VISIBLE_SKILLS = 8;

function skillRowSubtitle(skill: ContextBreakdown["skills"][number]): string {
  const parts = [`${skill.reads} read${skill.reads === 1 ? "" : "s"}`];
  if (skill.unmeasuredReads > 0 && skill.unmeasuredReads < skill.reads) {
    parts.push(`${skill.unmeasuredReads} without text`);
  }
  if (skill.signals.toolCall) parts.push("tool call");
  if (skill.signals.slashMention) parts.push("/mention");
  return parts.join(" · ");
}

function skillContentSummary(data: ContextBreakdown): string {
  const readsLabel = `${data.skillReads} read${data.skillReads === 1 ? "" : "s"}`;
  if (data.skillContentTokens === null) {
    return `Unavailable · ${readsLabel} (no returned text)`;
  }
  const suffix = data.unmeasuredSkillReads > 0 ? ` (${data.unmeasuredSkillReads} without text)` : "";
  return `~${data.skillContentTokens.toLocaleString("en-US")} tokens · ${readsLabel}${suffix}`;
}

function SkillsSection({ data, theme }: { data: ContextBreakdown; theme: PluginButtonContentProps["theme"] }) {
  const [expanded, setExpanded] = useState(false);
  const used = data.skills.filter((skill) => skill.used);
  const loadedCount = data.loadedSkillsCount;
  const hasMetadata = data.skillsAvailable && data.skillMetadataTokens !== null;
  if (data.usedSkillsCount === 0 && (!hasMetadata || (loadedCount ?? 0) === 0)) return null;
  const canToggle = used.length > MAX_VISIBLE_SKILLS;
  const visible = expanded || !canToggle ? used : used.slice(0, MAX_VISIBLE_SKILLS);
  const hiddenByCap = Math.max(0, data.usedSkillsCount - used.length);
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Skills</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          {hasMetadata && loadedCount !== null
            ? `${data.usedSkillsCount} of ${loadedCount} used · ${data.skillReads} read${data.skillReads === 1 ? "" : "s"}`
            : `${data.usedSkillsCount} used · ${data.skillReads} read${data.skillReads === 1 ? "" : "s"}`}
        </Text>
      </View>
      <View style={{ padding: 10, borderRadius: 8, backgroundColor: theme.colors.surface1, gap: 4 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>SKILL.md content</Text>
          <Text style={{ color: data.skillContentTokens === null ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"], textAlign: "right", flexShrink: 1 }}>
            {skillContentSummary(data)}
          </Text>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>Loaded metadata</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"], textAlign: "right", flexShrink: 1 }}>
            {hasMetadata && data.skillMetadataTokens !== null
              ? `~${data.skillMetadataTokens.toLocaleString("en-US")} tokens (${loadedCount ?? 0} loaded${data.usedSkillsCount > 0 && data.usedSkillMetadataTokens !== null ? `, ~${data.usedSkillMetadataTokens.toLocaleString("en-US")} used` : ""})`
              : "Unavailable"}
          </Text>
        </View>
      </View>
      {visible.map((skill) => <View key={skill.name} style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foreground, flex: 1 }} numberOfLines={1}>{skill.name}</Text>
          <Text style={{ color: skill.contentTokens === null ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {skill.contentTokens === null
              ? "Content unavailable"
              : `~${skill.contentTokens.toLocaleString("en-US")}${skill.unmeasuredReads > 0 ? "+" : ""}`}
          </Text>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }} numberOfLines={1}>
            {skillRowSubtitle(skill)}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
            {skill.metadataTokens !== null ? `meta ~${skill.metadataTokens.toLocaleString("en-US")}` : "meta unavailable"}
          </Text>
        </View>
      </View>)}
      {canToggle ? <Pressable accessibilityRole="button"
        accessibilityLabel={expanded ? "Show fewer skills" : hiddenByCap > 0 ? `Show all ${used.length} listed skills` : `Show all ${used.length} skills`}
        onPress={() => setExpanded((prev) => !prev)}
        style={{ minHeight: 44, paddingHorizontal: 10, justifyContent: "center", alignItems: "center", borderRadius: 6, backgroundColor: theme.colors.surface2 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
          {expanded ? "Show fewer skills" : hiddenByCap > 0 ? `Show all ${used.length} listed skills` : `Show all ${used.length} skills`}
        </Text>
      </Pressable> : null}
      {hiddenByCap > 0 ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        Showing {visible.length} of {data.usedSkillsCount} used skills ({used.length} listed; totals include all {data.usedSkillsCount}).
      </Text> : null}
    </View>
  );
}

export function ContextPopover({ theme, layout, host, embedded = false, ...context }: PluginButtonContentProps & { embedded?: boolean }) {
  const agentId = context.context === "agent" ? context.agentId : "";
  const { data, isPending, isFetching, isError, refetch } = useContextBreakdown(agentId, host.id);
  const used = data?.usedTokens ?? null;
  const max = data?.maxTokens ?? null;
  const authoritative = used !== null && max !== null && max > 0;
  const usedPct = authoritative ? Math.min(100, used / max * 100) : null;
  // Residual closes the arithmetic: visible parts + this = reported window use.
  const overhead = data?.overheadTokens ?? null;
  const overheadPct = authoritative && overhead !== null ? Math.min(100, overhead / max! * 100) : null;
  return (
    <PopoverContainer compact={layout.compact} embedded={embedded}>
      <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 16 }}>Context</Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>This chat · {host.label}</Text>
      {isPending ? <Text style={{ color: theme.colors.foregroundMuted }}>Reading context…</Text> : null}
      {isError ? <Text style={{ color: theme.colors.statusWarning }}>Could not refresh context. Try Refresh.</Text> : null}
      {data ? <>
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>Window used</Text>
            <Text style={{ color: theme.colors.foreground, fontVariant: ["tabular-nums"] }}>
              {authoritative ? `${usedPct!.toFixed(1)}%` : `~${data.estimatedTokens.toLocaleString("en-US")} tokens`}
            </Text>
          </View>
          {authoritative ? <>
            <View accessibilityRole="progressbar" accessibilityLabel="Context window used"
              accessibilityValue={{ min: 0, max: 100, now: usedPct!, text: `${usedPct!.toFixed(1)}% used` }}
              style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
              <View style={{ height: 6, width: `${usedPct!}%`,
                backgroundColor: usedPct! >= 90 ? theme.colors.statusDanger : usedPct! >= 70 ? theme.colors.statusWarning : theme.colors.accent }} />
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {used!.toLocaleString("en-US")} / {max!.toLocaleString("en-US")} tokens · estimated parts below
            </Text>
          </> : <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Provider did not report window usage; totals are estimated from visible timeline.
          </Text>}
        </View>
        <SkillsSection data={data} theme={theme} />
        {data.parts.filter((row) => row.tokens > 0).map((row) => <PartRow key={row.part} part={row} theme={theme} />)}
        {overhead !== null && overheadPct !== null ? <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>System prompt & definitions</Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontVariant: ["tabular-nums"] }}>
              {overheadPct.toFixed(1)}%
            </Text>
          </View>
          <View accessibilityRole="progressbar" accessibilityLabel="System prompt and tool definition overhead"
            accessibilityValue={{ min: 0, max: 100, now: overheadPct, text: `${overheadPct.toFixed(1)}% of context` }}
            style={{ height: 6, borderRadius: 3, backgroundColor: theme.colors.surface2, overflow: "hidden" }}>
            {overheadPct <= 0 ? null : <View style={{ height: 6, width: `${overheadPct}%`, backgroundColor: theme.colors.statusWarning }} />}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            ~{overhead.toLocaleString("en-US")} tokens · reported use minus visible estimate
          </Text>
        </View> : null}
        {data.truncated ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
          Long chat: only the latest {data.itemCount} items were scanned, so part shares and earlier skill reads or invocations outside this window are omitted.
        </Text> : null}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Estimates from visible chat text (~4 chars/token; part rows cap each item at 20,000 chars). MCP calls are split out by the mcp__ tool-name prefix.
          Skill content reflects SKILL.md read outputs observed in scanned history (not guaranteed still resident after compaction; marks content unavailable when omitted) and belongs to Tool calls or MCP tools without adding to totals—because skill reads use full observed output length, they can exceed capped part rows. Loaded skill metadata from commands() sits in System prompt & definitions (neither is double-counted).
          System prompt & definitions is reported window use minus the visible estimate, so visible parts plus this row equal the reported total.
        </Text>
      </> : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }}>
          {data ? `Updated ${formatHkt(data.fetchedAt)}` : "Breakdown by content part"}
        </Text>
        <Pressable accessibilityRole="button" accessibilityLabel="Refresh context breakdown" disabled={isFetching}
          onPress={() => { void refetch(); }} style={{ padding: 8, borderRadius: 6, backgroundColor: theme.colors.surface2 }}>
          <Text style={{ color: theme.colors.foreground }}>{isFetching ? "Refreshing…" : "Refresh"}</Text>
        </Pressable>
      </View>
    </PopoverContainer>
  );
}
