const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { computeSkillCosts } = require("../.test-build/shared/skill-costs.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { formatReportedUsd } = require("../.test-build/shared/analytics.js");

test("reported USD distinguishes tiny amounts, missing data and zero in both views", () => {
  assert.equal(formatReportedUsd(null), "N/A");
  assert.equal(formatReportedUsd(0), "$0.0000");
  assert.equal(formatReportedUsd(0.00001), "<$0.0001");
  assert.equal(formatReportedUsd(0.0001), "$0.0001");
});

function assertPartitionInvariant(summary) {
  const rowUnits = summary.rows.reduce((sum, r) => sum + r.units, 0);
  assert.equal(
    rowUnits + summary.unmatchedUnits + summary.ambiguousUnits + summary.sharedUnits + summary.unassignedUnits,
    summary.totalUnits,
    "Partition invariant violated: rows + unmatched + ambiguous + shared + unassigned must equal totalUnits",
  );
  // Ensure no identifiers leak in public row shape
  const allowedKeys = new Set([
    "provider",
    "skill",
    "method",
    "turns",
    "units",
    "inputTokens",
    "nonReadInputTokens",
    "outputTokens",
    "reportedCostUsd",
    "provisional",
    "partial",
  ]);
  for (const row of summary.rows) {
    for (const k of Object.keys(row)) {
      assert.ok(allowedKeys.has(k), `Unexpected key in SkillCostRow: ${k}`);
    }
  }
}

test("computeSkillCosts handles all 6 providers, exact precedence, fallback for unknown provider keys, foreign-week guard, and live_hook exclusion", () => {
  const providers = ["codex", "claude", "grok", "devin", "antigravity", "pi"];
  const turns = providers.map((p, idx) => ({
    turnKey: `turn-${p}-1`,
    provider: p,
    sessionKey: `sess-${p}`,
    endMs: 10_000 + idx * 1000,
    latencyMs: 2_000,
    skillBucket: "single_skill",
    skillLabel: `skill-${p}`,
  }));

  // Foreign-week turn with exact key on codex
  turns.push({
    turnKey: "turn-codex-foreign",
    provider: "codex",
    sessionKey: "sess-codex",
    endMs: 5_000,
    latencyMs: 1_000,
    skillBucket: "single_skill",
    skillLabel: "skill-foreign",
    foreignWeek: true,
  });

  const units = [
    // Exact matches for codex, claude, devin
    { provider: "codex", sessionKey: "sess-codex", turnKey: "turn-codex-1", timestampMs: 9_500, inputTokens: 1000, nonReadInputTokens: 400, outputTokens: 100, reportedCostUsd: 0.01, provisional: false, source: "provider_reconcile" },
    { provider: "claude", sessionKey: "sess-claude", turnKey: "turn-claude-1", timestampMs: 10_500, inputTokens: 2000, nonReadInputTokens: 1200, outputTokens: 200, reportedCostUsd: 0.03, provisional: true, source: "provider_reconcile" },
    { provider: "devin", sessionKey: "sess-devin", turnKey: "turn-devin-1", timestampMs: 12_500, inputTokens: 1500, nonReadInputTokens: 1000, outputTokens: 150, reportedCostUsd: null, provisional: true, source: "provider_reconcile" },
    // Window fallback for grok (null turnKey), antigravity (unrecorded provider key falls back), pi (null turnKey)
    { provider: "grok", sessionKey: "sess-grok", turnKey: null, timestampMs: 11_500, inputTokens: 800, nonReadInputTokens: 500, outputTokens: 80, reportedCostUsd: 0.005, provisional: true, source: "provider_reconcile" },
    { provider: "antigravity", sessionKey: "sess-antigravity", turnKey: "provider-native-unknown-key", timestampMs: 13_500, inputTokens: 900, nonReadInputTokens: 600, outputTokens: 90, reportedCostUsd: null, provisional: true, source: "provider_reconcile" },
    { provider: "pi", sessionKey: "sess-pi", turnKey: null, timestampMs: 14_500, inputTokens: 700, nonReadInputTokens: 300, outputTokens: 70, reportedCostUsd: 0.004, provisional: true, source: "provider_reconcile" },
    // Exact foreign-week link: timestamp 9500 falls inside turn-codex-1's window (8000, 10000],
    // but MUST NOT fall back to turn-codex-1 because exact foreign-week link exists!
    { provider: "codex", sessionKey: "sess-codex", turnKey: "turn-codex-foreign", timestampMs: 9_500, inputTokens: 9999, nonReadInputTokens: 9999, outputTokens: 999, reportedCostUsd: 0.99, provisional: false, source: "provider_reconcile" },
    // live_hook unit MUST be completely excluded
    { provider: "codex", sessionKey: "sess-codex", turnKey: "turn-codex-1", timestampMs: 9_500, inputTokens: 5000, nonReadInputTokens: 5000, outputTokens: 500, reportedCostUsd: 0.5, provisional: true, source: "live_hook" },
  ];

  const summary = computeSkillCosts(units, turns);
  assertPartitionInvariant(summary);
  assert.equal(summary.totalUnits, 7); // 8 minus 1 live_hook
  assert.equal(summary.rows.length, 6);
  assert.equal(summary.unmatchedUnits, 1); // foreign-week unit did NOT fall back!
  assert.equal(summary.ambiguousUnits, 0);
  assert.equal(summary.sharedUnits, 0);
  assert.equal(summary.unassignedUnits, 0);

  const byProv = new Map(summary.rows.map((r) => [r.provider, r]));
  assert.equal(byProv.get("codex").method, "exact");
  assert.equal(byProv.get("codex").inputTokens, 1000);
  assert.equal(byProv.get("codex").provisional, false);
  assert.equal(byProv.get("claude").method, "exact");
  assert.equal(byProv.get("devin").method, "exact");
  assert.equal(byProv.get("devin").reportedCostUsd, null);
  assert.equal(byProv.get("grok").method, "window");
  assert.equal(byProv.get("antigravity").method, "window");
  assert.equal(byProv.get("pi").method, "window");
});

test("computeSkillCosts enforces half-open (start, end] adjacent boundaries, overlapping/competitor ambiguity, invalid latencies, shared/unassigned/CLI, and partial/USD rules", () => {
  const turns = [
    // Adjacent turns: (1000, 2000] and (2000, 3000]
    { turnKey: "t1", provider: "codex", sessionKey: "s1", endMs: 2000, latencyMs: 1000, skillBucket: "single_skill", skillLabel: "alpha" },
    { turnKey: "t2", provider: "codex", sessionKey: "s1", endMs: 3000, latencyMs: 1000, skillBucket: "single_skill", skillLabel: "beta" },
    // Overlapping turns: (4000, 6000] (single_skill) and (5000, 7000] (unassigned competitor!)
    { turnKey: "t3", provider: "codex", sessionKey: "s1", endMs: 6000, latencyMs: 2000, skillBucket: "single_skill", skillLabel: "gamma" },
    { turnKey: "t4", provider: "codex", sessionKey: "s1", endMs: 7000, latencyMs: 2000, skillBucket: "unassigned", skillLabel: null },
    // Shared turn: (8000, 9000]
    { turnKey: "t5", provider: "codex", sessionKey: "s1", endMs: 9000, latencyMs: 1000, skillBucket: "shared", skillLabel: null },
    // Invalid latencies (0 and null) -> never match by window
    { turnKey: "t6", provider: "codex", sessionKey: "s1", endMs: 10000, latencyMs: 0, skillBucket: "single_skill", skillLabel: "zero-lat" },
    { turnKey: "t7", provider: "codex", sessionKey: "s1", endMs: 11000, latencyMs: null, skillBucket: "single_skill", skillLabel: "null-lat" },
  ];

  const units = [
    // ts = 1000 is at open start of (1000, 2000] -> unmatched!
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 1000, inputTokens: 10, nonReadInputTokens: 10, outputTokens: 1, reportedCostUsd: 0.001, provisional: false },
    // ts = 2000 is at closed end of (1000, 2000] and open start of (2000, 3000] -> matches t1 (alpha) uniquely!
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 2000, inputTokens: 100, nonReadInputTokens: 60, outputTokens: 20, reportedCostUsd: 0.01, provisional: false },
    // Second unit in t1 missing nonReadInputTokens & reportedCostUsd -> alpha row becomes partial=true, reportedCostUsd=null (no incomplete USD!)
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 1500, inputTokens: 200, nonReadInputTokens: null, outputTokens: 30, reportedCostUsd: null, provisional: false },
    // ts = 2001 -> matches t2 (beta) uniquely, with all outputTokens null -> outputTokens=null, partial=true
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 2001, inputTokens: 300, nonReadInputTokens: 100, outputTokens: null, reportedCostUsd: 0.02, provisional: false },
    // ts = 5500 -> overlaps t3 (gamma) AND t4 (unassigned competitor) -> ambiguous!
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 5500, inputTokens: 400, nonReadInputTokens: 200, outputTokens: 40, reportedCostUsd: 0.03, provisional: false },
    // Exact match to t3 at ts = 5500 -> exact precedence beats overlap!
    { provider: "codex", sessionKey: "s1", turnKey: "t3", timestampMs: 5500, inputTokens: 500, nonReadInputTokens: 250, outputTokens: 50, reportedCostUsd: 0.04, provisional: false },
    // ts = 6500 -> matches t4 (unassigned) uniquely -> unassignedUnits!
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 6500, inputTokens: 600, nonReadInputTokens: 300, outputTokens: 60, reportedCostUsd: 0.05, provisional: false },
    // ts = 8500 -> matches t5 (shared) uniquely -> sharedUnits (never allocated to individual skills!)
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 8500, inputTokens: 700, nonReadInputTokens: 350, outputTokens: 70, reportedCostUsd: 0.06, provisional: false },
    // ts = 10000 / 11000 with 0/null latency -> unmatched!
    { provider: "codex", sessionKey: "s1", turnKey: null, timestampMs: 10000, inputTokens: 80, nonReadInputTokens: 40, outputTokens: 8, reportedCostUsd: null, provisional: false },
    // Standalone CLI session with no turns -> unmatched!
    { provider: "claude", sessionKey: "cli-only", turnKey: null, timestampMs: 5000, inputTokens: 90, nonReadInputTokens: 45, outputTokens: 9, reportedCostUsd: null, provisional: true },
  ];

  const summary = computeSkillCosts(units, turns);
  assertPartitionInvariant(summary);
  assert.equal(summary.totalUnits, 10);
  assert.equal(summary.unmatchedUnits, 3); // ts=1000, ts=10000, cli-only
  assert.equal(summary.ambiguousUnits, 1); // ts=5500 without turnKey
  assert.equal(summary.sharedUnits, 1); // t5
  assert.equal(summary.unassignedUnits, 1); // t4

  const alpha = summary.rows.find((r) => r.skill === "alpha" && r.method === "window");
  assert.ok(alpha);
  assert.equal(alpha.turns, 1);
  assert.equal(alpha.units, 2);
  assert.equal(alpha.inputTokens, 300);
  assert.equal(alpha.nonReadInputTokens, 60);
  assert.equal(alpha.outputTokens, 50);
  assert.equal(alpha.reportedCostUsd, null); // incomplete USD must stay null!
  assert.equal(alpha.partial, true);

  const beta = summary.rows.find((r) => r.skill === "beta" && r.method === "window");
  assert.ok(beta);
  assert.equal(beta.outputTokens, null);
  assert.equal(beta.partial, true);
  assert.equal(beta.reportedCostUsd, 0.02);

  const gammaExact = summary.rows.find((r) => r.skill === "gamma" && r.method === "exact");
  assert.ok(gammaExact);
  assert.equal(gammaExact.inputTokens, 500);
  assert.equal(gammaExact.reportedCostUsd, 0.04);
  assert.equal(gammaExact.partial, false);
});

