import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { PROFILE_DEFAULT_WINDOW_DAYS, taskLabelRecordSchema, taskOutcomes } from "../shared/profiler";
import type { TaskLabelRecord } from "../shared/profiler";
import type { PersistedTraceSummary, TraceStepSummary } from "../shared/profiler-automation";
import type { ComparisonTaskSample } from "../shared/profiler-comparisons";

const persistedStepSchema = z.object({
  signature: z.string().max(400),
  toolFamily: z.string().max(80),
  operation: z.string().max(120),
  slots: z.array(z.string().max(80)).max(32),
  resultShape: z.string().max(40),
  argTokens: z.number().int().min(0),
  returnTokens: z.number().int().min(0),
  hasStructuredDependency: z.boolean(),
  sharedSlots: z.array(z.string().max(40)).max(32),
});

const persistedTraceSchema = z.object({
  workspaceKey: z.string().min(8).max(128),
  sessionKey: z.string().min(8).max(128),
  recordedAt: z.string(),
  steps: z.array(persistedStepSchema).max(200),
});

const persistedSampleSchema = z.object({
  workspaceKey: z.string().min(8).max(128),
  sessionKey: z.string().min(8).max(128),
  taskClass: z.string().min(1).max(120),
  workflowVersion: z.string().min(1).max(80),
  outcome: z.enum(taskOutcomes),
  workloadBand: z.string().min(1).max(80),
  provider: z.string().min(1).max(60),
  model: z.string().min(1).max(120),
  scope: z.string().min(1).max(60),
  accountingComplete: z.boolean(),
  provisional: z.boolean(),
  inputTokens: z.number().int().min(0).nullable(),
  cacheReadTokens: z.number().int().min(0).nullable(),
  nonReadInputTokens: z.number().int().min(0).nullable(),
  outputTokens: z.number().int().min(0).nullable(),
  totalCostUsd: z.number().finite().min(0).nullable(),
  costScope: z.string().max(60).nullable(),
  elapsedMs: z.number().int().min(0).nullable(),
  retries: z.number().int().min(0),
  requiredChecksPassed: z.boolean().nullable(),
  recordedAt: z.string(),
});

const storePayloadSchema = z.object({
  version: z.literal(1),
  optInWorkspaces: z.array(z.string()),
  traces: z.array(persistedTraceSchema),
  taskLabels: z.array(taskLabelRecordSchema),
  samples: z.array(persistedSampleSchema),
});

type StorePayload = z.infer<typeof storePayloadSchema>;

const emptyPayload = (): StorePayload => ({
  version: 1,
  optInWorkspaces: [],
  traces: [],
  taskLabels: [],
  samples: [],
});

export interface ProfilerStoreOptions {
  directory?: string;
  keyDirectory?: string;
  windowDays?: number;
  now?: () => number;
  signal?: AbortSignal;
}

export interface ProfilerStore {
  isPersistenceAvailable(): Promise<boolean>;
  keyForWorkspace(rawWorkspaceId: string): Promise<string>;
  keyForSession(rawSessionId: string): Promise<string>;
  isOptIn(rawWorkspaceId: string): Promise<boolean>;
  setConsent(rawWorkspaceId: string, optIn: boolean): Promise<{ optInEnabled: boolean; persistenceAvailable: boolean; deletedSummaries: number }>;
  recordTraces(rawWorkspaceId: string, rawSessionId: string, traces: readonly PersistedTraceSummary[]): Promise<boolean>;
  getTraces(rawWorkspaceId: string): Promise<PersistedTraceSummary[]>;
  saveTaskLabel(rawWorkspaceId: string, rawSessionId: string, label: Omit<TaskLabelRecord, "workspaceKey" | "sessionKey">, sample?: Omit<ComparisonTaskSample, "workspaceKey" | "sessionKey">): Promise<{ saved: boolean; label: TaskLabelRecord | null; reason: string | null }>;
  getTaskLabels(rawWorkspaceId: string): Promise<TaskLabelRecord[]>;
  getSamples(rawWorkspaceId: string): Promise<ComparisonTaskSample[]>;
  deleteData(rawWorkspaceId: string, scope: "workspace" | "all"): Promise<{ deleted: boolean; rotatedKey: boolean; clearedRecords: number }>;
}

