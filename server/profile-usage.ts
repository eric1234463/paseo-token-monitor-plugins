import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { open, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  PROFILE_MAX_NATIVE_BYTES,
  makeMetric,
} from "../shared/profiler";
import type {
  AccountingTotals,
  MetricRecord,
  ModelConsumption,
  ProfileWarning,
  TurnConsumption,
} from "../shared/profiler";
import {
  PROFILE_USAGE_PARSER_VERSION,
  PROVIDER_ACCOUNTING_META,
} from "../shared/profile-usage";
import type {
  ProfileUsage,
  ProfileUsageOptions,
  ProfileUsageResumeState,
  ProfileUsageTurnInterval,
  ProfileUsageUnit,
} from "../shared/profile-usage";
import type { SupportedProvider } from "../shared/providers";
import { defaultRoots, serverProviders } from "./providers";
import { unwrapSessionId } from "./speed";

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,200}$/;

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const count = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);
const nonNegFloat = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const plus = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : count(a + b));
const minus = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : count(a - b));
const asStr = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const modelOf = (v: unknown): string => {
  const s = asStr(v);
  return s && s.length <= 200 ? s : "Unknown model";
};
const parseTs = (v: unknown): number => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

export function validateSessionId(provider: SupportedProvider, rawSessionId: string): string | null {
  if (typeof rawSessionId !== "string" || !rawSessionId.trim()) return null;
  const trimmed = rawSessionId.trim();
  const unwrapped = provider === "devin" || provider === "antigravity" ? unwrapSessionId(trimmed) : trimmed;
  return SAFE_SESSION_ID_RE.test(unwrapped) ? unwrapped : null;
}

async function assertPathInsideRoot(candidate: string, approvedRoot: string): Promise<"ok" | "missing" | "escape"> {
  let st;
  try {
    st = await lstat(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw error;
  }
  if (st.isSymbolicLink()) return "escape";
  let realCandidate: string;
  let realRoot: string;
  try {
    realCandidate = await realpath(candidate);
    realRoot = await realpath(approvedRoot);
  } catch {
    return "missing";
  }
  if (realCandidate === realRoot || realCandidate.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) {
    return "ok";
  }
  return "escape";
}

async function* walkFiles(directory: string, provider: SupportedProvider, signal: AbortSignal): AsyncGenerator<string> {
  const spec = serverProviders[provider];
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  for (const entry of entries) {
    if (signal.aborted) throw new Error("Profile usage scan cancelled.");
    if (entry.isSymbolicLink()) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(full, provider, signal);
    } else if (entry.isFile()) {
      const match = spec.fileMatch ? spec.fileMatch(entry.name) : entry.name.endsWith(".jsonl");
      if (match) yield full;
    }
  }
}

async function resolveSessionFile(
  provider: SupportedProvider,
  sessionId: string,
  roots: Record<SupportedProvider, string> & { codexArchive?: string },
  signal: AbortSignal,
): Promise<{ path: string; root: string } | { error: "missing" | "escape" }> {
  const spec = serverProviders[provider];
  const root = roots[provider];
  if (typeof root !== "string" || !root) return { error: "missing" };

  if (spec.singleFile) {
    const parent = dirname(resolve(root));
    const check = await assertPathInsideRoot(root, parent);
    if (check !== "ok") return { error: check };
    return { path: root, root: parent };
  }

  if (spec.sessionSubpath) {
    const candidate = join(root, sessionId, spec.sessionSubpath);
    const check = await assertPathInsideRoot(candidate, root);
    if (check !== "ok") return { error: check };
    return { path: candidate, root };
  }

  const dirs = provider === "codex" && roots.codexArchive ? [root, roots.codexArchive] : [root];
  for (const dir of dirs) {
    for await (const filePath of walkFiles(dir, provider, signal)) {
      if (spec.sessionMatch && spec.sessionMatch(filePath, sessionId)) {
        const check = await assertPathInsideRoot(filePath, dir);
        if (check === "escape") return { error: "escape" };
        if (check === "ok") return { path: filePath, root: dir };
      }
    }
  }
  return { error: "missing" };
}

// ============================================================================
// Provider-specific parsers
// ============================================================================

interface CodexCounterState {
  input: number | null;
  cached: number | null;
  output: number | null;
  reasoning: number | null;
  cacheWrite: number | null;
}

