import {
  estimateSkillContentTokens,
  extractSkillNameFromPath,
  extractSkillRead,
  isMcpToolCall,
  MAX_SKILLS,
} from "./context";
import type { SessionSkill, SkillReadObservation } from "./context";
import type { TimelineEntryInput } from "./profiler-attribution";

export const skillEvidenceKinds = [
  "explicit_activation",
  "skill_md_read",
  "listed_or_mentioned",
] as const;
export type SkillEvidenceKind = (typeof skillEvidenceKinds)[number];

export const turnSkillBuckets = ["single_skill", "shared", "unassigned"] as const;
export type TurnSkillBucket = (typeof turnSkillBuckets)[number];

export interface TurnSkillObservation {
  skillSlug: string;
  evidenceKind: SkillEvidenceKind;
  versionFingerprint: string | null;
  loadTokensEst: number | null;
  readCount: number;
}

export interface TurnDispatchCounts {
  createAgentCount: number;
  sendPromptCount: number;
  listProfilesCount: number;
}

export interface TurnSkillExtractionResult {
  observations: TurnSkillObservation[];
  bucket: TurnSkillBucket;
  primarySkill: string | null;
  totalSkillLoadTokensEst: number | null;
  dispatch: TurnDispatchCounts;
  workflowSteps: string[];
}

