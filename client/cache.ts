import type { PaseoAgent } from "@getpaseo/client";
import { cacheRatio, providerId } from "../shared/usage";

export interface CacheState {
  ratio: number | null;
  /** Wall-clock ms of the last agent update that reported usable cache counters. Null without one. */
  updatedAtMs: number | null;
}

function usageFingerprint(provider: string, usage: PaseoAgent["lastUsage"]): string | null {
  if (!usage) return null;
  return [
    provider,
    usage.inputTokens ?? "",
    usage.cachedInputTokens ?? "",
    usage.outputTokens ?? "",
    usage.totalCostUsd ?? "",
    usage.contextWindowUsedTokens ?? "",
    usage.contextWindowMaxTokens ?? "",
  ].join("|");
}

export function createCacheStore() {
  let value: CacheState = { ratio: null, updatedAtMs: null };
  let lastFingerprint: string | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(agent: Pick<PaseoAgent, "provider" | "lastUsage">, nowMs: number = Date.now()) {
      const ratio = cacheRatio(providerId(agent.provider), agent.lastUsage);
      if (ratio === null) {
        lastFingerprint = null;
        if (value.ratio === null && value.updatedAtMs === null) return;
        value = { ratio: null, updatedAtMs: null };
        for (const listener of listeners) listener();
        return;
      }
      const fingerprint = usageFingerprint(agent.provider, agent.lastUsage);
      // Preserve expiry timer when an agent_update carries only metadata changes (identical usage counters),
      // while resetting expiry on legitimate new usage even when the resulting cache ratio is unchanged.
      if (fingerprint !== null && fingerprint === lastFingerprint && value.ratio === ratio) return;
      const validNow = typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : null;
      lastFingerprint = fingerprint;
      if (value.ratio === ratio && value.updatedAtMs === validNow) return;
      value = { ratio, updatedAtMs: validNow };
      for (const listener of listeners) listener();
    },
  };
}

export type CacheStore = ReturnType<typeof createCacheStore>;