export function createCodexUsageParser(
  sessionId: string,
  fileGen = "0",
  initial?: ProfileUsageResumeState["codex"],
  initialLineSeq = 0,
) {
  let model = initial?.model ?? "Unknown model";
  const trustedBoundary = initial?.parserVersion === PROFILE_USAGE_PARSER_VERSION;
  let currentTurnId: string | null = trustedBoundary ? initial.currentTurnId : null;
  let currentTurnKey: string | null = trustedBoundary && !currentTurnId ? (initial.currentTurnKey ?? null) : null;
  let awaitingTurnContext = trustedBoundary && Boolean(initial.awaitingTurnContext);
  let turnHasGap = trustedBoundary && Boolean(initial.turnHasGap);
  let previous: CodexCounterState | undefined = initial?.previous ? { ...initial.previous } : undefined;
  let lineSeq = initialLineSeq;
  const initialMissingIntervals = initial?.missingIntervals ?? 0;
  let missingIntervals = initialMissingIntervals;
  const warnings: ProfileWarning[] = [];

  const parseLine = (value: unknown): ProfileUsageUnit | null => {
    lineSeq += 1;
    const row = obj(value);
    const payload = obj(row.payload);
    if (row.type === "event_msg" && payload.type === "task_started") {
      currentTurnId = asStr(payload.turn_id);
      currentTurnKey = null;
      awaitingTurnContext = true;
      turnHasGap = false;
      return null;
    }
    if (row.type === "event_msg" && (payload.type === "task_complete" || payload.type === "turn_aborted")) {
      currentTurnId = null;
      currentTurnKey = null;
      awaitingTurnContext = false;
      turnHasGap = false;
      return null;
    }
    if (row.type === "turn_context") {
      if (asStr(payload.model)) model = modelOf(payload.model);
      // Only the first context after an explicit start may inherit its ID/key.
      const explicitTurnId = asStr(payload.turn_id);
      if (explicitTurnId) {
        if (explicitTurnId !== currentTurnId) turnHasGap = false;
        currentTurnId = explicitTurnId;
        currentTurnKey = null;
      } else if (!awaitingTurnContext) {
        currentTurnId = null;
        currentTurnKey = null;
        turnHasGap = false;
      }
      awaitingTurnContext = false;
      return null;
    }
    if (row.type !== "event_msg" || payload.type !== "token_count") return null;

    const info = obj(payload.info);
    if (!info.total_token_usage) return null;
    const total = obj(info.total_token_usage);
    const current: CodexCounterState = {
      input: count(total.input_tokens),
      cached: count(total.cached_input_tokens),
      output: count(total.output_tokens),
      reasoning: count(total.reasoning_output_tokens),
      cacheWrite: count(total.cache_write_input_tokens),
    };

    // Ignore unchanged cumulative snapshots (replay contributes zero).
    if (
      previous &&
      current.input === previous.input &&
      current.cached === previous.cached &&
      current.output === previous.output &&
      current.reasoning === previous.reasoning &&
      current.cacheWrite === previous.cacheWrite
    ) {
      return null;
    }

    const isStart = !previous;
    const isReset =
      Boolean(previous) &&
      ((current.input !== null && previous!.input !== null && current.input < previous!.input) ||
        (current.cached !== null && previous!.cached !== null && current.cached < previous!.cached) ||
        (current.output !== null && previous!.output !== null && current.output < previous!.output));

    const flags: string[] = [];
    let dInput: number | null;
    let dCached: number | null;
    let dOutput: number | null;
    let dReasoning: number | null;
    let dCacheWrite: number | null;

    if (isStart || isReset) {
      const last = obj(info.last_token_usage);
      const hasLast = Object.keys(last).length > 0;
      if (!hasLast) {
        missingIntervals += 1;
        turnHasGap = true;
        warnings.push({
          code: isReset ? "codex_reset_missing_last_usage" : "codex_start_missing_last_usage",
          severity: "warning",
          message: isReset
            ? "Codex counter reset without last_token_usage; interval marked as gap."
            : "Codex initial cumulative snapshot lacks last_token_usage; prior history not charged.",
          scope: "consumption",
        });
        previous = current;
        return null;
      }
      dInput = count(last.input_tokens);
      dCached = count(last.cached_input_tokens);
      dOutput = count(last.output_tokens);
      dReasoning = count(last.reasoning_output_tokens);
      dCacheWrite = count(last.cache_write_input_tokens);

      // Mark gap if cumulative total implies prior uncounted history (e.g. resumed/forked session).
      const impliesPrior =
        (current.input !== null && dInput !== null && current.input > dInput) ||
        (current.output !== null && dOutput !== null && current.output > dOutput);
      if (impliesPrior) {
        missingIntervals += 1;
        turnHasGap = true;
        flags.push(isReset ? "gap_after_reset" : "resumed_session_prior_history_excluded");
        warnings.push({
          code: isReset ? "codex_gap_after_reset" : "codex_resumed_session_gap",
          severity: "info",
          message: "Cumulative total exceeds last_token_usage; prior history excluded from this increment.",
          scope: "consumption",
        });
      }
    } else {
      // Monotone increment: difference each valid counter independently.
      const diffCounter = (curr: number | null, prev: number | null, name: string): number | null => {
        if (curr === null || prev === null) {
          if (curr !== null && prev === null) flags.push(`missing_baseline_${name}`);
          return null;
        }
        if (curr < prev) {
          flags.push(`non_monotone_${name}`);
          return null;
        }
        return count(curr - prev);
      };
      dInput = diffCounter(current.input, previous!.input, "input");
      dCached = diffCounter(current.cached, previous!.cached, "cached");
      dOutput = diffCounter(current.output, previous!.output, "output");
      dReasoning = diffCounter(current.reasoning, previous!.reasoning, "reasoning");
      dCacheWrite = diffCounter(current.cacheWrite, previous!.cacheWrite, "cache_write");
    }

    previous = current;

    if (dInput === null && dCached === null && dOutput === null && dReasoning === null && dCacheWrite === null) {
      return null;
    }

    // Validate cacheRead <= input without losing output (A05).
    let validCached = dCached;
    let nonReadInput: number | null;
    if (dInput !== null && dCached !== null && dCached > dInput) {
      validCached = null;
      nonReadInput = null;
      flags.push("inconsistent_cache_exceeds_input");
    } else {
      nonReadInput = minus(dInput, validCached);
    }

    if (
      turnHasGap &&
      !flags.includes("gap_after_reset") &&
      !flags.includes("resumed_session_prior_history_excluded")
    ) {
      flags.push("missing_interval_in_turn");
    }

    const explicitTurnId = asStr(payload.turn_id);
    const resolvedTurnId = explicitTurnId ?? currentTurnId;
    const resolvedTurnKey = resolvedTurnId ? null : currentTurnKey;

    return {
      id: `codex:${sessionId}:${fileGen}:${lineSeq}`,
      provider: "codex",
      sessionId,
      model,
      timestamp: parseTs(row.timestamp),
      // A delayed count with its own ID must not retag later counts.
      turnId: resolvedTurnId,
      ...(resolvedTurnKey ? { turnKey: resolvedTurnKey } : {}),
      turnInferred: false,
      input: dInput,
      cacheRead: validCached,
      nonReadInput,
      cacheWrite: dCacheWrite,
      output: dOutput,
      reasoning: dReasoning,
      totalCostUsd: null,
      provisional: false,
      diagnosticFlags: flags,
    };
  };

  return {
    parseLine,
    getMissingIntervals: () => missingIntervals,
    getNewMissingIntervals: () => Math.max(0, missingIntervals - initialMissingIntervals),
    getWarnings: () => warnings,
    getState: (): NonNullable<ProfileUsageResumeState["codex"]> => ({
      model,
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      currentTurnId,
      ...(currentTurnKey ? { currentTurnKey } : {}),
      awaitingTurnContext,
      ...(turnHasGap ? { turnHasGap: true } : {}),
      previous: previous ? { ...previous } : undefined,
      missingIntervals,
    }),
  };
}