/** Strip in-session eventIds before persisting any trace step. */
function sanitizeSteps(steps: readonly TraceStepSummary[]): Array<Omit<TraceStepSummary, "eventId">> {
  return steps.slice(0, 200).map((s) => ({
    signature: s.signature.slice(0, 400),
    toolFamily: s.toolFamily.slice(0, 80),
    operation: s.operation.slice(0, 120),
    slots: s.slots.slice(0, 32).map((slot) => slot.slice(0, 80)),
    resultShape: s.resultShape.slice(0, 40),
    argTokens: Math.max(0, Math.floor(s.argTokens)),
    returnTokens: Math.max(0, Math.floor(s.returnTokens)),
    hasStructuredDependency: Boolean(s.hasStructuredDependency),
    sharedSlots: s.sharedSlots.slice(0, 32).map((slot) => slot.slice(0, 40)),
  }));
}

export function createProfilerStore(options: ProfilerStoreOptions = {}): ProfilerStore {
  const baseDir = options.directory ?? join(homedir(), ".cache", "paseo-token-monitor-plugins", "profiler");
  const keyDir = options.keyDirectory ?? join(baseDir, ".keys");
  const dataPath = join(baseDir, "summaries.v1.json");
  const keyPath = join(keyDir, "hmac.key");
  const windowMs = (options.windowDays ?? PROFILE_DEFAULT_WINDOW_DAYS) * 24 * 60 * 60 * 1000;
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;

  let persistenceAvailable: boolean | null = null;
  let hmacKey: Buffer | null = null;
  let memoryFallbackKey: Buffer = randomBytes(32);
  // Serialize the entire read-modify-write operation, including expiry purges.
  let pending = Promise.resolve();
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = pending.then(operation);
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  const checkNotSymlink = async (target: string): Promise<void> => {
    try {
      const st = await lstat(target);
      if (st.isSymbolicLink()) {
        throw new Error("Refusing to access symlinked profiler storage.");
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw error;
    }
  };

  const ensureKey = async (create = false): Promise<{ key: Buffer; persistent: boolean }> => {
    if (hmacKey && persistenceAvailable === true) return { key: hmacKey, persistent: true };
    if (persistenceAvailable === false) return { key: memoryFallbackKey, persistent: false };
    try {
      await checkNotSymlink(baseDir);
      await checkNotSymlink(keyDir);
      await checkNotSymlink(keyPath);
      try {
        const existing = await readFile(keyPath);
        if (existing.length >= 32) {
          hmacKey = existing;
          persistenceAvailable = true;
          return { key: hmacKey, persistent: true };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      if (!create) return { key: memoryFallbackKey, persistent: false };
      await mkdir(baseDir, { recursive: true, mode: 0o700 });
      await mkdir(keyDir, { recursive: true, mode: 0o700 });
      const fresh = randomBytes(32);
      const tmp = `${keyPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, fresh, { mode: 0o600, signal });
        await rename(tmp, keyPath);
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
      hmacKey = fresh;
      persistenceAvailable = true;
      return { key: hmacKey, persistent: true };
    } catch {
      persistenceAvailable = false;
      hmacKey = null;
      return { key: memoryFallbackKey, persistent: false };
    }
  };

  const keyedDigest = async (namespace: string, raw: string): Promise<string> => {
    const { key } = await ensureKey();
    return createHmac("sha256", key).update(`${namespace}:${raw}`).digest("hex").slice(0, 32);
  };

  const purgeExpired = (payload: StorePayload): { payload: StorePayload; changed: boolean } => {
    const cutoff = now() - windowMs;
    const keepTime = (iso: string) => {
      const ts = Date.parse(iso);
      return Number.isFinite(ts) && ts >= cutoff;
    };
    const traces = payload.traces.filter((t) => keepTime(t.recordedAt));
    const taskLabels = payload.taskLabels.filter((l) => keepTime(l.updatedAt));
    const samples = payload.samples.filter((s) => keepTime(s.recordedAt));
    const changed =
      traces.length !== payload.traces.length ||
      taskLabels.length !== payload.taskLabels.length ||
      samples.length !== payload.samples.length;
    return {
      payload: { ...payload, traces, taskLabels, samples },
      changed,
    };
  };

  const readPayload = async (): Promise<{ payload: StorePayload; persistent: boolean }> => {
    const { persistent } = await ensureKey();
    if (!persistent) return { payload: emptyPayload(), persistent: false };
    try {
      await checkNotSymlink(dataPath);
      const raw = await readFile(dataPath, "utf8");
      const parsed = storePayloadSchema.parse(JSON.parse(raw));
      const { payload, changed } = purgeExpired(parsed);
      if (changed) {
        await writePayload(payload);
      }
      return { payload, persistent: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { payload: emptyPayload(), persistent: true };
      }
      persistenceAvailable = false;
      return { payload: emptyPayload(), persistent: false };
    }
  };

  const writePayload = async (payload: StorePayload): Promise<boolean> => {
    const { persistent } = await ensureKey();
    if (!persistent || signal?.aborted) return false;
    try {
      await checkNotSymlink(dataPath);
      const tmp = `${dataPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(payload), { mode: 0o600, signal });
        if (signal?.aborted) return false;
        await rename(tmp, dataPath);
        return true;
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    } catch {
      persistenceAvailable = false;
      return false;
    }
  };

  const rotateKey = async (): Promise<boolean> => {
    memoryFallbackKey = randomBytes(32);
    const { persistent } = await ensureKey();
    if (!persistent || signal?.aborted) return false;
    try {
      const fresh = randomBytes(32);
      const tmp = `${keyPath}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, fresh, { mode: 0o600, signal });
        await rename(tmp, keyPath);
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
      hmacKey = fresh;
      return true;
    } catch {
      persistenceAvailable = false;
      return false;
    }
  };

  // Absence is safe to report only when both files are confirmed missing.
  const absent = async (path: string) => {
    try {
      await lstat(path);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  };
  const neverSaved = async () => await absent(keyPath) && await absent(dataPath);

  const operations: ProfilerStore = {
    async isPersistenceAvailable() {
      await ensureKey();
      return persistenceAvailable !== false;
    },

    async keyForWorkspace(rawWorkspaceId: string) {
      return keyedDigest("ws", rawWorkspaceId);
    },

    async keyForSession(rawSessionId: string) {
      return keyedDigest("sess", rawSessionId);
    },

    async isOptIn(rawWorkspaceId: string) {
      const { payload, persistent } = await readPayload();
      if (!persistent) return false;
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      return payload.optInWorkspaces.includes(wsKey);
    },

    async setConsent(rawWorkspaceId: string, optIn: boolean) {
      if (optIn) await ensureKey(true);
      const { payload, persistent } = await readPayload();
      if (!persistent) {
        if (!optIn && await neverSaved()) return { optInEnabled: false, persistenceAvailable: true, deletedSummaries: 0 };
        if (!optIn) throw new Error("Could not revoke consent or verify deletion. Storage is unavailable.");
        return { optInEnabled: false, persistenceAvailable: false, deletedSummaries: 0 };
      }
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (optIn) {
        if (!payload.optInWorkspaces.includes(wsKey)) {
          payload.optInWorkspaces.push(wsKey);
        }
        const saved = await writePayload(payload);
        return { optInEnabled: saved, persistenceAvailable: saved, deletedSummaries: 0 };
      }
      // Opt-out: remove consent AND delete all saved summaries for this workspace (A12).
      const before = payload.traces.length + payload.taskLabels.length + payload.samples.length;
      payload.optInWorkspaces = payload.optInWorkspaces.filter((k) => k !== wsKey);
      payload.traces = payload.traces.filter((t) => t.workspaceKey !== wsKey);
      payload.taskLabels = payload.taskLabels.filter((l) => l.workspaceKey !== wsKey);
      payload.samples = payload.samples.filter((s) => s.workspaceKey !== wsKey);
      const after = payload.traces.length + payload.taskLabels.length + payload.samples.length;
      if (!await writePayload(payload)) throw new Error("Could not revoke profiler consent.");
      return { optInEnabled: false, persistenceAvailable: true, deletedSummaries: before - after };
    },

    async recordTraces(rawWorkspaceId: string, rawSessionId: string, traces: readonly PersistedTraceSummary[]) {
      const { payload, persistent } = await readPayload();
      if (!persistent) return false;
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (!payload.optInWorkspaces.includes(wsKey)) return false;
      const sessKey = await keyedDigest("sess", rawSessionId);

      // Replace previous snapshot for this (wsKey, sessKey) to stay idempotent.
      payload.traces = payload.traces.filter((t) => !(t.workspaceKey === wsKey && t.sessionKey === sessKey));
      for (const trace of traces) {
        const sanitized = sanitizeSteps(trace.steps);
        if (sanitized.length < 2) continue;
        payload.traces.push({
          workspaceKey: wsKey,
          sessionKey: sessKey,
          recordedAt: trace.recordedAt,
          steps: sanitized,
        });
      }
      return writePayload(payload);
    },

    async getTraces(rawWorkspaceId: string) {
      const { payload, persistent } = await readPayload();
      if (!persistent) return [];
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (!payload.optInWorkspaces.includes(wsKey)) return [];
      return payload.traces.filter((t) => t.workspaceKey === wsKey);
    },

    async saveTaskLabel(rawWorkspaceId, rawSessionId, labelInput, sampleInput) {
      const { payload, persistent } = await readPayload();
      if (!persistent) {
        return { saved: false, label: null, reason: "Private local storage is unavailable." };
      }
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (!payload.optInWorkspaces.includes(wsKey)) {
        return { saved: false, label: null, reason: "Workspace opt-in is required before saving task labels." };
      }
      const sessKey = await keyedDigest("sess", rawSessionId);
      const linkedKeys = await Promise.all(
        (labelInput.linkedChildSessionKeys ?? []).map((child) => keyedDigest("sess", child)),
      );
      const selected = new Set([sessKey, ...linkedKeys]);
      if (payload.taskLabels.some(label => label.workspaceKey === wsKey && label.sessionKey !== sessKey &&
          [label.sessionKey, ...label.linkedChildSessionKeys].some(key => selected.has(key)))) {
        return { saved: false, label: null, reason: "A selected session already belongs to another sample." };
      }
      const record: TaskLabelRecord = taskLabelRecordSchema.parse({
        ...labelInput,
        workspaceKey: wsKey,
        sessionKey: sessKey,
        linkedChildSessionKeys: linkedKeys,
      });

      payload.taskLabels = payload.taskLabels.filter((l) => !(l.workspaceKey === wsKey && l.sessionKey === sessKey));
      payload.taskLabels.push(record);

      if (sampleInput) {
        const sample = persistedSampleSchema.parse({
          ...sampleInput,
          workspaceKey: wsKey,
          sessionKey: sessKey,
        });
        payload.samples = payload.samples.filter(
          (s) => !(s.workspaceKey === wsKey && s.sessionKey === sessKey),
        );
        payload.samples.push(sample);
      }

      const saved = await writePayload(payload);
      return { saved, label: saved ? record : null, reason: saved ? null : "Failed to persist task label." };
    },

    async getTaskLabels(rawWorkspaceId: string) {
      const { payload, persistent } = await readPayload();
      if (!persistent) return [];
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (!payload.optInWorkspaces.includes(wsKey)) return [];
      return payload.taskLabels.filter((l) => l.workspaceKey === wsKey);
    },

    async getSamples(rawWorkspaceId: string) {
      const { payload, persistent } = await readPayload();
      if (!persistent) return [];
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      if (!payload.optInWorkspaces.includes(wsKey)) return [];
      return payload.samples.filter((s) => s.workspaceKey === wsKey);
    },

    async deleteData(rawWorkspaceId: string, scope: "workspace" | "all") {
      const { payload, persistent } = await readPayload();
      if (!persistent) {
        if (await neverSaved()) return { deleted: true, rotatedKey: false, clearedRecords: 0 };
        throw new Error("Could not verify deletion of saved summaries.");
      }
      if (scope === "all") {
        const cleared = payload.traces.length + payload.taskLabels.length + payload.samples.length;
        await rm(dataPath, { force: true });
        const rotated = await rotateKey();
        return { deleted: true, rotatedKey: rotated, clearedRecords: cleared };
      }
      const wsKey = await keyedDigest("ws", rawWorkspaceId);
      const before = payload.traces.length + payload.taskLabels.length + payload.samples.length;
      payload.optInWorkspaces = payload.optInWorkspaces.filter((k) => k !== wsKey);
      payload.traces = payload.traces.filter((t) => t.workspaceKey !== wsKey);
      payload.taskLabels = payload.taskLabels.filter((l) => l.workspaceKey !== wsKey);
      payload.samples = payload.samples.filter((s) => s.workspaceKey !== wsKey);
      const after = payload.traces.length + payload.taskLabels.length + payload.samples.length;
      if (!await writePayload(payload)) throw new Error("Could not verify deletion of saved summaries.");
      // Rotate key when no other workspaces remain opted in so deleted digests cannot be re-derived.
      const rotated = payload.optInWorkspaces.length === 0 ? await rotateKey() : false;
      return { deleted: true, rotatedKey: rotated, clearedRecords: before - after };
    },
  };
  return {
    isPersistenceAvailable: (...args) => serial(() => operations.isPersistenceAvailable(...args)),
    keyForWorkspace: (...args) => serial(() => operations.keyForWorkspace(...args)),
    keyForSession: (...args) => serial(() => operations.keyForSession(...args)),
    isOptIn: (...args) => serial(() => operations.isOptIn(...args)),
    setConsent: (...args) => serial(() => operations.setConsent(...args)),
    recordTraces: (...args) => serial(() => operations.recordTraces(...args)),
    getTraces: (...args) => serial(() => operations.getTraces(...args)),
    saveTaskLabel: (...args) => serial(() => operations.saveTaskLabel(...args)),
    getTaskLabels: (...args) => serial(() => operations.getTaskLabels(...args)),
    getSamples: (...args) => serial(() => operations.getSamples(...args)),
    deleteData: (...args) => serial(() => operations.deleteData(...args)),
  };
}
