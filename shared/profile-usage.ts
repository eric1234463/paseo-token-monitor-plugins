import type {
  AccountingTotals,
  CapabilityStatus,
  ModelConsumption,
  ProfileWarning,
  TurnConsumption,
} from "./profiler";
import type { SupportedProvider } from "./providers";

export const PROFILE_USAGE_PARSER_VERSION = "2026-12-19.1" as const;

export interface ProviderReconciliationRecord {
  status: "verified" | "unverified";
  parserVersion: string;
  note: string;
}

export interface ProviderAccountingMeta {
  provider: SupportedProvider;
  /** Whether the adapter has been reconciled against a real consented local session. */
  verified: boolean;
  /** Whether derived splits/totals remain provisional until independently reconciled. */
  provisional: boolean;
  /** Whether native reported reasoning tokens are established as included within output. */
  reasoningIncludedInOutput: boolean | null;
  /** Per-provider A14 reconciliation record. */
  reconciliation: ProviderReconciliationRecord;
}

export const PROVIDER_ACCOUNTING_META: Record<SupportedProvider, ProviderAccountingMeta> = {
  codex: {
    provider: "codex",
    verified: true,
    provisional: false,
    reasoningIncludedInOutput: true,
    reconciliation: {
      status: "verified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Reconciled against live Codex session counters including input, cached input, output, and reasoning.",
    },
  },
  pi: {
    provider: "pi",
    verified: false,
    provisional: true,
    reasoningIncludedInOutput: null,
    reconciliation: {
      status: "unverified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Not yet reconciled against a live consented session; reasoning overlap with output remains unknown.",
    },
  },
  devin: {
    provider: "devin",
    verified: false,
    provisional: true,
    reasoningIncludedInOutput: null,
    reconciliation: {
      status: "unverified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Field presence observed only; pending live consented session reconciliation.",
    },
  },
  antigravity: {
    provider: "antigravity",
    verified: false,
    provisional: true,
    reasoningIncludedInOutput: null,
    reconciliation: {
      status: "unverified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Follows separate-reads convention; provisional until independently reconciled.",
    },
  },
  claude: {
    provider: "claude",
    verified: false,
    provisional: true,
    reasoningIncludedInOutput: null,
    reconciliation: {
      status: "unverified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Fixture-only adapter; pending real completed session reconciliation.",
    },
  },
  grok: {
    provider: "grok",
    verified: false,
    provisional: true,
    reasoningIncludedInOutput: null,
    reconciliation: {
      status: "unverified",
      parserVersion: PROFILE_USAGE_PARSER_VERSION,
      note: "Fixture-only adapter; inclusive input split remains provisional.",
    },
  },
};

export interface ProfileUsageUnit {
  /** Stable unit identity: provider + validated session + source-native ID. */
  id: string;
  provider: SupportedProvider;
  sessionId: string;
  model: string;
  timestamp: number;
  turnId: string | null;
  /** Optional pseudonymous pre-keyed turn reference carried across sanitized checkpoints (never raw ID). */
  turnKey?: string | null;
  turnInferred: boolean;
  /** Total input I = N + C. */
  input: number | null;
  /** Cache read C. */
  cacheRead: number | null;
  /** Non-read input N (= I - C for inclusive; fresh + W for separate with writes; fresh otherwise). */
  nonReadInput: number | null;
  /** Cache write W (displayed separately when documented/reconciled; never double-counted). */
  cacheWrite: number | null;
  /** Output O. */
  output: number | null;
  /** Reasoning R (shown within output only when inclusion established and R <= O). */
  reasoning: number | null;
  /** Native reported cost in USD, if present. */
  totalCostUsd: number | null;
  /** True when the unit's accounting formula is provisional. */
  provisional: boolean;
  /** Diagnostic flags (e.g. missing_last_usage, inconsistent_cache_exceeds_input, gap_after_reset). */
  diagnosticFlags: string[];
}

export interface ProfileUsageTurnInterval {
  turnId: string;
  startMs: number;
  endMs: number;
  label?: string;
}

export interface ProfileUsageResumeState {
  fileGen: string;
  boundaryDigest: string;
  size: number;
  modified: number;
  offset: number;
  skippingLine: boolean;
  oversize: number;
  lineSeq: number;
  /** Carried parser state for streaming stateful providers (Codex cumulative counters, Antigravity lastModel). */
  codex?: {
    model: string;
    parserVersion?: string;
    currentTurnId: string | null;
    currentTurnKey?: string | null;
    awaitingTurnContext?: boolean;
    turnHasGap?: boolean;
    previous?: {
      input: number | null;
      cached: number | null;
      output: number | null;
      reasoning: number | null;
      cacheWrite: number | null;
    };
    missingIntervals: number;
  };
  antigravity?: {
    lastModel: string;
  };
}

export interface ProfileUsageOptions {
  /** Optional override for provider log roots (primarily for tests/fixtures). */
  roots?: Partial<Record<SupportedProvider, string>> & { codexArchive?: string };
  /** When true, treat `roots` as an exclusive allowlist without falling back to `defaultRoots`. */
  strictRoots?: boolean;
  /** Optional completed turn intervals on a trusted shared clock for inferred turn attribution. */
  turnIntervals?: readonly ProfileUsageTurnInterval[];
  /** Optional byte offset cursor for resuming large native log reads (> 16 MiB). */
  byteOffset?: number;
  /** Optional max bytes to read per call (defaults to 16 MiB). */
  maxBytes?: number;
  /** Optional carried parser state when resuming from a prior truncated read. */
  resumeState?: ProfileUsageResumeState;
  /** Previously parsed units to merge with newly read units on resume. */
  priorUnits?: readonly ProfileUsageUnit[];
}

export interface ProfileUsage {
  provider: SupportedProvider;
  sessionId: string;
  status: CapabilityStatus;
  parserVersion: string;
  verified: boolean;
  provisional: boolean;
  reason: string | null;
  asOf: string;
  unitCount: number;
  units: ProfileUsageUnit[];
  sessionTotals: AccountingTotals;
  unassignedSubtotal: AccountingTotals | null;
  byModel: ModelConsumption[];
  byTurn: TurnConsumption[];
  warnings: ProfileWarning[];
  /** Non-null when native log exceeded maxBytes and more data remains. */
  nextByteOffset: number | null;
  bytesRead: number;
  truncated: boolean;
  /** Missing intervals newly observed in this read pass (excludes prior-pass historical gaps). */
  newMissingIntervals?: number;
  /** Opaque state to resume bounded reads from nextByteOffset without losing cumulative baselines. */
  resumeState?: ProfileUsageResumeState;
}