export function parseClaudeLine(value: unknown, sessionId: string, fileGen = "0", lineSeq = 0): ProfileUsageUnit | null {
  const row = obj(value);
  const message = obj(row.message);
  if (row.type !== "assistant" || message.model === "<synthetic>" || !message.usage) return null;
  const usage = obj(message.usage);
  const fresh = count(usage.input_tokens);
  const write = count(usage.cache_creation_input_tokens);
  const read = count(usage.cache_read_input_tokens);
  const output = count(usage.output_tokens);
  if (fresh === null && write === null && read === null && output === null) return null;

  const flags: string[] = [];
  // Separate reads and writes; count writes once. Missing writes keep N and I unknown (A03).
  if (write === null) flags.push("missing_cache_write");
  const nonReadInput = plus(fresh, write);
  const input = plus(nonReadInput, read);
  const msgId = asStr(message.id);

  return {
    id: msgId ? `claude:${sessionId}:${msgId}` : `claude:${sessionId}:${fileGen}:${lineSeq}`,
    provider: "claude",
    sessionId,
    model: modelOf(message.model),
    timestamp: parseTs(row.timestamp),
    turnId: asStr(row.turnId) ?? asStr(row.turn_id),
    turnInferred: false,
    input,
    cacheRead: read,
    nonReadInput,
    cacheWrite: write,
    output,
    reasoning: null,
    totalCostUsd: nonNegFloat(usage.cost_usd ?? row.costUSD),
    provisional: true,
    diagnosticFlags: flags,
  };
}

export function parsePiLine(value: unknown, sessionId: string, fileGen = "0", lineSeq = 0): ProfileUsageUnit | null {
  const row = obj(value);
  const message = obj(row.message);
  if (row.type !== "message" || message.role !== "assistant" || !message.usage) return null;
  const usage = obj(message.usage);
  const fresh = count(usage.input);
  const write = count(usage.cacheWrite);
  const read = count(usage.cacheRead);
  const output = count(usage.output);
  const reasoning = count(usage.reasoning);
  if (fresh === null && write === null && read === null && output === null && reasoning === null) return null;

  const flags: string[] = [];
  if (write === null) flags.push("missing_cache_write");
  const nonReadInput = plus(fresh, write);
  const input = plus(nonReadInput, read);
  const costObj = obj(usage.cost);
  const totalCostUsd = nonNegFloat(costObj.total ?? usage.costUsd);
  const entryId = asStr(row.id);

  return {
    id: entryId ? `pi:${sessionId}:${entryId}` : `pi:${sessionId}:${fileGen}:${lineSeq}`,
    provider: "pi",
    sessionId,
    model: modelOf(message.model),
    timestamp: parseTs(row.timestamp),
    turnId: asStr(row.turnId) ?? asStr(row.turn_id),
    turnInferred: false,
    input,
    cacheRead: read,
    nonReadInput,
    cacheWrite: write,
    output,
    reasoning,
    totalCostUsd,
    provisional: PROVIDER_ACCOUNTING_META.pi.provisional,
    diagnosticFlags: flags,
  };
}

export function createAntigravityUsageParser(
  sessionId: string,
  fileGen = "0",
  initial?: ProfileUsageResumeState["antigravity"],
  initialLineSeq = 0,
) {
  let lastModel = initial?.lastModel ?? "Unknown model";
  let lineSeq = initialLineSeq;
  const parseLine = (value: unknown): ProfileUsageUnit | null => {
    lineSeq += 1;
    const row = obj(value);
    if (row.type !== "PLANNER_RESPONSE" && row.type !== "CHECKPOINT") return null;
    if (row.status !== undefined && row.status !== "DONE") return null;
    if (asStr(row.model)) lastModel = modelOf(row.model);
    const fresh = count(row.input_tokens);
    const read = count(row.cache_read_tokens);
    const output = count(row.output_tokens);
    if (fresh === null && read === null && output === null) return null;
    const input = plus(fresh, read);
    const step = count(row.step_index);

    return {
      id: step !== null ? `antigravity:${sessionId}:step:${step}` : `antigravity:${sessionId}:${fileGen}:${lineSeq}`,
      provider: "antigravity",
      sessionId,
      model: lastModel,
      timestamp: parseTs(row.created_at),
      turnId: asStr(row.turn_id) ?? asStr(row.turnId),
      turnInferred: false,
      input,
      cacheRead: read,
      nonReadInput: fresh,
      cacheWrite: null,
      output,
      reasoning: null,
      totalCostUsd: null,
      provisional: PROVIDER_ACCOUNTING_META.antigravity.provisional,
      diagnosticFlags: [],
    };
  };
  return {
    parseLine,
    getState: (): NonNullable<ProfileUsageResumeState["antigravity"]> => ({ lastModel }),
  };
}

