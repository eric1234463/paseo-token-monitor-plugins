import { defineRpc } from "@getpaseo/plugin";
import type { RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

export const contextParts = ["user", "assistant", "reasoning", "tools", "mcp", "tasks", "other"] as const;
export type ContextPart = (typeof contextParts)[number];

export const contextPartLabels: Record<ContextPart, string> = {
  user: "User messages",
  assistant: "Assistant replies",
  reasoning: "Thinking",
  tools: "Tool calls",
  mcp: "MCP tools",
  tasks: "Tasks & todos",
  other: "System & other",
};

/** Characters per token heuristic for visible text. Keep in sync with the UI footnote. */
export const CHARS_PER_TOKEN = 4;
/** Per-item text cap so one huge tool output cannot dominate the scan. */
export const MAX_ITEM_CHARS = 20_000;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Math.min(text.length, MAX_ITEM_CHARS) / CHARS_PER_TOKEN));
}

export interface ContextItem {
  type: string;
  text: string;
  /** Tool-call name; used to split MCP invocations out of built-in tool calls. */
  name?: string;
  mcp?: { server: string; tool: string };
  /** Tool-call argument text (input side). Absent for non-tool items. */
  input?: string;
  /** Tool-call result text (output side). Absent for non-tool items. */
  output?: string;
}

/** MCP invocations surface as tool calls whose name carries the `mcp__server__tool` prefix. */
export function isMcpToolCall(name: string | undefined): boolean {
  return typeof name === "string" && /^mcp(__|_|-|:)/i.test(name.trim());
}

/** Match the same visible text and tool identity in live breakdowns and turn summaries. */
export function contextItemFromRow(row: Record<string, unknown>): ContextItem {
  const type = typeof row.type === "string" ? row.type : "unknown";
  const text = contextTextOf(row);
  if (type !== "tool_call") return { type, text };
  const split = contextToolSplit(row);
  const name = typeof row.name === "string" ? row.name.trim() : undefined;
  if (isRecord(row.mcp)) {
    const { server, tool } = row.mcp;
    if (typeof server === "string" && server.trim() && typeof tool === "string" && tool.trim()) {
      const mcp = { server: server.trim(), tool: tool.trim() };
      return { type, text, ...split, mcp, name: `mcp__${mcp.server}__${mcp.tool}` };
    }
  }
  return { type, text, name, ...split };
}

export function contextPartOf(item: Pick<ContextItem, "type" | "name" | "mcp">): ContextPart {
  switch (item.type) {
    case "user_message": return "user";
    case "assistant_message": return "assistant";
    case "reasoning": return "reasoning";
    case "tool_call": return item.mcp || isMcpToolCall(item.name) ? "mcp" : "tools";
    case "todo": return "tasks";
    default: return "other";
  }
}

/** Extract the visible text of one timeline item for estimation. Unknown shapes fall back to capped JSON. */
export function contextTextOf(item: Record<string, unknown>): string {
  const type = typeof item.type === "string" ? item.type : "unknown";
  const text = (value: unknown) => typeof value === "string" ? value : "";
  switch (type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return text(item.text);
    case "tool_call": {
      const detail = item.detail && typeof item.detail === "object" ? JSON.stringify(item.detail) : "";
      return `${text(item.name)}\n${detail}`.slice(0, MAX_ITEM_CHARS);
    }
    case "todo":
      return Array.isArray(item.items)
        ? item.items.map((entry) => text((entry as Record<string, unknown>).text)).join("\n")
        : "";
    case "error":
    case "notification":
      return text(item.message);
    case "compaction":
      return `${text(item.trigger)} ${text(item.status)}`;
    default:
      try { return JSON.stringify(item).slice(0, MAX_ITEM_CHARS); }
      catch { return type; }
  }
}

