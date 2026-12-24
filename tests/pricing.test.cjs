const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  lookupModelPricing,
  estimateModelApiCost,
  formatEstimatedUsd,
} = require("../.test-build/shared/pricing.js");
const { summarizeHistory } = require("../.test-build/shared/history.js");

test("lookupModelPricing resolves major provider families, prefixes, effort suffixes, and free tiers", () => {
  assert.equal(lookupModelPricing("claude-opus-5-5-high")?.inputPerMillion, 4.0);
  assert.equal(lookupModelPricing("claude-sonnet-5-5-high")?.outputPerMillion, 10.0);
  assert.equal(lookupModelPricing("claude-haiku-5-5")?.inputPerMillion, 0.1);
  assert.equal(lookupModelPricing("claude-opus-4-6")?.inputPerMillion, 5.0);
  assert.equal(lookupModelPricing("gpt-6.3-astra")?.outputPerMillion, 40.0);
  assert.equal(lookupModelPricing("openai/gpt-6.2-sol")?.inputPerMillion, 2.0);
  assert.equal(lookupModelPricing("gpt-6.1-terra")?.cacheReadPerMillion, 0.025);
  assert.equal(lookupModelPricing("gpt-6-luna")?.outputPerMillion, 0.5);
  assert.equal(lookupModelPricing("gemini-4-carbon-high")?.inputPerMillion, 4.0);
  assert.equal(lookupModelPricing("gemini-4-neon-medium")?.cacheReadPerMillion, 0.15);
  assert.equal(lookupModelPricing("gemini-pro-orchestrator-neon")?.inputPerMillion, 3.0);
  assert.equal(lookupModelPricing("gemini-4-hydrogen-tiered-xhigh")?.inputPerMillion, 1.5);
  assert.equal(lookupModelPricing("gemini-helium-xhigh")?.outputPerMillion, 7.5);
  assert.equal(lookupModelPricing("gemini-flash-worker-agy")?.inputPerMillion, 0.75);
  assert.equal(lookupModelPricing("grok-4.7")?.inputPerMillion, 2.0);
  assert.equal(lookupModelPricing("deepseek-v4.1-flash")?.inputPerMillion, 0.15);
  assert.equal(lookupModelPricing("deepseek-v4.1-flash-fast")?.inputPerMillion, 0.3);
  assert.equal(lookupModelPricing("muse-ember-1.1-free")?.inputPerMillion, 0);
  assert.equal(lookupModelPricing("muse-ember-1.1")?.inputPerMillion, 0.07);
  assert.equal(lookupModelPricing("muse-spark-1.3-contributor")?.outputPerMillion, 0.2);
  assert.equal(lookupModelPricing("glm-5.3-flash")?.outputPerMillion, 0.5);
  assert.equal(lookupModelPricing("kimi-k3.1-pro")?.inputPerMillion, 2.0);
});

test("lookupModelPricing and estimateModelApiCost stay honest on unknown models or missing counters", () => {
  assert.equal(lookupModelPricing("Unknown model"), null);
  assert.equal(lookupModelPricing("codex-auto-review"), null);
  assert.equal(lookupModelPricing(""), null);
  assert.equal(estimateModelApiCost("Unknown model", { input: 1000, cacheInput: 0, output: 100 }), null);
  assert.equal(estimateModelApiCost("gpt-6.2-sol", { input: null, cacheInput: 100, output: 10 }), null);
  assert.equal(estimateModelApiCost("gpt-6.2-sol", { input: 100, cacheInput: null, output: 10 }), null);
  assert.equal(estimateModelApiCost("gpt-6.2-sol", { input: 100, cacheInput: 0, output: null }), null);
});

test("estimateModelApiCost calculates input, cache read, output, total, and cache savings accurately", () => {
  // gpt-6.2-sol: $2/1M input, $0.10/1M cache read, $10/1M output
  const result = estimateModelApiCost("gpt-6.2-sol", {
    input: 1_000_000,
    cacheInput: 10_000_000,
    output: 500_000,
  });
  assert.ok(result);
  assert.ok(Math.abs(result.inputUsd - 2.0) < 1e-9);
  assert.ok(Math.abs(result.cacheReadUsd - 1.0) < 1e-9);
  assert.ok(Math.abs(result.outputUsd - 5.0) < 1e-9);
  assert.ok(Math.abs(result.totalUsd - 8.0) < 1e-9);
  // 10M cached tokens saved ($2.00 - $0.10) * 10 = $19.00
  assert.ok(Math.abs(result.cacheSavingsUsd - 19.0) < 1e-9);
});