export function parseGrokDocument(value: unknown, sessionId: string, _fileGen = "0"): ProfileUsageUnit[] {
  const doc = obj(value);
  if (!Array.isArray(doc.turns)) throw new Error("Invalid Grok usage file.");
  const units: ProfileUsageUnit[] = [];
  for (let turnIdx = 0; turnIdx < doc.turns.length; turnIdx++) {
    const turn = obj(doc.turns[turnIdx]);
    const modelUsage = obj(turn.modelUsage);
    const explicitTurnId = asStr(turn.turnId) ?? asStr(turn.id);
    const turnId = explicitTurnId ?? `turn-${turnIdx + 1}`;
    const turnInferred = !explicitTurnId;
    const ts = parseTs(turn.endedAt ?? turn.startedAt);
    for (const [model, rawUsage] of Object.entries(modelUsage)) {
      const usage = obj(rawUsage);
      const totalInput = count(usage.inputTokens);
      const cachedRead = count(usage.cachedReadTokens);
      const output = count(usage.outputTokens);
      if (totalInput === null && cachedRead === null && output === null) continue;
      const flags: string[] = [];
      let validCached = cachedRead;
      let nonReadInput: number | null;
      if (totalInput !== null && cachedRead !== null && cachedRead > totalInput) {
        validCached = null;
        nonReadInput = null;
        flags.push("inconsistent_cache_exceeds_input");
      } else {
        nonReadInput = minus(totalInput, validCached);
      }
      const normModel = modelOf(model);
      units.push({
        // Stable identity across atomic file replacements (no inode/fileGen dependency).
        id: `grok:${sessionId}:turn:${turnId}:${normModel}`,
        provider: "grok",
        sessionId,
        model: normModel,
        timestamp: ts,
        turnId,
        turnInferred,
        input: totalInput,
        cacheRead: validCached,
        nonReadInput,
        cacheWrite: null,
        output,
        reasoning: null,
        totalCostUsd: nonNegFloat(usage.costUsd ?? usage.totalCostUsd),
        provisional: true,
        diagnosticFlags: flags,
      });
    }
  }
  return units;
}

function mapDevinSqliteRows(rows: Array<Record<string, unknown>>, fallbackSessionId?: string): ProfileUsageUnit[] {
  const units: ProfileUsageUnit[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sid = asStr(row.sessionId) ?? fallbackSessionId ?? "";
    if (!sid) continue;
    const fresh = count(row.inputTokens);
    const read = count(row.cacheReadTokens);
    const output = count(row.outputTokens);
    if (fresh === null && read === null && output === null) continue;
    const input = plus(fresh, read);
    const msgId = asStr(row.messageId);
    const dbRowId = typeof row.rowId === "number" || typeof row.rowId === "bigint" ? String(row.rowId) : null;
    const flags: string[] = [];
    const ctxIn = count(row.contextInputTokens);
    if (ctxIn !== null && input !== null && ctxIn !== input) {
      flags.push("context_input_differs_from_input_plus_reads");
    }
    units.push({
      id: msgId ? `devin:${sid}:${msgId}` : dbRowId !== null ? `devin:${sid}:rowid:${dbRowId}` : `devin:${sid}:row:${i}`,
      provider: "devin",
      sessionId: sid,
      model: modelOf(row.model),
      timestamp: parseTs(row.createdAt),
      turnId: asStr(row.turnId),
      turnInferred: false,
      input,
      cacheRead: read,
      nonReadInput: fresh,
      cacheWrite: null,
      output,
      reasoning: null,
      totalCostUsd: null,
      provisional: PROVIDER_ACCOUNTING_META.devin.provisional,
      diagnosticFlags: flags,
    });
  }
  return units;
}

function readDevinSqliteUnits(dbPath: string, sessionId: string): ProfileUsageUnit[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT
        m.rowid AS rowId,
        m.session_id AS sessionId,
        s.model AS model,
        json_extract(m.chat_message, '$.message_id') AS messageId,
        json_extract(m.chat_message, '$.metadata.created_at') AS createdAt,
        json_extract(m.chat_message, '$.metadata.turn_id') AS turnId,
        json_extract(m.chat_message, '$.metadata.metrics.input_tokens') AS inputTokens,
        json_extract(m.chat_message, '$.metadata.metrics.cache_read_tokens') AS cacheReadTokens,
        json_extract(m.chat_message, '$.metadata.metrics.output_tokens') AS outputTokens,
        json_extract(m.chat_message, '$.metadata.metrics.context_input_tokens') AS contextInputTokens
      FROM message_nodes m
      JOIN sessions s ON s.id = m.session_id
      WHERE m.session_id = ?
        AND m.chat_message LIKE '%"role":"assistant"%'
        AND m.chat_message NOT LIKE '%"metrics":null%'
      ORDER BY m.rowid ASC
    `);
    const rows = stmt.all(sessionId) as Array<Record<string, unknown>>;
    return mapDevinSqliteRows(rows, sessionId);
  } finally {
    db.close();
  }
}

/** Read all Devin SQLite units across sessions using the identical stable unit ID format (`devin:<sessionId>:<msgId>`). */
export function readAllDevinSqliteUnits(dbPath: string): ProfileUsageUnit[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare(`
      SELECT
        m.rowid AS rowId,
        m.session_id AS sessionId,
        s.model AS model,
        json_extract(m.chat_message, '$.message_id') AS messageId,
        json_extract(m.chat_message, '$.metadata.created_at') AS createdAt,
        json_extract(m.chat_message, '$.metadata.turn_id') AS turnId,
        json_extract(m.chat_message, '$.metadata.metrics.input_tokens') AS inputTokens,
        json_extract(m.chat_message, '$.metadata.metrics.cache_read_tokens') AS cacheReadTokens,
        json_extract(m.chat_message, '$.metadata.metrics.output_tokens') AS outputTokens,
        json_extract(m.chat_message, '$.metadata.metrics.context_input_tokens') AS contextInputTokens
      FROM message_nodes m
      JOIN sessions s ON s.id = m.session_id
      WHERE m.chat_message LIKE '%"role":"assistant"%'
        AND m.chat_message NOT LIKE '%"metrics":null%'
      ORDER BY m.rowid ASC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return mapDevinSqliteRows(rows);
  } finally {
    db.close();
  }
}

