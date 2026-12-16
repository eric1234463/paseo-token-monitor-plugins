const { test } = require("node:test");
const assert = require("node:assert/strict");
const { cacheRatio, tokenPillLabel, cachePillLabel, providerId, formatHkt, PROMPT_CACHE_TTL_MS, cacheRemainingMs, formatCountdown } = require("../.test-build/shared/usage.js");
const { createCacheStore } = require("../.test-build/client/cache.js");

test("separate labels preserve unknown and zero metrics within the host's compact pill width", () => {
  assert.equal(tokenPillLabel(null), "—tok/s");
  assert.equal(tokenPillLabel(0), "0tok/s");
  assert.equal(tokenPillLabel(27.56), "27.6tok/s");
  for (const speed of [null, 0, 9.99, 99.99, 999, 12345]) {
    assert.ok(tokenPillLabel(speed).length <= 14);
  }
});

test("separate cache pill keeps countdown, expired and unknown labels compact", () => {
  assert.equal(cachePillLabel(272_000), "Cache 4:32");
  assert.equal(cachePillLabel(5_000), "Cache 0:05");
  assert.equal(cachePillLabel(0), "Cache Expired");
  assert.equal(cachePillLabel(-1_000), "Cache Expired");
  assert.equal(cachePillLabel(null), "Cache —");
  for (const remainingMs of [null, 300_000, 5_000, 0, -1_000]) {
    assert.ok(cachePillLabel(remainingMs).length <= 14);
  }
});

test("cache ratio follows provider token semantics and preserves a reported zero", () => {
  assert.equal(cacheRatio("codex", { inputTokens: 1000, cachedInputTokens: 800 }), 80);
  assert.equal(cacheRatio("claude", { inputTokens: 200, cachedInputTokens: 800 }), 80);
  assert.equal(cacheRatio("claude", { inputTokens: 0, cachedInputTokens: 800 }), 100);
  assert.equal(cacheRatio("antigravity", { inputTokens: 200, cachedInputTokens: 800 }), 80);
  assert.equal(cacheRatio("antigravity", { inputTokens: 0, cachedInputTokens: 800 }), 100);
  assert.equal(cacheRatio("pi", { inputTokens: 200, cachedInputTokens: 800 }), 80);
  assert.equal(cacheRatio("pi", { inputTokens: 0, cachedInputTokens: 800 }), 100);
  assert.equal(cacheRatio("codex", { inputTokens: 1000, cachedInputTokens: 0 }), 0);
  assert.equal(cacheRatio("antigravity", { inputTokens: 1000, cachedInputTokens: 0 }), 0);
  assert.equal(cacheRatio("pi", { inputTokens: 1000, cachedInputTokens: 0 }), 0);
});

test("unknown or inconsistent cache counters never imply zero cache hits", () => {
  const invalid = [undefined, {}, { inputTokens: 1000 },
    { inputTokens: 0, cachedInputTokens: 0 }, { inputTokens: -1, cachedInputTokens: 0 },
    { inputTokens: Infinity, cachedInputTokens: 100 }, { inputTokens: 1000, cachedInputTokens: NaN },
    { inputTokens: 1000, cachedInputTokens: -1 }];
  for (const usage of [...invalid, { inputTokens: 1000, cachedInputTokens: 1001 }]) {
    assert.equal(cacheRatio("codex", usage), null);
  }
  for (const usage of invalid) {
    assert.equal(cacheRatio("antigravity", usage), null);
    assert.equal(cacheRatio("pi", usage), null);
  }
  assert.equal(cacheRatio("grok", { inputTokens: 1000, cachedInputTokens: 800 }), null);
  assert.equal(cacheRatio(null, { inputTokens: 1000, cachedInputTokens: 800 }), null);
});

test("agent usage updates notify the pill and popover without retaining missing counters", () => {
  const store = createCacheStore();
  let updates = 0;
  const release = store.subscribe(() => { updates++; });
  const agent = { provider: "codex", lastUsage: { inputTokens: 1000, cachedInputTokens: 800 } };
  assert.deepEqual(store.getSnapshot(), { ratio: null, updatedAtMs: null });
  store.update(agent, 1_000);
  assert.deepEqual(store.getSnapshot(), { ratio: 80, updatedAtMs: 1_000 });
  assert.equal(updates, 1);
  store.update(agent, 1_000);
  assert.equal(updates, 1);
  store.update({ provider: "codex" }, 2_000);
  assert.deepEqual(store.getSnapshot(), { ratio: null, updatedAtMs: null });
  assert.equal(updates, 2);
  release();
  store.update(agent, 3_000);
  assert.equal(updates, 2);
});

