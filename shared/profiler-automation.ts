import {
  PROFILE_DEFAULT_WINDOW_DAYS,
  PROFILE_LARGE_RESULT_THRESHOLD_TOKENS,
} from "./profiler";
import type {
  AutomationKind,
  AutomationRecommendation,
  AutomationStep,
  ConfidenceLevel,
} from "./profiler";
import type { InternalSpan } from "./profiler-attribution";

/** Persisted-safe representation of one allowlisted read step (no raw paths/args/secrets). */
export interface TraceStepSummary {
  signature: string;
  toolFamily: string;
  operation: string;
  slots: string[];
  resultShape: string;
  argTokens: number;
  returnTokens: number;
  /** True if a structured input value matched a structured output reference from an earlier step in the same trace. */
  hasStructuredDependency: boolean;
  /** Local slot indices shared with earlier steps in the same trace (e.g. ["$path_1"]). */
  sharedSlots: string[];
  /** In-session event ID (omitted when persisted). */
  eventId?: string;
}

export interface PersistedTraceSummary {
  workspaceKey: string;
  sessionKey: string;
  recordedAt: string;
  steps: TraceStepSummary[];
}

const ALLOWLISTED_READ_KINDS = new Set(["read", "search", "fetch", "plain_text"]);
const ALLOWLISTED_READ_NAME_RE = /(?:^|[._:/-])(read|read_file|get|list|search|grep|glob|find|inspect|describe|query|select|fetch|lookup|outline|explore|view|batch_search|read_slices|quick_outline)(?:$|[._:/-])/i;
const SECRET_KEY_RE = /(secret|token|password|passwd|apikey|api_key|authorization|auth_header|cookie|credential|private_key|bearer|jwt)/i;
const SECRET_VALUE_RE = /(sk-[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----)/;
const STABLE_FLAG_KEYS = new Set(["mode", "toolName", "outputMode", "sortBy", "type", "scope", "kind", "format"]);
const STABLE_FLAG_VALUES = new Set(["read", "text", "json", "compact", "full", "files", "lines", "count", "asc", "desc", "workspace", "project", "grep", "rg", "glob"]);
const PATH_LIKE_RE = /^(?:[a-zA-Z]:[\\/]|\/|\.\.?\/|[\w.-]+\/[\w./-]+)$/;
const URL_LIKE_RE = /^https?:\/\//i;
const ID_LIKE_RE = /^[a-f0-9-]{8,}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function containsSecret(value: unknown, depth = 0): boolean {
  if (depth > 4 || value === null || value === undefined) return false;
  if (typeof value === "string") return SECRET_VALUE_RE.test(value);
  if (Array.isArray(value)) return value.some((v) => containsSecret(v, depth + 1));
  if (isRecord(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) return true;
      if (containsSecret(v, depth + 1)) return true;
    }
  }
  return false;
}

function slotTypeOf(key: string, value: unknown): string {
  const lower = key.toLowerCase();
  if (lower.includes("path") || lower.includes("file") || lower.includes("dir")) return "path";
  if (lower.includes("url") || lower.includes("uri")) return "url";
  if (lower.includes("id") || lower.includes("sha") || lower.includes("hash")) return "id";
  if (lower.includes("query") || lower.includes("pattern")) return "query";
  if (typeof value === "string") {
    if (URL_LIKE_RE.test(value)) return "url";
    if (PATH_LIKE_RE.test(value)) return "path";
    if (ID_LIKE_RE.test(value)) return "id";
    return "string";
  }
  if (typeof value === "number") return "number";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "array";
  if (isRecord(value)) return "object";
  return "unknown";
}

function resultShapeOf(output: unknown): string {
  if (output === null || output === undefined || output === "") return "empty";
  if (typeof output === "string") {
    const trimmed = output.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) return "json_object";
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) return "json_array";
    return "text";
  }
  if (Array.isArray(output)) return "json_array";
  if (isRecord(output)) return "json_object";
  return "unknown";
}

function collectScalarValues(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 3 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length >= 4 && trimmed.length <= 200) out.add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < Math.min(value.length, 30); i++) collectScalarValues(value[i], out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const v of Object.values(value)) collectScalarValues(v, out, depth + 1);
  }
}

