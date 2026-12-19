const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
  SKILL_TREND_WEEKS,
  computeDistribution,
  computeSkillPerformance,
  computeSkillTrends,
} = require("../.test-build/shared/skill-trends.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");

test("computeDistribution implements continuous linear percentile (n-1)*p, preserves 0 and small n, and returns null when empty", () => {
  assert.deepEqual(computeDistribution([]), { n: 0, mean: null, p50: null, p90: null });
  assert.deepEqual(computeDistribution([0]), { n: 1, mean: 0, p50: 0, p90: 0 });
  assert.deepEqual(computeDistribution([100, 200, 300, 400]), {
    n: 4,
    mean: 250,
    p50: 250,
    p90: 370,
  });
  // Unsorted with zero included
  const d = computeDistribution([50, 0, 100]);
  assert.equal(d.n, 3);
  assert.equal(d.mean, 50);
  assert.equal(d.p50, 50);
  assert.equal(d.p90, 90);
});

test("computeSkillTrends separates mixed exact+window turns, unmatched duration-only turns, distinct models, partial source coverage, and 12-hex versions", () => {
  const weeks = [
    {
      weekId: "2026-W49",
      partialWeek: false,
      turns: [
        // Turn A: mixed exact + window units on same turn -> method "mixed" ONLY (no leakage into exact/window!)
        {
          turnKey: "t-mixed",
          provider: "codex",
          model: "unknown",
          sessionKey: "s1",
          endMs: 10_000,
          latencyMs: 3_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "diff-review",
          fingerprints: ["abcdef012345", "not-a-valid-fp"],
        },
        // Turn B: unmatched (no units) -> duration-only in method "unmatched"
        {
          turnKey: "t-unmatched",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s2",
          endMs: 20_000,
          latencyMs: 4_500,
          outcome: "failed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "diff-review",
          fingerprints: ["bad-fp"],
        },
        // Turn C: two distinct known native models -> model "multiple" (never pooled under one known model!)
        {
          turnKey: "t-multi-model",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s3",
          endMs: 30_000,
          latencyMs: 2_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "pr-review",
          fingerprints: ["111111111111"],
        },
        // Ignored turns: shared, unassigned, foreignWeek
        {
          turnKey: "t-shared",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s1",
          endMs: 40_000,
          latencyMs: 1_000,
          outcome: "completed",
          skillBucket: "shared",
          skillLabel: null,
        },
        {
          turnKey: "t-unassigned",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s1",
          endMs: 50_000,
          latencyMs: 1_000,
          outcome: "completed",
          skillBucket: "unassigned",
          skillLabel: null,
        },
        {
          turnKey: "t-foreign",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s1",
          endMs: 60_000,
          latencyMs: 1_000,
          outcome: "completed",
          skillBucket: "single_skill",
          skillLabel: "diff-review",
          foreignWeek: true,
        },
      ],
      units: [
        // Exact unit + window unit both hitting t-mixed (combined ONCE, native model gpt-5.4 preferred over turn "unknown")
        { provider: "codex", model: "gpt-5.4", sessionKey: "s1", turnKey: "t-mixed", timestampMs: 8_000, inputTokens: 1000, nonReadInputTokens: 400, outputTokens: 100, reportedCostUsd: 0.01, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "codex", model: "gpt-5.4", sessionKey: "s1", turnKey: null, timestampMs: 9_000, inputTokens: 500, nonReadInputTokens: 200, outputTokens: 50, reportedCostUsd: 0.005, provisional: false, coverage: "complete", source: "provider_reconcile" },
        // live_hook unit ignored
        { provider: "codex", model: "gpt-5.4", sessionKey: "s1", turnKey: "t-mixed", timestampMs: 9_500, inputTokens: 9999, nonReadInputTokens: 9999, outputTokens: 999, reportedCostUsd: 9.99, provisional: true, coverage: "partial", source: "live_hook" },
        // Multi-model units on t-multi-model
        { provider: "codex", model: "gpt-5.4", sessionKey: "s3", turnKey: "t-multi-model", timestampMs: 29_000, inputTokens: 400, nonReadInputTokens: 200, outputTokens: 40, reportedCostUsd: 0, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "codex", model: "gpt-5.4-mini", sessionKey: "s3", turnKey: "t-multi-model", timestampMs: 29_500, inputTokens: 200, nonReadInputTokens: 100, outputTokens: 20, reportedCostUsd: 0, provisional: false, coverage: "complete", source: "provider_reconcile" },
      ],
    },
    {
      weekId: "2026-W50",
      partialWeek: true,
      turns: [
        // Unequal metric samples + partial source coverage test
        {
          turnKey: "t-exact-1",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "sc1",
          endMs: 10_000,
          latencyMs: 1_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "opt-skill",
          fingerprints: ["aaaaaaaaaaaa"],
        },
        {
          turnKey: "t-exact-2",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "sc1",
          endMs: 20_000,
          latencyMs: 3_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "opt-skill",
          fingerprints: ["bbbbbbbbbbbb"],
        },
        // Partial source coverage turn: duration counts, token/cost omitted!
        {
          turnKey: "t-exact-partial",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "sc1",
          endMs: 30_000,
          latencyMs: 5_000,
          outcome: "canceled",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "opt-skill",
          fingerprints: ["bbbbbbbbbbbb"],
        },
      ],
      units: [
        // t-exact-1: missing nonReadInputTokens -> totalTokens ok (1100), freshTokens omitted, cost ok (0.02)
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "sc1", turnKey: "t-exact-1", timestampMs: 9_500, inputTokens: 1000, nonReadInputTokens: null, outputTokens: 100, reportedCostUsd: 0.02, provisional: true, coverage: "complete", source: "provider_reconcile" },
        // t-exact-2: all metrics present (total=2200, fresh=1200, cost=null)
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "sc1", turnKey: "t-exact-2", timestampMs: 19_500, inputTokens: 2000, nonReadInputTokens: 1000, outputTokens: 200, reportedCostUsd: null, provisional: true, coverage: "complete", source: "provider_reconcile" },
        // t-exact-partial: unit has coverage="partial" -> must NOT be counted as complete token/cost sample!
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "sc1", turnKey: "t-exact-partial", timestampMs: 29_500, inputTokens: 5000, nonReadInputTokens: 5000, outputTokens: 500, reportedCostUsd: 0.5, provisional: true, coverage: "partial", source: "provider_reconcile" },
      ],
    },
  ];

  const trends = computeSkillTrends(weeks);

  // Active in latest week (claude/opt-skill) must sort FIRST!
  assert.equal(trends[0].provider, "claude");
  assert.equal(trends[0].skill, "opt-skill");
  assert.equal(trends[0].method, "exact");
  assert.equal(trends[0].provisional, true);
  assert.equal(trends[0].weeks.length, 2);
  assert.equal(trends[0].weeks[0].turns, 0); // empty W49 point
  assert.equal(trends[0].weeks[0].totalTokens.mean, null);

  const w50 = trends[0].weeks[1];
  assert.equal(w50.partialWeek, true);
  assert.equal(w50.turns, 3);
  assert.equal(w50.completed, 2);
  // Unequal sample counts across metrics:
  assert.equal(w50.totalTokens.n, 2); // t-exact-1 (1100), t-exact-2 (2200); t-exact-partial excluded!
  assert.equal(w50.totalTokens.mean, 1650);
  assert.equal(w50.freshTokens.n, 1); // only t-exact-2 (1200)
  assert.equal(w50.freshTokens.mean, 1200);
  assert.equal(w50.reportedCostUsd.n, 1); // only t-exact-1 (0.02)
  assert.equal(w50.reportedCostUsd.mean, 0.02);
  assert.equal(w50.durationMs.n, 3); // all 3 turns (1000, 3000, 5000)
  assert.equal(w50.durationMs.p50, 3000);
  assert.deepEqual(w50.fingerprints, ["aaaaaaaaaaaa", "bbbbbbbbbbbb"]);
  assert.equal(w50.unknownVersions, 0);

  // Mixed turn goes ONLY to "mixed", NEVER leaks into exact or window
  const mixed = trends.find((t) => t.skill === "diff-review" && t.method === "mixed");
  assert.ok(mixed);
  assert.equal(mixed.model, "gpt-5.4");
  assert.equal(mixed.weeks[0].turns, 1);
  assert.equal(mixed.weeks[0].totalTokens.mean, 1650); // (1000+100) + (500+50) combined ONCE!
  assert.equal(mixed.weeks[0].freshTokens.mean, 750); // (400+100) + (200+50)
  assert.equal(mixed.weeks[0].reportedCostUsd.mean, 0.015);
  assert.deepEqual(mixed.weeks[0].fingerprints, ["abcdef012345"]); // non-12-hex filtered out
  assert.equal(trends.find((t) => t.skill === "diff-review" && (t.method === "exact" || t.method === "window")), undefined);

  // Unmatched turn is duration-only with unknownVersions=1
  const unmatched = trends.find((t) => t.skill === "diff-review" && t.method === "unmatched");
  assert.ok(unmatched);
  assert.equal(unmatched.weeks[0].turns, 1);
  assert.equal(unmatched.weeks[0].completed, 0);
  assert.equal(unmatched.weeks[0].totalTokens.n, 0);
  assert.equal(unmatched.weeks[0].durationMs.mean, 4500);
  assert.equal(unmatched.weeks[0].unknownVersions, 1);

  // Multi-model turn uses "multiple" and preserves zero cost
  const multiModel = trends.find((t) => t.skill === "pr-review");
  assert.ok(multiModel);
  assert.equal(multiModel.model, "multiple");
  assert.equal(multiModel.weeks[0].reportedCostUsd.n, 1);
  assert.equal(multiModel.weeks[0].reportedCostUsd.mean, 0);
});

