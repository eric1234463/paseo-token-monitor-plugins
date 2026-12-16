import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { contextPartLabels } from "../shared/context";
import type { ContextBreakdown } from "../shared/context";
import { spanCategoryLabels } from "../shared/profiler";
import type {
  CategoryTotal,
  ContextAttribution,
  ProfileScope,
  ProfileSnapshot,
  SkillAttribution,
  SpanCategory,
  SpanRecord,
  ToolBreakdownRow,
} from "../shared/profiler";
import {
  ActionButton,
  BadgeTag,
  MetricRow,
  ProfilerProgressBar,
  SectionCard,
  StateBanner,
  formatMetricValue,
  formatTokenCount,
} from "./profiler-components";
import type { ProfilerTheme } from "./profiler-components";

const MAX_VISIBLE_SKILLS = 8;

const INSTRUCTION_CATEGORIES = new Set<SpanCategory>([
  "harness",
  "rules",
  "skill_catalog",
  "tool_definitions",
  "memory",
  "injected_skill_body",
]);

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
  return `${formatTokenCount(data.skillContentTokens, true)} tokens · ${readsLabel}${suffix}`;
}

export function LegacySkillsSection({ data, theme }: { data: ContextBreakdown; theme: ProfilerTheme }) {
  const [rawExpanded, setExpanded] = useState(false);
  const expanded = Boolean(rawExpanded);
  const used = data.skills.filter((skill) => skill.used);
  const loadedCount = data.loadedSkillsCount;
  const hasMetadata = data.skillsAvailable && data.skillMetadataTokens !== null;
  if (data.usedSkillsCount === 0 && (!hasMetadata || (loadedCount ?? 0) === 0)) return null;
  const canToggle = used.length > MAX_VISIBLE_SKILLS;
  const visible = expanded || !canToggle ? used : used.slice(0, MAX_VISIBLE_SKILLS);
  const hiddenByCap = Math.max(0, data.usedSkillsCount - used.length);
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 15 }}>Skills</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 12, fontVariant: ["tabular-nums"] }}>
          {hasMetadata && loadedCount !== null
            ? `${data.usedSkillsCount} of ${loadedCount} used · ${data.skillReads} read${data.skillReads === 1 ? "" : "s"}`
            : `${data.usedSkillsCount} used · ${data.skillReads} read${data.skillReads === 1 ? "" : "s"}`}
        </Text>
      </View>
      <View style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface1, gap: 8 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>SKILL.md content</Text>
          <Text style={{ color: data.skillContentTokens === null ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 14, fontVariant: ["tabular-nums"], textAlign: "right", flexShrink: 1 }}>
            {skillContentSummary(data)}
          </Text>
        </View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>Loaded metadata</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, fontVariant: ["tabular-nums"], textAlign: "right", flexShrink: 1 }}>
            {hasMetadata && data.skillMetadataTokens !== null
              ? `${formatTokenCount(data.skillMetadataTokens, true)} tokens (${loadedCount ?? 0} loaded${data.usedSkillsCount > 0 && data.usedSkillMetadataTokens !== null ? `, ${formatTokenCount(data.usedSkillMetadataTokens, true)} used` : ""})`
              : "Unavailable"}
          </Text>
        </View>
      </View>
      {visible.map((skill) => (
        <View key={skill.name} style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: 14, flex: 1 }} numberOfLines={1}>{skill.name}</Text>
            <Text style={{ color: skill.contentTokens === null ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
              {skill.contentTokens === null
                ? "Content unavailable"
                : `${formatTokenCount(skill.contentTokens, true)}${skill.unmeasuredReads > 0 ? "+" : ""}`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flex: 1 }} numberOfLines={1}>
              {skillRowSubtitle(skill)}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>
              {skill.metadataTokens !== null ? `meta ${formatTokenCount(skill.metadataTokens, true)}` : "meta unavailable"}
            </Text>
          </View>
        </View>
      ))}
      {canToggle ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={expanded ? "Show fewer skills" : hiddenByCap > 0 ? `Show all ${used.length} listed skills` : `Show all ${used.length} skills`}
          onPress={() => setExpanded((prev) => !prev)}
          style={{ minHeight: 44, paddingHorizontal: 12, justifyContent: "center", alignItems: "center", borderRadius: 6, backgroundColor: theme.colors.surface2 }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600" }}>
            {expanded ? "Show fewer skills" : hiddenByCap > 0 ? `Show all ${used.length} listed skills` : `Show all ${used.length} skills`}
          </Text>
        </Pressable>
      ) : null}
      {hiddenByCap > 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Showing {visible.length} of {data.usedSkillsCount} used skills ({used.length} listed; totals include all {data.usedSkillsCount}).
        </Text>
      ) : null}
    </View>
  );
}

