import type { PaseoAgent, PaseoApi } from "@getpaseo/client";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { performance } from "node:perf_hooks";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { aggregateHistory, files, readRecords } from "./history";
import { hktDate } from "../shared/history";
import { averageSpeed, speedRpc } from "../shared/speed";
import type { SpeedReading } from "../shared/speed";
import { providerId } from "../shared/usage";
import type { SupportedProvider } from "../shared/usage";
import { createSpeedStore } from "./speed-store";
import { defaultRoots, serverProviders } from "./providers";

type Roots = Record<SupportedProvider, string> & { codexArchive?: string };
export { defaultRoots };

// Plugin providers (Devin ultrafast, Antigravity) wrap the native session id in a JSON envelope.
export function unwrapSessionId(raw: string): string {
  if (!raw.startsWith("plugin:")) return raw;
  try {
    const data = JSON.parse(raw.slice("plugin:".length))?.data;
    const inner = data?.sessionId ?? data?.conversationId;
    return typeof inner === "string" && inner ? inner : raw;
  } catch { return raw; }
}
export { unwrapSessionId as devinSessionId };

export async function sessionFile(provider: SupportedProvider, sessionId: string, signal: AbortSignal, roots: Roots) {
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(sessionId)) return null;
  const spec = serverProviders[provider];
  if (spec.sessionSubpath) {
    if (typeof roots[provider] !== "string") return null;
    if (signal.aborted) throw new Error("Speed reading cancelled.");
    const candidate = join(roots[provider], sessionId, spec.sessionSubpath);
    const info = await stat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    return info?.isFile() ? candidate : null;
  }
  const directories = provider === "codex" && roots.codexArchive ? [roots.codex, roots.codexArchive] : [roots[provider]];
  for (const directory of directories) for await (const path of files(directory, provider)) {
    if (signal.aborted) throw new Error("Speed reading cancelled.");
    // Single-file providers hold every session; rows are filtered by sessionId in readRecords.
    const matches = spec.singleFile ? true : spec.sessionMatch ? spec.sessionMatch(path, sessionId) : false;
    if (matches) return path;
  }
  return null;
}

export async function readTurnOutput(provider: SupportedProvider, sessionId: string, start: number, end: number,
  signal: AbortSignal, roots: Roots = defaultRoots): Promise<number | null> {
  if (provider === "devin" || provider === "antigravity") sessionId = unwrapSessionId(sessionId);
  const path = await sessionFile(provider, sessionId, signal, roots);
  if (!path) return null;
  // Antigravity transcript timestamps truncate milliseconds to whole seconds.
  const windowStart = provider === "antigravity" ? Math.floor(start / 1000) * 1000 : start;
  const records = (await readRecords(path, provider, signal, sessionId))
    .filter((row) => row.timestamp >= windowStart && row.timestamp <= end);
  const rows = aggregateHistory(records, hktDate(windowStart), hktDate(end));
  if (!rows.length || rows.some((row) => row.output === null)) return null;
  const output = rows.reduce((sum, row) => sum + row.output!, 0);
  return Number.isSafeInteger(output) ? output : null;
}

export function acpTurnOutput(before: PaseoAgent["lastUsage"] | null | undefined,
  after: PaseoAgent["lastUsage"] | null | undefined): number | null {
  const out = after?.outputTokens;
  if (typeof out !== "number" || !Number.isSafeInteger(out) || out < 0) return null;
  // Paseo spreads lastUsage on usage_update, so unchanged counters after a turn mean stale carryover.
  if (before?.outputTokens !== undefined
    && after?.outputTokens === before.outputTokens
    && after?.inputTokens === before.inputTokens
    && after?.cachedInputTokens === before.cachedInputTokens) return null;
  return out;
}

export function isFirstTokenItem(item: AgentTimelineItem | null | undefined): boolean {
  if (!item) return false;
  if (item.type === "reasoning" || item.type === "assistant_message") {
    return typeof item.text === "string" && item.text.length > 0;
  }
  return item.type === "tool_call";
}