export interface ContextPartTotal {
  part: ContextPart;
  tokens: number;
  items: number;
  sharePct: number | null;
  /** Input/output split; non-null only for the tools and mcp parts. */
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface ContextToolTotal {
  name: string;
  tokens: number;
  calls: number;
  sharePct: number | null;
  inputTokens: number;
  outputTokens: number;
}

/** Split one raw tool_call timeline row into argument (input) vs result (output) text. */
export function contextToolSplit(row: Record<string, unknown>): { input: string; output: string } {
  const text = (value: unknown) => typeof value === "string" ? value : "";
  const num = (value: unknown) => typeof value === "number" ? String(value) : "";
  const json = (value: unknown) => {
    if (value === undefined || value === null) return "";
    if (typeof value === "string") return value;
    try { return JSON.stringify(value); } catch { return ""; }
  };
  const name = text(row.name);
  const detail = row.detail && typeof row.detail === "object" ? (row.detail as Record<string, unknown>) : {};
  const kind = typeof detail.type === "string" ? detail.type : "";
  const join = (parts: string[]) => parts.filter(Boolean).join("\n").slice(0, MAX_ITEM_CHARS);
  switch (kind) {
    case "shell":
      return { input: join([name, text(detail.command), text(detail.cwd)]), output: join([text(detail.output), num(detail.exitCode)]) };
    case "read":
      return { input: join([name, text(detail.filePath), num(detail.offset), num(detail.limit)]), output: join([text(detail.content)]) };
    case "edit":
      return { input: join([name, text(detail.filePath), text(detail.oldString), text(detail.newString)]), output: join([text(detail.unifiedDiff)]) };
    case "write":
      return { input: join([name, text(detail.filePath), text(detail.content)]), output: "" };
    case "search":
      return {
        input: join([name, text(detail.query), text(detail.toolName), json(detail.filePaths)]),
        output: join([text(detail.content), json(detail.webResults), json(detail.annotations)]),
      };
    case "fetch":
      return { input: join([name, text(detail.url), text(detail.prompt)]), output: join([text(detail.result), num(detail.code), text(detail.codeText)]) };
    case "worktree_setup": {
      const commands = Array.isArray(detail.commands) ? detail.commands : [];
      const cmds = (field: string) => commands.map((entry) => text((entry as Record<string, unknown>)[field])).filter(Boolean).join("\n");
      return { input: join([name, text(detail.worktreePath), text(detail.branchName), cmds("command")]), output: join([text(detail.log), cmds("log")]) };
    }
    case "sub_agent": {
      const actions = Array.isArray(detail.actions)
        ? detail.actions.map((entry) => text((entry as Record<string, unknown>).summary)).filter(Boolean).join("\n") : "";
      return { input: join([name, text(detail.subAgentType), text(detail.description)]), output: join([text(detail.log), actions]) };
    }
    case "plain_text":
      return { input: join([name, text(detail.label)]), output: join([text(detail.text)]) };
    case "plan":
      return { input: name, output: join([text(detail.text)]) };
    case "unknown":
      return { input: join([name, json(detail.input)]), output: join([json(detail.output)]) };
    default:
      return { input: name, output: join([json(row.detail)]) };
  }
}

/** Max per-tool rows returned; bounds the RPC payload on long chats. */
export const MAX_TOP_TOOLS = 10;

function legacyMcpIdentity(name: string) {
  const parts = /^mcp__(.+?)__(.+)$/i.exec(name) ?? /^mcp:([^:]+):(.+)$/i.exec(name);
  return parts ? { server: parts[1], tool: parts[2] } : undefined;
}

export function aggregateContext(items: Iterable<ContextItem>) {
  const servers = new Map<string, CallSummary>();
  const totals = new Map<ContextPart, { tokens: number; items: number; inputTokens: number; outputTokens: number }>();
  const tools = new Map<string, Omit<ContextToolTotal, "sharePct"> & { displayName: string }>();
  let estimatedTokens = 0;
  let itemCount = 0;
  for (const item of items) {
    const part = contextPartOf(item);
    const tokens = estimateTokens(item.text);
    const total = totals.get(part) ?? { tokens: 0, items: 0, inputTokens: 0, outputTokens: 0 };
    total.tokens += tokens;
    total.items += 1;
    let inputTokens = 0;
    let outputTokens = 0;
    if (item.type === "tool_call") {
      // Items without a pre-split side fall back to the combined text as input.
      inputTokens = item.input !== undefined ? estimateTokens(item.input) : tokens;
      outputTokens = item.output !== undefined ? estimateTokens(item.output) : 0;
      total.inputTokens += inputTokens;
      total.outputTokens += outputTokens;
      const name = item.name?.trim() || "unknown";
      const identity = item.mcp ?? legacyMcpIdentity(name);
      // Both components may contain "__". Keep them distinct through grouping and presentation.
      const key = identity ? JSON.stringify([identity.server, identity.tool]) : JSON.stringify(name);
      const tool = tools.get(key) ?? {
        name: name.slice(0, 200),
        displayName: (identity ? `${identity.server} / ${identity.tool}` : name).slice(0, 200),
        tokens: 0, calls: 0, inputTokens: 0, outputTokens: 0,
      };
      tool.tokens += tokens;
      tool.calls += 1;
      tool.inputTokens += inputTokens;
      tool.outputTokens += outputTokens;
      tools.set(key, tool);
      if (part === "mcp") {
        const server = identity?.server ?? "Unknown server";
        const row = servers.get(server) ?? { name: server.slice(0, 200), calls: 0, tokens: 0 };
        row.calls++;
        row.tokens += tokens;
        servers.set(server, row);
      }
    }
    totals.set(part, total);
    estimatedTokens += tokens;
    itemCount += 1;
  }
  const parts = contextParts.map((part) => {
    const total = totals.get(part) ?? { tokens: 0, items: 0, inputTokens: 0, outputTokens: 0 };
    const split = part === "tools" || part === "mcp";
    return {
      part, tokens: total.tokens, items: total.items,
      sharePct: estimatedTokens > 0 ? Math.round(total.tokens / estimatedTokens * 1000) / 10 : null,
      inputTokens: split ? total.inputTokens : null,
      outputTokens: split ? total.outputTokens : null,
    };
  });
  // Preserve the profiler's token ranking. The popover needs all tools before ranking by calls.
  const toolRows = [...tools.values()];
  const topTools = toolRows.sort((a, b) => b.tokens - a.tokens).slice(0, MAX_TOP_TOOLS)
    .map(({ displayName, ...total }) => ({
      ...total, sharePct: estimatedTokens > 0 ? Math.round(total.tokens / estimatedTokens * 1000) / 10 : null,
    }));
  const byCalls = (a: CallSummary, b: CallSummary) =>
    b.calls - a.calls || b.tokens - a.tokens || a.name.localeCompare(b.name);
  return {
    parts, estimatedTokens, itemCount, topTools,
    topCalls: toolRows.map(({ displayName: name, calls, tokens }) => ({ name, calls, tokens })).sort(byCalls).slice(0, 5),
    mcpServers: [...servers.values()].sort(byCalls).slice(0, MAX_TOP_TOOLS),
    mcpServerCount: servers.size,
  };
}

export interface ContextSkillSignals {
  read: boolean;
  toolCall: boolean;
  slashMention: boolean;
}

export interface ContextSkillTotal {
  name: string;
  /** True when the skill was used in the scanned timeline (SKILL.md read, tool call, or /mention). */
  used: boolean;
  /** Number of successful canonical read/read_file calls for .../<skill>/SKILL.md in the scanned timeline. */
  reads: number;
  /** Completed reads whose timeline item did not include returned content. */
  unmeasuredReads: number;
  /** Estimated tokens of actual returned SKILL.md content, or null when reads exist without returned text. */
  contentTokens: number | null;
  /** Estimated tokens of loaded skill metadata (name, description, argumentHint) from commands(), or null if unavailable. */
  metadataTokens: number | null;
  /** Distinct invocation signals observed for this skill. */
  signals: ContextSkillSignals;
}

export interface SkillReadObservation {
  skillName: string;
  /** Observed returned content, or null when the timeline entry omitted returned text. */
  content: string | null;
}

export interface AggregateSkillsOptions {
  toolNames?: Iterable<string>;
  userTexts?: Iterable<string>;
  skillReads?: Iterable<SkillReadObservation>;
  metadataAvailable?: boolean;
}

export interface SkillSummaryTotals {
  /** Bounded list of skill rows (used skills prioritized first, up to MAX_SKILLS). */
  skills: ContextSkillTotal[];
  /** Distinct count of used skills across all observed skills (before row bounding). */
  usedSkillsCount: number;
  /** Distinct count of loaded skills from commands(), or null when commands() is unavailable. */
  loadedSkillsCount: number | null;
  /** Total successful SKILL.md reads across all observed skills (before row bounding). */
  skillReads: number;
  /** Completed SKILL.md reads that carried no returned content (before row bounding). */
  unmeasuredSkillReads: number;
  /** Total estimated tokens of returned SKILL.md content, or null when reads exist without returned text. */
  skillContentTokens: number | null;
  /** Total metadata tokens across all loaded skills from commands(), or null when commands() is unavailable (before row bounding). */
  skillMetadataTokens: number | null;
  /** Metadata tokens across used skills present in commands(), or null when commands() is unavailable (before row bounding). */
  usedSkillMetadataTokens: number | null;
  /** True when commands() succeeded and supplied loaded skill metadata. */
  skillsAvailable: boolean;
}

/** Max skill rows returned; bounds the RPC payload without losing totals. */
export const MAX_SKILLS = 30;

const normalizeSkillName = (value: string): string => value.trim().toLowerCase();
const relaxSkillName = (value: string): string => normalizeSkillName(value).replace(/_/g, "-");
const SKILL_PATH_RE = /(?:^|[\\/])([^\\/]+)[\\/]SKILL\.md$/i;
const PATH_INPUT_KEYS = ["filePath", "file_path", "path", "Path", "targetFile", "target_file"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasToolInvocation(skillName: string, toolNames: Iterable<string>): boolean {
  const want = normalizeSkillName(skillName);
  if (!want) return false;
  for (const raw of toolNames) {
    if (isMcpToolCall(raw)) continue;
    const name = normalizeSkillName(raw);
    if (name === want || name.split(/__+/).includes(want)) return true;
  }
  return false;
}

function hasSlashMention(skillName: string, userTexts: Iterable<string>): boolean {
  const want = normalizeSkillName(skillName);
  if (!want) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9_./-])/${escapeRegExp(want)}(?=$|[^a-z0-9_-])`, "i");
  for (const raw of userTexts) {
    if (pattern.test(raw)) return true;
  }
  return false;
}

/**
 * True when a loaded skill was invoked in this chat: a tool call whose name
 * matches (exactly or as a `__`-separated segment), or a `/name` mention in a
 * user message.
 */
export function isSkillUsed(skillName: string, toolNames: Iterable<string>, userTexts: Iterable<string>): boolean {
  return hasToolInvocation(skillName, toolNames) || hasSlashMention(skillName, userTexts);
}

/** Matches canonical `read` / `read_file` tool names (exact or after a namespace separator). */
export function isReadToolName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized === "read" || normalized === "read_file") return true;
  const leaf = normalized.split(/[:./]|__+/).filter(Boolean).at(-1);
  return leaf === "read" || leaf === "read_file";
}

/** Extracts `<skill>` from `.../<skill>/SKILL.md` (POSIX or Windows separators). */
export function extractSkillNameFromPath(filePath: unknown): string | null {
  if (typeof filePath !== "string") return null;
  const trimmed = filePath.trim();
  if (!trimmed) return null;
  const match = SKILL_PATH_RE.exec(trimmed);
  if (!match) return null;
  const segment = match[1].trim();
  if (!segment || segment === "." || segment === "..") return null;
  return segment.slice(0, 200);
}

function readPathFromRecord(record: Record<string, unknown>): string | null {
  for (const key of PATH_INPUT_KEYS) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return null;
}

function extractInputFilePath(input: unknown): string | null {
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRecord(parsed)) {
          return readPathFromRecord(parsed) ?? (isRecord(parsed.arguments) ? readPathFromRecord(parsed.arguments) : null);
        }
      } catch {
        return null;
      }
    }
    return /[\r\n]/.test(trimmed) ? null : trimmed;
  }
  if (isRecord(input)) {
    return readPathFromRecord(input) ?? (isRecord(input.arguments) ? readPathFromRecord(input.arguments) : null);
  }
  return null;
}

function extractUnknownOutputText(output: unknown): { kind: "content"; text: string | null } | { kind: "error" } {
  if (output === undefined || output === null) return { kind: "content", text: null };
  if (typeof output === "string") return { kind: "content", text: output };
  if (Array.isArray(output)) {
    if (output.length === 0) return { kind: "content", text: "" };
    const parts: string[] = [];
    for (const item of output) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isRecord(item)) {
        if (typeof item.text === "string") parts.push(item.text);
        else if (typeof item.content === "string") parts.push(item.content);
      }
    }
    return { kind: "content", text: parts.length > 0 ? parts.join("\n") : null };
  }
  if (isRecord(output)) {
    for (const key of ["output", "content", "text"] as const) {
      const value = output[key];
      if (typeof value === "string") return { kind: "content", text: value };
      if (Array.isArray(value)) {
        const nested = extractUnknownOutputText(value);
        if (nested.kind === "content" && nested.text !== null) return nested;
      }
    }
    if (output.error !== undefined && output.error !== null) return { kind: "error" };
    return { kind: "content", text: null };
  }
  return { kind: "content", text: null };
}

/**
 * Extract a successful canonical `read` or `read_file` tool call targeting
 * `.../<skill>/SKILL.md`, returning its observed content (or null when content
 * is omitted from the timeline) without touching disk.
 * Running, failed, canceled, or error-bearing calls are ignored.
 */
export function extractSkillRead(row: Record<string, unknown>): SkillReadObservation | null {
  if (row.type !== "tool_call") return null;
  if (row.status !== undefined && row.status !== "completed") return null;
  if (row.error !== undefined && row.error !== null) return null;
  if (!isRecord(row.detail)) return null;

  if (row.detail.type === "read") {
    const skillName = extractSkillNameFromPath(row.detail.filePath);
    if (!skillName) return null;
    const content = typeof row.detail.content === "string" ? row.detail.content : null;
    return { skillName, content };
  }

  if (row.detail.type === "unknown" && isReadToolName(row.name)) {
    const filePath = extractInputFilePath(row.detail.input);
    const skillName = extractSkillNameFromPath(filePath);
    if (!skillName) return null;
    const extracted = extractUnknownOutputText(row.detail.output);
    if (extracted.kind === "error") return null;
    return { skillName, content: extracted.text };
  }

  return null;
}

/** Estimate skill SKILL.md content from full observed returned text (~4 chars/token, 0 when empty, uncapped). */
export function estimateSkillContentTokens(content: string): number {
  return content.length > 0 ? Math.ceil(content.length / CHARS_PER_TOKEN) : 0;
}

export function aggregateSkills(
  entries: Array<{ name?: unknown; description?: unknown; argumentHint?: unknown }>,
  options?: AggregateSkillsOptions,
): SkillSummaryTotals {
  const metadataAvailable = options?.metadataAvailable ?? true;
  const toolNames = options?.toolNames !== undefined ? [...options.toolNames] : [];
  const userTexts = options?.userTexts !== undefined ? [...options.userTexts] : [];

  const byKey = new Map<string, ContextSkillTotal>();
  const relaxedMatches = new Map<string, string | null>();

  for (const entry of entries) {
    if (typeof entry.name !== "string" || entry.name.trim().length === 0) continue;
    const name = entry.name.trim().slice(0, 200);
    const key = normalizeSkillName(name);
    if (byKey.has(key)) continue;
    const text = [
      name,
      typeof entry.description === "string" ? entry.description : "",
      typeof entry.argumentHint === "string" ? entry.argumentHint : "",
    ].filter(Boolean).join("\n");
    const toolCall = hasToolInvocation(name, toolNames);
    const slashMention = hasSlashMention(name, userTexts);
    byKey.set(key, {
      name,
      used: toolCall || slashMention,
      reads: 0,
      unmeasuredReads: 0,
      contentTokens: 0,
      metadataTokens: estimateTokens(text),
      signals: { read: false, toolCall, slashMention },
    });
    const relaxed = relaxSkillName(name);
    relaxedMatches.set(relaxed, relaxedMatches.has(relaxed) ? null : key);
  }

  for (const read of options?.skillReads ?? []) {
    const rawName = read.skillName.trim().slice(0, 200);
    const key = normalizeSkillName(rawName);
    if (!key) continue;
    let skill = byKey.get(key);
    if (!skill) {
      const relaxedKey = relaxedMatches.get(relaxSkillName(rawName));
      if (relaxedKey) skill = byKey.get(relaxedKey);
    }
    if (!skill) {
      const toolCall = hasToolInvocation(rawName, toolNames);
      const slashMention = hasSlashMention(rawName, userTexts);
      skill = {
        name: rawName,
        used: true,
        reads: 0,
        unmeasuredReads: 0,
        contentTokens: null,
        metadataTokens: null,
        signals: { read: true, toolCall, slashMention },
      };
      byKey.set(key, skill);
    }
    const priorMeasured = skill.reads - skill.unmeasuredReads;
    skill.reads += 1;
    if (read.content === null) {
      skill.unmeasuredReads += 1;
      if (priorMeasured === 0) skill.contentTokens = null;
    } else {
      skill.contentTokens = (priorMeasured > 0 && skill.contentTokens !== null ? skill.contentTokens : 0)
        + estimateSkillContentTokens(read.content);
    }
    skill.signals.read = true;
    skill.used = true;
  }

  const all = [...byKey.values()];
  const usedSkillsCount = all.reduce((sum, row) => sum + (row.used ? 1 : 0), 0);
  const loadedSkillsCount = metadataAvailable
    ? all.reduce((sum, row) => sum + (row.metadataTokens !== null ? 1 : 0), 0)
    : null;
  const skillReads = all.reduce((sum, row) => sum + row.reads, 0);
  const unmeasuredSkillReads = all.reduce((sum, row) => sum + row.unmeasuredReads, 0);
  const skillContentTokens = skillReads === 0
    ? 0
    : unmeasuredSkillReads === skillReads
      ? null
      : all.reduce((sum, row) => sum + (row.contentTokens ?? 0), 0);
  const skillMetadataTokens = metadataAvailable
    ? all.reduce((sum, row) => sum + (row.metadataTokens ?? 0), 0)
    : null;
  const usedSkillMetadataTokens = metadataAvailable
    ? all.reduce((sum, row) => sum + (row.used && row.metadataTokens !== null ? row.metadataTokens : 0), 0)
    : null;

  const skills = all
    .sort((a, b) =>
      Number(b.used) - Number(a.used)
      || (b.contentTokens ?? 0) - (a.contentTokens ?? 0)
      || b.reads - a.reads
      || (b.metadataTokens ?? -1) - (a.metadataTokens ?? -1)
      || a.name.localeCompare(b.name),
    )
    .slice(0, MAX_SKILLS);

  return {
    skills,
    usedSkillsCount,
    loadedSkillsCount,
    skillReads,
    unmeasuredSkillReads,
    skillContentTokens,
    skillMetadataTokens,
    usedSkillMetadataTokens,
    skillsAvailable: metadataAvailable,
  };
}

/**
 * Provider-side content the timeline cannot see (system prompt, skill bodies,
 * tool definitions, native overhead) approximated as reported window use minus
 * visible estimate. Null without authoritative usage; clamped at zero when the
 * estimate overshoots.
 */
export function hiddenOverheadTokens(usedTokens: number | null, estimatedTokens: number): number | null {
  if (usedTokens === null) return null;
  return Math.max(0, usedTokens - estimatedTokens);
}

export function contextPillLabel(usedTokens: number | null, maxTokens: number | null, estimatedTokens: number | null): string {
  if (usedTokens !== null && maxTokens !== null && maxTokens > 0) return `Ctx ${Math.round(usedTokens / maxTokens * 100)}%`;
  if (estimatedTokens !== null) {
    const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(estimatedTokens);
    return `Ctx ~${compact}`;
  }
  return "Context…";
}

const callSummary = z.object({
  name: z.string().min(1).max(200),
  calls: z.number().int().positive().safe(),
  tokens: z.number().int().nonnegative().safe(),
});
type CallSummary = z.infer<typeof callSummary>;
const sessionSkill = z.object({
  name: z.string().min(1).max(200),
  commands: z.number().int().nonnegative().safe(),
  invocations: z.number().int().nonnegative().safe(),
  reads: z.number().int().nonnegative().safe(),
  loadTokens: z.number().int().nonnegative().safe().nullable(),
});
export type SessionSkill = z.infer<typeof sessionSkill>;

export const contextBreakdownRpc = defineRpc({
  name: "context.breakdown",
  input: z.object({ agentId: z.string().min(1).max(200) }),
  output: z.object({
    usedTokens: z.number().int().nonnegative().safe().nullable(),
    maxTokens: z.number().int().positive().safe().nullable(),
    estimatedTokens: z.number().int().nonnegative().safe(),
    itemCount: z.number().int().nonnegative().safe(),
    truncated: z.boolean(),
    activity: z.object({
      topCalls: z.array(callSummary).max(5),
      mcpServers: z.array(callSummary).max(MAX_TOP_TOOLS),
      mcpServerCount: z.number().int().nonnegative().safe(),
      skills: z.array(sessionSkill).max(MAX_SKILLS),
      skillCount: z.number().int().nonnegative().safe(),
    }).optional(),
    parts: z.array(z.object({
      part: z.enum(contextParts),
      tokens: z.number().int().nonnegative().safe(),
      items: z.number().int().nonnegative().safe(),
      sharePct: z.number().finite().nonnegative().max(100).nullable(),
      inputTokens: z.number().int().nonnegative().safe().nullable(),
      outputTokens: z.number().int().nonnegative().safe().nullable(),
    })),
    topTools: z.array(z.object({
      name: z.string().min(1).max(200),
      tokens: z.number().int().nonnegative().safe(),
      calls: z.number().int().nonnegative().safe(),
      sharePct: z.number().finite().nonnegative().max(100).nullable(),
      inputTokens: z.number().int().nonnegative().safe(),
      outputTokens: z.number().int().nonnegative().safe(),
    })),
    overheadTokens: z.number().int().nonnegative().safe().nullable(),
    skills: z.array(z.object({
      name: z.string().min(1).max(200),
      used: z.boolean(),
      reads: z.number().int().nonnegative().safe(),
      unmeasuredReads: z.number().int().nonnegative().safe(),
      contentTokens: z.number().int().nonnegative().safe().nullable(),
      metadataTokens: z.number().int().nonnegative().safe().nullable(),
      signals: z.object({
        read: z.boolean(),
        toolCall: z.boolean(),
        slashMention: z.boolean(),
      }),
    })),
    usedSkillsCount: z.number().int().nonnegative().safe(),
    loadedSkillsCount: z.number().int().nonnegative().safe().nullable(),
    skillReads: z.number().int().nonnegative().safe(),
    unmeasuredSkillReads: z.number().int().nonnegative().safe(),
    skillContentTokens: z.number().int().nonnegative().safe().nullable(),
    skillMetadataTokens: z.number().int().nonnegative().safe().nullable(),
    usedSkillMetadataTokens: z.number().int().nonnegative().safe().nullable(),
    skillsAvailable: z.boolean(),
    fetchedAt: z.string(),
  }),
});
export type ContextBreakdown = RpcOutput<typeof contextBreakdownRpc>;