export function LegacyPartRow({
  part,
  theme,
}: {
  part: ContextBreakdown["parts"][number];
  theme: ProfilerTheme;
}) {
  const share = part.sharePct;
  const color = share !== null && share >= 50 ? theme.colors.statusWarning : theme.colors.accent;
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>{contextPartLabels[part.part]}</Text>
        <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
          {share === null ? "—" : `${share.toFixed(1)}%`}
        </Text>
      </View>
      <ProfilerProgressBar
        label={`${contextPartLabels[part.part]} share`}
        pct={share}
        valueText={share === null ? "No content" : `${share.toFixed(1)}% of context`}
        barColor={color}
        theme={theme}
      />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        {formatTokenCount(part.tokens, true)} tokens · {part.items} item{part.items === 1 ? "" : "s"}
        {part.inputTokens !== null && part.outputTokens !== null
          ? ` · in ${formatTokenCount(part.inputTokens, true)} / out ${formatTokenCount(part.outputTokens, true)}`
          : ""}
      </Text>
    </View>
  );
}

function EventDrillList({
  eventIds,
  spansById,
  theme,
}: {
  eventIds: string[];
  spansById: Map<string, SpanRecord>;
  theme: ProfilerTheme;
}) {
  if (eventIds.length === 0) {
    return (
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        No itemized local event references in this page.
      </Text>
    );
  }
  return (
    <View style={{ gap: 8, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: theme.colors.border }}>
      {eventIds.slice(0, 10).map((eventId) => {
        const span = spansById.get(eventId);
        if (!span) {
          return (
            <Text key={eventId} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Event ref {eventId} (timeline navigation unavailable; local reference only)
            </Text>
          );
        }
        return (
          <View key={eventId} style={{ gap: 2, paddingVertical: 2 }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }}>
                {span.previewLabel || span.toolName || spanCategoryLabels[span.category]}
              </Text>
              <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                {formatTokenCount(span.estimatedTokens, true)} tokens
              </Text>
            </View>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              Ref {span.itemId} · {span.turnId ? `Turn ${span.turnId}` : `Segment ${span.segmentIndex}`}
              {span.transport ? ` · ${span.transport}` : ""}
              {span.partial ? " · partial" : ""}
              {span.clipped ? " · clipped" : ""}
              {span.isError ? " · error" : ""}
            </Text>
          </View>
        );
      })}
      {eventIds.length > 10 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          Showing 10 of {eventIds.length} event references.
        </Text>
      ) : null}
    </View>
  );
}

