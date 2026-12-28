import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { canonicalizeModelForProvider } from "../shared/analytics";
import type { ProfileUsageResumeState } from "../shared/profile-usage";
import { providerIds } from "../shared/providers";
import type { SupportedProvider } from "../shared/providers";
import { readAllDevinSqliteUnits, readProfileUsage } from "./profile-usage";
import { defaultRoots, serverProviders } from "./providers";
import type { AnalyticsStore } from "./analytics-store";

export type ProviderRoots = Partial<Record<SupportedProvider, string>> & { codexArchive?: string };

export interface ReconcileCursorState {
  lastVisited: Map<SupportedProvider, string | null>;
  clear(): void;
}

export function createReconcileCursorState(): ReconcileCursorState {
  const lastVisited = new Map<SupportedProvider, string | null>();
  return {
    lastVisited,
    clear() {
      lastVisited.clear();
    },
  };
}

export interface ReconcileOptions {
  roots?: ProviderRoots;
  maxFilesPerPass?: number;
  maxBytesPerFile?: number;
  maxDiscoveredPerProvider?: number;
  cursorState?: ReconcileCursorState;
}

export interface ReconcileResult {
  filesScanned: number;
  unitsWritten: number;
  truncatedFiles: number;
  oversizeFiles: number;
  skippedPreConsent: number;
}

const DEFAULT_MAX_FILES = 40;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB per file per pass to keep daemon responsive
const DEFAULT_MAX_DISCOVERED_PER_PROVIDER = 500;
const MAX_DIR_DEPTH = 6;

/** Extract a provider-compatible sessionId from a discovered native log path. */
export function inferSessionIdFromPath(provider: SupportedProvider, filePath: string): string | null {
  const base = basename(filePath);
  if (provider === "codex") {
    const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(base);
    if (uuidMatch) return uuidMatch[1];
    const dashMatch = /-([a-zA-Z0-9._-]+)\.jsonl$/.exec(base);
    if (dashMatch) return dashMatch[1];
    return base.endsWith(".jsonl") ? base.slice(0, -6) : null;
  }
  if (provider === "claude") {
    return base.endsWith(".jsonl") ? base.slice(0, -6) : null;
  }
  if (provider === "pi") {
    const idx = base.lastIndexOf("_");
    if (idx >= 0 && base.endsWith(".jsonl")) return base.slice(idx + 1, -6);
    return base.endsWith(".jsonl") ? base.slice(0, -6) : null;
  }
  if (provider === "grok") {
    return basename(dirname(filePath)) || null;
  }
  if (provider === "antigravity") {
    return basename(dirname(dirname(dirname(filePath)))) || null;
  }
  return null;
}

const cmpCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

async function* walkProviderFiles(
  directory: string,
  provider: SupportedProvider,
  signal: AbortSignal,
  budget: { remaining: number; hitCap: boolean },
  afterPath: string | null,
  depth = 0,
): AsyncGenerator<string> {
  if (signal.aborted || depth > MAX_DIR_DEPTH) return;
  const spec = serverProviders[provider];
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return [];
    throw error;
  });
  // Compare directory prefixes as they appear in the cursor, including the separator.
  const sortKey = (entry: (typeof entries)[number]) => entry.isDirectory() ? entry.name + sep : entry.name;
  entries.sort((a, b) => cmpCodeUnit(sortKey(a), sortKey(b)));
  for (const entry of entries) {
    if (signal.aborted) return;
    if (budget.remaining <= 0) {
      budget.hitCap = true;
      return;
    }
    if (entry.isSymbolicLink()) continue;
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      const prefix = full + sep;
      if (afterPath && prefix < afterPath && !afterPath.startsWith(prefix)) continue;
      yield* walkProviderFiles(full, provider, signal, budget, afterPath, depth + 1);
    } else if (entry.isFile()) {
      const matched = spec.fileMatch ? spec.fileMatch(entry.name) : entry.name.endsWith(".jsonl");
      if (!matched) continue;
      if (afterPath && full <= afterPath) continue;
      budget.remaining -= 1;
      yield full;
    }
  }
}