test("prompt cache countdown follows a 5-minute idle TTL", () => {
  assert.equal(PROMPT_CACHE_TTL_MS, 5 * 60 * 1000);
  assert.equal(cacheRemainingMs(1_000, 1_000 + 60_000), PROMPT_CACHE_TTL_MS - 60_000);
  assert.equal(cacheRemainingMs(1_000, 1_000 + PROMPT_CACHE_TTL_MS), 0);
  assert.ok(cacheRemainingMs(1_000, 1_000 + PROMPT_CACHE_TTL_MS + 1_000) < 0);
  assert.equal(cacheRemainingMs(null, Date.now()), null);
  assert.equal(formatCountdown(5 * 60 * 1000), "5:00");
  assert.equal(formatCountdown(61_000), "1:01");
  assert.equal(formatCountdown(5_000), "0:05");
  assert.equal(formatCountdown(-1_000), "0:00");
});

test("provider/model selections match exactly and reset times display in HKT", () => {
  assert.equal(providerId("codex/gpt-6-sol"), "codex");
  assert.equal(providerId("claude"), "claude");
  assert.equal(providerId("grok/grok-code"), "grok");
  assert.equal(providerId("pi"), "pi");
  assert.equal(providerId("pi/gemini-4-neon"), "pi");
  assert.equal(providerId("unknown/model"), null);
  assert.equal(providerId("devin/swe-2-1"), "devin");
  assert.equal(providerId("devin-ultrafast/swe-2-1-lightning"), "devin");
  assert.equal(providerId("antigravity"), "antigravity");
  assert.equal(formatHkt("2026-09-30T04:04:33.000Z"), "30 Sep, 12:04 HKT");
  assert.equal(formatHkt("invalid"), "Not provided");
});

test("invalid numeric inputs never render NaN, Infinity, or negative pill labels", () => {
  assert.equal(tokenPillLabel(NaN), "—tok/s");
  assert.equal(tokenPillLabel(-5), "—tok/s");
  assert.equal(tokenPillLabel(Infinity), "—tok/s");
  assert.equal(cachePillLabel(NaN), "Cache —");
  assert.equal(cachePillLabel(Infinity), "Cache —");
  assert.equal(formatCountdown(NaN), "—");
  assert.equal(formatCountdown(Infinity), "—");
});

test("cache store ignores metadata-only agent updates but resets expiry on legitimate new usage with same ratio", () => {
  const store = createCacheStore();
  let notifications = 0;
  store.subscribe(() => { notifications++; });

  // Initial usage: 80% cache hit at t=1_000
  store.update({ provider: "codex", lastUsage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 } }, 1_000);
  assert.deepEqual(store.getSnapshot(), { ratio: 80, updatedAtMs: 1_000 });
  assert.equal(notifications, 1);

  // Unrelated metadata update 60s later with identical lastUsage counters -> MUST NOT reset updatedAtMs
  store.update({ provider: "codex", lastUsage: { inputTokens: 1000, cachedInputTokens: 800, outputTokens: 50 } }, 61_000);
  assert.deepEqual(store.getSnapshot(), { ratio: 80, updatedAtMs: 1_000 });
  assert.equal(notifications, 1);

  // Legitimate new turn with different token counts that happens to yield the SAME 80% ratio -> MUST reset updatedAtMs
  store.update({ provider: "codex", lastUsage: { inputTokens: 2000, cachedInputTokens: 1600, outputTokens: 50 } }, 120_000);
  assert.deepEqual(store.getSnapshot(), { ratio: 80, updatedAtMs: 120_000 });
  assert.equal(notifications, 2);

  // Legitimate new turn where only outputTokens changed -> MUST reset updatedAtMs
  store.update({ provider: "codex", lastUsage: { inputTokens: 2000, cachedInputTokens: 1600, outputTokens: 95 } }, 180_000);
  assert.deepEqual(store.getSnapshot(), { ratio: 80, updatedAtMs: 180_000 });
  assert.equal(notifications, 3);
});