test("SQLite store.querySkillTrends spans 6 consecutive HKT weeks across ISO year rollover, tracks versions newly-observed first, and bumps 6-week watermark on late old edits", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-trends-sql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-07T01:00:00+08:00"); // 2026-W50
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());

  // Before consent -> empty
  assert.deepEqual(await store.querySkillTrends("2027-W02"), []);

  await store.grantConsent(true);

  const insertTurnAndUnit = async (tsIso, turnId, input, output, fp) => {
    const ts = Date.parse(tsIso);
    await store.upsertTurn({
      rawTurnKey: `codex:s-roll:${turnId}`,
      rawSessionId: "s-roll",
      rawWorkspaceId: "ws-roll",
      agentRole: "parent",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: ts,
      outcome: "completed",
      latencyMs: 2500,
      contextWindowUsed: null,
      contextWindowMax: null,
      compactionCount: 0,
      toolCallsCount: 1,
      toolErrorsCount: 0,
      toolArgTokensEst: 50,
      toolResultTokensEst: 100,
      duplicateReadCount: 0,
      pollingCount: 0,
      retryCount: 0,
      wasteTokensEst: 0,
      repeatedSequenceCount: 0,
      skillLabel: "release-notes",
      skillBucket: "single_skill",
      skillLoadTokensEst: 200,
      workflowLabel: null,
      workflowVersion: null,
      coverage: "complete",
      source: "live_hook",
    });
    if (fp) {
      await store.upsertTurnSkillObservations([
        {
          rawObsId: `codex:s-roll:${turnId}:release-notes`,
          rawTurnKey: `codex:s-roll:${turnId}`,
          rawSessionId: "s-roll",
          rawWorkspaceId: "ws-roll",
          provider: "codex",
          timestampMs: ts,
          skillSlug: "release-notes",
          evidenceKind: "skill_md_read",
          versionFingerprint: fp,
          loadTokensEst: 200,
          readCount: 1,
          turnBucket: "single_skill",
        },
      ]);
    }
    await store.upsertUsageUnits([
      {
        rawUnitId: `codex:u:${turnId}`,
        rawSessionId: "s-roll",
        rawWorkspaceId: "ws-roll",
        rawTurnId: turnId,
        provider: "codex",
        model: "gpt-5.4",
        timestampMs: ts - 500,
        inputTokens: input,
        cacheReadTokens: Math.floor(input / 2),
        cacheWriteTokens: null,
        nonReadInputTokens: input - Math.floor(input / 2),
        outputTokens: output,
        reasoningTokens: null,
        reportedCostUsd: 0.01,
        provisional: false,
        source: "provider_reconcile",
        coverage: "complete",
      },
    ]);
  };

  // Activity in 2026-W50 (v1 fp) and 2027-W02 (v2 fp) across the 53-week ISO rollover!
  await insertTurnAndUnit("2026-12-09T12:00:00+08:00", "t-w50", 2000, 200, "111111111111");
  clock = Date.parse("2027-01-12T12:00:00+08:00"); // Tue in 2027-W02 (unfinished current week!)
  await insertTurnAndUnit("2027-01-12T11:00:00+08:00", "t-w02", 1000, 100, "222222222222");

  const trends = await store.querySkillTrends("2027-W02");
  assert.equal(trends.length, 1);
  const tr = trends[0];
  assert.equal(tr.weeks.length, SKILL_TREND_WEEKS);
  assert.deepEqual(
    tr.weeks.map((w) => w.weekId),
    ["2026-W50", "2026-W51", "2026-W52", "2026-W53", "2027-W01", "2027-W02"],
  );
  // Empty intermediate weeks have null distributions
  assert.equal(tr.weeks[1].turns, 0);
  assert.equal(tr.weeks[1].totalTokens.mean, null);
  // Selected week (2027-W02) is unfinished -> partialWeek: true
  assert.equal(tr.weeks[5].partialWeek, true);
  assert.equal(tr.weeks[5].totalTokens.mean, 1100);
  assert.equal(tr.weeks[0].totalTokens.mean, 2200);

  // Versions sorted newly observed first (222222222222 from 2027-W02 before 111111111111 from 2026-W50)
  assert.deepEqual(
    tr.versions.map((v) => [v.fingerprint, v.firstWeekId, v.lastWeekId]),
    [
      ["222222222222", "2027-W02", "2027-W02"],
      ["111111111111", "2026-W50", "2026-W50"],
    ],
  );

  // queryWeekData includes skillTrends alongside skillCosts
  const weekData = await store.queryWeekData("2027-W02");
  assert.ok(Array.isArray(weekData.skillTrends));
  assert.equal(weekData.skillTrends.length, 1);

  // Late edit in 2026-W51 (4 weeks earlier in the 6-week trend window) bumps 2027-W02 watermark!
  const wmBefore = await store.getWeekDataWatermark("2027-W02");
  await insertTurnAndUnit("2026-12-16T12:00:00+08:00", "t-w51-late", 1500, 150, "111111111111");
  const wmAfter = await store.getWeekDataWatermark("2027-W02");
  assert.notEqual(wmAfter.fingerprint, wmBefore.fingerprint);
});

