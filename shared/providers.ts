/**
 * Single registry of supported agent providers. Adding a new provider:
 * 1. Add one entry here (id, label, aliases, cache input semantics, history support).
 * 2. Add one entry in server/providers.ts with its log root and reader kind
 *    (plus a reader in server/history.ts when none of the existing kinds fit).
 * Everything else — pill gating, history RPC schema, speed store, UI tabs — derives from these.
 */
export const providerSpecs = [
  // inputIncludesCache: whether the provider's reported input tokens already include cache
  // reads (true: Codex/Devin report one blended input; false: Claude/Antigravity report
  // fresh input separately; null: no usable cache counters, ratio stays unknown).
  { id: "codex", label: "Codex", aliases: ["codex"], inputIncludesCache: true, history: true },
  { id: "claude", label: "Claude", aliases: ["claude"], inputIncludesCache: false, history: true },
  { id: "grok", label: "Grok", aliases: ["grok"], inputIncludesCache: null, history: true },
  // "devin" is the ACP provider id; "devin-ultrafast" is the plugin provider id. Same CLI, same logs.
  { id: "devin", label: "Devin", aliases: ["devin", "devin-ultrafast"], inputIncludesCache: true, history: true },
  // Antigravity reads transcript.jsonl under brain/ and reports fresh inputTokens separately from cachedInputTokens.
  { id: "antigravity", label: "Antigravity", aliases: ["antigravity"], inputIncludesCache: false, history: true },
  // Pi stores per-turn JSONL sessions under ~/.pi/agent/sessions and reports fresh input separately from cache reads.
  { id: "pi", label: "Pi", aliases: ["pi"], inputIncludesCache: false, history: true },
] as const;

export type SupportedProvider = (typeof providerSpecs)[number]["id"];

export const providerIds = providerSpecs.map((spec) => spec.id) as unknown as [SupportedProvider, ...SupportedProvider[]];

/** Providers with readable local token history; drives the scan loop and the UI tabs. */
export const historyProviders = providerSpecs.filter((spec) => spec.history).map((spec) => spec.id) as SupportedProvider[];

export function providerSpec(id: SupportedProvider) {
  return providerSpecs.find((spec) => spec.id === id)!;
}

/** Map a Paseo agent provider selection ("<provider>/<model>") to a supported provider. */
export function providerId(selection: string): SupportedProvider | null {
  const id = selection.split("/")[0];
  return providerSpecs.find((spec) => (spec.aliases as readonly string[]).includes(id))?.id ?? null;
}