function isAllowlistedRead(toolName: string, detailKind: string | null, isMutation: boolean): boolean {
  if (isMutation) return false;
  if (detailKind === "shell" || detailKind === "worktree_setup" || detailKind === "edit" || detailKind === "write") {
    return false;
  }
  if (detailKind && ALLOWLISTED_READ_KINDS.has(detailKind)) return true;
  return ALLOWLISTED_READ_NAME_RE.test(toolName);
}

/**
 * Extract ordered, side-effect-free, allowlisted read traces from in-memory spans.
 * Breaks traces on compaction, errors, permissions/approvals, user intervention, writes,
 * unknown side effects, or secret-bearing operations.
 */
export function extractAllowlistedTraces(
  allSpans: readonly InternalSpan[],
  workspaceKey: string,
  sessionKey: string,
  recordedAt = new Date().toISOString(),
): PersistedTraceSummary[] {
  // Group tool_arg and tool_result spans per itemId while preserving chronological order.
  type EventNode =
    | { kind: "break" }
    | {
        kind: "tool";
        itemId: string;
        segmentIndex: number;
        turnId: string | null;
        toolName: string;
        transport: string;
        detailKind: string | null;
        isMutation: boolean;
        isError: boolean;
        isCanceled: boolean;
        isPollOrApproval: boolean;
        argTokens: number;
        returnTokens: number;
        rawInput: unknown;
        rawOutput: unknown;
      };

  const nodes: EventNode[] = [];
  const toolNodesById = new Map<string, Extract<EventNode, { kind: "tool" }>>();
  let lastSegment: number | null = null;
  let lastTurnId: string | null | undefined = undefined;

  for (const span of allSpans) {
    if (lastSegment !== null && span.segmentIndex !== lastSegment) {
      nodes.push({ kind: "break" });
    }
    lastSegment = span.segmentIndex;

    if (span.parallel || span.spanRole === "user" || span.spanRole === "compaction") {
      nodes.push({ kind: "break" });
      continue;
    }

    if (span.spanRole !== "tool_arg" && span.spanRole !== "tool_result") {
      continue;
    }

    if (lastTurnId !== undefined && span.turnId !== lastTurnId) {
      nodes.push({ kind: "break" });
    }
    lastTurnId = span.turnId;

    let node = toolNodesById.get(span.itemId);
    if (!node) {
      node = {
        kind: "tool",
        itemId: span.itemId,
        segmentIndex: span.segmentIndex,
        turnId: span.turnId,
        toolName: span.toolName ?? "unknown",
        transport: span.transport ?? "unknown",
        detailKind: span.toolDetailKind,
        isMutation: span.isMutation,
        isError: span.isError,
        isCanceled: span.isCanceled,
        isPollOrApproval: span.isPollOrApproval,
        argTokens: 0,
        returnTokens: 0,
        rawInput: span.rawInputValue,
        rawOutput: span.rawOutputValue,
      };
      toolNodesById.set(span.itemId, node);
      nodes.push(node);
    }
    if (span.spanRole === "tool_arg") {
      node.argTokens += span.estimatedTokens;
      if (span.rawInputValue !== null && span.rawInputValue !== undefined) node.rawInput = span.rawInputValue;
    } else {
      node.returnTokens += span.estimatedTokens;
      if (span.rawOutputValue !== null && span.rawOutputValue !== undefined) node.rawOutput = span.rawOutputValue;
    }
    if (span.isError) node.isError = true;
    if (span.isCanceled) node.isCanceled = true;
    if (span.isPollOrApproval) node.isPollOrApproval = true;
    if (span.isMutation) node.isMutation = true;
  }

  const traces: PersistedTraceSummary[] = [];
  let currentSteps: TraceStepSummary[] = [];
  let slotValueToLabel = new Map<string, string>();
  let priorOutputValues = new Set<string>();
  let nextSlotNumber = 1;

  const flush = () => {
    if (currentSteps.length >= 2) {
      traces.push({
        workspaceKey,
        sessionKey,
        recordedAt,
        steps: currentSteps,
      });
    }
    currentSteps = [];
    slotValueToLabel = new Map();
    priorOutputValues = new Set();
    nextSlotNumber = 1;
  };

  for (const node of nodes) {
    if (node.kind === "break") {
      flush();
      continue;
    }
    if (
      node.isError ||
      node.isCanceled ||
      node.isPollOrApproval ||
      !isAllowlistedRead(node.toolName, node.detailKind, node.isMutation) ||
      containsSecret(node.rawInput) ||
      containsSecret(node.rawOutput)
    ) {
      flush();
      continue;
    }

    const inputObj = isRecord(node.rawInput) ? node.rawInput : {};
    const keys = Object.keys(inputObj).sort();
    // Skip dynamic flags instead of embedding arbitrary values in persisted signatures.
    if (keys.some(key => !/^[a-zA-Z_][a-zA-Z0-9_]{0,48}$/.test(key) ||
        (STABLE_FLAG_KEYS.has(key) && typeof inputObj[key] === "string" &&
         !STABLE_FLAG_VALUES.has(String(inputObj[key]))))) {
      flush();
      continue;
    }
    const stableFlags: string[] = [];
    const slots: string[] = [];
    const sharedSlots: string[] = [];
    let hasStructuredDependency = false;

    for (const key of keys) {
      const val = inputObj[key];
      if (val === undefined || val === null) continue;
      if (STABLE_FLAG_KEYS.has(key) && (typeof val === "string" || typeof val === "boolean")) {
        stableFlags.push(`${key}=${String(val)}`);
        continue;
      }
      const sType = slotTypeOf(key, val);
      const scalar = typeof val === "string" || typeof val === "number" ? String(val).trim() : null;
      if (scalar && scalar.length >= 4 && priorOutputValues.has(scalar)) {
        hasStructuredDependency = true;
      }
      if (scalar && scalar.length > 0) {
        const mapKey = `${sType}:${scalar}`;
        let label = slotValueToLabel.get(mapKey);
        if (label) {
          sharedSlots.push(label);
        } else {
          label = `$${sType}_${nextSlotNumber++}`;
          slotValueToLabel.set(mapKey, label);
        }
        slots.push(`${key}:${label}`);
      } else {
        slots.push(`${key}:${sType}`);
      }
    }

    const rShape = resultShapeOf(node.rawOutput);
    const toolFamily = node.transport === "mcp" ? "mcp" : node.detailKind ?? "builtin";
    const operation = node.toolName.toLowerCase();
    const signature = `${toolFamily}:${operation}[${stableFlags.join(",")}](${slots.join(",")})->${rShape}`;

    currentSteps.push({
      signature,
      toolFamily,
      operation,
      slots,
      resultShape: rShape,
      argTokens: node.argTokens,
      returnTokens: node.returnTokens,
      hasStructuredDependency,
      sharedSlots,
      eventId: node.itemId,
    });

    collectScalarValues(node.rawOutput, priorOutputValues);
  }
  flush();

  return traces;
}