test("computeSkillPerformance hardens version sorting, multi-fp unknownVersions, cross-provider turnKey isolation, unavailable/estimated coverage, and cross-week turns", () => {
  const weekStartMs = 100_000;
  const result = computeSkillPerformance([
    {
      weekId: "2026-W50",
      startMs: weekStartMs,
      partialWeek: false,
      turns: [
        // Two versions first seen in the SAME week + tie-break at equal endMs
        {
          turnKey: "same-turn",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s-shared",
          endMs: 110_000,
          latencyMs: 1_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["222222222222"],
        },
        {
          turnKey: "t-v-later-b",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s-shared",
          endMs: 120_000,
          latencyMs: 1_500,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["cccccccccccc"],
        },
        {
          turnKey: "t-v-later-a",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s-shared",
          endMs: 120_000, // tie with t-v-later-b -> "aaaaaaaaaaaa" < "cccccccccccc"
          latencyMs: 1_200,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["aaaaaaaaaaaa"],
        },
        // Turn with MULTIPLE distinct valid 12-hex fingerprints -> counted ONCE in unknownVersions, NONE in versions
        {
          turnKey: "t-multi-fp",
          provider: "codex",
          model: "gpt-5.4",
          sessionKey: "s-shared",
          endMs: 130_000,
          latencyMs: 2_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["dddddddddddd", "eeeeeeeeeeee"],
        },
        // Identical turnKey + sessionKey on a DIFFERENT provider ("claude") -> must NOT collide with codex!
        {
          turnKey: "same-turn",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "s-shared",
          endMs: 115_000,
          latencyMs: 2_500,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["ffffffffffff"],
        },
        // Coverage "estimated" on turn -> omits token/cost, keeps durationMs
        {
          turnKey: "t-estimated",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "s-shared",
          endMs: 125_000,
          latencyMs: 3_000,
          outcome: "completed",
          coverage: "estimated",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["ffffffffffff"],
        },
        // Coverage "unavailable" on unit -> omits token/cost, keeps durationMs
        {
          turnKey: "t-unavailable",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "s-shared",
          endMs: 135_000,
          latencyMs: 3_500,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["ffffffffffff"],
        },
        // Cross-week turn (started at 95_000 < weekStartMs 100_000) -> omits token/cost, keeps full durationMs, flags partialWeek!
        {
          turnKey: "t-cross-week",
          provider: "claude",
          model: "claude-sonnet-4-6",
          sessionKey: "s-shared",
          endMs: 105_000,
          latencyMs: 10_000,
          outcome: "completed",
          coverage: "complete",
          skillBucket: "single_skill",
          skillLabel: "hardened-skill",
          fingerprints: ["ffffffffffff"],
        },
      ],
      units: [
        { provider: "codex", model: "gpt-5.4", sessionKey: "s-shared", turnKey: "same-turn", timestampMs: 109_500, inputTokens: 1000, nonReadInputTokens: 400, outputTokens: 100, reportedCostUsd: 0.01, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "codex", model: "gpt-5.4", sessionKey: "s-shared", turnKey: "t-v-later-b", timestampMs: 119_500, inputTokens: 2000, nonReadInputTokens: 800, outputTokens: 200, reportedCostUsd: 0.02, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "codex", model: "gpt-5.4", sessionKey: "s-shared", turnKey: "t-v-later-a", timestampMs: 119_500, inputTokens: 3000, nonReadInputTokens: 1200, outputTokens: 300, reportedCostUsd: 0.03, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "codex", model: "gpt-5.4", sessionKey: "s-shared", turnKey: "t-multi-fp", timestampMs: 129_500, inputTokens: 4000, nonReadInputTokens: 1600, outputTokens: 400, reportedCostUsd: 0.04, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "s-shared", turnKey: "same-turn", timestampMs: 114_500, inputTokens: 500, nonReadInputTokens: 200, outputTokens: 50, reportedCostUsd: 0.005, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "s-shared", turnKey: "t-estimated", timestampMs: 124_500, inputTokens: 900, nonReadInputTokens: 900, outputTokens: 90, reportedCostUsd: 0.09, provisional: false, coverage: "complete", source: "provider_reconcile" },
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "s-shared", turnKey: "t-unavailable", timestampMs: 134_500, inputTokens: 800, nonReadInputTokens: 800, outputTokens: 80, reportedCostUsd: 0.08, provisional: false, coverage: "unavailable", source: "provider_reconcile" },
        { provider: "claude", model: "claude-sonnet-4-6", sessionKey: "s-shared", turnKey: "t-cross-week", timestampMs: 104_500, inputTokens: 700, nonReadInputTokens: 700, outputTokens: 70, reportedCostUsd: 0.07, provisional: false, coverage: "complete", source: "provider_reconcile" },
      ],
    },
  ]);

  // Summary from single pass reflects all 8 units across both providers
  assert.equal(result.summary.totalUnits, 8);
  assert.equal(result.summary.rows.length, 2);

  const codex = result.trends.find((t) => t.provider === "codex" && t.skill === "hardened-skill");
  assert.ok(codex);
  assert.equal(codex.weeks[0].partialWeek, false);
  assert.equal(codex.weeks[0].turns, 4);
  assert.equal(codex.weeks[0].totalTokens.n, 4);
  assert.equal(codex.weeks[0].unknownVersions, 1); // t-multi-fp counted ONCE in unknownVersions
  assert.deepEqual(codex.weeks[0].fingerprints, ["222222222222", "aaaaaaaaaaaa", "cccccccccccc"]); // ddd/eee NOT included
  // Versions sorted by actual firstObservedEndMs DESC (120_000 before 110_000), tie-broken by fingerprint ASC (aaa before ccc)
  assert.deepEqual(
    codex.versions.map((v) => v.fingerprint),
    ["aaaaaaaaaaaa", "cccccccccccc", "222222222222"],
  );

  const claude = result.trends.find((t) => t.provider === "claude" && t.skill === "hardened-skill");
  assert.ok(claude);
  // Cross-week turn flags partialWeek: true on the claude series
  assert.equal(claude.weeks[0].partialWeek, true);
  assert.equal(claude.weeks[0].turns, 4);
  // Only "same-turn" (550 tokens) is complete & in-week; estimated, unavailable, and cross-week omit token/cost!
  assert.equal(claude.weeks[0].totalTokens.n, 1);
  assert.equal(claude.weeks[0].totalTokens.mean, 550);
  assert.equal(claude.weeks[0].reportedCostUsd.n, 1);
  assert.equal(claude.weeks[0].reportedCostUsd.mean, 0.005);
  // Duration is independent and preserves all 4 turns including cross-week (10_000ms)
  assert.equal(claude.weeks[0].durationMs.n, 4);
  assert.equal(claude.weeks[0].durationMs.mean, (2500 + 3000 + 3500 + 10000) / 4);
});

