import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHistoryReader } from "./server/history";
import { historyRpc } from "./shared/history";
import { createContextReader } from "./server/context";
import { contextBreakdownRpc } from "./shared/context";
import { registerSpeed } from "./server/speed";
import { createCacheTtlReader } from "./server/cache";
import { cacheTtlRpc } from "./shared/cache";
import { registerProfiler } from "./server/profiler";
import { registerAnalytics } from "./server/analytics";

export default function contribute(server: PluginServerContext) {
  const lifetime = new AbortController();
  server.handle(historyRpc, createHistoryReader(lifetime.signal));
  server.handle(contextBreakdownRpc, createContextReader(lifetime.signal));
  server.handle(cacheTtlRpc, createCacheTtlReader(lifetime.signal));
  const releaseSpeed = registerSpeed(server, lifetime.signal);
  const releaseProfiler = registerProfiler(server, lifetime.signal);
  const releaseAnalytics = registerAnalytics(server, lifetime.signal);
  return () => { lifetime.abort(); releaseSpeed(); releaseProfiler(); releaseAnalytics(); };
}
