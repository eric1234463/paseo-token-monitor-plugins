import { defineRpc } from "@getpaseo/plugin";
import type { RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";
import type { SupportedProvider } from "./usage";
import { providerIds, providerSpec } from "./providers";
import { estimateModelApiCost, formatEstimatedUsd } from "./pricing";
import type { EstimatedCostBreakdown } from "./pricing";

export type Period = "daily" | "weekly" | "monthly";
const DAY = 86_400_000;
const HKT = 8 * 3_600_000;
export function validDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(time)
    && new Date(time).toISOString().slice(0, 10) === value;
}
export function hktDate(time: number): string {
  return new Date(time + HKT).toISOString().slice(0, 10);
}
export function dateBounds(from: string, to: string) {
  if (!validDate(from) || !validDate(to) || from > to) throw new Error("Use valid dates with From on or before To.");
  return { start: Date.parse(`${from}T00:00:00+08:00`), end: Date.parse(`${to}T00:00:00+08:00`) + DAY };
}
export function periodRange(period: Period, anchor = hktDate(Date.now()), offset = 0) {
  if (!validDate(anchor)) throw new Error("Invalid date.");
  const date = new Date(`${anchor}T00:00:00Z`);
  let start: number;
  let end: number;
  if (period === "monthly") {
    start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1);
    end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset + 1, 1);
  } else {
    const days = period === "weekly" ? 7 : 1;
    start = date.getTime() - (days - 1) * DAY + offset * days * DAY;
    end = start + days * DAY;
  }
  return { from: new Date(start).toISOString().slice(0, 10), to: new Date(end - DAY).toISOString().slice(0, 10) };
}

const count = z.number().int().nonnegative().safe().nullable();
export const tokenTotalsSchema = z.object({ input: count, cacheInput: count, totalInput: count, output: count });
export type TokenTotals = z.infer<typeof tokenTotalsSchema>;
export const historyRpc = defineRpc({
  name: "usage.history",
  input: z.object({ from: z.string().refine(validDate), to: z.string().refine(validDate) })
    .refine(({ from, to }) => from <= to, { message: "From must be on or before To." }),
  output: z.object({
    rows: z.array(tokenTotalsSchema.extend({ provider: z.enum(providerIds), model: z.string() })),
    days: z.array(tokenTotalsSchema.extend({
      provider: z.enum(providerIds), date: z.string().refine(validDate), totalTokens: count,
    })),
    sources: z.array(z.object({
      provider: z.enum(providerIds),
      status: z.enum(["available", "missing", "partial", "error"]),
      files: z.number().int().nonnegative(), message: z.string(),
    })),
    fetchedAt: z.string(),
  }),
});
export type HistoryReport = RpcOutput<typeof historyRpc>;

export function dailySeries(days: HistoryReport["days"], provider: SupportedProvider, from: string, to: string, complete: boolean) {
  const { start, end } = dateBounds(from, to);
  const byDate = new Map(days.filter((row) => row.provider === provider).map((row) => [row.date, row]));
  const points: Pick<HistoryReport["days"][number], "date" | "input" | "cacheInput" | "output" | "totalTokens">[] = [];
  for (let at = start; at < end; at += DAY) {
    const date = hktDate(at);
    const row = byDate.get(date);
    const empty = complete ? 0 : null;
    points.push(row ? { date, input: row.input, cacheInput: row.cacheInput, output: row.output, totalTokens: row.totalTokens }
      : { date, input: empty, cacheInput: empty, output: empty, totalTokens: empty });
  }
  return points;
}

export type HealthTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface HealthAssessment {
  label: string;
  detail: string;
  tone: HealthTone;
}

export function rowTotalTokens(row: Pick<TokenTotals, "totalInput" | "output">): number | null {
  if (row.totalInput === null || row.output === null) return null;
  return row.totalInput + row.output;
}

export function cacheHitPercent(cacheInput: number | null, totalInput: number | null): number | null {
  if (cacheInput === null || totalInput === null || !Number.isFinite(cacheInput) || !Number.isFinite(totalInput)) return null;
  if (totalInput <= 0 || cacheInput < 0 || cacheInput > totalInput) return null;
  return (cacheInput / totalInput) * 100;
}