test("computeSkillCosts scales cleanly in O(n log n) over thousands of turns and units", () => {
  const turns = [];
  const units = [];
  for (let i = 0; i < 2000; i++) {
    const endMs = (i + 1) * 1000;
    turns.push({
      turnKey: `t-${i}`,
      provider: "codex",
      sessionKey: "s-long",
      endMs,
      latencyMs: 1000,
      skillBucket: i % 5 === 0 ? "shared" : i % 3 === 0 ? "unassigned" : "single_skill",
      skillLabel: i % 5 === 0 || i % 3 === 0 ? null : `skill-${i % 4}`,
    });
  }
  for (let i = 0; i < 5000; i++) {
    units.push({
      provider: "codex",
      sessionKey: "s-long",
      turnKey: null,
      timestampMs: 500 + i * 400,
      inputTokens: 100,
      nonReadInputTokens: 50,
      outputTokens: 10,
      reportedCostUsd: 0.001,
      provisional: false,
    });
  }
  const t0 = Date.now();
  const summary = computeSkillCosts(units, turns);
  const elapsed = Date.now() - t0;
  assertPartitionInvariant(summary);
  assert.equal(summary.totalUnits, 5000);
  assert.ok(elapsed < 1000, `Expected O(n log n) sweep to complete quickly, took ${elapsed}ms`);
});

