import {
  extractSkillNameFromPath,
  isMcpToolCall,
  isReadToolName,
} from "./context";
import {
  PROFILE_MAX_TIMELINE_ITEMS,
  estimateSpanTokens,
  spanCategories,
  spanCategoryLabels,
} from "./profiler";
import type {
  CategoryTotal,
  ContextAttribution,
  ProfileCoverage,
  ProfileScope,
  SkillAttribution,
  SpanCategory,
  SpanRecord,
  ToolBreakdownRow,
} from "./profiler";

export interface TimelineEntryInput {
  id?: string;
  turnId?: string | null;
  timestamp?: string | number | null;
  item: Record<string, unknown>;
}

export interface CommandEntryInput {
  name?: unknown;
  kind?: unknown;
  description?: unknown;
  argumentHint?: unknown;
}

export interface InternalSpan extends SpanRecord {
  requestId?: string | null;
  parallel?: boolean;
  /** Deterministic content digest for in-memory exact matching (never persisted raw). */
  contentDigest: string;
  /** Full text length already captured in charCount; keep normalized resource info in-memory only. */
  resourceKey: string | null;
  rangeKey: string | null;
  operationKey: string | null;
  errorClass: string | null;
  isMutation: boolean;
  isPollOrApproval: boolean;
  isCanceled: boolean;
  /** In-memory structured metadata for automation discovery (never persisted raw). */
  toolDetailKind: string | null;
  rawInputValue: unknown;
  rawOutputValue: unknown;
  rawText: string;
  /** Sequence order in the scanned timeline. */
  order: number;
  /** Whether this span is a tool argument vs tool result vs message. */
  spanRole: "instruction" | "user" | "assistant" | "reasoning" | "tool_arg" | "tool_result" | "compaction" | "other";
}

export interface AttributionResult {
  attribution: ContextAttribution;
  coverage: ProfileCoverage;
  /** All spans across the scanned history (chronological). */
  allSpans: InternalSpan[];
  /** Spans filtered to the requested scope (chronological). */
  scopedSpans: InternalSpan[];
  /** Visible output estimate (generated arguments, assistant replies, visible reasoning). */
  visibleOutputEstimate: {
    toolArgumentsTokens: number;
    assistantRepliesTokens: number;
    reasoningTokens: number;
    totalTokens: number;
  };
}

export interface AttributionOptions {
  scope: ProfileScope;
  usedTokens: number | null;
  alignedSnapshot: boolean;
  truncated?: boolean;
  incompletePages?: boolean;
  commands?: CommandEntryInput[];
  commandsAvailable?: boolean;
}

const PROVENANCE_MAP: Record<string, SpanCategory> = {
  harness: "harness",
  system_harness: "harness",
  rules: "rules",
  user_rules: "rules",
  project_rules: "rules",
  skill_catalog: "skill_catalog",
  tool_definitions: "tool_definitions",
  tools_schema: "tool_definitions",
  memory: "memory",
  injected_skill: "injected_skill_body",
  injected_skill_body: "injected_skill_body",
  skill_injection: "injected_skill_body",
};