test("SQLite store.querySkillPerformance marks pre-consent weeks partialWeek and matches querySkillCosts/querySkillTrends", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-perf-sql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Consent granted in 2027-W02 -> earlier weeks 2026-W50..2027-W01 are fully before consent!
  let clock = Date.parse("2027-01-14T10:00:00+08:00"); // Thu in 2027-W02
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());

  await store.grantConsent(true);

  clock = Date.parse("2027-01-14T12:00:00+08:00");
  const ts = Date.parse("2027-01-14T11:00:00+08:00");
  await store.upsertTurn({
    rawTurnKey: "codex:s-perf:t1",
    rawSessionId: "s-perf",
    rawWorkspaceId: "ws-perf",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: ts,
    outcome: "completed",
    latencyMs: 1200,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 10,
    toolResultTokensEst: 20,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "perf-skill",
    skillBucket: "single_skill",
    skillLoadTokensEst: 100,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:t1",
      rawSessionId: "s-perf",
      rawWorkspaceId: "ws-perf",
      rawTurnId: "t1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: ts - 200,
      inputTokens: 1000,
      cacheReadTokens: 400,
      cacheWriteTokens: null,
      nonReadInputTokens: 600,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: 0.01,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const perf = await store.querySkillPerformance("2027-W02");
  const costs = await store.querySkillCosts("2027-W02");
  const trends = await store.querySkillTrends("2027-W02");

  assert.deepEqual(perf.summary, costs);
  assert.deepEqual(perf.trends, trends);
  assert.equal(perf.trends.length, 1);
  // Weeks 0..4 (2026-W50..2027-W01) are fully before consentGrantedAt -> partialWeek MUST be true!
  for (let i = 0; i < 5; i += 1) {
    assert.equal(perf.trends[0].weeks[i].partialWeek, true, `week index ${i} should be partialWeek before consent`);
  }
  // Week 5 (2027-W02) is also mid-consent & unfinished -> partialWeek: true
  assert.equal(perf.trends[0].weeks[5].partialWeek, true);
});