export interface MineAutomationOptions {
  workspaceKey: string;
  currentSessionKey: string;
  optInEnabled: boolean;
  windowDays?: number;
  incompleteHistory?: boolean;
}

export interface MineAutomationResult {
  localHints: AutomationRecommendation[];
  recurringRecommendations: AutomationRecommendation[];
  sampledSessionCount: number;
  incompleteHistory: boolean;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function classifyKind(
  steps: AutomationStep[],
  avgReturnPerOcc: number,
  hasStructuredDependency: boolean,
): AutomationKind {
  if (avgReturnPerOcc >= PROFILE_LARGE_RESULT_THRESHOLD_TOKENS) return "filter";
  if (hasStructuredDependency && steps.some((s) => s.slots.length > 0)) return "cli";
  if (steps.some((s) => s.toolFamily === "search" || s.operation.includes("search") || s.operation.includes("skill"))) {
    return "skill_update";
  }
  return "review_sequence";
}

/**
 * Mine contiguous sequences of length 2..6 across workspace-scoped traces.
 * - Earliest non-overlapping occurrences per signature per trace.
 * - Recurring requires >= 3 occurrences across >= 2 distinct sessions in the same workspace (when opt-in enabled).
 * - Same-session repeats (>= 2 occurrences in current session) remain local hints.
 * - Maximal sequence suppression: drop shorter sequences fully covered by a longer one with identical support.
 */
export function mineAutomationPatterns(
  traces: readonly PersistedTraceSummary[],
  options: MineAutomationOptions,
): MineAutomationResult {
  // Enforce strict workspace isolation (A10).
  const workspaceTraces = traces.filter((t) => t.workspaceKey === options.workspaceKey);
  const eligibleTraces = options.optInEnabled
    ? workspaceTraces
    : workspaceTraces.filter((t) => t.sessionKey === options.currentSessionKey);

  const distinctSessionsAll = new Set(eligibleTraces.map((t) => t.sessionKey));

  type Occurrence = {
    sessionKey: string;
    traceIdx: number;
    startIdx: number;
    length: number;
    argTokens: number;
    returnTokens: number;
    hasDependency: boolean;
    eventIds: string[];
  };

  type Candidate = {
    signatureKey: string;
    signatures: string[];
    steps: AutomationStep[];
    occurrences: Occurrence[];
    sessions: Set<string>;
  };

  const candidates = new Map<string, Candidate>();

  for (let traceIdx = 0; traceIdx < eligibleTraces.length; traceIdx++) {
    const trace = eligibleTraces[traceIdx];
    const n = trace.steps.length;
    if (n < 2) continue;

    for (let len = 2; len <= Math.min(6, n); len++) {
      // Track earliest non-overlapping end index per signatureKey within this trace.
      const nextAllowedStart = new Map<string, number>();

      for (let start = 0; start <= n - len; start++) {
        const slice = trace.steps.slice(start, start + len);
        // Renumber within each candidate so unrelated preceding steps cannot affect identity.
        const labels = new Map<string, number>();
        const signatures = slice.map(s => s.signature.replace(/\$(\w+)_([0-9]+)/g, (id, type) => {
          if (!labels.has(id)) labels.set(id, labels.size + 1);
          return "$" + type + "_" + labels.get(id);
        }));
        const sigKey = signatures.join(" -> ");
        const minStart = nextAllowedStart.get(sigKey) ?? 0;
        if (start < minStart) continue;
        nextAllowedStart.set(sigKey, start + len);

        let cand = candidates.get(sigKey);
        if (!cand) {
          cand = {
            signatureKey: sigKey,
            signatures,
            steps: slice.map((s) => ({
              signature: s.signature,
              toolFamily: s.toolFamily,
              operation: s.operation,
              slots: s.slots,
              resultShape: s.resultShape,
            })),
            occurrences: [],
            sessions: new Set(),
          };
          candidates.set(sigKey, cand);
        }

        const argTokens = slice.reduce((sum, s) => sum + s.argTokens, 0);
        const returnTokens = slice.reduce((sum, s) => sum + s.returnTokens, 0);
        const hasDependency = slice.slice(1).some((s) => s.hasStructuredDependency);
        const eventIds = slice.map((s) => s.eventId).filter((id): id is string => Boolean(id));

        cand.occurrences.push({
          sessionKey: trace.sessionKey,
          traceIdx,
          startIdx: start,
          length: len,
          argTokens,
          returnTokens,
          hasDependency,
          eventIds,
        });
        cand.sessions.add(trace.sessionKey);
      }
    }
  }

  const buildBucket = (scope: "recurring" | "local_hint"): AutomationRecommendation[] => {
    const filtered: Candidate[] = [];
    for (const cand of candidates.values()) {
      if (scope === "recurring") {
        if (!options.optInEnabled) continue;
        if (cand.occurrences.length >= 3 && cand.sessions.size >= 2) {
          filtered.push(cand);
        }
      } else {
        // Local hints: >= 2 occurrences within the current session only (not already promoted to recurring).
        const localOccs = cand.occurrences.filter((o) => o.sessionKey === options.currentSessionKey);
        if (localOccs.length >= 2) {
          filtered.push({
            ...cand,
            occurrences: localOccs,
            sessions: new Set([options.currentSessionKey]),
          });
        }
      }
    }

    // Maximal sequence suppression: suppress shorter sequences fully covered by a longer one with identical support.
    const maximal = filtered.filter((shortCand) => {
      return !filtered.some((longCand) => {
        if (longCand.signatures.length <= shortCand.signatures.length) return false;
        if (longCand.occurrences.length !== shortCand.occurrences.length) return false;
        if (longCand.sessions.size !== shortCand.sessions.size) return false;
        for (const s of shortCand.sessions) {
          if (!longCand.sessions.has(s)) return false;
        }
        // Compare actual coverage because slot numbering is local to each candidate.
        return shortCand.occurrences.every((short, index) => {
          const long = longCand.occurrences[index];
          return long.traceIdx === short.traceIdx && long.startIdx <= short.startIdx &&
            long.startIdx + long.length >= short.startIdx + short.length;
        });
      });
    });

    const recs: AutomationRecommendation[] = maximal.map((cand, idx) => {
      // Repeated span volume after the first occurrence.
      const subsequent = cand.occurrences.slice(1);
      const repeatedSpanTokens = subsequent.reduce((sum, o) => sum + o.argTokens + o.returnTokens, 0);
      const argumentTokens = cand.occurrences.reduce((sum, o) => sum + o.argTokens, 0);
      const returnTokens = cand.occurrences.reduce((sum, o) => sum + o.returnTokens, 0);
      const avgReturnPerOcc = cand.occurrences.length > 0 ? returnTokens / cand.occurrences.length : 0;
      const hasStructuredDependency = cand.occurrences.some((o) => o.hasDependency);
      const kind = classifyKind(cand.steps, avgReturnPerOcc, hasStructuredDependency);
      const confidence: ConfidenceLevel =
        hasStructuredDependency && cand.sessions.size >= 2
          ? "high"
          : cand.occurrences.length >= 3
            ? "medium"
            : "low";

      const proposedInputSlots = [...new Set(cand.steps.flatMap((s) => s.slots))];
      const minimalResultFields = [...new Set(cand.steps.map((s) => `${s.operation}:${s.resultShape}`))];
      const missingCoverage: string[] = [];
      if (options.incompleteHistory) {
        missingCoverage.push("History window may be incomplete; pattern counts are lower bounds.");
      }
      if (!hasStructuredDependency) {
        missingCoverage.push("No structured data dependency proven between steps; sequence order alone is a weaker signal.");
      }

      const callsPerSession = new Map<string, number>();
      for (const occ of cand.occurrences) {
        callsPerSession.set(occ.sessionKey, (callsPerSession.get(occ.sessionKey) ?? 0) + occ.length);
      }

      return {
        id: `${scope}:${idx}:${cand.steps.length}`,
        kind,
        scope,
        signatureKey: cand.signatureKey,
        steps: cand.steps,
        distinctSessions: cand.sessions.size,
        occurrenceCount: cand.occurrences.length,
        medianCalls: median([...callsPerSession.values()]),
        repeatedSpanTokens,
        argumentTokens,
        returnTokens,
        confidence,
        hasStructuredDependency,
        proposedInputSlots,
        minimalResultFields,
        decisionsLeftToModel: [
          "Interpret returned content and choose follow-up edits or responses.",
          "Handle edge cases when expected fields or files are absent.",
        ],
        reviewChecklist: [
          "Verify permissions and workspace scope before wrapping into a helper.",
          "Confirm data freshness requirements and error handling.",
          "Never auto-execute; review and install manually if appropriate.",
        ],
        missingCoverage,
        exampleEventIds: cand.occurrences[0]?.eventIds ?? [],
      };
    });

    recs.sort(
      (a, b) =>
        b.distinctSessions - a.distinctSessions ||
        b.repeatedSpanTokens - a.repeatedSpanTokens ||
        b.occurrenceCount - a.occurrenceCount ||
        a.signatureKey.localeCompare(b.signatureKey),
    );
    return recs;
  };

  const recurringRecommendations = buildBucket("recurring");
  const recurringKeys = new Set(recurringRecommendations.map((r) => r.signatureKey));
  const localHints = buildBucket("local_hint").filter((r) => !recurringKeys.has(r.signatureKey));

  // Attribute each repeated event once, giving priority to the highest-ranked chain.
  const counted = new Set<string>();
  for (const rec of [...recurringRecommendations, ...localHints]) {
    let tokens = 0;
    for (const occurrence of candidates.get(rec.signatureKey)!.occurrences.slice(1)) {
      const { traceIdx, startIdx, length } = occurrence;
      for (let i = startIdx; i < startIdx + length; i++) {
        const id = traceIdx + ":" + i;
        if (counted.has(id)) continue;
        counted.add(id);
        const step = eligibleTraces[traceIdx].steps[i];
        tokens += step.argTokens + step.returnTokens;
      }
    }
    rec.repeatedSpanTokens = tokens;
  }
  return {
    localHints,
    recurringRecommendations,
    sampledSessionCount: distinctSessionsAll.size,
    incompleteHistory: Boolean(options.incompleteHistory),
  };
}