// ============================================================================
// Aggregation & Measurement Contract
// ============================================================================

function dedupeUnits(units: readonly ProfileUsageUnit[]): ProfileUsageUnit[] {
  const byId = new Map<string, ProfileUsageUnit>();
  for (const unit of units) {
    const prev = byId.get(unit.id);
    if (!prev) {
      byId.set(unit.id, unit);
      continue;
    }
    // Upsert final revision: prefer higher output (or later timestamp if output equal), ignore identical replay.
    const prevOut = prev.output ?? -1;
    const currOut = unit.output ?? -1;
    if (currOut > prevOut || (currOut === prevOut && unit.timestamp >= prev.timestamp)) {
      byId.set(unit.id, unit);
    }
  }
  return [...byId.values()].sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
}

function assignTurns(
  units: ProfileUsageUnit[],
  turnIntervals?: readonly ProfileUsageTurnInterval[],
): ProfileUsageUnit[] {
  if (!turnIntervals || turnIntervals.length === 0) return units;
  return units.map((unit) => {
    if (unit.turnId) return unit;
    if (unit.timestamp <= 0) return unit;
    // Match a unique completed interval (start, end] on a trusted shared clock.
    const matches = turnIntervals.filter((iv) => unit.timestamp > iv.startMs && unit.timestamp <= iv.endMs);
    if (matches.length === 1) {
      return { ...unit, turnId: matches[0].turnId, turnInferred: true };
    }
    if (matches.length > 1) {
      return { ...unit, diagnosticFlags: [...unit.diagnosticFlags, "ambiguous_turn_interval"] };
    }
    return unit;
  });
}

function aggregateAccounting(
  units: readonly ProfileUsageUnit[],
  scope: "session" | "turn",
  asOf: string,
  reasoningIncludedInOutput: boolean | null,
  provisional: boolean,
  missingIntervals = 0,
  truncated = false,
): AccountingTotals {
  const observedUnits = units.length;
  const sumIntField = (getter: (u: ProfileUsageUnit) => number | null): { value: number | null; covered: number; overflow: boolean } => {
    let sum = 0;
    let covered = 0;
    let overflow = false;
    for (const u of units) {
      const v = getter(u);
      if (v === null) continue;
      if (!Number.isSafeInteger(sum + v)) {
        overflow = true;
        return { value: null, covered, overflow };
      }
      sum += v;
      covered += 1;
    }
    return { value: covered > 0 ? sum : null, covered, overflow };
  };

  const sumFloatField = (getter: (u: ProfileUsageUnit) => number | null): { value: number | null; covered: number } => {
    let sum = 0;
    let covered = 0;
    for (const u of units) {
      const v = getter(u);
      if (v === null) continue;
      sum += v;
      covered += 1;
    }
    return { value: covered > 0 ? Math.round(sum * 1_000_000) / 1_000_000 : null, covered };
  };

  const sI = sumIntField((u) => u.input);
  const sC = sumIntField((u) => u.cacheRead);
  const sN = sumIntField((u) => u.nonReadInput);
  const sW = sumIntField((u) => u.cacheWrite);
  const sO = sumIntField((u) => u.output);
  const sR = sumIntField((u) => u.reasoning);
  const sCost = sumFloatField((u) => u.totalCostUsd);

  // I + O only from units where both I and O are valid; never add C or R to I + O.
  const sIO = sumIntField((u) => (u.input !== null && u.output !== null ? plus(u.input, u.output) : null));

  const canSplitReasoning =
    reasoningIncludedInOutput === true &&
    sO.value !== null &&
    sR.value !== null &&
    sR.value <= sO.value &&
    sO.covered === sR.covered;
  const nonReasoningVal = canSplitReasoning ? sO.value! - sR.value! : null;

  const coveredUnits = Math.min(sI.covered, sO.covered);
  const isPartialSubtotal =
    truncated ||
    missingIntervals > 0 ||
    (observedUnits > 0 && (sI.covered < observedUnits || sO.covered < observedUnits));

  const mkTok = (
    stat: { value: number | null; covered: number; overflow: boolean },
    quality: "reported" | "derived",
    missingReason: string,
  ): MetricRecord => {
    const partial = stat.covered > 0 && (truncated || stat.covered < observedUnits || missingIntervals > 0);
    const flags: string[] = [];
    if (stat.overflow) flags.push("overflow");
    else if (partial) {
      flags.push("known_subtotal");
      if (truncated) flags.push("truncated_native_log");
    }
    return makeMetric({
      value: stat.overflow ? null : stat.value,
      unit: "tokens",
      source: "native_log",
      scope,
      asOf,
      quality: stat.value !== null && !stat.overflow ? quality : "unknown",
      coverage: stat.value === null || stat.overflow ? "unavailable" : partial ? "partial" : "complete",
      reason: stat.overflow
        ? "Token sum overflowed safe integer bounds."
        : stat.value === null
          ? missingReason
          : truncated
            ? `Known subtotal (${stat.covered}/${observedUnits} observed units; native log truncated at byte cap).`
            : partial
              ? `Known subtotal (${stat.covered}/${observedUnits} units covered).`
              : null,
      provisional,
      diagnosticFlags: flags,
    });
  };

  return {
    input: mkTok(sI, "reported", "Input tokens unavailable."),
    cacheRead: mkTok(sC, "reported", "Cache read tokens unavailable."),
    nonReadInput: mkTok(sN, "derived", "Non-read input unavailable."),
    cacheWrite: mkTok(sW, "reported", "Cache write tokens unavailable."),
    output: mkTok(sO, "reported", "Output tokens unavailable."),
    reasoning: mkTok(sR, "reported", "Reasoning tokens unavailable."),
    nonReasoningOutput: makeMetric({
      value: nonReasoningVal,
      unit: "tokens",
      source: "native_log",
      scope,
      asOf,
      quality: nonReasoningVal !== null ? "derived" : "unknown",
      coverage: nonReasoningVal !== null ? (isPartialSubtotal ? "partial" : "complete") : "unavailable",
      reason:
        nonReasoningVal !== null
          ? null
          : reasoningIncludedInOutput === true
            ? "Reasoning exceeds output or coverage mismatched."
            : "Reasoning inclusion in output is not established.",
      provisional,
    }),
    reasoningIncludedInOutput,
    totalCostUsd: makeMetric({
      value: sCost.value,
      unit: "usd",
      source: "native_log",
      scope,
      asOf,
      quality: sCost.value !== null ? "reported" : "unknown",
      coverage: sCost.value === null ? "unavailable" : truncated || sCost.covered < observedUnits ? "partial" : "complete",
      reason: sCost.value === null ? "Reported cost unavailable." : truncated ? "Known cost subtotal (native log truncated)." : null,
      provisional,
      allowFloat: true,
    }),
    totalInputPlusOutput: mkTok(sIO, "derived", "I + O unavailable."),
    isPartialSubtotal,
    coveredUnits,
    observedUnits,
    missingIntervals,
  };
}

