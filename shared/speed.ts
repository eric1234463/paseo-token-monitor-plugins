import { defineRpc } from "@getpaseo/plugin";
import type { RpcOutput } from "@getpaseo/plugin";
import { z } from "zod";

export function averageSpeed(output: number | null, elapsedMs: number): number | null {
  if (output === null || !Number.isSafeInteger(output) || output < 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  const speed = output / elapsedMs * 1000;
  return Number.isFinite(speed) ? speed : null;
}

export function speedLabel(speed: number | null): string {
  return speed === null ? "Avg — tok/s" : `Avg ${speed.toFixed(1)} tok/s`;
}

export function formatTtft(ttftMs: number | null): string {
  if (ttftMs === null || !Number.isFinite(ttftMs) || ttftMs < 0) return "—";
  if (ttftMs < 999.5) return `${Math.round(ttftMs)}ms`;
  const seconds = ttftMs / 1000;
  return seconds < 10 ? `${seconds.toFixed(2)}s` : `${seconds.toFixed(1)}s`;
}

export function ttftLabel(ttftMs: number | null): string {
  return `TTFT ${formatTtft(ttftMs)}`;
}

export const speedRpc = defineRpc({
  name: "usage.speed",
  input: z.object({ agentId: z.string().min(1).max(200) }),
  output: z.object({
    status: z.enum(["waiting", "running", "available", "unavailable"]),
    tokensPerSecond: z.number().finite().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().safe().nullable(),
    elapsedMs: z.number().finite().positive().nullable(),
    ttftMs: z.number().finite().nonnegative().nullable().default(null),
    completedAt: z.string().nullable(),
  }),
});
export type SpeedReading = RpcOutput<typeof speedRpc>;
