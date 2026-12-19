import type { PaseoApi } from "@getpaseo/client";
import { aggregateContext, aggregateSkills, contextItemFromRow, extractSkillRead, hiddenOverheadTokens } from "../shared/context";
import type { ContextBreakdown, ContextItem, SkillReadObservation } from "../shared/context";
import { extractShellCatSkillRead, invokedSkill, sessionSkillActivity } from "../shared/analytics-skills";

const PAGE_LIMIT = 200;
// SHORTCUT: cap full-history scan at 5 pages (1000 items); raise or cursor-cache if long chats truncate often.
const MAX_PAGES = 5;

const safeCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function createContextReader(signal: AbortSignal) {
  return async ({ agentId }: { agentId: string }, { paseo }: { paseo: PaseoApi }): Promise<ContextBreakdown> => {
    const ref = paseo.agents.ref(agentId);
    await ref.refresh();
    if (signal.aborted) throw new Error("Context breakdown cancelled.");
    const usage = ref.current()?.lastUsage ?? null;
    const usedTokens = safeCount(usage?.contextWindowUsedTokens);
    const maxRaw = safeCount(usage?.contextWindowMaxTokens);
    const maxTokens = maxRaw !== null && maxRaw > 0 ? maxRaw : null;

    const items: ContextItem[] = [];
    const skillReads: SkillReadObservation[] = [];
    const invocations: string[] = [];
    const seenEntries = new Set<number>();
    let truncated = false;
    // First page reads the tail; older pages walk back through the start cursor.
    let page = await ref.timeline.refetch({ direction: "tail", limit: PAGE_LIMIT, projection: "canonical" });
    for (let seen = 0; seen < MAX_PAGES; seen++) {
      if (signal.aborted) throw new Error("Context breakdown cancelled.");
      for (const entry of page.entries ?? []) {
        if (Number.isSafeInteger(entry.seqStart)) {
          if (seenEntries.has(entry.seqStart)) continue;
          seenEntries.add(entry.seqStart);
        }
        const row = (entry as { item?: Record<string, unknown> }).item;
        if (!row || typeof row !== "object") continue;
        items.push(contextItemFromRow(row));
        if (row.type === "tool_call") {
          const invocation = invokedSkill(row);
          if (invocation) invocations.push(invocation);
          const skillRead = extractSkillRead(row);
          if (skillRead) {
            skillReads.push(skillRead);
          } else {
            const cat = extractShellCatSkillRead(row);
            if (cat) skillReads.push({ skillName: cat.skillSlug, content: cat.content });
          }
        }
      }
      if (!page.hasOlder) break;
      if (!page.startCursor || seen === MAX_PAGES - 1) { truncated = true; break; }
      page = await ref.timeline.refetch({ direction: "before", cursor: page.startCursor, limit: PAGE_LIMIT, projection: "canonical" });
    }

    const { parts, estimatedTokens, itemCount, topTools, topCalls, mcpServers, mcpServerCount } = aggregateContext(items);
    const overheadTokens = usedTokens !== null && maxTokens !== null
      ? hiddenOverheadTokens(usedTokens, estimatedTokens)
      : null;

    // Optional live metadata from commands(); SKILL.md reads still surface even when commands() fails.
    let skillEntries: Array<{ name?: unknown; description?: unknown; argumentHint?: unknown }> = [];
    let skillsAvailable = false;
    try {
      const listed = await ref.commands();
      if (signal.aborted) throw new Error("Context breakdown cancelled.");
      if (!listed?.error && Array.isArray(listed?.commands)) {
        skillEntries = listed.commands.filter((entry) => entry?.kind === "skill");
        skillsAvailable = true;
      }
    } catch (error) {
      if (signal.aborted) throw error;
      skillsAvailable = false;
    }
    const toolNames = items.filter((item) => item.type === "tool_call" && item.name).map((item) => item.name as string);
    const userTexts = items.filter((item) => item.type === "user_message").map((item) => item.text);
    const skillSummary = aggregateSkills(skillEntries, {
      toolNames,
      userTexts,
      skillReads,
      metadataAvailable: skillsAvailable,
    });
    return {
      usedTokens,
      maxTokens,
      estimatedTokens,
      itemCount,
      truncated,
      parts,
      topTools,
      activity: { topCalls, mcpServers, mcpServerCount, ...sessionSkillActivity(skillEntries, userTexts, invocations, skillReads) },
      overheadTokens,
      ...skillSummary,
      fetchedAt: new Date().toISOString(),
    };
  };
}