export function aggregateProfileUnits(
  provider: SupportedProvider,
  sessionId: string,
  rawUnits: readonly ProfileUsageUnit[],
  options: {
    asOf: string;
    missingIntervals?: number;
    warnings?: ProfileWarning[];
    turnIntervals?: readonly ProfileUsageTurnInterval[];
    nextByteOffset?: number | null;
    bytesRead?: number;
    truncated?: boolean;
    resumeState?: ProfileUsageResumeState;
  },
): ProfileUsage {
  const meta = PROVIDER_ACCOUNTING_META[provider];
  const deduped = dedupeUnits(rawUnits);
  const assigned = assignTurns(deduped, options.turnIntervals);
  const missingIntervals = options.missingIntervals ?? 0;
  const warnings = [...(options.warnings ?? [])];
  const truncated = Boolean(options.truncated);

  const sessionTotals = aggregateAccounting(
    assigned,
    "session",
    options.asOf,
    meta.reasoningIncludedInOutput,
    meta.provisional,
    missingIntervals,
    truncated,
  );

  // Group by model
  const byModelMap = new Map<string, ProfileUsageUnit[]>();
  for (const unit of assigned) {
    const list = byModelMap.get(unit.model) ?? [];
    list.push(unit);
    byModelMap.set(unit.model, list);
  }
  const byModel: ModelConsumption[] = [...byModelMap.entries()]
    .map(([model, list]) => {
      const modelProvisional = meta.provisional || list.some((u) => u.provisional);
      return {
        model,
        totals: aggregateAccounting(list, "session", options.asOf, meta.reasoningIncludedInOutput, modelProvisional, 0, truncated),
        provisional: modelProvisional,
      };
    })
    .sort((a, b) => (b.totals.totalInputPlusOutput.value ?? -1) - (a.totals.totalInputPlusOutput.value ?? -1) || a.model.localeCompare(b.model));

  // Group by turn; unassigned units stay in unassignedSubtotal.
  const byTurnMap = new Map<string, ProfileUsageUnit[]>();
  const unassignedUnits: ProfileUsageUnit[] = [];
  for (const unit of assigned) {
    if (!unit.turnId) {
      unassignedUnits.push(unit);
      continue;
    }
    const list = byTurnMap.get(unit.turnId) ?? [];
    list.push(unit);
    byTurnMap.set(unit.turnId, list);
  }

  const intervalLabel = new Map((options.turnIntervals ?? []).map((iv) => [iv.turnId, iv]));
  const byTurn: TurnConsumption[] = [...byTurnMap.entries()]
    .map(([turnId, list]) => {
      const iv = intervalLabel.get(turnId);
      const timestamps = list.map((u) => u.timestamp).filter((t) => t > 0);
      const minTs = timestamps.length > 0 ? Math.min(...timestamps) : null;
      const maxTs = timestamps.length > 0 ? Math.max(...timestamps) : null;
      return {
        turnId,
        label: iv?.label ?? `Turn ${turnId}`,
        inferred: list.every((u) => u.turnInferred),
        startedAt: iv ? new Date(iv.startMs).toISOString() : minTs !== null ? new Date(minTs).toISOString() : null,
        endedAt: iv ? new Date(iv.endMs).toISOString() : maxTs !== null ? new Date(maxTs).toISOString() : null,
        totals: aggregateAccounting(list, "turn", options.asOf, meta.reasoningIncludedInOutput, meta.provisional, 0),
      };
    })
    .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || (a.turnId ?? "").localeCompare(b.turnId ?? ""));

  const unassignedSubtotal =
    unassignedUnits.length > 0
      ? aggregateAccounting(
          unassignedUnits,
          "session",
          options.asOf,
          meta.reasoningIncludedInOutput,
          meta.provisional,
          missingIntervals,
          truncated,
        )
      : null;

  const isPartial = truncated || sessionTotals.isPartialSubtotal || missingIntervals > 0;
  const status = assigned.length === 0 ? (missingIntervals > 0 || truncated ? "partial" : "unavailable") : isPartial ? "partial" : "available";

  return {
    provider,
    sessionId,
    status,
    parserVersion: PROFILE_USAGE_PARSER_VERSION,
    verified: meta.verified,
    provisional: meta.provisional,
    reason:
      assigned.length === 0
        ? missingIntervals > 0
          ? "No completed usage increments; gaps detected."
          : truncated
            ? "Native log exceeded interactive byte cap before any completed unit."
            : "No completed native usage records found for this session."
        : truncated
          ? "Native log exceeded interactive byte cap; resume with nextByteOffset."
          : null,
    asOf: options.asOf,
    unitCount: assigned.length,
    units: assigned,
    sessionTotals,
    unassignedSubtotal,
    byModel,
    byTurn,
    warnings,
    nextByteOffset: options.nextByteOffset ?? null,
    bytesRead: options.bytesRead ?? 0,
    truncated,
    resumeState: options.resumeState,
  };
}