export function assessCacheHealth(ratio: number | null): HealthAssessment {
  if (ratio === null || !Number.isFinite(ratio)) {
    return { label: "Not provided", detail: "Cache counters unavailable for active logs", tone: "neutral" };
  }
  if (ratio >= 75) return { label: "Excellent", detail: "Strong prompt reuse across turns", tone: "success" };
  if (ratio >= 50) return { label: "Good", detail: "Healthy cache hit rate", tone: "accent" };
  if (ratio >= 25) return { label: "Low", detail: "Frequent cold starts or cache misses", tone: "warning" };
  return { label: "Poor", detail: "Most input is uncached; high token burn", tone: "danger" };
}

export function assessBurnEfficiency(freshInputPct: number | null): HealthAssessment {
  if (freshInputPct === null || !Number.isFinite(freshInputPct)) {
    return { label: "Not provided", detail: "Needs cache + input counters to score", tone: "neutral" };
  }
  if (freshInputPct <= 25) return { label: "Efficient", detail: "Low uncached input overhead", tone: "success" };
  if (freshInputPct <= 50) return { label: "Moderate", detail: "Balanced fresh vs cached input", tone: "accent" };
  if (freshInputPct <= 75) return { label: "High burn", detail: "Over half of input is uncached", tone: "warning" };
  return { label: "Heavy burn", detail: "Paying full input on nearly every turn", tone: "danger" };
}

export function assessOutputYield(freshInput: number | null, output: number | null): HealthAssessment & { freshPerOutput: number | null } {
  if (freshInput === null || output === null || !Number.isFinite(freshInput) || !Number.isFinite(output) || output <= 0) {
    return { label: "Not provided", detail: "No output tokens recorded", tone: "neutral", freshPerOutput: null };
  }
  const freshPerOutput = freshInput / output;
  if (freshPerOutput <= 10) return { label: "High yield", detail: `${freshPerOutput.toFixed(1)} fresh in per 1 out`, tone: "success", freshPerOutput };
  if (freshPerOutput <= 30) return { label: "Balanced", detail: `${freshPerOutput.toFixed(1)} fresh in per 1 out`, tone: "accent", freshPerOutput };
  return { label: "Context heavy", detail: `${freshPerOutput.toFixed(1)} fresh in per 1 out`, tone: "warning", freshPerOutput };
}

export interface UnifiedModelEntry {
  key: string;
  provider: SupportedProvider;
  providerLabel: string;
  model: string;
  input: number | null;
  cacheInput: number | null;
  totalInput: number | null;
  output: number | null;
  totalTokens: number | null;
  sharePct: number;
  cacheHitPct: number | null;
  freshPerOutput: number | null;
  estimatedCostUsd: number | null;
  cacheSavingsUsd: number | null;
  costBreakdown: EstimatedCostBreakdown | null;
  modelIndexInProvider: number;
}

export interface UnifiedProviderGroup {
  provider: SupportedProvider;
  label: string;
  totalTokens: number;
  sharePct: number;
  input: number;
  cacheInput: number;
  totalInput: number;
  output: number;
  cacheHitPct: number | null;
  estimatedCostUsd: number | null;
  costPartial: boolean;
  models: UnifiedModelEntry[];
}

export interface UnifiedDailyPoint {
  date: string;
  totalTokens: number | null;
  input: number | null;
  cacheInput: number | null;
  output: number | null;
  cacheHitPct: number | null;
  partial: boolean;
  byProvider: Array<{ provider: SupportedProvider; totalTokens: number }>;
}

export interface HistoryInsight {
  id: string;
  tone: HealthTone;
  title: string;
  detail: string;
}

export interface UnifiedHistorySummary {
  totalTokens: number;
  freshInput: number;
  cacheInput: number;
  totalInput: number;
  output: number;
  cacheHitPct: number | null;
  freshBurnPct: number | null;
  freshPerOutput: number | null;
  estimatedCostUsd: number | null;
  cacheSavingsUsd: number | null;
  dailyAvgCostUsd: number | null;
  pricedTokenSharePct: number | null;
  unpricedModelCount: number;
  costPartial: boolean;
  cacheCoveragePartial: boolean;
  hasIncompleteRows: boolean;
  dayCount: number;
  activeDayCount: number;
  dailyAvgTokens: number | null;
  providers: UnifiedProviderGroup[];
  segments: UnifiedModelEntry[];
  insights: HistoryInsight[];
}