export async function readCompletedSpeed(provider: SupportedProvider, sessionId: string, signal: AbortSignal,
  roots: Roots = defaultRoots): Promise<SpeedReading | null> {
  if (provider !== "codex") return null;
  const path = await sessionFile(provider, sessionId, signal, roots);
  if (!path) return null;
  const stream = createReadStream(path, { encoding: "utf8", signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let latest: { end: number; elapsedMs: number } | undefined;
  try {
    for await (const line of lines) {
      if (!line.includes('"task_complete"')) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const end = Date.parse(row.timestamp);
      const elapsedMs = row.payload?.duration_ms;
      if (row.type === "event_msg" && row.payload?.type === "task_complete" && Number.isFinite(end)
        && typeof elapsedMs === "number" && Number.isFinite(elapsedMs) && elapsedMs > 0) latest = { end, elapsedMs };
    }
  } finally { lines.close(); stream.destroy(); }
  if (!latest) return null;
  const output = await readTurnOutput(provider, sessionId, latest.end - latest.elapsedMs, latest.end, signal, roots);
  const tokensPerSecond = averageSpeed(output, latest.elapsedMs);
  return tokensPerSecond === null ? null : { status: "available", tokensPerSecond, outputTokens: output,
    elapsedMs: latest.elapsedMs, ttftMs: null, completedAt: new Date(latest.end).toISOString() };
}

const empty = (status: SpeedReading["status"], ttftMs: number | null = null): SpeedReading => ({
  status, tokensPerSecond: null, outputTokens: null, elapsedMs: null, ttftMs, completedAt: null,
});

export function registerSpeed(server: PluginServerContext, signal: AbortSignal,
  readOutput = readTurnOutput, clock = () => ({ wall: Date.now(), monotonic: performance.now() }),
  { readCompleted = readCompletedSpeed, store = createSpeedStore(undefined, signal) } = {}) {
  const turns = new Map<string, {
    turnId: string | null;
    provider: SupportedProvider;
    sessionId?: string;
    start: ReturnType<typeof clock>;
    ttftMs: number | null;
    reading: SpeedReading;
    ended: boolean;
    beforeUsage: PaseoAgent["lastUsage"] | null;
    beforeResolved: boolean;
  }>();
  const lastSeenUsage = new Map<string, PaseoAgent["lastUsage"] | null>();
  const latest = new Map<string, { provider: SupportedProvider; sessionId: string; reading: SpeedReading | null }>();
  const completions = new Map<string, number>();
  const timelineSubs = new Map<string, () => void>();
  let disposed = false;
  const ensureTimeline = (agentId: string, paseo?: PaseoApi) => {
    if (disposed || signal.aborted || timelineSubs.has(agentId)) return;
    const ref = paseo?.agents?.ref?.(agentId);
    if (!ref || typeof ref.timeline?.subscribe !== "function") return;
    try {
      const sub = ref.timeline.subscribe((message) => {
        if (disposed || signal.aborted || message.event.type !== "timeline") return;
        const turn = turns.get(agentId);
        if (!turn || turn.ended || turn.ttftMs !== null) return;
        if (turn.turnId && message.event.turnId && message.event.turnId !== turn.turnId) return;
        if (!isFirstTokenItem(message.event.item)) return;
        const ttft = clock().monotonic - turn.start.monotonic;
        if (Number.isFinite(ttft) && ttft >= 0) {
          turn.ttftMs = ttft;
          if (turn.reading.status === "running") turn.reading = empty("running", ttft);
        }
      });
      if (sub?.ready) void sub.ready.catch(() => {});
      timelineSubs.set(agentId, () => {
        try {
          if (typeof sub?.release === "function") void sub.release().catch(() => {});
          else if (typeof sub === "function") sub();
        } catch {}
      });
    } catch {
      // Timeline subscription is optional; speed measurement still works without it.
    }
  };
  const releaseTimeline = (agentId: string) => {
    const releaseSub = timelineSubs.get(agentId);
    if (!releaseSub) return;
    timelineSubs.delete(agentId);
    releaseSub();
  };
  const release = [
    server.on("agent.created", ({ agent }, context?: { paseo?: PaseoApi }) => {
      if (!providerId(agent.provider) || signal.aborted) return;
      ensureTimeline(agent.id, context?.paseo);
    }),
    server.on("agent.turn_started", ({ agent, turnId }, context?: { paseo?: PaseoApi }) => {
      const provider = providerId(agent.provider);
      if (!provider || signal.aborted) return;
      ensureTimeline(agent.id, context?.paseo);
      const beforeResolved = provider === "antigravity" && lastSeenUsage.has(agent.id);
      const beforeUsage = beforeResolved ? (lastSeenUsage.get(agent.id) ?? null) : null;
      const turn = { turnId, provider, start: clock(), ttftMs: null, reading: empty("running"), ended: false, beforeUsage, beforeResolved };
      turns.set(agent.id, turn);
      if (provider === "antigravity" && !beforeResolved && context?.paseo) {
        const ref = context.paseo.agents.ref(agent.id);
        void ref.refresh().then(() => {
          if (!turn.ended && !signal.aborted && turns.get(agent.id) === turn) {
            turn.beforeUsage = ref.current()?.lastUsage ?? null;
            turn.beforeResolved = true;
          }
        }).catch(() => {});
      }
    }),
    server.on("agent.turn_ended", async ({ agent, turnId, outcome }, { paseo }) => {
      const turn = turns.get(agent.id);
      if (signal.aborted) return;
      if (outcome.kind === "completed") completions.set(agent.id, (completions.get(agent.id) ?? 0) + 1);
      if (!turn) { if (outcome.kind === "completed") latest.delete(agent.id); return; }
      if (turn.turnId !== turnId || turn.reading.status !== "running") return;
      turn.ended = true;
      const end = clock();
      turn.reading = empty("unavailable");
      if (outcome.kind !== "completed") {
        lastSeenUsage.delete(agent.id);
        return;
      }
      try {
        const ref = paseo.agents.ref(agent.id);
        await ref.refresh();
        const currentAgent = ref.current();
        const sessionId = currentAgent?.persistence?.sessionId;
        const provider = providerId(agent.provider);
        if (currentAgent && providerId(currentAgent.provider) !== turn.provider) return;
        turn.sessionId = sessionId;
        const afterUsage = currentAgent?.lastUsage ?? null;
        if (provider === "antigravity") lastSeenUsage.set(agent.id, afterUsage);
        const transcriptOutput = sessionId && provider
          ? await readOutput(provider, sessionId, turn.start.wall, end.wall, signal).catch(() => null)
          : null;
        const acpOutput = provider === "antigravity" && turn.beforeResolved ? acpTurnOutput(turn.beforeUsage, afterUsage) : null;
        const output = transcriptOutput !== null && acpOutput !== null
          ? Math.max(transcriptOutput, acpOutput)
          : (transcriptOutput ?? acpOutput);
        const elapsedMs = end.monotonic - turn.start.monotonic;
        const tokensPerSecond = averageSpeed(output, elapsedMs);
        if (turns.get(agent.id) !== turn || signal.aborted) return;
        turn.reading = tokensPerSecond === null ? empty("unavailable") : {
          status: "available", tokensPerSecond, outputTokens: output,
          elapsedMs, ttftMs: turn.ttftMs, completedAt: new Date(end.wall).toISOString(),
        };
        if (turn.reading.status === "available" && provider && sessionId) {
          latest.set(agent.id, { provider, sessionId, reading: turn.reading });
          await store.save(agent.id, provider, sessionId, turn.reading).catch(() => {});
        }
      } catch {
        // Missing or unreadable session usage must not become a zero-speed reading.
      }
    }),
    server.on("agent.closed", ({ agent }) => {
      releaseTimeline(agent.id);
    }),
    server.on("agent.archived", ({ agent }) => {
      turns.delete(agent.id);
      lastSeenUsage.delete(agent.id);
      releaseTimeline(agent.id);
    }),
  ];
  server.handle(speedRpc, async ({ agentId }, { paseo }) => {
    if (signal.aborted || disposed) return empty("waiting");
    try {
      const ref = paseo.agents.ref(agentId);
      try {
        await ref.refresh();
      } catch {
        // Only reuse a completed measurement if the host still identifies its session.
        const known = ref.current();
        const saved = latest.get(agentId);
        if (!signal.aborted && !disposed && known && saved?.reading &&
            saved.provider === providerId(known.provider) && saved.sessionId === known.persistence?.sessionId) {
          return { ...saved.reading, status: turns.get(agentId)?.reading.status ?? "available" };
        }
        return empty("waiting");
      }
      const agent = ref.current();
      const provider = agent && providerId(agent.provider);
      const sessionId = agent?.persistence?.sessionId;
      const turn = turns.get(agentId);
      if (turn && (turn.provider !== provider || (turn.reading.status === "available" && turn.sessionId !== sessionId))) {
        turns.delete(agentId);
        lastSeenUsage.delete(agentId);
      }
      if (provider) ensureTimeline(agentId, paseo);
      if (provider && sessionId) {
        let saved = latest.get(agentId);
        if (!saved || saved.provider !== provider || saved.sessionId !== sessionId) {
          const version = completions.get(agentId);
          const cached = await store.read(agentId, provider, sessionId);
          const recovered = await readCompleted(provider, sessionId, signal).catch(() => null);
          const reading = recovered && (!cached || Date.parse(recovered.completedAt!) > Date.parse(cached.completedAt!)) ? recovered : cached;
          if (signal.aborted || disposed) return empty("waiting");
          if (completions.get(agentId) !== version) {
            const newer = latest.get(agentId);
            return newer?.provider === provider && newer.sessionId === sessionId
              ? newer.reading ?? empty("waiting") : empty("waiting");
          }
          // A completed lifecycle reading wins over an older recovery still in flight.
          saved = latest.get(agentId);
          if (!saved || saved.provider !== provider || saved.sessionId !== sessionId) {
            saved = { provider, sessionId, reading };
            latest.set(agentId, saved);
            if (reading) await store.save(agentId, provider, sessionId, reading).catch(() => {});
          }
        }
        if (saved.reading) return { ...saved.reading, status: turns.get(agentId)?.reading.status ?? (agent?.status === "running" ? "running" : "available") };
      }
    } catch {
      return empty("waiting");
    }
    return turns.get(agentId)?.reading ?? empty("waiting");
  });
  return () => {
    disposed = true;
    for (const remove of release) remove();
    for (const releaseSub of timelineSubs.values()) releaseSub();
    timelineSubs.clear();
    turns.clear();
    lastSeenUsage.clear();
    latest.clear();
    completions.clear();
  };
}