// ============================================================================
// Main exported reader
// ============================================================================

async function readBoundedJsonl(
  filePath: string,
  startOffset: number,
  maxBytes: number,
  signal: AbortSignal,
  onLine: (line: string) => void,
  skipPrefix: boolean,
): Promise<{ bytesRead: number; nextByteOffset: number | null; truncated: boolean; skippingLine: boolean; oversize: boolean }> {
  const info = await stat(filePath);
  const totalSize = info.size;
  if (startOffset >= totalSize) {
    return { bytesRead: 0, nextByteOffset: null, truncated: false, skippingLine: skipPrefix, oversize: false };
  }
  const endInclusive = Math.min(totalSize - 1, startOffset + maxBytes - 1);
  const truncated = endInclusive < totalSize - 1;

  // Read the bounded slice into a buffer so we can align nextByteOffset to a complete newline boundary.
  const chunks: Buffer[] = [];
  const stream = createReadStream(filePath, {
    start: startOffset,
    end: endInclusive,
    signal,
  });
  try {
    for await (const chunk of stream) {
      if (signal.aborted) throw new Error("Profile usage read cancelled.");
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
  } finally {
    stream.destroy();
  }

  const buf = Buffer.concat(chunks);
  // Never advance the cursor beyond an incomplete append at EOF.
  const boundary = buf.lastIndexOf(0x0a) + 1;
  let sliceEnd = boundary || (truncated || skipPrefix ? buf.length : 0);
  // Some providers omit the final newline. A complete JSON object is safe to consume.
  if (!truncated && sliceEnd < buf.length) {
    try {
      const tail: unknown = JSON.parse(buf.subarray(sliceEnd).toString("utf8"));
      if (tail && typeof tail === "object" && !Array.isArray(tail)) sliceEnd = buf.length;
    } catch {
      // Incomplete append. Re-read from the previous line boundary on refresh.
    }
  }
  const pending = truncated || sliceEnd < buf.length;
  const firstNl = buf.indexOf(0x0a);
  const skippingLine = firstNl < 0 && (truncated || skipPrefix);
  const oversize = skippingLine && !skipPrefix;
  const start = skippingLine ? sliceEnd : skipPrefix ? firstNl + 1 : 0;
  const text = buf.subarray(start, sliceEnd).toString("utf8");
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (signal.aborted) throw new Error("Profile usage read cancelled.");
    onLine(line);
  }

  return {
    skippingLine, oversize,
    bytesRead: sliceEnd,
    nextByteOffset: pending ? startOffset + sliceEnd : null,
    truncated: pending,
  };
}

// A reused inode alone cannot distinguish an append from a truncated and regrown file.
async function boundaryDigest(path: string, offset: number): Promise<string> {
  const length = Math.min(256, offset);
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset - length);
    if (bytesRead !== length) throw new Error("Native log changed during read.");
    return createHash("sha256").update(buffer).digest("hex");
  } finally {
    await file.close();
  }
}