export function unifiedDailySeries(
  days: HistoryReport["days"],
  sources: HistoryReport["sources"],
  from: string,
  to: string,
  filterProvider: SupportedProvider | null = null,
): UnifiedDailyPoint[] {
  const { start, end } = dateBounds(from, to);
  const relevantSources = filterProvider ? sources.filter((s) => s.provider === filterProvider) : sources;
  const anyAvailable = relevantSources.some((s) => s.status === "available" || s.status === "partial");
  const byDate = new Map<string, HistoryReport["days"]>();
  for (const row of days) {
    if (filterProvider && row.provider !== filterProvider) continue;
    const list = byDate.get(row.date);
    if (list) list.push(row);
    else byDate.set(row.date, [row]);
  }
  const points: UnifiedDailyPoint[] = [];
  for (let at = start; at < end; at += DAY) {
    const date = hktDate(at);
    const entries = byDate.get(date) ?? [];
    if (entries.length === 0) {
      const empty = anyAvailable ? 0 : null;
      points.push({
        date,
        totalTokens: empty,
        input: empty,
        cacheInput: empty,
        output: empty,
        cacheHitPct: null,
        partial: false,
        byProvider: [],
      });
      continue;
    }
    let totalTokens = 0;
    let hasKnownTotal = false;
    let input = 0;
    let hasKnownInput = false;
    let cacheInput = 0;
    let hasKnownCache = false;
    let cacheEligibleInput = 0;
    let cacheEligibleCached = 0;
    let output = 0;
    let hasKnownOutput = false;
    let partial = false;
    const byProvider: Array<{ provider: SupportedProvider; totalTokens: number }> = [];
    for (const entry of entries) {
      if (entry.totalTokens !== null) {
        totalTokens += entry.totalTokens;
        hasKnownTotal = true;
        if (entry.totalTokens > 0) byProvider.push({ provider: entry.provider, totalTokens: entry.totalTokens });
      } else {
        partial = true;
      }
      if (entry.input !== null) { input += entry.input; hasKnownInput = true; }
      else partial = true;
      if (entry.cacheInput !== null) { cacheInput += entry.cacheInput; hasKnownCache = true; }
      else partial = true;
      if (entry.cacheInput !== null && entry.totalInput !== null && entry.totalInput > 0) {
        cacheEligibleCached += entry.cacheInput;
        cacheEligibleInput += entry.totalInput;
      }
      if (entry.output !== null) { output += entry.output; hasKnownOutput = true; }
      else partial = true;
    }
    byProvider.sort((a, b) => b.totalTokens - a.totalTokens || a.provider.localeCompare(b.provider));
    points.push({
      date,
      totalTokens: hasKnownTotal ? totalTokens : null,
      input: hasKnownInput ? input : null,
      cacheInput: hasKnownCache ? cacheInput : null,
      output: hasKnownOutput ? output : null,
      cacheHitPct: cacheEligibleInput > 0 ? (cacheEligibleCached / cacheEligibleInput) * 100 : null,
      partial,
      byProvider,
    });
  }
  return points;
}

const compactTokens = (value: number) =>
  new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);