async function withWeekBoundary(t, { model = "demo", latencyMs = null } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "trend-boundary-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const end = Date.parse("2026-12-14T00:00:03+08:00");
  let clock = end - 10 * 86400000;
  const store = createAnalyticsStore({ directory, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);
  clock = end + 9 * 86400000;
  const ids = { provider: "codex", rawSessionId: "session", rawWorkspaceId: "workspace",
    model, coverage: "complete", rawTurnKey: "codex:session:t" };
  await store.upsertTurn({ ...ids, timestampMs: end, latencyMs, source: "live_hook", outcome: "completed",
    agentRole: "parent", skillLabel: "review", skillBucket: "single_skill", skillLoadTokensEst: 10, compactionCount: 0,
    toolCallsCount: 1, toolErrorsCount: 0, toolArgTokensEst: 1, toolResultTokensEst: 10, duplicateReadCount: 0,
    pollingCount: 0, retryCount: 0, wasteTokensEst: 0, repeatedSequenceCount: 0 });
  const unit = (offset, tokens) => store.upsertUsageUnits([{ ...ids, rawUnitId: String(offset), rawTurnId: "t",
    timestampMs: end + offset, inputTokens: tokens, nonReadInputTokens: tokens, outputTokens: 0, cacheReadTokens: 0,
    reportedCostUsd: 0.01, provisional: false, source: "provider_reconcile" }]);
  const observe = (versionFingerprint, readCount, loadTokensEst = 10) => store.upsertTurnSkillObservations([{ ...ids,
    rawObsId: "obs", timestampMs: end, skillSlug: "review", evidenceKind: "skill_md_read", versionFingerprint,
    readCount, loadTokensEst, turnBucket: "single_skill" }]);
  await unit(-1000, 100);
  return { store, unit, observe, setClock: ms => { clock = ms; }, current: async () => (await store.querySkillTrends("2026-W51"))[0] };
}

test("a workspace excluded and re-included in one week affects only overlapping report and trend weeks", async t => {
  const { store, current, setClock } = await withWeekBoundary(t);
  setClock(Date.parse("2026-12-15T12:00:00+08:00"));
  await store.excludeWorkspace("private");
  setClock(Date.parse("2026-12-18T12:00:00+08:00"));
  await store.includeWorkspace("private");
  setClock(Date.parse("2026-12-22T12:00:00+08:00"));
  const data = await store.queryWeekData("2026-W51");
  assert.equal(data.coverage.excludedWorkspaceCount, 1);
  assert.equal(data.coverage.hasCoverageGaps, true);
  assert.equal((await current()).weeks.at(-1).partialWeek, true);
  assert.equal((await current()).weeks.at(-2).partialWeek, false);
  assert.equal((await store.queryWeekData("2026-W50")).coverage.excludedWorkspaceCount, 0);
});

test("an exact turn with no duration and Sunday/Monday units cannot claim a full Monday sample", async t => {
  const { unit, current, store } = await withWeekBoundary(t);
  assert.equal((await current()).weeks.at(-1).totalTokens.p50, 100);
  await unit(-4000, 900);
  const w = (await current()).weeks.at(-1);
  assert.equal(w.totalTokens.p50, null);
  assert.equal(w.freshTokens.n, 0);
  assert.equal(w.reportedCostUsd.n, 0);
  assert.equal(w.partialWeek, true);
  assert.equal((await store.querySkillCosts("2026-W51")).rows[0].inputTokens, 100);
});

test("a conflicting replay clears prior observed content without dropping its weekly sample", async t => {
  const { observe, current } = await withWeekBoundary(t);
  await observe("111111111111", 1);
  assert.equal((await current()).versions.length, 1);
  await observe(null, 2);
  const tr = await current();
  assert.equal(tr.weeks.at(-1).unknownVersions, 1);
  assert.deepEqual(tr.versions, []);
  assert.equal(tr.weeks.at(-1).totalTokens.p50, 100);
});

test("late exact units after a closed week invalidate its trend and saved report", async t => {
  const { store, unit, current } = await withWeekBoundary(t);
  const before = await store.getWeekDataWatermark("2026-W51");
  await unit(7 * 86400000, 500);
  const after = await store.getWeekDataWatermark("2026-W51");
  assert.notEqual(after.fingerprint, before.fingerprint);
  assert.equal((await current()).weeks.at(-1).totalTokens.n, 0);
});

test("SQLite-normalized Unknown model prevents spurious cross-week changes", async t => {
  const { weeklyMedianDelta } = require("../.test-build/shared/skill-comparison.js");
  const { current } = await withWeekBoundary(t, { model: "Unknown model" });
  const series = await current();
  const latest = series.weeks.at(-1);
  const prior = { ...latest, weekId: "2026-W50", totalTokens: computeDistribution([200]) };
  assert.equal(weeklyMedianDelta([prior, latest], "totalTokens", series.model), null);
  assert.equal(weeklyMedianDelta([prior, latest], "totalTokens", "Unknownmodel"), null);
  assert.equal(series.model, "unknown");
});

test("zero elapsed time remains a measured sample for an exact turn", async t => {
  const { current } = await withWeekBoundary(t, { latencyMs: 0 });
  const latest = (await current()).weeks.at(-1);
  assert.deepEqual(latest.durationMs, { n: 1, mean: 0, p50: 0, p90: 0 });
  assert.equal(latest.totalTokens.mean, 100);
});

test("missing SKILL.md output remains N/A for both skill and context after replay", async t => {
  const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
  const { observe, store } = await withWeekBoundary(t);
  await observe("aaaaaaaaaaaa", 1, 0);
  assert.equal((await store.queryWeekData("2026-W51")).skills[0].estimatedLoadTokens, 0);
  await observe(null, 2, null);
  const data = await store.queryWeekData("2026-W51");
  assert.equal(data.skills[0].estimatedLoadTokens, null);
  assert.equal(data.contextComposition.skillLoadTokensEstSeparate, null);
  assert.match(buildWeeklyReport(data).markdown, /separate overlapping .SKILL.md. load est.=N\/A tokens/);
});
