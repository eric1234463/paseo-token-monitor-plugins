export type SkillCostMethod = "exact" | "window";

export interface SkillCostRow {
  provider: string;
  skill: string;
  method: SkillCostMethod;
  turns: number;
  units: number;
  inputTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: number | null;
  provisional: boolean;
  partial: boolean;
}

export interface SkillCostSummary {
  rows: SkillCostRow[];
  totalUnits: number;
  unmatchedUnits: number;
  ambiguousUnits: number;
  sharedUnits: number;
  unassignedUnits: number;
}

export interface SkillCostUnitInput {
  provider: string;
  sessionKey: string;
  turnKey: string | null;
  timestampMs: number;
  inputTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: number | null;
  provisional: boolean;
  /** Units with source === "live_hook" are excluded from additive billing totals. */
  source?: string;
}

export interface SkillCostTurnInput {
  turnKey: string;
  provider: string;
  sessionKey: string;
  endMs: number;
  latencyMs: number | null;
  skillBucket: "single_skill" | "shared" | "unassigned";
  skillLabel: string | null;
  /** True when the turn belongs to a different HKT week (prevents cross-week misattribution). */
  foreignWeek?: boolean;
}

interface SessionIntervals {
  starts: number[];
  endsSorted: number[];
  prefixMaxEndIdx: number[];
  turns: SkillCostTurnInput[];
}

interface RowAcc {
  provider: string;
  skill: string;
  method: SkillCostMethod;
  turnKeys: Set<string>;
  units: number;
  inputTokens: number | null;
  nonReadInputTokens: number | null;
  outputTokens: number | null;
  reportedCostUsd: number | null;
  costComplete: boolean;
  provisional: boolean;
  partial: boolean;
}

const finiteNonNeg = (v: number | null | undefined): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;

const addNullable = (curr: number | null, val: number | null): number | null =>
  val === null ? curr : (curr ?? 0) + val;