export async function readProfileUsage(
  provider: SupportedProvider,
  rawSessionId: string,
  signal: AbortSignal,
  options: ProfileUsageOptions = {},
): Promise<ProfileUsage> {
  if (signal.aborted) throw new Error("Profile usage read cancelled.");
  const asOf = new Date().toISOString();
  const meta = PROVIDER_ACCOUNTING_META[provider];

  const sessionId = validateSessionId(provider, rawSessionId);
  if (!sessionId) {
    return {
      provider,
      sessionId: "",
      status: "denied",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      verified: meta.verified,
      provisional: meta.provisional,
      reason: "Invalid session ID rejected before native read.",
      asOf,
      unitCount: 0,
      units: [],
      sessionTotals: aggregateAccounting([], "session", asOf, meta.reasoningIncludedInOutput, meta.provisional, 0),
      unassignedSubtotal: null,
      byModel: [],
      byTurn: [],
      warnings: [
        {
          code: "invalid_session_id",
          severity: "error",
          message: "Rejected invalid session ID before accessing native logs or database.",
          scope: "consumption",
        },
      ],
      nextByteOffset: null,
      bytesRead: 0,
      truncated: false,
    };
  }

  const roots = (options.strictRoots
    ? { ...(options.roots ?? {}) }
    : { ...defaultRoots, ...(options.roots ?? {}) }) as Record<SupportedProvider, string> & {
    codexArchive?: string;
  };
  const resolved = await resolveSessionFile(provider, sessionId, roots, signal);
  if ("error" in resolved) {
    const isEscape = resolved.error === "escape";
    return {
      provider,
      sessionId,
      status: isEscape ? "denied" : "unavailable",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      verified: meta.verified,
      provisional: meta.provisional,
      reason: isEscape
        ? "Resolved native log path escaped approved root or used a symlink."
        : "No native log file found for this session.",
      asOf,
      unitCount: 0,
      units: [],
      sessionTotals: aggregateAccounting([], "session", asOf, meta.reasoningIncludedInOutput, meta.provisional, 0),
      unassignedSubtotal: null,
      byModel: [],
      byTurn: [],
      warnings: isEscape
        ? [
            {
              code: "symlink_escape",
              severity: "error",
              message: "Blocked symlink or out-of-root native log access.",
              scope: "consumption",
            },
          ]
        : [],
      nextByteOffset: null,
      bytesRead: 0,
      truncated: false,
    };
  }

  const filePath = resolved.path;
  const info = await stat(filePath);
  const fileGen = `${info.dev}:${info.ino}:${info.birthtimeMs}`;
  const startOffset = Math.max(0, options.byteOffset ?? 0);
  const maxBytes = Math.min(Math.max(1024, options.maxBytes ?? PROFILE_MAX_NATIVE_BYTES), PROFILE_MAX_NATIVE_BYTES);

  if (provider === "devin") {
    const units = readDevinSqliteUnits(filePath, sessionId);
    return aggregateProfileUnits(provider, sessionId, units, {
      asOf,
      turnIntervals: options.turnIntervals,
      bytesRead: 0,
      truncated: false,
    });
  }

  if (provider === "grok") {
    if (info.size > maxBytes) {
      return {
        provider,
        sessionId,
        status: "partial",
        parserVersion: PROFILE_USAGE_PARSER_VERSION,
        verified: meta.verified,
        provisional: meta.provisional,
        reason: `Grok usage.json exceeds ${maxBytes} byte cap.`,
        asOf,
        unitCount: 0,
        units: [],
        sessionTotals: aggregateAccounting([], "session", asOf, meta.reasoningIncludedInOutput, meta.provisional, 0),
        unassignedSubtotal: null,
        byModel: [],
        byTurn: [],
        warnings: [
          {
            code: "oversize_native_file",
            severity: "warning",
            message: "Oversize Grok usage.json skipped to stay within interactive read cap.",
            scope: "consumption",
          },
        ],
        nextByteOffset: null,
        bytesRead: 0,
        truncated: true,
      };
    }
    const raw = await readFile(filePath, { encoding: "utf8", signal });
    const units = parseGrokDocument(JSON.parse(raw), sessionId, fileGen);
    return aggregateProfileUnits(provider, sessionId, units, {
      asOf,
      turnIntervals: options.turnIntervals,
      bytesRead: Buffer.byteLength(raw, "utf8"),
      truncated: false,
    });
  }

  // JSONL streaming providers: codex, claude, pi, antigravity
  const prior = options.resumeState;
  // Appends change mtime. Reject rotation, shrinkage and in-place rewrites.
  const canResume = Boolean(prior && (provider !== "codex" || prior.codex?.parserVersion === PROFILE_USAGE_PARSER_VERSION) &&
    prior.fileGen === fileGen && startOffset === prior.offset &&
    startOffset > 0 && (info.size > prior.size || (info.size === prior.size && info.mtimeMs === prior.modified)) &&
    prior.boundaryDigest === await boundaryDigest(filePath, startOffset));
  const effectiveStartOffset = canResume ? startOffset : 0;
  const units: ProfileUsageUnit[] = canResume && options.priorUnits ? [...options.priorUnits] : [];
  let lineSeq = canResume && options.resumeState ? options.resumeState.lineSeq : 0;

  const codex =
    provider === "codex"
      ? createCodexUsageParser(sessionId, fileGen, canResume ? options.resumeState?.codex : undefined, lineSeq)
      : null;
  const antigravity =
    provider === "antigravity"
      ? createAntigravityUsageParser(sessionId, fileGen, canResume ? options.resumeState?.antigravity : undefined, lineSeq)
      : null;

  const { bytesRead, nextByteOffset, truncated, oversize, skippingLine } = await readBoundedJsonl(
    filePath,
    effectiveStartOffset,
    maxBytes,
    signal,
    (line) => {
      lineSeq += 1;
      if (!line.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      let unit: ProfileUsageUnit | null = null;
      if (codex) unit = codex.parseLine(parsed);
      else if (antigravity) unit = antigravity.parseLine(parsed);
      else if (provider === "claude") unit = parseClaudeLine(parsed, sessionId, fileGen, lineSeq);
      else if (provider === "pi") unit = parsePiLine(parsed, sessionId, fileGen, lineSeq);
      if (unit) units.push(unit);
    },
    Boolean(canResume && prior?.skippingLine),
  );

  const warnings: ProfileWarning[] = [...(codex ? codex.getWarnings() : [])];
  if (truncated) {
    warnings.push({
      code: "native_log_truncated",
      severity: "warning",
      message: "Partial native log. Refresh to continue reading.",
      scope: "consumption",
    });
  }

  const skipped = (canResume ? prior?.oversize ?? 0 : 0) + Number(oversize);
  if (skipped) warnings.push({
    code: "native_record_oversize", severity: "warning", scope: "consumption",
    message: "Skipped oversized native records. Totals are partial.",
  });
  const nextResumeState: ProfileUsageResumeState = {
    size: info.size, modified: info.mtimeMs, offset: effectiveStartOffset + bytesRead,
    boundaryDigest: await boundaryDigest(filePath, effectiveStartOffset + bytesRead),
    skippingLine, oversize: skipped,
    fileGen,
    lineSeq,
    codex: codex ? codex.getState() : undefined,
    antigravity: antigravity ? antigravity.getState() : undefined,
  };

  return {
    ...aggregateProfileUnits(provider, sessionId, units, {
      asOf,
      missingIntervals: (codex ? codex.getMissingIntervals() : 0) + skipped,
      warnings,
      turnIntervals: options.turnIntervals,
      nextByteOffset,
      bytesRead,
      truncated,
      resumeState: nextResumeState,
    }),
    newMissingIntervals: (codex ? codex.getNewMissingIntervals() : 0) + Number(oversize),
  };
}