const SAFE_SKILL_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SECRET_SLUG_PREFIX_RE = /^(?:gh[pousr]_|github_pat_|sk[-_]|pk[-_]|rk[-_]|xox[baprs]-|akia|asia|aiza|eyj|glpat-|npm_|pypi-|hf_|bearer[-_]|token[-_]|secret[-_]|api[-_]?key|password)/i;
const LONG_HEX_OR_SECRET_RE = /^[a-f0-9]{24,}$/i;
const UNSAFE_SHELL_META_RE = /[|&;<>`$\r\n*?()[\]{}]/;
const SHELL_TOOL_NAMES = new Set(["exec_command", "shell", "bash", "sh", "zsh", "run_command", "terminal"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/** Normalize a raw skill name into a safe non-secret lowercase slug, or null if unsafe/secret-shaped. */
export function normalizeSkillSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/^\/+/, "");
  if (!cleaned || cleaned.length > 64) return null;
  if (cleaned === "." || cleaned === "..") return null;
  if (!SAFE_SKILL_SLUG_RE.test(cleaned)) return null;
  if (SECRET_SLUG_PREFIX_RE.test(cleaned)) return null;
  if (LONG_HEX_OR_SECRET_RE.test(cleaned)) return null;
  return cleaned;
}

function stripMatchingQuotes(token: string): string | null {
  if (token.length >= 2) {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
      const inner = token.slice(1, -1);
      // Reject embedded quotes or escapes inside quoted path for simplicity & safety.
      if (inner.includes('"') || inner.includes("'") || inner.includes("\\")) return null;
      return inner;
    }
  }
  if (token.includes('"') || token.includes("'")) return null;
  return token;
}

/**
 * Parse a bounded, single-file `cat <.../skill-name/SKILL.md>` shell command safely.
 * Rejects pipes, chains, redirects, globs, command substitutions, multiple files, or unknown flags.
 * Returns only the normalized skill slug (never the command or path).
 */
export function parseSimpleCatSkillCommand(command: unknown): string | null {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (UNSAFE_SHELL_META_RE.test(trimmed)) return null;

  // Match: cat [--] <single-quoted | double-quoted | unquoted-no-space-path>
  const match = /^(?:\/bin\/|\/usr\/bin\/)?cat(?:\s+--)?\s+("[^"]+"|'[^']+'|[^\s"']+)$/.exec(trimmed);
  if (!match) return null;

  const target = stripMatchingQuotes(match[1]);
  if (!target) return null;
  const rawSkill = extractSkillNameFromPath(target);
  return normalizeSkillSlug(rawSkill);
}

function extractShellCommandText(row: Record<string, unknown>): { command: string | null; output: string | null; ok: boolean } {
  if (row.type !== "tool_call") return { command: null, output: null, ok: false };
  if (row.status !== undefined && row.status !== "completed") return { command: null, output: null, ok: false };
  if (row.error !== undefined && row.error !== null) return { command: null, output: null, ok: false };
  if (!isRecord(row.detail)) return { command: null, output: null, ok: false };

  if (row.detail.type === "shell") {
    const exitCode = typeof row.detail.exitCode === "number" ? row.detail.exitCode : 0;
    if (exitCode !== 0) return { command: null, output: null, ok: false };
    const command = typeof row.detail.command === "string" ? row.detail.command : null;
    const output = typeof row.detail.output === "string" ? row.detail.output : null;
    return { command, output, ok: true };
  }

  const toolName = typeof row.name === "string" ? row.name.trim().toLowerCase() : "";
  const leaf = toolName.split(/[:./]|__+/).filter(Boolean).at(-1) ?? toolName;
  if (row.detail.type === "unknown" && SHELL_TOOL_NAMES.has(leaf)) {
    let command: string | null = null;
    const inp = row.detail.input;
    if (typeof inp === "string") {
      try {
        const parsed: unknown = JSON.parse(inp);
        if (isRecord(parsed)) {
          command = typeof parsed.cmd === "string" ? parsed.cmd : typeof parsed.command === "string" ? parsed.command : null;
        }
      } catch {
        command = null;
      }
    } else if (isRecord(inp)) {
      command =
        typeof inp.cmd === "string"
          ? inp.cmd
          : typeof inp.command === "string"
            ? inp.command
            : typeof inp.CommandLine === "string"
              ? inp.CommandLine
              : null;
    }

    let output: string | null = null;
    const out = row.detail.output;
    if (typeof out === "string") {
      output = out;
    } else if (isRecord(out)) {
      if (out.error !== undefined && out.error !== null) return { command: null, output: null, ok: false };
      if (typeof out.exitCode === "number" && out.exitCode !== 0) return { command: null, output: null, ok: false };
      output = typeof out.output === "string" ? out.output : typeof out.stdout === "string" ? out.stdout : null;
    }
    return { command, output, ok: true };
  }

  return { command: null, output: null, ok: false };
}

/**
 * Safely recognize bounded successful single-file `cat <.../skill/SKILL.md>` shell calls in memory.
 * Marked strictly as load-only (`skill_md_read`), NEVER execution.
 */
export function extractShellCatSkillRead(
  row: Record<string, unknown>,
): { skillSlug: string; content: string | null; loadTokensEst: number | null } | null {
  const { command, output, ok } = extractShellCommandText(row);
  if (!ok || !command) return null;
  const skillSlug = parseSimpleCatSkillCommand(command);
  if (!skillSlug) return null;
  const content = output !== null && output.length > 0 ? output : null;
  const loadTokensEst = content !== null ? estimateSkillContentTokens(content) : null;
  return { skillSlug, content, loadTokensEst };
}

function extractLeadingVerifiedSlashSkill(userText: string, knownCommands: ReadonlySet<string>): string | null {
  if (knownCommands.size === 0) return null;
  // Require an actual leading slash command at the very start of the message,
  // verified against known command names for this agent. Never persist arbitrary slash text.
  const match = /^\s*\/([a-z0-9][a-z0-9._:-]{0,199})(?=$|\s)/i.exec(userText);
  if (!match) return null;
  const slug = match[1].toLowerCase();
  return knownCommands.has(slug) ? slug : null;
}

/** The live panel can show plugin-qualified names without broadening the persisted slug allowlist. */
function sessionSkillName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().toLowerCase().replace(/^\//, "");
  if (!name || name.length > 200) return null;
  return name.split(":").every(part => normalizeSkillSlug(part) === part) ? name : null;
}

/** Explicit skill-tool events only. A tool or MCP server sharing a skill name isn't evidence. */
export function invokedSkill(row: Record<string, unknown>): string | null {
  if (row.type !== "tool_call" || row.mcp || row.error != null ||
      (row.status !== undefined && row.status !== "completed")) return null;
  const name = typeof row.name === "string" ? row.name.trim() : "";
  if (isMcpToolCall(name)) return null;
  const named = /^skill__(.+)$/i.exec(name);
  if (named) return sessionSkillName(named[1]);
  if (name.toLowerCase() !== "skill" || !isRecord(row.detail)) return null;
  let input = row.detail.input;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { return null; }
  }
  return isRecord(input) ? sessionSkillName(input.skill) : null;
}

/** Keep requests, invocations and loads separate. They may all describe the same run. */
export function sessionSkillActivity(
  entries: readonly { name?: unknown }[],
  messages: readonly string[],
  invocations: readonly string[],
  reads: readonly SkillReadObservation[],
) {
  const known = new Set<string>();
  for (const entry of entries) {
    const slug = sessionSkillName(entry.name);
    if (slug) known.add(slug);
  }
  const rows = new Map<string, SessionSkill>();
  const get = (name: string): SessionSkill => {
    let row = rows.get(name);
    if (!row) {
      row = { name, commands: 0, invocations: 0, reads: 0, loadTokens: null };
      rows.set(name, row);
    }
    return row;
  };
  for (const text of messages) {
    const slug = extractLeadingVerifiedSlashSkill(text, known);
    if (slug) get(slug).commands++;
  }
  for (const name of invocations) get(name).invocations++;
  for (const read of reads) {
    const slug = sessionSkillName(read.skillName);
    if (!slug) continue;
    const row = get(slug);
    const previous = row.reads === 0 ? 0 : row.loadTokens;
    row.loadTokens = previous === null || read.content === null
      ? null : previous + estimateSkillContentTokens(read.content);
    row.reads++;
  }
  const skills = [...rows.values()].sort((a, b) =>
    b.commands + b.invocations - a.commands - a.invocations || b.reads - a.reads || a.name.localeCompare(b.name));
  return { skills: skills.slice(0, MAX_SKILLS), skillCount: rows.size };
}

function leafToolName(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  const lower = rawName.trim().toLowerCase();
  if (!lower) return "";
  return lower.split(/[:./]|__+/).filter(Boolean).at(-1) ?? lower;
}

function classifyWorkflowStep(row: Record<string, unknown>): string | null {
  if (row.type !== "tool_call") return null;
  const leaf = leafToolName(row.name);
  if (!leaf) return null;
  if (leaf === "read" || leaf === "read_file" || leaf === "fast_read_slices") return "read";
  if (leaf === "edit" || leaf === "edit_file" || leaf === "write_file" || leaf === "fast_apply_edits") return "edit";
  if (leaf === "grep" || leaf === "search" || leaf === "fast_batch_search" || leaf === "codegraph_explore") return "search";
  if (SHELL_TOOL_NAMES.has(leaf) || leaf === "fast_run_checks") return "shell";
  if (leaf === "create_agent" || leaf === "send_agent_prompt" || leaf === "invoke_subagent") return "dispatch";
  if (leaf === "list_profiles") return "list_profiles";
  return null;
}

export interface ExtractTurnSkillOptions {
  metadata?: Record<string, unknown>;
  /** Known slash-command / skill names registered for this agent (used strictly to verify leading `/cmd`). */
  knownCommandNames?: Iterable<string>;
  fingerprintFn?: (content: string) => string;
}

/**
 * Pure per-turn extraction of:
 * - Skill observations distinguishing explicit activation vs SKILL.md load-only read vs listed/mentioned
 * - Turn skill bucket (`single_skill` correlation, `shared` once for multi-skill, `unassigned` for none)
 * - Paseo dispatch tool counts (`create_agent`, `send_agent_prompt`, `list_profiles`)
 * - Compact allowlisted workflow step order (no raw args/paths/commands)
 */
export function extractTurnSkillEvidence(
  entries: readonly TimelineEntryInput[],
  optionsOrMetadata?: ExtractTurnSkillOptions | Record<string, unknown>,
  legacyFingerprintFn?: (content: string) => string,
): TurnSkillExtractionResult {
  const isOptionsObj =
    isRecord(optionsOrMetadata) &&
    ("metadata" in optionsOrMetadata ||
      "knownCommandNames" in optionsOrMetadata ||
      "fingerprintFn" in optionsOrMetadata);
  const metadata = isOptionsObj
    ? (optionsOrMetadata as ExtractTurnSkillOptions).metadata
    : (optionsOrMetadata as Record<string, unknown> | undefined);
  const fingerprintFn = isOptionsObj
    ? (optionsOrMetadata as ExtractTurnSkillOptions).fingerprintFn ?? legacyFingerprintFn
    : legacyFingerprintFn;
  const knownCommands = new Set<string>();
  if (isOptionsObj && (optionsOrMetadata as ExtractTurnSkillOptions).knownCommandNames) {
    for (const raw of (optionsOrMetadata as ExtractTurnSkillOptions).knownCommandNames!) {
      const slug = normalizeSkillSlug(raw);
      if (slug) knownCommands.add(slug);
    }
  }
  const bySlug = new Map<string, TurnSkillObservation>();
  const conflictingReads = new Set<string>();
  const dispatch: TurnDispatchCounts = {
    createAgentCount: 0,
    sendPromptCount: 0,
    listProfilesCount: 0,
  };
  const workflowSteps: string[] = [];

  const upsertObs = (
    slug: string,
    kind: SkillEvidenceKind,
    opts?: { loadTokensEst?: number | null; versionFingerprint?: string | null; isRead?: boolean },
  ) => {
    const existing = bySlug.get(slug);
    const priority: Record<SkillEvidenceKind, number> = {
      explicit_activation: 3,
      skill_md_read: 2,
      listed_or_mentioned: 1,
    };
    if (!existing) {
      bySlug.set(slug, {
        skillSlug: slug,
        evidenceKind: kind,
        versionFingerprint: opts?.versionFingerprint ?? null,
        loadTokensEst: opts?.loadTokensEst ?? null,
        readCount: opts?.isRead ? 1 : 0,
      });
      return;
    }
    if (priority[kind] > priority[existing.evidenceKind]) {
      existing.evidenceKind = kind;
    }
    if (opts?.versionFingerprint && !conflictingReads.has(slug)) {
      if (existing.versionFingerprint && existing.versionFingerprint !== opts.versionFingerprint) {
        existing.versionFingerprint = null;
        conflictingReads.add(slug);
      } else {
        existing.versionFingerprint = opts.versionFingerprint;
      }
    }
    if (opts?.isRead) {
      const prior = existing.readCount ? existing.loadTokensEst : 0;
      existing.loadTokensEst = prior === null || opts.loadTokensEst == null
        ? null
        : prior + opts.loadTokensEst;
      existing.readCount += 1;
    }
  };

  // Explicit metadata skill label (when set by harness/user)
  if (metadata) {
    for (const key of ["skill", "skillLabel", "activeSkill"] as const) {
      const slug = normalizeSkillSlug(metadata[key]);
      if (slug) upsertObs(slug, "explicit_activation");
    }
    if (Array.isArray(metadata.listedSkills)) {
      for (const raw of metadata.listedSkills.slice(0, 32)) {
        const slug = normalizeSkillSlug(raw);
        if (slug) upsertObs(slug, "listed_or_mentioned");
      }
    }
  }

  for (const entry of entries) {
    const item = entry.item;
    if (!isRecord(item)) continue;

    if (item.type === "user_message" && typeof item.text === "string") {
      const verifiedSlug = extractLeadingVerifiedSlashSkill(item.text, knownCommands);
      if (verifiedSlug) {
        upsertObs(verifiedSlug, "explicit_activation");
      }
      continue;
    }

    if (item.type === "tool_call") {
      const leaf = leafToolName(item.name);
      if (leaf === "create_agent") dispatch.createAgentCount += 1;
      else if (leaf === "send_agent_prompt") dispatch.sendPromptCount += 1;
      else if (leaf === "list_profiles") dispatch.listProfilesCount += 1;

      const step = classifyWorkflowStep(item);
      if (step && workflowSteps.length < 12 && workflowSteps[workflowSteps.length - 1] !== step) {
        workflowSteps.push(step);
      }

      // 1. Canonical Read / read_file of .../SKILL.md -> load-only
      const readObs = extractSkillRead(item);
      if (readObs) {
        const slug = normalizeSkillSlug(readObs.skillName);
        if (slug) {
          const loadTokensEst = readObs.content !== null ? estimateSkillContentTokens(readObs.content) : null;
          const fp = readObs.content && fingerprintFn ? fingerprintFn(readObs.content) : null;
          upsertObs(slug, "skill_md_read", { loadTokensEst, versionFingerprint: fp, isRead: true });
        }
        continue;
      }

      // 2. Bounded single-file Codex `cat <.../skill/SKILL.md>` -> load-only
      const catObs = extractShellCatSkillRead(item);
      if (catObs) {
        const fp = catObs.content && fingerprintFn ? fingerprintFn(catObs.content) : null;
        upsertObs(catObs.skillSlug, "skill_md_read", {
          loadTokensEst: catObs.loadTokensEst,
          versionFingerprint: fp,
          isRead: true,
        });
      }
    }
  }

  const observations = [...bySlug.values()].sort((a, b) => a.skillSlug.localeCompare(b.skillSlug));
  // Only explicit activations or observed SKILL.md reads participate in turn skill bucketing.
  // Simply listed/mentioned skills NEVER promote a turn out of unassigned or count as execution.
  const substantive = observations.filter((o) => o.evidenceKind !== "listed_or_mentioned");
  const bucket: TurnSkillBucket =
    substantive.length === 0 ? "unassigned" : substantive.length === 1 ? "single_skill" : "shared";
  const primarySkill = bucket === "single_skill" ? substantive[0].skillSlug : null;
  const totalSkillLoadTokensEst = observations.some(o => o.readCount > 0 && o.loadTokensEst === null)
    ? null
    : observations.reduce((sum, o) => sum + (o.loadTokensEst ?? 0), 0);

  return {
    observations,
    bucket,
    primarySkill,
    totalSkillLoadTokensEst,
    dispatch,
    workflowSteps,
  };
}