test("formatEstimatedUsd formats null, zero, sub-cent, and large dollar values cleanly", () => {
  assert.equal(formatEstimatedUsd(null), "N/A");
  assert.equal(formatEstimatedUsd(NaN), "N/A");
  assert.equal(formatEstimatedUsd(-1), "N/A");
  assert.equal(formatEstimatedUsd(0), "$0.00");
  assert.equal(formatEstimatedUsd(0.004), "<$0.01");
  assert.equal(formatEstimatedUsd(12.345), "$12.35");
  assert.equal(formatEstimatedUsd(1234.5), "$1,234.50");
});

test("summarizeHistory aggregates estimated API billing, partial coverage, and top cost driver insight", () => {
  const report = {
    rows: [
      // Cheap high-volume model: 10M fresh + 90M cached + 1M out => $1 + $0.45 + $0.50 = $1.95 (101M tokens)
      { provider: "codex", model: "gpt-6-luna", input: 10_000_000, cacheInput: 90_000_000, totalInput: 100_000_000, output: 1_000_000 },
      // Expensive lower-volume model: 2M fresh + 8M cached + 1M out => $16 + $3.20 + $40 = $59.20 (11M tokens)
      { provider: "codex", model: "gpt-6.3-astra", input: 2_000_000, cacheInput: 8_000_000, totalInput: 10_000_000, output: 1_000_000 },
      // Unpriced internal model: 1M tokens
      { provider: "codex", model: "codex-auto-review", input: 500_000, cacheInput: 400_000, totalInput: 900_000, output: 100_000 },
    ],
    days: [
      { provider: "codex", date: "2026-12-23", input: 6_250_000, cacheInput: 49_200_000, totalInput: 55_450_000, output: 1_050_000, totalTokens: 56_500_000 },
      { provider: "codex", date: "2026-12-24", input: 6_250_000, cacheInput: 49_200_000, totalInput: 55_450_000, output: 1_050_000, totalTokens: 56_500_000 },
    ],
    sources: [{ provider: "codex", status: "available", files: 2, message: "ok" }],
  };

  const summary = summarizeHistory(report, "2026-12-23", "2026-12-24");
  assert.ok(summary.estimatedCostUsd !== null);
  assert.ok(Math.abs(summary.estimatedCostUsd - 61.15) < 1e-6);
  assert.ok(summary.dailyAvgCostUsd !== null);
  assert.ok(Math.abs(summary.dailyAvgCostUsd - 30.575) < 1e-6);
  assert.equal(summary.costPartial, true);
  assert.equal(summary.unpricedModelCount, 1);
  assert.ok(summary.pricedTokenSharePct !== null && summary.pricedTokenSharePct > 99 && summary.pricedTokenSharePct < 100);
  assert.equal(summary.providers[0].costPartial, true);
  assert.ok(summary.providers[0].estimatedCostUsd !== null && Math.abs(summary.providers[0].estimatedCostUsd - 61.15) < 1e-6);
  // Top burn driver is gpt-6-luna, top cost driver is gpt-6.3-astra
  assert.ok(summary.insights.some((i) => i.id === "top-cost-driver" && i.detail.includes("gpt-6.3-astra")));

  // All-unpriced report keeps estimatedCostUsd null
  const unpriced = summarizeHistory(
    {
      rows: [{ provider: "codex", model: "codex-auto-review", input: 100, cacheInput: 0, totalInput: 100, output: 10 }],
      days: [{ provider: "codex", date: "2026-12-24", input: 100, cacheInput: 0, totalInput: 100, output: 10, totalTokens: 110 }],
      sources: [{ provider: "codex", status: "available", files: 1, message: "ok" }],
    },
    "2026-12-24",
    "2026-12-24",
  );
  assert.equal(unpriced.estimatedCostUsd, null);
  assert.equal(unpriced.costPartial, true);
  assert.equal(unpriced.unpricedModelCount, 1);
});