const PATH_INPUT_KEYS = ["filePath", "file_path", "path", "Path", "targetFile", "target_file"] as const;
const POLL_OR_APPROVAL_RE = /(?:^|[^a-z0-9])(poll|wait|sleep|status|watch|approval|approve|permission|backoff)(?:$|[^a-z0-9])/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asNum(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function safeJson(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

/** Pure-JS deterministic 64-bit FNV-1a hex digest (browser & Node safe, no raw content retained). */
export function contentDigest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 ^= code & 0xff;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (code >>> 8) ^ (code & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}:${text.length}`;
}

function normalizePath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
}

function readPathFromRecord(record: Record<string, unknown>): string | null {
  for (const key of PATH_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function extractFilePath(detail: Record<string, unknown>): string | null {
  const direct = readPathFromRecord(detail);
  if (direct) return direct;
  if (isRecord(detail.input)) {
    const fromInput = readPathFromRecord(detail.input);
    if (fromInput) return fromInput;
    if (isRecord(detail.input.arguments)) {
      return readPathFromRecord(detail.input.arguments);
    }
  }
  if (typeof detail.input === "string" && detail.input.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(detail.input);
      if (isRecord(parsed)) {
        return readPathFromRecord(parsed) ?? (isRecord(parsed.arguments) ? readPathFromRecord(parsed.arguments) : null);
      }
    } catch {
      return null;
    }
  }
  return null;
}

function extractRangeKey(detail: Record<string, unknown>): string | null {
  const readNums = (obj: Record<string, unknown>): string | null => {
    const start = obj.offset ?? obj.startLine ?? obj.StartLine ?? obj.from;
    const end = obj.limit ?? obj.endLine ?? obj.EndLine ?? obj.to;
    if (start === undefined && end === undefined) return "full";
    return `${start ?? ""}:${end ?? ""}`;
  };
  if (detail.type === "read") return readNums(detail);
  if (isRecord(detail.input)) return readNums(detail.input);
  return "full";
}

function extractProvenance(item: Record<string, unknown>): { category: SpanCategory; origin: string; skillName: string | null } | null {
  const meta = isRecord(item.metadata) ? item.metadata : null;
  const rawOrigin =
    asNonEmptyString(item.origin) ??
    asNonEmptyString(item.provenance) ??
    (meta ? asNonEmptyString(meta.origin) ?? asNonEmptyString(meta.provenance) : null);
  if (!rawOrigin) return null;
  const key = rawOrigin.toLowerCase().replace(/[\s-]+/g, "_");
  const category = PROVENANCE_MAP[key];
  if (!category) return null;
  const skillName =
    asNonEmptyString(item.skillName) ??
    (meta ? asNonEmptyString(meta.skillName) ?? asNonEmptyString(meta.skill) : null);
  return { category, origin: rawOrigin, skillName };
}

function extractErrorClass(item: Record<string, unknown>, detail: Record<string, unknown>): string | null {
  if (item.status !== "failed" && !item.error && !(detail.type === "shell" && typeof detail.exitCode === "number" && detail.exitCode !== 0)) {
    return null;
  }
  const err = item.error;
  if (isRecord(err)) {
    const code = asNonEmptyString(err.code) ?? asNonEmptyString(err.name) ?? asNonEmptyString(err.type);
    if (code) return code.toLowerCase();
    const msg = asNonEmptyString(err.message);
    if (msg) return msg.slice(0, 64).toLowerCase().replace(/\d+/g, "#");
  }
  if (typeof err === "string" && err.trim()) {
    return err.trim().slice(0, 64).toLowerCase().replace(/\d+/g, "#");
  }
  if (detail.type === "shell" && typeof detail.exitCode === "number" && detail.exitCode !== 0) {
    return `exit_${detail.exitCode}`;
  }
  return "tool_error";
}

function isMutatingTool(name: string, detail: Record<string, unknown>): boolean {
  const kind = asString(detail.type);
  if (kind === "write" || kind === "edit" || kind === "worktree_setup") return true;
  if (kind === "shell") {
    const cmd = asString(detail.command).trim();
    // Conservative: any shell command that isn't a clearly read-only inspection is treated as possible mutation.
    if (!cmd) return true;
    const readOnlyShell = /^(ls|cat|head|tail|pwd|echo|git\s+(status|log|diff|show|branch)|rg|grep|find|wc|stat)\b/i;
    return !readOnlyShell.test(cmd) || /[>|;&]/.test(cmd);
  }
  const lower = name.toLowerCase();
  return /(write|edit|delete|remove|patch|create|update|apply|rename|move|mkdir|rm)/.test(lower);
}

function extractToolSplitUncapped(row: Record<string, unknown>): {
  argText: string;
  resultText: string | null;
  partial: boolean;
  rawInput: unknown;
  rawOutput: unknown;
} {
  const detail = isRecord(row.detail) ? row.detail : {};
  const meta = isRecord(row.metadata) ? row.metadata : {};
  const kind = asString(detail.type);
  const name = asString(row.name);
  const partial = detail.truncated === true || meta.truncated === true || meta.partial === true;

  const join = (parts: Array<string | number | undefined | null>) =>
    parts
      .filter((v) => v !== undefined && v !== null && String(v).length > 0)
      .map(String)
      .join("\n");

  switch (kind) {
    case "read": {
      const argText = join([name, asString(detail.filePath), asNum(detail.offset), asNum(detail.limit)]);
      const hasContent = typeof detail.content === "string";
      return {
        argText,
        resultText: hasContent ? (detail.content as string) : null,
        partial,
        rawInput: { filePath: detail.filePath, offset: detail.offset, limit: detail.limit },
        rawOutput: detail.content,
      };
    }
    case "shell": {
      const argText = join([name, asString(detail.command), asString(detail.cwd)]);
      const hasOutput = typeof detail.output === "string" || typeof detail.exitCode === "number";
      const resultText = hasOutput ? join([asString(detail.output), asNum(detail.exitCode)]) : null;
      return {
        argText,
        resultText,
        partial,
        rawInput: { command: detail.command, cwd: detail.cwd },
        rawOutput: { output: detail.output, exitCode: detail.exitCode },
      };
    }
    case "edit": {
      const argText = join([name, asString(detail.filePath), asString(detail.oldString), asString(detail.newString)]);
      const hasOutput = typeof detail.unifiedDiff === "string";
      return {
        argText,
        resultText: hasOutput ? (detail.unifiedDiff as string) : null,
        partial,
        rawInput: { filePath: detail.filePath, oldString: detail.oldString, newString: detail.newString },
        rawOutput: detail.unifiedDiff,
      };
    }
    case "write": {
      const argText = join([name, asString(detail.filePath), asString(detail.content)]);
      return {
        argText,
        resultText: "",
        partial,
        rawInput: { filePath: detail.filePath },
        rawOutput: "",
      };
    }
    case "search": {
      const argText = join([name, asString(detail.query), asString(detail.toolName), safeJson(detail.filePaths)]);
      const hasOutput =
        typeof detail.content === "string" ||
        Array.isArray(detail.webResults) ||
        Array.isArray(detail.annotations);
      const resultText = hasOutput
        ? join([asString(detail.content), safeJson(detail.webResults), safeJson(detail.annotations)])
        : null;
      return {
        argText,
        resultText,
        partial,
        rawInput: { query: detail.query, toolName: detail.toolName, mode: detail.mode },
        rawOutput: detail.content ?? detail.webResults ?? detail.annotations,
      };
    }
    case "fetch": {
      const argText = join([name, asString(detail.url), asString(detail.prompt)]);
      const hasOutput = typeof detail.result === "string" || typeof detail.code === "number";
      const resultText = hasOutput ? join([asString(detail.result), asNum(detail.code), asString(detail.codeText)]) : null;
      return {
        argText,
        resultText,
        partial,
        rawInput: { url: detail.url, prompt: detail.prompt },
        rawOutput: detail.result,
      };
    }
    case "sub_agent": {
      const actions = Array.isArray(detail.actions)
        ? detail.actions.map((e) => (isRecord(e) ? asString(e.summary) : "")).filter(Boolean).join("\n")
        : "";
      const argText = join([name, asString(detail.subAgentType), asString(detail.description)]);
      const hasOutput = typeof detail.log === "string" || actions.length > 0;
      return {
        argText,
        resultText: hasOutput ? join([asString(detail.log), actions]) : null,
        partial,
        rawInput: { subAgentType: detail.subAgentType, description: detail.description },
        rawOutput: detail.log ?? actions,
      };
    }
    case "worktree_setup": {
      const commands = Array.isArray(detail.commands) ? detail.commands : [];
      const cmdStr = commands.map((e) => (isRecord(e) ? asString(e.command) : "")).filter(Boolean).join("\n");
      const logStr = commands.map((e) => (isRecord(e) ? asString(e.log) : "")).filter(Boolean).join("\n");
      const argText = join([name, asString(detail.worktreePath), asString(detail.branchName), cmdStr]);
      const hasOutput = typeof detail.log === "string" || logStr.length > 0;
      return {
        argText,
        resultText: hasOutput ? join([asString(detail.log), logStr]) : null,
        partial,
        rawInput: { worktreePath: detail.worktreePath, branchName: detail.branchName },
        rawOutput: detail.log ?? logStr,
      };
    }
    case "plain_text": {
      const argText = join([name, asString(detail.label)]);
      const hasOutput = typeof detail.text === "string";
      return {
        argText,
        resultText: hasOutput ? (detail.text as string) : null,
        partial,
        rawInput: { label: detail.label },
        rawOutput: detail.text,
      };
    }
    case "plan": {
      const hasOutput = typeof detail.text === "string";
      return {
        argText: name,
        resultText: hasOutput ? (detail.text as string) : null,
        partial,
        rawInput: null,
        rawOutput: detail.text,
      };
    }
    case "unknown": {
      const argText = join([name, safeJson(detail.input)]);
      const hasOutput = detail.output !== undefined && detail.output !== null;
      return {
        argText,
        resultText: hasOutput ? safeJson(detail.output) : null,
        partial,
        rawInput: detail.input,
        rawOutput: detail.output,
      };
    }
    default: {
      const hasDetail = Object.keys(detail).length > 0;
      return {
        argText: name,
        resultText: hasDetail ? safeJson(detail) : null,
        partial,
        rawInput: detail,
        rawOutput: hasDetail ? detail : null,
      };
    }
  }
}

function transportOf(row: Record<string, unknown>, detail: Record<string, unknown>): "builtin" | "mcp" | "child" | "unknown" {
  const name = asString(row.name);
  if (isRecord(row.mcp) || isMcpToolCall(name)) return "mcp";
  if (detail.type === "sub_agent") return "child";
  return name ? "builtin" : "unknown";
}

function toolReturnCategoryOf(
  name: string,
  detail: Record<string, unknown>,
  transport: "builtin" | "mcp" | "child" | "unknown",
  skillName: string | null,
): SpanCategory {
  if (skillName) return "tool_skill_body";
  const kind = asString(detail.type);
  if (kind === "sub_agent" || transport === "child") return "tool_child_result";
  if (kind === "read" || kind === "edit" || kind === "write") return "tool_file";
  if (kind === "shell" || kind === "worktree_setup") return "tool_shell";
  if (kind === "search" || kind === "fetch") return "tool_search";
  if (transport === "mcp") return "tool_mcp";
  if (isReadToolName(name)) return "tool_file";
  return "tool_other";
}

function stableItemId(entry: TimelineEntryInput, index: number): string {
  const item = entry.item;
  return (
    asNonEmptyString(entry.id) ??
    asNonEmptyString(item.callId) ??
    asNonEmptyString(item.messageId) ??
    asNonEmptyString(item.id) ??
    `item:${index}`
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasSlashMention(skillName: string, userTexts: string[]): boolean {
  const want = skillName.trim().toLowerCase();
  if (!want) return false;
  const re = new RegExp(`(?:^|[^a-z0-9_./-])/${escapeRegExp(want)}(?=$|[^a-z0-9_-])`, "i");
  return userTexts.some((text) => re.test(text));
}

function hasToolInvocation(skillName: string, toolNames: string[]): boolean {
  const want = skillName.trim().toLowerCase();
  if (!want) return false;
  return toolNames.some((raw) => {
    const lower = raw.trim().toLowerCase();
    return lower === want || lower.split(/__+/).includes(want);
  });
}

/**
 * Attribute canonical timeline entries into disjoint spans, compaction segments,
 * category totals, and skill summaries according to docs/context-token-profiler.md.
 */
export function attributeTimeline(
  entries: readonly TimelineEntryInput[],
  options: AttributionOptions,
): AttributionResult {
  const deduped: Array<{ id: string; entry: TimelineEntryInput }> = [];
  const seenIds = new Set<string>();
  const limit = Math.min(entries.length, PROFILE_MAX_TIMELINE_ITEMS);
  const truncated = Boolean(options.truncated) || entries.length > PROFILE_MAX_TIMELINE_ITEMS;
  const incompletePages = Boolean(options.incompletePages);

  for (let i = 0; i < limit; i++) {
    const entry = entries[i];
    if (!entry || !isRecord(entry.item)) continue;
    const id = stableItemId(entry, i);
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    deduped.push({ id, entry });
  }

  let segmentIndex = 0;
  let compactionsCount = 0;
  let failedCompactions = 0;
  let pendingCompactions = 0;
  let missingSummary = false;
  let unknownBoundary = false;
  let skippedBinaryCount = 0;
  let skippedModalityCount = 0;
  let unknownResultCount = 0;
  let order = 0;

  const allSpans: InternalSpan[] = [];
  const userTexts: string[] = [];
  const toolNames: string[] = [];

  for (const { id: itemId, entry } of deduped) {
    const item = entry.item;
    const type = asString(item.type) || "unknown";
    const turnId = asNonEmptyString(entry.turnId) ?? asNonEmptyString(item.turnId);

    // Exclude UI-only notifications and envelope metadata.
    if (type === "notification" || type === "plugin" || type === "provider_switch") {
      continue;
    }

    if (type === "compaction") {
      const status = asString(item.status).toLowerCase();
      if (status === "completed") {
        compactionsCount += 1;
        segmentIndex += 1;
        const summaryText =
          asNonEmptyString(item.summary) ??
          asNonEmptyString(item.replacementSummary) ??
          asNonEmptyString(item.text);
        if (summaryText) {
          missingSummary = false;
          allSpans.push({
            id: `${itemId}:summary`,
            itemId,
            turnId,
            segmentIndex,
            category: "compaction_summary",
            origin: "compaction",
            transport: null,
            toolName: null,
            skillName: null,
            charCount: summaryText.length,
            estimatedTokens: estimateSpanTokens(summaryText),
            partial: false,
            clipped: false,
            isError: false,
            status: "completed",
            previewLabel: "Compaction summary",
            contentDigest: contentDigest(summaryText),
            resourceKey: null,
            rangeKey: null,
            operationKey: null,
            errorClass: null,
            isMutation: false,
            isPollOrApproval: false,
            isCanceled: false,
            toolDetailKind: null,
            rawInputValue: null,
            rawOutputValue: null,
            rawText: summaryText,
            order: order++,
            spanRole: "compaction",
          });
        } else {
          missingSummary = true;
        }
      } else if (status === "failed" || status === "error") {
        failedCompactions += 1;
      } else if (status === "loading" || status === "pending" || status === "running") {
        pendingCompactions += 1;
      } else {
        unknownBoundary = true;
      }
      continue;
    }

    // Check explicit provenance first (never infer Harness by subtraction).
    const provenance = extractProvenance(item);
    if (provenance) {
      const text = asString(item.text) || asString(item.content);
      if (text.length > 0) {
        const meta = isRecord(item.metadata) ? item.metadata : {};
        allSpans.push({
          id: `${itemId}:inst`,
          itemId,
          turnId,
          segmentIndex,
          category: provenance.category,
          origin: provenance.origin,
          transport: null,
          toolName: null,
          skillName: provenance.skillName,
          charCount: text.length,
          estimatedTokens: estimateSpanTokens(text),
          partial: meta.truncated === true || meta.partial === true,
          clipped: false,
          isError: false,
          status: null,
          previewLabel: spanCategoryLabels[provenance.category],
          contentDigest: contentDigest(text),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: null,
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: text,
          order: order++,
          spanRole: "instruction",
          requestId: asNonEmptyString(item.requestId),
        });
      }
      continue;
    }

    if (type === "user_message") {
      const text = asString(item.text);
      if (Array.isArray(item.images) && item.images.length > 0) {
        skippedBinaryCount += item.images.length;
        skippedModalityCount += item.images.length;
      }
      if (Array.isArray(item.attachments)) {
        for (const att of item.attachments) {
          if (isRecord(att) && typeof att.mimeType === "string" && !att.mimeType.startsWith("text/")) {
            skippedBinaryCount += 1;
            skippedModalityCount += 1;
          }
        }
      }
      if (text.length > 0) {
        userTexts.push(text);
        allSpans.push({
          id: `${itemId}:user`,
          itemId,
          turnId,
          segmentIndex,
          category: "user_input",
          origin: "user",
          transport: null,
          toolName: null,
          skillName: null,
          charCount: text.length,
          estimatedTokens: estimateSpanTokens(text),
          partial: false,
          clipped: false,
          isError: false,
          status: null,
          previewLabel: "User message",
          contentDigest: contentDigest(text),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: null,
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: text,
          order: order++,
          spanRole: "user",
        });
      }
      continue;
    }

    if (type === "reasoning") {
      const text = asString(item.text);
      if (text.length > 0) {
        allSpans.push({
          id: `${itemId}:reasoning`,
          itemId,
          turnId,
          segmentIndex,
          category: "visible_reasoning",
          origin: "assistant",
          transport: null,
          toolName: null,
          skillName: null,
          charCount: text.length,
          estimatedTokens: estimateSpanTokens(text),
          partial: false,
          clipped: false,
          isError: false,
          status: null,
          previewLabel: "Visible reasoning",
          contentDigest: contentDigest(text),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: null,
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: text,
          order: order++,
          spanRole: "reasoning",
        });
      }
      continue;
    }

    if (type === "assistant_message") {
      const text = asString(item.text);
      if (text.length > 0) {
        const meta = isRecord(item.metadata) ? item.metadata : {};
        const phase = (asNonEmptyString(item.phase) ?? asNonEmptyString(meta.phase) ?? "").toLowerCase();
        const category: SpanCategory =
          phase === "progress" ? "assistant_progress" : phase === "final" ? "assistant_final" : "assistant_unclassified";
        allSpans.push({
          id: `${itemId}:assistant`,
          itemId,
          turnId,
          segmentIndex,
          category,
          origin: "assistant",
          transport: null,
          toolName: null,
          skillName: null,
          charCount: text.length,
          estimatedTokens: estimateSpanTokens(text),
          partial: false,
          clipped: false,
          isError: false,
          status: null,
          previewLabel: spanCategoryLabels[category],
          contentDigest: contentDigest(text),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: null,
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: text,
          order: order++,
          spanRole: "assistant",
        });
      }
      continue;
    }

    if (type === "tool_call") {
      const name = asNonEmptyString(item.name) ?? "unknown";
      toolNames.push(name);
      const detail = isRecord(item.detail) ? item.detail : {};
      const status = asNonEmptyString(item.status) ?? "completed";
      const transport = transportOf(item, detail);
      const filePath = extractFilePath(detail);
      const isReadLike = detail.type === "read" || isReadToolName(name);
      const skillName = isReadLike && filePath ? extractSkillNameFromPath(filePath) : null;
      const resourceKey = filePath ? normalizePath(filePath) : null;
      const rangeKey = isReadLike ? extractRangeKey(detail) : null;
      const split = extractToolSplitUncapped(item);
      const errorClass = extractErrorClass(item, detail);
      const isError = errorClass !== null;
      const isCanceled = status === "canceled" || status === "cancelled";
      const isMutation = isMutatingTool(name, detail);
      const isPollOrApproval =
        POLL_OR_APPROVAL_RE.test(name) ||
        (detail.type === "shell" && POLL_OR_APPROVAL_RE.test(asString(detail.command))) ||
        (isRecord(item.metadata) && (item.metadata.isPoll === true || item.metadata.isApproval === true));
      const detailKind = asNonEmptyString(detail.type) ?? "unknown";
      const operationKey = `${transport}:${name.toLowerCase()}:${detailKind}`;

      // 1) Model-authored tool arguments span
      if (split.argText.length > 0) {
        allSpans.push({
          id: `${itemId}:arg`,
          itemId,
          turnId,
          segmentIndex,
          category: "tool_arguments",
          origin: "assistant",
          transport,
          toolName: name,
          skillName,
          charCount: split.argText.length,
          estimatedTokens: estimateSpanTokens(split.argText),
          partial: false,
          clipped: false,
          isError,
          status,
          previewLabel: `${name} arguments`,
          contentDigest: contentDigest(split.argText),
          resourceKey,
          rangeKey,
          operationKey,
          errorClass,
          isMutation,
          isPollOrApproval,
          isCanceled,
          toolDetailKind: detailKind,
          rawInputValue: split.rawInput,
          rawOutputValue: split.rawOutput,
          rawText: split.argText,
          order: order++,
          spanRole: "tool_arg",
          parallel: Boolean(item.parallelGroupId || item.parallel || item.concurrent),
        });
      }

      // 2) Tool return span — missing result text is unknown (never becomes 0)
      if (split.resultText === null) {
        unknownResultCount += 1;
      } else if (split.resultText.length > 0 || detail.type === "read") {
        // Note: empty string on a non-read (e.g. write) has 0 tokens; missing (null) is unknown above.
        const returnCategory = toolReturnCategoryOf(name, detail, transport, skillName);
        if (split.resultText.length > 0) {
          allSpans.push({
            id: `${itemId}:res`,
            itemId,
            turnId,
            segmentIndex,
            category: returnCategory,
            origin: "tool",
            transport,
            toolName: name,
            skillName,
            charCount: split.resultText.length,
            estimatedTokens: estimateSpanTokens(split.resultText),
            partial: split.partial,
            clipped: false,
            isError,
            status,
            previewLabel: skillName ? `Skill read: ${skillName}` : `${name} result`,
            contentDigest: contentDigest(split.resultText),
            resourceKey,
            rangeKey,
            operationKey,
            errorClass,
            isMutation,
            isPollOrApproval,
            isCanceled,
            toolDetailKind: detailKind,
            rawInputValue: split.rawInput,
            rawOutputValue: split.rawOutput,
            rawText: split.resultText,
            order: order++,
            spanRole: "tool_result",
          parallel: Boolean(item.parallelGroupId || item.parallel || item.concurrent),
          });
        }
      }
      continue;
    }

    if (type === "todo") {
      const text = Array.isArray(item.items)
        ? item.items.map((e) => (isRecord(e) ? asString(e.text) : "")).filter(Boolean).join("\n")
        : "";
      if (text.length > 0) {
        allSpans.push({
          id: `${itemId}:todo`,
          itemId,
          turnId,
          segmentIndex,
          category: "unattributed",
          origin: "todo",
          transport: null,
          toolName: null,
          skillName: null,
          charCount: text.length,
          estimatedTokens: estimateSpanTokens(text),
          partial: false,
          clipped: false,
          isError: false,
          status: null,
          previewLabel: "Task list",
          contentDigest: contentDigest(text),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: null,
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: text,
          order: order++,
          spanRole: "other",
        });
      }
      continue;
    }

    if (type === "error") {
      const msg = asString(item.message);
      if (msg.length > 0) {
        allSpans.push({
          id: `${itemId}:error`,
          itemId,
          turnId,
          segmentIndex,
          category: "unattributed",
          origin: "error",
          transport: null,
          toolName: null,
          skillName: null,
          charCount: msg.length,
          estimatedTokens: estimateSpanTokens(msg),
          partial: false,
          clipped: false,
          isError: true,
          status: "failed",
          previewLabel: "Error message",
          contentDigest: contentDigest(msg),
          resourceKey: null,
          rangeKey: null,
          operationKey: null,
          errorClass: "error_item",
          isMutation: false,
          isPollOrApproval: false,
          isCanceled: false,
          toolDetailKind: null,
          rawInputValue: null,
          rawOutputValue: null,
          rawText: msg,
          order: order++,
          spanRole: "other",
        });
      }
    }
  }

  const currentSegmentIndex = segmentIndex;
  const scopedSpans =
    options.scope === "current_segment"
      ? allSpans.filter((span) => span.segmentIndex === currentSegmentIndex)
      : allSpans;

  // Aggregate categories and per-tool breakdowns within the selected scope.
  const totalEstimatedTokens = scopedSpans.reduce((sum, span) => sum + span.estimatedTokens, 0);
  const partialSpanCount = scopedSpans.filter((span) => span.partial).length;

  const categoryMap = new Map<
    SpanCategory,
    {
      tokens: number;
      spanCount: number;
      partialCount: number;
      eventIds: Set<string>;
      tools: Map<string, { transport: "builtin" | "mcp" | "child" | "unknown"; tokens: number; spanCount: number; eventIds: Set<string> }>;
    }
  >();

  for (const span of scopedSpans) {
    let bucket = categoryMap.get(span.category);
    if (!bucket) {
      bucket = { tokens: 0, spanCount: 0, partialCount: 0, eventIds: new Set(), tools: new Map() };
      categoryMap.set(span.category, bucket);
    }
    bucket.tokens += span.estimatedTokens;
    bucket.spanCount += 1;
    if (span.partial) bucket.partialCount += 1;
    bucket.eventIds.add(span.itemId);
    if (span.toolName) {
      const toolKey = `${span.transport ?? "unknown"}::${span.toolName}`;
      let toolBucket = bucket.tools.get(toolKey);
      if (!toolBucket) {
        toolBucket = {
          transport: span.transport ?? "unknown",
          tokens: 0,
          spanCount: 0,
          eventIds: new Set(),
        };
        bucket.tools.set(toolKey, toolBucket);
      }
      toolBucket.tokens += span.estimatedTokens;
      toolBucket.spanCount += 1;
      toolBucket.eventIds.add(span.itemId);
    }
  }

  const categories: CategoryTotal[] = spanCategories
    .map((category) => {
      const bucket = categoryMap.get(category);
      if (!bucket || bucket.spanCount === 0) return null;
      const tools: ToolBreakdownRow[] = [...bucket.tools.entries()]
        .map(([key, t]) => ({
          name: key.slice(key.indexOf("::") + 2),
          transport: t.transport,
          tokens: t.tokens,
          spanCount: t.spanCount,
          sharePct: totalEstimatedTokens > 0 ? Math.round((t.tokens / totalEstimatedTokens) * 1000) / 10 : null,
          eventIds: [...t.eventIds],
        }))
        .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
      return {
        category,
        label: spanCategoryLabels[category],
        tokens: bucket.tokens,
        spanCount: bucket.spanCount,
        sharePct: totalEstimatedTokens > 0 ? Math.round((bucket.tokens / totalEstimatedTokens) * 1000) / 10 : null,
        partialCount: bucket.partialCount,
        tools,
        eventIds: [...bucket.eventIds],
      };
    })
    .filter((row): row is CategoryTotal => row !== null)
    .sort((a, b) => b.tokens - a.tokens || a.category.localeCompare(b.category));

  // Skill attribution (distinguish available, invoked, read, injected; catalog stays outside visible sum).
  const skillMap = new Map<
    string,
    {
      name: string;
      available: boolean;
      invoked: boolean;
      read: boolean;
      injected: boolean;
      metadataTokens: number | null;
      readBodyTokens: number | null;
      injectedBodyTokens: number | null;
      readCount: number;
      transport: "builtin" | "mcp" | "child" | "unknown" | null;
    }
  >();

  let catalogEstimatedTokens: number | null = options.commandsAvailable ? 0 : null;
  if (options.commandsAvailable && Array.isArray(options.commands)) {
    const seenCmd = new Set<string>();
    for (const cmd of options.commands) {
      if (cmd?.kind !== "skill") continue;
      const name = asNonEmptyString(cmd.name);
      if (!name) continue;
      const key = name.toLowerCase();
      if (seenCmd.has(key)) continue;
      seenCmd.add(key);
      const metaText = [name, asString(cmd.description), asString(cmd.argumentHint)].filter(Boolean).join("\n");
      const metaTokens = estimateSpanTokens(metaText);
      catalogEstimatedTokens = (catalogEstimatedTokens ?? 0) + metaTokens;
      skillMap.set(key, {
        name,
        available: true,
        invoked: hasToolInvocation(name, toolNames) || hasSlashMention(name, userTexts),
        read: false,
        injected: false,
        metadataTokens: metaTokens,
        readBodyTokens: null,
        injectedBodyTokens: null,
        readCount: 0,
        transport: null,
      });
    }
  }

  for (const span of scopedSpans) {
    if (!span.skillName) continue;
    const key = span.skillName.toLowerCase();
    let entry = skillMap.get(key);
    if (!entry) {
      entry = {
        name: span.skillName,
        available: false,
        invoked: hasToolInvocation(span.skillName, toolNames) || hasSlashMention(span.skillName, userTexts),
        read: false,
        injected: false,
        metadataTokens: null,
        readBodyTokens: null,
        injectedBodyTokens: null,
        readCount: 0,
        transport: span.transport,
      };
      skillMap.set(key, entry);
    }
    if (span.category === "tool_skill_body") {
      entry.read = true;
      entry.readCount += 1;
      entry.readBodyTokens = (entry.readBodyTokens ?? 0) + span.estimatedTokens;
      if (span.transport) entry.transport = span.transport;
    } else if (span.category === "injected_skill_body") {
      entry.injected = true;
      entry.injectedBodyTokens = (entry.injectedBodyTokens ?? 0) + span.estimatedTokens;
    }
  }

  const skills: SkillAttribution[] = [...skillMap.values()].sort(
    (a, b) =>
      Number(b.read || b.injected || b.invoked) - Number(a.read || a.injected || a.invoked) ||
      ((b.readBodyTokens ?? 0) + (b.injectedBodyTokens ?? 0)) - ((a.readBodyTokens ?? 0) + (a.injectedBodyTokens ?? 0)) ||
      a.name.localeCompare(b.name),
  );

  // Reported minus visible: only for aligned complete scans of current segment.
  const canShowResidual =
    options.scope === "current_segment" &&
    options.alignedSnapshot &&
    !truncated &&
    !incompletePages &&
    !unknownBoundary &&
    options.usedTokens !== null &&
    Number.isSafeInteger(options.usedTokens) &&
    options.usedTokens >= 0;

  const residualValue = canShowResidual ? options.usedTokens! - totalEstimatedTokens : null;
  const residualReason = canShowResidual
    ? residualValue! < 0
      ? "Visible estimate exceeds reported window usage; heuristic or compaction alignment may differ."
      : "Unexplained difference between reported window usage and visible span estimate (not assigned to Harness)."
    : truncated || incompletePages
      ? "Hidden because timeline scan is incomplete."
      : options.scope !== "current_segment"
        ? "Hidden for scanned history view."
        : !options.alignedSnapshot
          ? "Hidden because snapshot alignment is unknown."
          : "Hidden because reported window usage is unavailable.";

  // Visible output estimate (generated arguments, replies, reasoning).
  let toolArgumentsTokens = 0;
  let assistantRepliesTokens = 0;
  let reasoningTokens = 0;
  for (const span of scopedSpans) {
    if (span.category === "tool_arguments") toolArgumentsTokens += span.estimatedTokens;
    else if (
      span.category === "assistant_progress" ||
      span.category === "assistant_final" ||
      span.category === "assistant_unclassified"
    ) {
      assistantRepliesTokens += span.estimatedTokens;
    } else if (span.category === "visible_reasoning") {
      reasoningTokens += span.estimatedTokens;
    }
  }

  const coverage: ProfileCoverage = {
    status: deduped.length === 0 ? "unavailable" : truncated || incompletePages || unknownBoundary ? "partial" : "complete",
    scannedItems: deduped.length,
    maxItems: PROFILE_MAX_TIMELINE_ITEMS,
    truncated,
    missingSummary,
    unknownBoundary,
    incompletePages,
    compactionsCount,
  };

  const attribution: ContextAttribution = {
    scope: options.scope,
    totalEstimatedTokens,
    catalogEstimatedTokens,
    reportedMinusVisible: {
      value: residualValue,
      aligned: canShowResidual,
      negativeWarning: residualValue !== null && residualValue < 0,
      reason: residualReason,
    },
    skippedBinaryCount,
    skippedModalityCount,
    partialSpanCount,
    unknownResultCount,
    categories,
    skills,
    compaction: {
      count: compactionsCount,
      failedCount: failedCompactions,
      pendingCount: pendingCompactions,
      currentSegmentIndex,
      missingSummary,
      unknownBoundary,
    },
    heuristicNote: "Estimated as ceil(UTF-16 code units / 4); heuristic and language-sensitive.",
  };

  return {
    attribution,
    coverage,
    allSpans,
    scopedSpans,
    visibleOutputEstimate: {
      toolArgumentsTokens,
      assistantRepliesTokens,
      reasoningTokens,
      totalTokens: toolArgumentsTokens + assistantRepliesTokens + reasoningTokens,
    },
  };
}