function ToolDrillRow({
  tool,
  expanded,
  onToggle,
  spansById,
  theme,
}: {
  tool: ToolBreakdownRow;
  expanded: boolean;
  onToggle(): void;
  spansById: Map<string, SpanRecord>;
  theme: ProfilerTheme;
}) {
  return (
    <View style={{ gap: 8, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: theme.colors.border }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${tool.name} (${tool.transport}), ${formatTokenCount(tool.tokens, true)} tokens`}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{ minHeight: 44, justifyContent: "center", paddingVertical: 6, gap: 4 }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", flex: 1 }} numberOfLines={1}>
            {expanded ? "▾" : "▸"} {tool.name} ({tool.transport})
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {formatTokenCount(tool.tokens, true)}
            {tool.sharePct !== null ? ` (${tool.sharePct.toFixed(1)}%)` : ""}
          </Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {tool.spanCount} span{tool.spanCount === 1 ? "" : "s"} · {tool.eventIds.length} event ref{tool.eventIds.length === 1 ? "" : "s"}
        </Text>
      </Pressable>
      {expanded ? <EventDrillList eventIds={tool.eventIds} spansById={spansById} theme={theme} /> : null}
    </View>
  );
}

function CategoryDrillRow({
  category,
  expanded,
  onToggle,
  expandedToolKey,
  onToggleTool,
  spansById,
  theme,
}: {
  category: CategoryTotal;
  expanded: boolean;
  onToggle(): void;
  expandedToolKey: string | null;
  onToggleTool(key: string): void;
  spansById: Map<string, SpanRecord>;
  theme: ProfilerTheme;
}) {
  const share = category.sharePct;
  const barColor = share !== null && share >= 50 ? theme.colors.statusWarning : theme.colors.accent;
  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: expanded ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${category.label}, ${formatTokenCount(category.tokens, true)} tokens`}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{ minHeight: 44, justifyContent: "center", gap: 6 }}
      >
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14, flex: 1 }}>
            {expanded ? "▾" : "▸"} {category.label}
          </Text>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
            {formatTokenCount(category.tokens, true)} {share === null ? "" : `(${share.toFixed(1)}%)`}
          </Text>
        </View>
        <ProfilerProgressBar
          label={`${category.label} share`}
          pct={share}
          valueText={share === null ? "No denominator" : `${share.toFixed(1)}% of visible segment`}
          barColor={barColor}
          theme={theme}
        />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
          {category.spanCount} span{category.spanCount === 1 ? "" : "s"}
          {category.partialCount > 0 ? ` · ${category.partialCount} partial` : ""}
          {category.tools.length > 0 ? ` · ${category.tools.length} tool${category.tools.length === 1 ? "" : "s"}` : ""}
        </Text>
      </Pressable>
      {expanded ? (
        <View style={{ gap: 8 }}>
          {category.tools.length > 0 ? (
            category.tools.map((tool) => {
              const key = `${category.category}:${tool.name}`;
              return (
                <ToolDrillRow
                  key={key}
                  tool={tool}
                  expanded={expandedToolKey === key}
                  onToggle={() => onToggleTool(key)}
                  spansById={spansById}
                  theme={theme}
                />
              );
            })
          ) : (
            <EventDrillList eventIds={category.eventIds} spansById={spansById} theme={theme} />
          )}
        </View>
      ) : null}
    </View>
  );
}