/** First index in sorted `arr` with `arr[i] >= target` (count of elements strictly `< target`). */
function countLessThan(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Antigravity native step timestamps (`PLANNER_RESPONSE.created_at`) are whole-second UTC strings.
 * When `provider === "antigravity"` and `timestampMs % 1000 === 0`, treat the unit as covering its
 * second-resolution precision interval `[ts, ts + 999]` (assuming integral ms reflects second
 * truncation rather than exact `.000` subsecond timing). All other providers/timestamps use `[ts, ts]`.
 */
function precisionIntervalOf(provider: string, ts: number): [earliest: number, latest: number] {
  if (provider === "antigravity" && Number.isInteger(ts) && ts % 1000 === 0) {
    return [ts, ts + 999];
  }
  return [ts, ts];
}

/**
 * Pure O((u + t) log t) cross-provider skill execution token cost estimator.
 *
 * Partition per eligible native unit (excluding `live_hook`):
 * 1. Exact `(provider, sessionKey, turnKey)` match (`method: "exact"`). Foreign-week exact matches
 *    stay `unmatched` and never fall back.
 * 2. Otherwise, time-window match (`method: "window"`) iff exactly one turn interval `(end - latency, end]`
 *    (finite positive latency, no general padding) intersects the unit's precision interval
 *    (`[ts, ts + 999]` for whole-second Antigravity, `[ts, ts]` otherwise) across ALL session turns.
 */
export interface ComputeSkillCostsOptions {
  /** Optional internal callback invoked once per non-foreign unit assigned to a turn. */
  onAssign?: (unit: SkillCostUnitInput, turn: SkillCostTurnInput, method: SkillCostMethod) => void;
}

export function computeSkillCosts(
  units: readonly SkillCostUnitInput[],
  turns: readonly SkillCostTurnInput[],
  options?: ComputeSkillCostsOptions,
): SkillCostSummary {
  const eligible = units.filter((u) => u.source !== "live_hook");
  const turnByExact = new Map<string, SkillCostTurnInput>();
  const rawBySession = new Map<string, Array<{ start: number; end: number; turn: SkillCostTurnInput }>>();

  for (const t of turns) {
    const exactKey = `${t.provider}\0${t.sessionKey}\0${t.turnKey}`;
    if (!turnByExact.has(exactKey)) turnByExact.set(exactKey, t);
    if (typeof t.latencyMs === "number" && Number.isFinite(t.latencyMs) && t.latencyMs > 0 && Number.isFinite(t.endMs)) {
      const sKey = `${t.provider}\0${t.sessionKey}`;
      let list = rawBySession.get(sKey);
      if (!list) rawBySession.set(sKey, (list = []));
      list.push({ start: t.endMs - t.latencyMs, end: t.endMs, turn: t });
    }
  }

  const indexBySession = new Map<string, SessionIntervals>();
  for (const [sKey, list] of rawBySession) {
    list.sort((a, b) => a.start - b.start || a.end - b.end);
    const starts = new Array<number>(list.length);
    const endsSorted = new Array<number>(list.length);
    const prefixMaxEndIdx = new Array<number>(list.length);
    const sortedTurns = new Array<SkillCostTurnInput>(list.length);
    let maxIdx = 0;
    for (let i = 0; i < list.length; i++) {
      starts[i] = list[i].start;
      endsSorted[i] = list[i].end;
      sortedTurns[i] = list[i].turn;
      if (list[i].end > list[maxIdx].end) maxIdx = i;
      prefixMaxEndIdx[i] = maxIdx;
    }
    endsSorted.sort((a, b) => a - b);
    indexBySession.set(sKey, { starts, endsSorted, prefixMaxEndIdx, turns: sortedTurns });
  }

  let unmatchedUnits = 0;
  let ambiguousUnits = 0;
  let sharedUnits = 0;
  let unassignedUnits = 0;
  const rowMap = new Map<string, RowAcc>();

  const assign = (u: SkillCostUnitInput, turn: SkillCostTurnInput, method: SkillCostMethod) => {
    if (turn.foreignWeek) { unmatchedUnits += 1; return; }
    options?.onAssign?.(u, turn, method);
    if (turn.skillBucket === "shared") { sharedUnits += 1; return; }
    if (turn.skillBucket !== "single_skill" || !turn.skillLabel) { unassignedUnits += 1; return; }

    const key = `${u.provider}\0${turn.skillLabel}\0${method}`;
    let acc = rowMap.get(key);
    if (!acc) {
      acc = {
        provider: u.provider,
        skill: turn.skillLabel,
        method,
        turnKeys: new Set<string>(),
        units: 0,
        inputTokens: null,
        nonReadInputTokens: null,
        outputTokens: null,
        reportedCostUsd: null,
        costComplete: true,
        provisional: false,
        partial: false,
      };
      rowMap.set(key, acc);
    }

    const inp = finiteNonNeg(u.inputTokens);
    const nr = finiteNonNeg(u.nonReadInputTokens);
    const outp = finiteNonNeg(u.outputTokens);
    const cost = finiteNonNeg(u.reportedCostUsd);

    acc.turnKeys.add(turn.turnKey);
    acc.units += 1;
    acc.inputTokens = addNullable(acc.inputTokens, inp);
    acc.nonReadInputTokens = addNullable(acc.nonReadInputTokens, nr);
    acc.outputTokens = addNullable(acc.outputTokens, outp);
    if (inp === null || nr === null || outp === null) acc.partial = true;
    if (cost === null) acc.costComplete = false;
    else acc.reportedCostUsd = addNullable(acc.reportedCostUsd, cost);
    if (u.provisional) acc.provisional = true;
  };

  for (const u of eligible) {
    if (u.turnKey !== null) {
      const exact = turnByExact.get(`${u.provider}\0${u.sessionKey}\0${u.turnKey}`);
      if (exact) {
        assign(u, exact, "exact");
        continue;
      }
    }
    if (!Number.isFinite(u.timestampMs)) {
      unmatchedUnits += 1;
      continue;
    }
    const idx = indexBySession.get(`${u.provider}\0${u.sessionKey}`);
    if (!idx) {
      unmatchedUnits += 1;
      continue;
    }
    const [earliest, latest] = precisionIntervalOf(u.provider, u.timestampMs);
    // Interval (start, end] intersects [earliest, latest] iff start < latest && end >= earliest.
    // Since start < end and earliest <= latest, {end < earliest} is a subset of {start < latest}.
    const k = countLessThan(idx.starts, latest);
    const matches = k - countLessThan(idx.endsSorted, earliest);
    if (matches <= 0) unmatchedUnits += 1;
    else if (matches > 1) ambiguousUnits += 1;
    else assign(u, idx.turns[idx.prefixMaxEndIdx[k - 1]], "window");
  }

  const rows: SkillCostRow[] = [...rowMap.values()]
    .map((acc) => ({
      provider: acc.provider,
      skill: acc.skill,
      method: acc.method,
      turns: acc.turnKeys.size,
      units: acc.units,
      inputTokens: acc.inputTokens,
      nonReadInputTokens: acc.nonReadInputTokens,
      outputTokens: acc.outputTokens,
      reportedCostUsd: acc.costComplete ? acc.reportedCostUsd : null,
      provisional: acc.provisional,
      partial: acc.partial,
    }))
    .sort(
      (a, b) =>
        (b.inputTokens ?? -1) - (a.inputTokens ?? -1) ||
        b.units - a.units ||
        a.provider.localeCompare(b.provider) ||
        a.skill.localeCompare(b.skill) ||
        a.method.localeCompare(b.method),
    );

  return { rows, totalUnits: eligible.length, unmatchedUnits, ambiguousUnits, sharedUnits, unassignedUnits };
}