export function summarizeHistory(
  report: Pick<HistoryReport, "rows" | "days" | "sources">,
  from: string,
  to: string,
  filterProvider: SupportedProvider | null = null,
): UnifiedHistorySummary {
  const { start, end } = dateBounds(from, to);
  const dayCount = Math.max(1, Math.round((end - start) / DAY));
  const filteredRows = filterProvider ? report.rows.filter((row) => row.provider === filterProvider) : report.rows;

  let totalTokens = 0;
  let freshInput = 0;
  let cacheInput = 0;
  let totalInput = 0;
  let output = 0;
  let cacheEligibleCached = 0;
  let cacheEligibleInput = 0;
  let cacheCoveragePartial = false;
  let hasIncompleteRows = false;

  const grouped = new Map<SupportedProvider, HistoryReport["rows"]>();
  for (const row of filteredRows) {
    const list = grouped.get(row.provider);
    if (list) list.push(row);
    else grouped.set(row.provider, [row]);

    const total = rowTotalTokens(row);
    if (total !== null) totalTokens += total;
    else hasIncompleteRows = true;

    if (row.input !== null) freshInput += row.input;
    if (row.cacheInput !== null) cacheInput += row.cacheInput;
    if (row.totalInput !== null) totalInput += row.totalInput;
    if (row.output !== null) output += row.output;

    if (row.cacheInput !== null && row.totalInput !== null && row.totalInput > 0) {
      cacheEligibleCached += row.cacheInput;
      cacheEligibleInput += row.totalInput;
    } else if ((row.totalInput ?? row.input ?? row.output ?? 0) > 0) {
      cacheCoveragePartial = true;
    }
  }

  const providers: UnifiedProviderGroup[] = [];
  let estimatedCostSum = 0;
  let cacheSavingsSum = 0;
  let pricedModelCount = 0;
  let unpricedModelCount = 0;
  let pricedTokenTotal = 0;

  for (const [provider, providerRows] of grouped.entries()) {
    let pTotal = 0;
    let pInput = 0;
    let pCache = 0;
    let pTotalInput = 0;
    let pOutput = 0;
    let pCacheEligibleCached = 0;
    let pCacheEligibleInput = 0;
    let pCostSum = 0;
    let pPricedCount = 0;
    let pUnpricedCount = 0;

    const sortedModels = [...providerRows].sort((a, b) =>
      (rowTotalTokens(b) ?? -1) - (rowTotalTokens(a) ?? -1) || a.model.localeCompare(b.model),
    );

    const models: UnifiedModelEntry[] = sortedModels.map((row, index) => {
      const mTotal = rowTotalTokens(row);
      if (mTotal !== null) pTotal += mTotal;
      if (row.input !== null) pInput += row.input;
      if (row.cacheInput !== null) pCache += row.cacheInput;
      if (row.totalInput !== null) pTotalInput += row.totalInput;
      if (row.output !== null) pOutput += row.output;
      if (row.cacheInput !== null && row.totalInput !== null && row.totalInput > 0) {
        pCacheEligibleCached += row.cacheInput;
        pCacheEligibleInput += row.totalInput;
      }
      const costBreakdown = estimateModelApiCost(row.model, row);
      const hasActivity = (mTotal ?? row.totalInput ?? row.input ?? row.output ?? 0) > 0;
      if (costBreakdown !== null) {
        pCostSum += costBreakdown.totalUsd;
        pPricedCount += 1;
        estimatedCostSum += costBreakdown.totalUsd;
        cacheSavingsSum += costBreakdown.cacheSavingsUsd;
        pricedModelCount += 1;
        if (mTotal !== null) pricedTokenTotal += mTotal;
      } else if (hasActivity) {
        pUnpricedCount += 1;
        unpricedModelCount += 1;
      }
      return {
        key: `${row.provider}:${row.model}`,
        provider: row.provider,
        providerLabel: providerSpec(row.provider).label,
        model: row.model,
        input: row.input,
        cacheInput: row.cacheInput,
        totalInput: row.totalInput,
        output: row.output,
        totalTokens: mTotal,
        sharePct: totalTokens > 0 && mTotal !== null ? (mTotal / totalTokens) * 100 : 0,
        cacheHitPct: cacheHitPercent(row.cacheInput, row.totalInput),
        freshPerOutput: row.input !== null && row.output !== null && row.output > 0 ? row.input / row.output : null,
        estimatedCostUsd: costBreakdown ? costBreakdown.totalUsd : null,
        cacheSavingsUsd: costBreakdown ? costBreakdown.cacheSavingsUsd : null,
        costBreakdown,
        modelIndexInProvider: index,
      };
    });

    providers.push({
      provider,
      label: providerSpec(provider).label,
      totalTokens: pTotal,
      sharePct: totalTokens > 0 ? (pTotal / totalTokens) * 100 : 0,
      input: pInput,
      cacheInput: pCache,
      totalInput: pTotalInput,
      output: pOutput,
      cacheHitPct: pCacheEligibleInput > 0 ? (pCacheEligibleCached / pCacheEligibleInput) * 100 : null,
      estimatedCostUsd: pPricedCount > 0 ? pCostSum : null,
      costPartial: pUnpricedCount > 0,
      models,
    });
  }

  providers.sort((a, b) => b.totalTokens - a.totalTokens || a.label.localeCompare(b.label));
  const segments = providers.flatMap((group) => group.models);

  const dailyPoints = unifiedDailySeries(report.days, report.sources, from, to, filterProvider);
  const activeDays = dailyPoints.filter((point) => (point.totalTokens ?? 0) > 0);
  const activeDayCount = activeDays.length;
  const dailyAvgTokens = activeDayCount > 0 ? totalTokens / activeDayCount : null;

  const estimatedCostUsd = pricedModelCount > 0 ? estimatedCostSum : totalTokens === 0 && filteredRows.length === 0 ? 0 : null;
  const cacheSavingsUsd = pricedModelCount > 0 ? cacheSavingsSum : null;
  const dailyAvgCostUsd = estimatedCostUsd !== null && activeDayCount > 0 ? estimatedCostUsd / activeDayCount : null;
  const pricedTokenSharePct = totalTokens > 0 ? (pricedTokenTotal / totalTokens) * 100 : null;
  const costPartial = unpricedModelCount > 0;

  const cacheHitPct = cacheEligibleInput > 0 ? (cacheEligibleCached / cacheEligibleInput) * 100 : null;
  const freshBurnPct = cacheHitPct !== null ? Math.max(0, 100 - cacheHitPct) : null;
  const freshPerOutput = output > 0 ? freshInput / output : null;

  const insights: HistoryInsight[] = [];
  if (totalTokens > 0 && segments.length > 0) {
    const top = [...segments].sort((a, b) => (b.totalTokens ?? -1) - (a.totalTokens ?? -1))[0];
    if (top && top.totalTokens !== null && top.totalTokens > 0) {
      const cacheNote = top.cacheHitPct !== null ? ` · ${Math.round(top.cacheHitPct)}% cache hit` : "";
      const costNote = top.estimatedCostUsd !== null ? ` · est. ${formatEstimatedUsd(top.estimatedCostUsd)}` : "";
      insights.push({
        id: "top-driver",
        tone: "accent",
        title: "Top burn driver",
        detail: `${top.model} (${top.providerLabel}) used ${Math.round(top.sharePct)}% of tokens (${compactTokens(top.totalTokens)}${cacheNote}${costNote}).`,
      });
    }

    const topCost = [...segments]
      .filter((m) => m.estimatedCostUsd !== null && m.estimatedCostUsd > 0)
      .sort((a, b) => (b.estimatedCostUsd ?? -1) - (a.estimatedCostUsd ?? -1))[0];
    if (topCost && top && topCost.key !== top.key && topCost.estimatedCostUsd !== null && estimatedCostUsd !== null && estimatedCostUsd > 0) {
      const costSharePct = (topCost.estimatedCostUsd / estimatedCostUsd) * 100;
      insights.push({
        id: "top-cost-driver",
        tone: "warning",
        title: "Top cost driver",
        detail: `${topCost.model} (${topCost.providerLabel}) accounts for ~${Math.round(costSharePct)}% of est. billing (${formatEstimatedUsd(topCost.estimatedCostUsd)}) from ${Math.round(topCost.sharePct)}% of tokens.`,
      });
    }

    const lowCacheModel = [...segments]
      .filter((m) => m.sharePct >= 5 && m.cacheHitPct !== null && m.cacheHitPct < 50 && (m.input ?? 0) > 0)
      .sort((a, b) => (b.input ?? 0) - (a.input ?? 0))[0];
    if (lowCacheModel && lowCacheModel.cacheHitPct !== null && lowCacheModel.input !== null) {
      insights.push({
        id: "low-cache-hotspot",
        tone: lowCacheModel.cacheHitPct < 25 ? "danger" : "warning",
        title: "Cache miss hotspot",
        detail: `${lowCacheModel.model} (${lowCacheModel.providerLabel}) is at ${Math.round(lowCacheModel.cacheHitPct)}% cache hit (${compactTokens(lowCacheModel.input)} fresh input).`,
      });
    } else if (cacheHitPct !== null && cacheHitPct >= 75) {
      insights.push({
        id: "strong-cache",
        tone: "success",
        title: "Cache efficiency is strong",
        detail: `${Math.round(cacheHitPct)}% of input came from cache (${compactTokens(cacheEligibleCached)} tokens reused).`,
      });
    }

    if (dayCount > 1 && activeDays.length >= 2 && dailyAvgTokens !== null && dailyAvgTokens > 0) {
      const peak = [...activeDays].sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0))[0];
      if (peak && peak.totalTokens !== null && peak.totalTokens >= dailyAvgTokens * 1.3) {
        const multiple = peak.totalTokens / dailyAvgTokens;
        insights.push({
          id: "peak-day",
          tone: multiple >= 2 ? "warning" : "neutral",
          title: "Peak burn day",
          detail: `${peak.date} HKT hit ${compactTokens(peak.totalTokens)} tokens (${multiple.toFixed(1)}× active-day avg).`,
        });
      }
    }
  }

  return {
    totalTokens,
    freshInput,
    cacheInput,
    totalInput,
    output,
    cacheHitPct,
    freshBurnPct,
    freshPerOutput,
    estimatedCostUsd,
    cacheSavingsUsd,
    dailyAvgCostUsd,
    pricedTokenSharePct,
    unpricedModelCount,
    costPartial,
    cacheCoveragePartial,
    hasIncompleteRows,
    dayCount,
    activeDayCount,
    dailyAvgTokens,
    providers,
    segments,
    insights,
  };
}