function SkillAttributionList({
  skills,
  catalogEstimatedTokens,
  compact,
  theme,
}: {
  skills: SkillAttribution[];
  catalogEstimatedTokens: number | null;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const [rawExpanded, setExpanded] = useState(false);
  const expanded = Boolean(rawExpanded);
  if (skills.length === 0 && catalogEstimatedTokens === null) return null;
  const visible = expanded || skills.length <= MAX_VISIBLE_SKILLS ? skills : skills.slice(0, MAX_VISIBLE_SKILLS);
  return (
    <SectionCard
      title="Skills & catalog attribution"
      trailing={catalogEstimatedTokens !== null ? <BadgeTag text={`Catalog ~${catalogEstimatedTokens.toLocaleString("en-US")}`} theme={theme} /> : undefined}
      theme={theme}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
        Catalog estimates from commands() stay outside the visible segment sum.
      </Text>
      {visible.map((skill) => {
        const flags = [
          skill.available ? "available" : null,
          skill.invoked ? "invoked" : null,
          skill.read ? `read (${skill.readCount})` : null,
          skill.injected ? "injected" : null,
          skill.transport ?? null,
        ].filter(Boolean).join(" · ");
        return (
          <View key={skill.name} style={{ gap: 2, paddingVertical: 2 }}>
            <MetricRow
              label={skill.name}
              value={
                skill.readBodyTokens !== null
                  ? `read ${formatTokenCount(skill.readBodyTokens, true)}`
                  : skill.injectedBodyTokens !== null
                    ? `injected ${formatTokenCount(skill.injectedBodyTokens, true)}`
                    : skill.read
                      ? "Content unavailable"
                      : "No body read"
              }
              note={[
                flags || "observed",
                skill.metadataTokens !== null ? `meta ${formatTokenCount(skill.metadataTokens, true)}` : "meta unavailable",
              ].join(" · ")}
              compact={compact}
              theme={theme}
            />
          </View>
        );
      })}
      {skills.length > MAX_VISIBLE_SKILLS ? (
        <ActionButton
          label={expanded ? "Show fewer skills" : `Show all ${skills.length} skills`}
          onPress={() => setExpanded((prev) => !prev)}
          theme={theme}
        />
      ) : null}
    </SectionCard>
  );
}

export function ProfilerContextView({
  snapshot,
  isLoading = false,
  legacyBreakdown,
  isNativeProfile,
  scope,
  onScopeChange,
  onLoadMore,
  isLoadingMore,
  compact,
  theme,
}: {
  snapshot: ProfileSnapshot | null;
  isLoading?: boolean;
  legacyBreakdown: ContextBreakdown | null;
  isNativeProfile: boolean;
  scope: ProfileScope;
  onScopeChange(next: ProfileScope): void;
  onLoadMore?(): void;
  isLoadingMore?: boolean;
  compact: boolean;
  theme: ProfilerTheme;
}) {
  const [rawExpandedCategory, setExpandedCategory] = useState<string | null>(null);
  const [rawExpandedTool, setExpandedTool] = useState<string | null>(null);
  const [rawShowNotes, setShowNotes] = useState(false);
  const expandedCategory = typeof rawExpandedCategory === "string" ? rawExpandedCategory : null;
  const expandedTool = typeof rawExpandedTool === "string" ? rawExpandedTool : null;
  const showNotes = Boolean(rawShowNotes);

  const spansById = new Map<string, SpanRecord>();
  for (const row of snapshot?.rows ?? []) {
    if (row.kind === "span") {
      spansById.set(row.span.id, row.span);
      spansById.set(row.span.itemId, row.span);
    }
  }

  const windowInfo = snapshot?.overview.window;
  const used = windowInfo?.used.value ?? legacyBreakdown?.usedTokens ?? null;
  const max = windowInfo?.max.value ?? legacyBreakdown?.maxTokens ?? null;
  const authoritative = used !== null && max !== null && max > 0;
  const usedPct = authoritative ? Math.min(100, (used / max) * 100) : null;
  const visibleFallback = windowInfo?.visibleEstimateFallback?.value ?? legacyBreakdown?.estimatedTokens ?? null;

  const context: ContextAttribution | undefined = snapshot?.context;
  const instructionCategories = (context?.categories ?? []).filter((cat) => INSTRUCTION_CATEGORIES.has(cat.category));
  const nonInstructionCategories = (context?.categories ?? []).filter((cat) => !INSTRUCTION_CATEGORIES.has(cat.category));

  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
        <View style={{ flex: compact ? undefined : 1 }}>
          <ActionButton
            label="Current segment"
            selected={scope === "current_segment"}
            onPress={() => onScopeChange("current_segment")}
            theme={theme}
          />
        </View>
        <View style={{ flex: compact ? undefined : 1 }}>
          <ActionButton
            label="Scanned history"
            selected={scope === "scanned_history"}
            onPress={() => onScopeChange("scanned_history")}
            theme={theme}
          />
        </View>
      </View>

      <SectionCard
        title="Reported capacity"
        trailing={windowInfo?.stale ? <BadgeTag text="Stale" tone="warning" theme={theme} /> : undefined}
        theme={theme}
      >
        <MetricRow
          label="Window used"
          value={
            authoritative
              ? `${usedPct!.toFixed(1)}%`
              : visibleFallback !== null
                ? `${formatTokenCount(visibleFallback, true)} tokens`
                : "Not provided"
          }
          compact={compact}
          theme={theme}
          prominent
        />
        {authoritative ? (
          <>
            <ProfilerProgressBar
              label="Context window used"
              pct={usedPct}
              valueText={`${usedPct!.toFixed(1)}% used`}
              barColor={usedPct! >= 90 ? theme.colors.statusDanger : usedPct! >= 70 ? theme.colors.statusWarning : theme.colors.accent}
              theme={theme}
            />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
              {Math.round(used!).toLocaleString("en-US")} / {Math.round(max!).toLocaleString("en-US")} tokens · occupancy excludes output
            </Text>
          </>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Provider did not report positive window maximum; utilization percentage is hidden.
          </Text>
        )}
      </SectionCard>

      {context && (context.compaction.count > 0 || context.compaction.failedCount > 0 || context.compaction.unknownBoundary || context.compaction.missingSummary || snapshot?.coverage.truncated) ? (
        <SectionCard title="Compaction & scan boundaries" theme={theme}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
            {context.compaction.count === 0
              ? "No completed compaction observed in scanned items."
              : `Segment #${context.compaction.currentSegmentIndex} · ${context.compaction.count} successful compaction${context.compaction.count === 1 ? "" : "s"}.`}
            {context.compaction.failedCount > 0 ? ` ${context.compaction.failedCount} failed (did not reset segment).` : ""}
            {context.compaction.pendingCount > 0 ? ` ${context.compaction.pendingCount} pending.` : ""}
            {context.compaction.unknownBoundary ? " Compaction boundary unknown." : ""}
            {context.compaction.missingSummary ? " Replacement summary missing." : ""}
          </Text>
          {snapshot?.coverage.truncated ? (
            <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>
              Long chat: only the latest {snapshot.coverage.scannedItems} items were scanned, so part shares and earlier skill reads or invocations outside this window are omitted.
            </Text>
          ) : null}
        </SectionCard>
      ) : null}

      {!isNativeProfile && legacyBreakdown ? (
        <>
          <LegacySkillsSection data={legacyBreakdown} theme={theme} />
          {legacyBreakdown.parts.filter((row) => row.tokens > 0).map((row) => (
            <LegacyPartRow key={row.part} part={row} theme={theme} />
          ))}
          {legacyBreakdown.overheadTokens !== null && used !== null && max !== null && max > 0 ? (
            <View style={{ gap: 8 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}>
                <Text style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: 14 }}>System prompt & definitions</Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14, fontVariant: ["tabular-nums"] }}>
                  {Math.min(100, (legacyBreakdown.overheadTokens / max) * 100).toFixed(1)}%
                </Text>
              </View>
              <ProfilerProgressBar
                label="System prompt and tool definition overhead"
                pct={Math.min(100, (legacyBreakdown.overheadTokens / max) * 100)}
                valueText={`${Math.min(100, (legacyBreakdown.overheadTokens / max) * 100).toFixed(1)}% of context`}
                barColor={theme.colors.statusWarning}
                theme={theme}
              />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                {formatTokenCount(legacyBreakdown.overheadTokens, true)} tokens · reported use minus visible estimate
              </Text>
            </View>
          ) : null}
          {context && context.categories.some((c) => c.tools.length > 0) ? (
            <SectionCard title="Tool drill-down" theme={theme}>
              {context.categories
                .filter((c) => c.tools.length > 0)
                .map((cat) => (
                  <CategoryDrillRow
                    key={cat.category}
                    category={cat}
                    expanded={expandedCategory === cat.category}
                    onToggle={() => setExpandedCategory((prev) => (prev === cat.category ? null : cat.category))}
                    expandedToolKey={expandedTool}
                    onToggleTool={(key) => setExpandedTool((prev) => (prev === key ? null : key))}
                    spansById={spansById}
                    theme={theme}
                  />
                ))}
            </SectionCard>
          ) : null}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            Estimates from visible chat text (~4 chars/token; part rows cap each item at 20,000 chars). MCP calls are split out by the mcp__ tool-name prefix.
            Skill content reflects SKILL.md read outputs observed in scanned history (not guaranteed still resident after compaction; marks content unavailable when omitted) and belongs to Tool calls or MCP tools without adding to totals—because skill reads use full observed output length, they can exceed capped part rows. Loaded skill metadata from commands() sits in System prompt & definitions (neither is double-counted).
            System prompt & definitions is reported window use minus the visible estimate, so visible parts plus this row equal the reported total.
          </Text>
        </>
      ) : null}

      {isNativeProfile && context ? (
        <>
          <SectionCard
            title="Visible composition"
            trailing={
              <Text style={{ color: theme.colors.foreground, fontSize: 15, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                {formatTokenCount(context.totalEstimatedTokens, true)} tokens
              </Text>
            }
            theme={theme}
          >
            {nonInstructionCategories.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
                No visible conversation or tool spans recorded in this segment.
              </Text>
            ) : (
              nonInstructionCategories.map((cat) => (
                <CategoryDrillRow
                  key={cat.category}
                  category={cat}
                  expanded={expandedCategory === cat.category}
                  onToggle={() => setExpandedCategory((prev) => (prev === cat.category ? null : cat.category))}
                  expandedToolKey={expandedTool}
                  onToggleTool={(key) => setExpandedTool((prev) => (prev === key ? null : key))}
                  spansById={spansById}
                  theme={theme}
                />
              ))
            )}
          </SectionCard>

          {instructionCategories.length > 0 ? (
            <SectionCard title="Instruction evidence" theme={theme}>
              {instructionCategories.map((cat) => (
                <CategoryDrillRow
                  key={cat.category}
                  category={cat}
                  expanded={expandedCategory === cat.category}
                  onToggle={() => setExpandedCategory((prev) => (prev === cat.category ? null : cat.category))}
                  expandedToolKey={expandedTool}
                  onToggleTool={(key) => setExpandedTool((prev) => (prev === key ? null : key))}
                  spansById={spansById}
                  theme={theme}
                />
              ))}
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                Only provenance-verified instructions appear here; Harness is never inferred by subtraction.
              </Text>
            </SectionCard>
          ) : null}

          <SkillAttributionList
            skills={context.skills}
            catalogEstimatedTokens={context.catalogEstimatedTokens}
            compact={compact}
            theme={theme}
          />

          <SectionCard
            title="Unexplained difference & methodology"
            trailing={
              <ActionButton
                label={showNotes ? "Hide notes" : "How estimates work"}
                accessibilityLabel={showNotes ? "Hide context estimation notes" : "Show context estimation notes"}
                onPress={() => setShowNotes((prev) => !prev)}
                theme={theme}
              />
            }
            theme={theme}
          >
            {context.reportedMinusVisible.aligned && context.reportedMinusVisible.value !== null ? (
              <>
                <MetricRow
                  label="Reported minus visible"
                  value={`${context.reportedMinusVisible.value < 0 ? "-" : ""}${Math.abs(context.reportedMinusVisible.value).toLocaleString("en-US")} tokens`}
                  valueTone={context.reportedMinusVisible.negativeWarning || context.reportedMinusVisible.value < 0 ? "warning" : "default"}
                  compact={compact}
                  theme={theme}
                  prominent
                />
                {context.reportedMinusVisible.negativeWarning || context.reportedMinusVisible.value < 0 ? (
                  <StateBanner
                    tone="warning"
                    title="Negative unexplained difference"
                    detail="Visible span estimate exceeds reported window usage; do not treat residual as overhead."
                    theme={theme}
                  />
                ) : null}
              </>
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
                Unexplained difference hidden: {context.reportedMinusVisible.reason ?? "incomplete scan or unaligned snapshot."}
              </Text>
            )}
            {showNotes ? (
              <View style={{ gap: 6, paddingTop: 4 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  {context.heuristicNote} Even a full scan cannot prove current residency.
                </Text>
                {instructionCategories.length === 0 ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    No proven injected instruction blocks observed with provenance (Harness is never inferred by subtraction).
                  </Text>
                ) : null}
                {context.partialSpanCount > 0 || context.skippedBinaryCount > 0 || context.skippedModalityCount > 0 || context.unknownResultCount > 0 ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                    Incomplete spans: {context.partialSpanCount} partial · {context.unknownResultCount} missing result text · {context.skippedBinaryCount} skipped binary · {context.skippedModalityCount} unsupported modality.
                  </Text>
                ) : null}
              </View>
            ) : null}
          </SectionCard>

          {snapshot?.nextCursor && onLoadMore ? (
            <ActionButton
              label={isLoadingMore ? "Loading more spans…" : "Load more spans"}
              disabled={isLoadingMore}
              onPress={onLoadMore}
              theme={theme}
            />
          ) : null}
        </>
      ) : null}

      {isNativeProfile && !context ? (
        <StateBanner
          tone="info"
          title={isLoading ? "Loading context attribution" : "Context attribution unavailable"}
          detail={isLoading ? "Scanning timeline segments, tools and instruction provenance…" : formatMetricValue(snapshot?.overview.window.used ?? {
            value: null,
            unit: "tokens",
            source: "unknown",
            scope: "segment",
            asOf: null,
            quality: "unknown",
            coverage: "unavailable",
            reason: null,
          })}
          theme={theme}
        />
      ) : null}
    </View>
  );
}
