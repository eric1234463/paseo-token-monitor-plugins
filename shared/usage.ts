import type { PaseoAgent } from "@getpaseo/client";
import { providerSpec } from "./providers";
import type { SupportedProvider } from "./providers";

export type { SupportedProvider } from "./providers";
export { providerId } from "./providers";

export function cacheRatio(provider: SupportedProvider | null, usage: PaseoAgent["lastUsage"]): number | null {
  const spec = provider ? providerSpec(provider) : null;
  if (!spec || spec.inputIncludesCache === null) return null;
  const input = usage?.inputTokens;
  const cached = usage?.cachedInputTokens;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0
    || typeof cached !== "number" || !Number.isFinite(cached) || cached < 0) return null;
  // Claude reports fresh input separately; cache-write tokens are not exposed by Paseo.
  const total = spec.inputIncludesCache ? input : input + cached;
  if (!Number.isFinite(total) || total <= 0 || cached > total) return null;
  return cached / total * 100;
}

export function tokenPillLabel(speed: number | null): string {
  const valid = typeof speed === "number" && Number.isFinite(speed) && speed >= 0 ? speed : null;
  const rate = valid === null ? "—" : new Intl.NumberFormat("en-US", {
    notation: "compact", maximumFractionDigits: valid < 100 ? 1 : 0,
  }).format(valid);
  return `${rate}tok/s`;
}

export function cachePillLabel(remainingMs: number | null): string {
  if (typeof remainingMs !== "number" || !Number.isFinite(remainingMs)) return "Cache —";
  return `Cache ${remainingMs <= 0 ? "Expired" : formatCountdown(remainingMs)}`;
}

const HKT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function formatHkt(timestamp: string | null | undefined): string {
  if (!timestamp) return "Not provided";
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return "Not provided";
  // HKT is UTC+8 with no DST. Shift to UTC and read UTC parts so the result
  // never depends on host Intl behavior (some engines omit hour/minute parts).
  const hkt = new Date(ms + 8 * 3600 * 1000);
  const day = String(hkt.getUTCDate()).padStart(2, "0");
  const month = HKT_MONTHS[hkt.getUTCMonth()];
  const hour = String(hkt.getUTCHours()).padStart(2, "0");
  const minute = String(hkt.getUTCMinutes()).padStart(2, "0");
  return `${day} ${month}, ${hour}:${minute} HKT`;
}

// SHORTCUT: fixed 5-min fallback for providers without a logged cache tier (Claude reads it via cacheTtlRpc); per-provider TTLs if others expose them.
export const PROMPT_CACHE_TTL_MS = 5 * 60 * 1000;

export function cacheRemainingMs(updatedAtMs: number | null | undefined, nowMs: number, ttlMs = PROMPT_CACHE_TTL_MS): number | null {
  if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return null;
  if (!Number.isFinite(nowMs) || !Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  return updatedAtMs + ttlMs - nowMs;
}

export function formatCountdown(remainingMs: number): string {
  if (!Number.isFinite(remainingMs)) return "—";
  const clamped = Math.max(0, Math.floor(remainingMs / 1000));
  return `${Math.floor(clamped / 60)}:${String(clamped % 60).padStart(2, "0")}`;
}