/**
 * Bounded, fair incremental reconciliation across local provider logs.
 * - Never modifies source logs.
 * - Never opens files with mtime < max(consentGrantedAt, cutoffAt).
 * - Bounds directory traversal and per-provider file budget so oversized files never starve later files/providers.
 * - Persists checkpoints for ok, partial, and oversize files so unchanged oversized files are skipped on future passes.
 * - Aborts immediately when `signal` is aborted (pause or shutdown).
 */
export async function reconcileLocalProviders(
  store: AnalyticsStore,
  signal: AbortSignal,
  options: ReconcileOptions = {},
): Promise<ReconcileResult> {
  const result: ReconcileResult = {
    filesScanned: 0,
    unitsWritten: 0,
    truncatedFiles: 0,
    oversizeFiles: 0,
    skippedPreConsent: 0,
  };

  const ctrl = await store.getControlState();
  if (!ctrl.consentGrantedAt || !ctrl.recordingEnabled || signal.aborted) {
    return result;
  }
  const consentAt = Math.max(ctrl.consentGrantedAt, ctrl.cutoffAt ?? 0);
  const roots = (options.roots ?? defaultRoots) as Partial<Record<SupportedProvider, string>> & {
    codexArchive?: string;
  };
  const maxFiles = Math.max(1, options.maxFilesPerPass ?? DEFAULT_MAX_FILES);
  const maxBytes = Math.max(4096, options.maxBytesPerFile ?? DEFAULT_MAX_BYTES);
  const maxDiscovered = Math.max(10, options.maxDiscoveredPerProvider ?? DEFAULT_MAX_DISCOVERED_PER_PROVIDER);

  const activeProviders = providerIds.filter((p) => Boolean(roots[p] && serverProviders[p].kind));
  const perProviderCap = activeProviders.length > 0 ? Math.max(4, Math.ceil(maxFiles / activeProviders.length)) : maxFiles;

  for (const provider of activeProviders) {
    if (signal.aborted || result.filesScanned >= maxFiles) break;
    const spec = serverProviders[provider];
    const root = roots[provider]!;
    let providerScanned = 0;

    // Single-file SQLite provider (Devin) — reuses identical `devin:<sessionId>:<msgId>` unit IDs
    if (spec.singleFile) {
      try {
        const lst = await lstat(root);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        if (lst.mtimeMs < consentAt) {
          result.skippedPreConsent += 1;
          continue;
        }
        const ckpt = await store.getCheckpoint(provider, root);
        if (ckpt && ckpt.fileSize === lst.size && ckpt.fileMtimeMs === Math.floor(lst.mtimeMs)) {
          continue;
        }
        result.filesScanned += 1;
        providerScanned += 1;
        const allUnits = readAllDevinSqliteUnits(root);
        if (signal.aborted) break;
        const eligible = allUnits.filter((u) => u.timestamp >= consentAt);
        const bySession = new Map<string, { model: string; maxTs: number }>();
        for (const u of eligible) {
          const prev = bySession.get(u.sessionId);
          if (!prev || u.timestamp > prev.maxTs) bySession.set(u.sessionId, { model: u.model, maxTs: u.timestamp });
        }
        for (const [sessId, meta] of bySession) {
          await store.upsertSession({
            rawSessionId: sessId,
            rawWorkspaceId: null,
            agentRole: "standalone_cli",
            isBackground: false,
            provider,
            model: meta.model,
            sourceKind: "standalone_cli",
            activityMs: meta.maxTs,
            coverage: "partial",
            provisional: true,
          });
        }
        result.unitsWritten += await store.upsertUsageUnits(
          eligible.map((u) => ({
            rawUnitId: u.id,
            rawSessionId: u.sessionId,
            rawWorkspaceId: null,
            rawTurnId: u.turnId && !u.turnInferred ? u.turnId : null,
            provider,
            model: u.model,
            timestampMs: u.timestamp,
            inputTokens: u.input,
            cacheReadTokens: u.cacheRead,
            cacheWriteTokens: u.cacheWrite,
            nonReadInputTokens: u.nonReadInput,
            outputTokens: u.output,
            reasoningTokens: u.reasoning,
            reportedCostUsd: u.totalCostUsd,
            provisional: u.provisional,
            source: "provider_reconcile" as const,
            coverage: "complete" as const,
            diagnosticFlags: u.diagnosticFlags,
          })),
        );
        await store.saveCheckpoint(provider, root, {
          fileSize: lst.size,
          fileMtimeMs: Math.floor(lst.mtimeMs),
          byteOffset: lst.size,
          resumeStateJson: null,
          status: "ok",
        });
      } catch {
        // Provider unavailable or unreadable; do not block other providers.
      }
      continue;
    }

    // Bounded fair discovery per provider, preserving cursor across passes so >500 files all get visited.
    const discoveredPaths: string[] = [];
    const cursorState = options.cursorState;
    const afterPath = cursorState?.lastVisited.get(provider) ?? null;
    const budget = { remaining: maxDiscovered, hitCap: false };
    if (spec.sessionSubpath) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => cmpCodeUnit(join(root, a.name, spec.sessionSubpath!), join(root, b.name, spec.sessionSubpath!)));
      for (const entry of entries) {
        if (signal.aborted) break;
        if (budget.remaining <= 0) {
          budget.hitCap = true;
          break;
        }
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const full = join(root, entry.name, spec.sessionSubpath);
        if (afterPath && full <= afterPath) continue;
        budget.remaining -= 1;
        discoveredPaths.push(full);
      }
    } else {
      const dirs = provider === "codex" && roots.codexArchive ? [root, roots.codexArchive] : [root];
      dirs.sort(cmpCodeUnit);
      for (const dir of dirs) {
        for await (const filePath of walkProviderFiles(dir, provider, signal, budget, afterPath)) {
          if (signal.aborted) break;
          discoveredPaths.push(filePath);
        }
      }
    }
    // Stat & filter pre-consent / already-checkpointed unchanged files BEFORE counting against per-pass budget
    const actionable: Array<{ filePath: string; size: number; mtimeMs: number; ckpt: Awaited<ReturnType<AnalyticsStore["getCheckpoint"]>> }> = [];
    for (const filePath of discoveredPaths) {
      if (signal.aborted) break;
      let info;
      try {
        const lst = await lstat(filePath);
        if (lst.isSymbolicLink() || !lst.isFile()) continue;
        info = await stat(filePath);
      } catch {
        continue;
      }

      if (info.mtimeMs < consentAt) {
        result.skippedPreConsent += 1;
        continue;
      }

      const ckpt = await store.getCheckpoint(provider, filePath);
      if (
        ckpt &&
        ckpt.fileSize === info.size &&
        ckpt.fileMtimeMs === Math.floor(info.mtimeMs) &&
        ((ckpt.status === "ok" && ckpt.byteOffset >= info.size) || ckpt.status === "oversize")
      ) {
        continue;
      }

      // Fast-path unchanged oversized Grok files: checkpoint & record coverage gap without starving normal files!
      if (provider === "grok" && info.size > maxBytes) {
        result.oversizeFiles += 1;
        await store.recordCoverageGap("oversize_native_file", 1, Math.floor(info.mtimeMs));
        await store.saveCheckpoint(provider, filePath, {
          fileSize: info.size,
          fileMtimeMs: Math.floor(info.mtimeMs),
          byteOffset: 0,
          resumeStateJson: null,
          status: "oversize",
        });
        continue;
      }

      actionable.push({ filePath, size: info.size, mtimeMs: info.mtimeMs, ckpt });
    }

    // Process in deterministic raw code-unit order and advance cursor ONLY to the last file actually processed
    // so capping `maxFilesPerPass` never skips discovered-but-unscanned files!
    let lastProcessedPath: string | null = null;
    let hitScanCap = false;

    for (const item of actionable) {
      if (signal.aborted) break;
      if (result.filesScanned >= maxFiles || providerScanned >= perProviderCap) {
        hitScanCap = true;
        break;
      }
      const { filePath, size, mtimeMs, ckpt } = item;
      lastProcessedPath = filePath;
      const sessionId = inferSessionIdFromPath(provider, filePath);
      if (!sessionId) continue;

      let resumeState: ProfileUsageResumeState | undefined;
      if (ckpt?.resumeStateJson) {
        try {
          resumeState = JSON.parse(ckpt.resumeStateJson) as ProfileUsageResumeState;
        } catch {
          resumeState = undefined;
        }
      }

      result.filesScanned += 1;
      providerScanned += 1;
      try {
        const usage = await readProfileUsage(provider, sessionId, signal, {
          roots,
          strictRoots: true,
          byteOffset: ckpt?.byteOffset ?? 0,
          maxBytes,
          resumeState,
        });
        if (signal.aborted) break;

        const newMissing = usage.newMissingIntervals ?? 0;
        const unitIsPartial = (u: (typeof usage.units)[number]) =>
          usage.truncated ||
          u.input === null ||
          u.output === null ||
          u.diagnosticFlags.some(
            (f) =>
              f === "missing_interval_in_turn" ||
              f === "gap_after_reset" ||
              f === "resumed_session_prior_history_excluded" ||
              f === "inconsistent_cache_exceeds_input" ||
              f.startsWith("non_monotone_") ||
              f.startsWith("missing_baseline_"),
          );
        const hasPassGap = usage.truncated || newMissing > 0;
        if (newMissing > 0 && mtimeMs >= consentAt) {
          await store.recordCoverageGap("native_usage_gap", newMissing, Math.floor(mtimeMs));
        }

        const eligibleUnits = usage.units.filter((u) => u.timestamp >= consentAt);
        if (eligibleUnits.length > 0) {
          const latest = eligibleUnits[eligibleUnits.length - 1];
          const sessionPartial = hasPassGap || eligibleUnits.some((u) => unitIsPartial(u));
          await store.upsertSession({
            rawSessionId: sessionId,
            rawWorkspaceId: null,
            agentRole: "standalone_cli",
            isBackground: false,
            provider,
            model: canonicalizeModelForProvider(provider, latest.model || "unknown"),
            sourceKind: "standalone_cli",
            activityMs: latest.timestamp,
            coverage: sessionPartial ? "partial" : "complete",
            provisional: usage.provisional,
            incompleteReason: usage.truncated
              ? "bounded_reconcile_truncated"
              : newMissing > 0
                ? "native_usage_gap"
                : null,
          });
          result.unitsWritten += await store.upsertUsageUnits(
            eligibleUnits.map((u) => ({
              rawUnitId: u.id,
              rawSessionId: u.sessionId,
              rawWorkspaceId: null,
              rawTurnId: u.turnId && !u.turnInferred ? u.turnId : null,
              prekeyedTurnKey: !u.turnId && u.turnKey && !u.turnInferred ? u.turnKey : null,
              provider: u.provider,
              model: canonicalizeModelForProvider(u.provider, u.model),
              timestampMs: u.timestamp,
              inputTokens: u.input,
              cacheReadTokens: u.cacheRead,
              cacheWriteTokens: u.cacheWrite,
              nonReadInputTokens: u.nonReadInput,
              outputTokens: u.output,
              reasoningTokens: u.reasoning,
              reportedCostUsd: u.totalCostUsd,
              provisional: u.provisional,
              source: "provider_reconcile" as const,
              coverage: unitIsPartial(u) ? ("partial" as const) : ("complete" as const),
              diagnosticFlags: u.diagnosticFlags,
            })),
          );
        } else if (hasPassGap && mtimeMs >= consentAt) {
          await store.upsertSession({
            rawSessionId: sessionId,
            rawWorkspaceId: null,
            agentRole: "standalone_cli",
            isBackground: false,
            provider,
            model: "unknown",
            sourceKind: "standalone_cli",
            activityMs: Math.floor(mtimeMs),
            coverage: "partial",
            provisional: usage.provisional,
            incompleteReason: usage.truncated ? "bounded_reconcile_truncated" : "native_usage_gap",
          });
        }

        if (usage.truncated) result.truncatedFiles += 1;
        await store.saveCheckpoint(provider, filePath, {
          fileSize: size,
          fileMtimeMs: Math.floor(mtimeMs),
          byteOffset: usage.nextByteOffset ?? size,
          resumeStateJson: usage.resumeState ? JSON.stringify(usage.resumeState) : null,
          status: hasPassGap ? "partial" : "ok",
          rawSessionId: sessionId,
        });
      } catch {
        // Do not abort whole pass on single unreadable file.
      }
    }

    if (cursorState) {
      if (hitScanCap && lastProcessedPath) {
        cursorState.lastVisited.set(provider, lastProcessedPath);
      } else if (budget.hitCap && discoveredPaths.length > 0) {
        cursorState.lastVisited.set(provider, discoveredPaths[discoveredPaths.length - 1]);
      } else {
        cursorState.lastVisited.set(provider, null);
      }
    }
  }

  return result;
}