test("SQL integration: store.querySkillCosts & buildWeeklyReport render cross-provider skill estimates before All-Session Breakdown without double counting", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-skill-costs-sql-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T10:00:00+08:00"); // Tue in 2026-W50
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  // Turn 1 (exact match, codex, diff-review)
  await store.upsertTurn({
    rawTurnKey: "codex:sess-1:turn-1",
    rawSessionId: "sess-1",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: clock + 5000,
    outcome: "completed",
    latencyMs: 3000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 100,
    toolResultTokensEst: 200,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "diff-review",
    skillBucket: "single_skill",
    skillLoadTokensEst: 400, // overlapping SKILL.md load — must NOT be double-added!
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  // Turn 2 (window match, claude, pr-review)
  await store.upsertTurn({
    rawTurnKey: "claude:sess-2:turn-2",
    rawSessionId: "sess-2",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "claude",
    model: "claude-sonnet-4-6",
    timestampMs: clock + 15000,
    outcome: "completed",
    latencyMs: 4000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 100,
    toolResultTokensEst: 200,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "pr-review",
    skillBucket: "single_skill",
    skillLoadTokensEst: 500,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  // Foreign-week turn in 2026-W51 (Mon 00:00:05 HKT)
  const w51Start = Date.parse("2026-12-14T00:00:05+08:00");
  await store.upsertTurn({
    rawTurnKey: "codex:sess-1:turn-w51",
    rawSessionId: "sess-1",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: w51Start,
    outcome: "completed",
    latencyMs: 10000, // overlaps end of W50!
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 0,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "next-week-skill",
    skillBucket: "single_skill",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  await store.upsertUsageUnits([
    // Exact match to Turn 1
    {
      rawUnitId: "codex:u1",
      rawSessionId: "sess-1",
      rawWorkspaceId: "ws-1",
      rawTurnId: "turn-1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock + 4000,
      inputTokens: 1000,
      cacheReadTokens: 600,
      cacheWriteTokens: null,
      nonReadInputTokens: 400,
      outputTokens: 120,
      reasoningTokens: 50,
      reportedCostUsd: 0.02,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    // Window match to Turn 2 (rawTurnId: null, ts inside (11000, 15000])
    {
      rawUnitId: "claude:u2",
      rawSessionId: "sess-2",
      rawWorkspaceId: "ws-1",
      rawTurnId: null,
      provider: "claude",
      model: "claude-sonnet-4-6",
      timestampMs: clock + 13000,
      inputTokens: 2500,
      cacheReadTokens: 1000,
      cacheWriteTokens: 500,
      nonReadInputTokens: 1500,
      outputTokens: 300,
      reasoningTokens: null,
      reportedCostUsd: 0.05,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
    // Cross-week unit in W50 belonging to foreign W51 turn -> unmatched (not misattributed!)
    {
      rawUnitId: "codex:u-cross",
      rawSessionId: "sess-1",
      rawWorkspaceId: "ws-1",
      rawTurnId: "turn-w51",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: Date.parse("2026-12-13T23:59:58+08:00"),
      inputTokens: 800,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 800,
      outputTokens: 80,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const sc = await store.querySkillCosts("2026-W50");
  assertPartitionInvariant(sc);
  assert.equal(sc.totalUnits, 3);
  assert.equal(sc.unmatchedUnits, 1); // foreign W51 turn link
  assert.equal(sc.rows.length, 2);

  const codexRow = sc.rows.find((r) => r.provider === "codex" && r.skill === "diff-review");
  assert.ok(codexRow);
  assert.equal(codexRow.method, "exact");
  assert.equal(codexRow.inputTokens, 1000); // SKILL.md load (400) & reasoning (50) NOT double-added!
  assert.equal(codexRow.reportedCostUsd, 0.02);

  const claudeRow = sc.rows.find((r) => r.provider === "claude" && r.skill === "pr-review");
  assert.ok(claudeRow);
  assert.equal(claudeRow.method, "window");
  assert.equal(claudeRow.inputTokens, 2500);
  assert.equal(claudeRow.provisional, true);

  const weekData = await store.queryWeekData("2026-W50");
  const built = buildWeeklyReport(weekData);
  const costSectionIdx = built.markdown.indexOf("### Cross-Provider Skill Execution Cost Estimates");
  const ledgerIdx = built.markdown.indexOf("## 8. All-Session Breakdown");
  assert.ok(costSectionIdx > 0, "Report must include Cross-Provider Skill Execution Cost Estimates");
  assert.ok(ledgerIdx > costSectionIdx, "Skill cost estimates must appear BEFORE All-Session Breakdown so AI reads them");
  assert.match(built.markdown, /\| codex \| diff-review \| exact \| 1 \| 1 \| 1,000 \| 400 \| 120 \| \$0\.0200 \| complete \|/);
  assert.match(built.markdown, /\| claude \| pr-review \| window \| 1 \| 1 \| 2,500 \| 1,500 \| 300 \| \$0\.0500 \| provisional \|/);
});

test("Antigravity whole-second precision [ts, ts+999]: real -64ms pattern, adjacent ambiguity, other providers unpadded, subsecond unpadded, exact priority, invalid ts", () => {
  const turns = [
    // Real Antigravity turn starting 64ms after whole-second 10_000: (10_064, 15_064]
    { turnKey: "ag-t1", provider: "antigravity", sessionKey: "ag-s1", endMs: 15_064, latencyMs: 5_000, skillBucket: "single_skill", skillLabel: "ag-skill" },
    // Adjacent Antigravity turns both intersecting second [20_000, 20_999]: (19_000, 20_200] and (20_200, 22_000]
    { turnKey: "ag-t2", provider: "antigravity", sessionKey: "ag-s1", endMs: 20_200, latencyMs: 1_200, skillBucket: "single_skill", skillLabel: "adj-a" },
    { turnKey: "ag-t3", provider: "antigravity", sessionKey: "ag-s1", endMs: 22_000, latencyMs: 1_800, skillBucket: "single_skill", skillLabel: "adj-b" },
    // Antigravity turn with null latency (exact still matches even without duration!)
    { turnKey: "ag-t-nolat", provider: "antigravity", sessionKey: "ag-s1", endMs: 30_000, latencyMs: null, skillBucket: "single_skill", skillLabel: "exact-nolat" },
    // Codex turn with identical -64ms geometry: (10_064, 15_064] — MUST NOT get second-precision expansion!
    { turnKey: "cx-t1", provider: "codex", sessionKey: "cx-s1", endMs: 15_064, latencyMs: 5_000, skillBucket: "single_skill", skillLabel: "cx-skill" },
  ];

  const units = [
    // 1. Real Antigravity pattern: whole-second 10_000 (64ms before hook start 10_064) -> matches ag-t1 via window!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: null, timestampMs: 10_000, inputTokens: 1200, nonReadInputTokens: 600, outputTokens: 120, reportedCostUsd: null, provisional: true },
    // 2. Antigravity subsecond 10_001 -> NOT expanded, strictly before 10_064 -> unmatched!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: null, timestampMs: 10_001, inputTokens: 500, nonReadInputTokens: 200, outputTokens: 50, reportedCostUsd: null, provisional: true },
    // 3. Antigravity whole-second 20_000 intersects BOTH ag-t2 and ag-t3 -> ambiguous!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: null, timestampMs: 20_000, inputTokens: 800, nonReadInputTokens: 400, outputTokens: 80, reportedCostUsd: null, provisional: true },
    // 4. Antigravity exact match during ambiguous second 20_000 -> exact priority beats ambiguity!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: "ag-t2", timestampMs: 20_000, inputTokens: 900, nonReadInputTokens: 450, outputTokens: 90, reportedCostUsd: null, provisional: true },
    // 5. Antigravity exact match with null latency -> still matches via exact!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: "ag-t-nolat", timestampMs: 30_000, inputTokens: 300, nonReadInputTokens: 150, outputTokens: 30, reportedCostUsd: null, provisional: true },
    // 6. Codex whole-second 10_000 -> NO expansion -> unmatched!
    { provider: "codex", sessionKey: "cx-s1", turnKey: null, timestampMs: 10_000, inputTokens: 700, nonReadInputTokens: 350, outputTokens: 70, reportedCostUsd: null, provisional: false },
    // 7. Invalid timestamp (NaN) -> unmatched without crashing!
    { provider: "antigravity", sessionKey: "ag-s1", turnKey: null, timestampMs: Number.NaN, inputTokens: 100, nonReadInputTokens: 50, outputTokens: 10, reportedCostUsd: null, provisional: true },
  ];

  const summary = computeSkillCosts(units, turns);
  assertPartitionInvariant(summary);
  assert.equal(summary.totalUnits, 7);
  assert.equal(summary.ambiguousUnits, 1); // unit #3
  assert.equal(summary.unmatchedUnits, 3); // unit #2 (subsecond), #6 (codex), #7 (NaN)

  const agWin = summary.rows.find((r) => r.provider === "antigravity" && r.skill === "ag-skill" && r.method === "window");
  assert.ok(agWin);
  assert.equal(agWin.inputTokens, 1200);

  const agExact = summary.rows.find((r) => r.provider === "antigravity" && r.skill === "adj-a" && r.method === "exact");
  assert.ok(agExact);
  assert.equal(agExact.inputTokens, 900);

  const agNoLat = summary.rows.find((r) => r.provider === "antigravity" && r.skill === "exact-nolat" && r.method === "exact");
  assert.ok(agNoLat);
  assert.equal(agNoLat.inputTokens, 300);
});

test("SQL >1d cross-week turn overlap (36h turn ending Tue W51, starting Sun W50) prevents misattribution in W50", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-long-cross-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T10:00:00+08:00");
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  // 36-hour turn ending Tuesday 2026-12-15 08:00 HKT (W51) -> started Sunday 2026-12-13 20:00 HKT (W50), >1d past endMs!
  const tueW51 = Date.parse("2026-12-15T08:00:00+08:00");
  const thirtySixHours = 36 * 60 * 60 * 1000;
  clock = tueW51;
  // Also a W50 turn overlapping Sunday 2026-12-13 22:00-23:00 HKT on the same session
  const sunW50End = Date.parse("2026-12-13T23:00:00+08:00");
  await store.upsertTurn({
    rawTurnKey: "codex:s-long:t-w50",
    rawSessionId: "s-long",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: sunW50End,
    outcome: "completed",
    latencyMs: 60 * 60 * 1000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 0,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "sun-w50-skill",
    skillBucket: "single_skill",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  // Unit at Sunday 22:30 HKT intersects BOTH t-w50 AND the >1d foreign 36h turn -> MUST be ambiguous (NOT attributed to sun-w50-skill)!
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:sun-unit",
      rawSessionId: "s-long",
      rawWorkspaceId: "ws-1",
      rawTurnId: null,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: Date.parse("2026-12-13T22:30:00+08:00"),
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 1000,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const before = await store.getWeekDataWatermark("2026-W50");
  assert.equal((await store.querySkillCosts("2026-W50")).rows.length, 1);

  await store.upsertTurn({
    rawTurnKey: "codex:s-long:t-36h",
    rawSessionId: "s-long",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: tueW51,
    outcome: "completed",
    latencyMs: thirtySixHours,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 0,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "long-w51-skill",
    skillBucket: "single_skill",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  const after = await store.getWeekDataWatermark("2026-W50");
  assert.notEqual(after.fingerprint, before.fingerprint, "late overlapping turn must refresh the earlier weekly report");
  const sc = await store.querySkillCosts("2026-W50");
  assertPartitionInvariant(sc);
  assert.equal(sc.totalUnits, 1);
  assert.equal(sc.ambiguousUnits, 1, ">1d foreign-week turn overlapping W50 must compete and mark unit ambiguous");
  assert.equal(sc.rows.length, 0);
});
