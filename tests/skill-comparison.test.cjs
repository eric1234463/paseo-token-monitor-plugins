const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { computeDistribution: dist } = require("../.test-build/shared/skill-trends.js");
const { weeklyMedianDelta } = require("../.test-build/shared/skill-comparison.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
const { analyticsSkillCostsOutputSchema } = require("../.test-build/shared/analytics.js");

const previous = {
  weekId: "2026-W53", turns: 2, completed: 2, partialWeek: false, unknownVersions: 0,
  fingerprints: ["ab0123456789"], totalTokens: dist([150, 250]), freshTokens: dist([60, 90]),
  durationMs: dist([2000, 4000]), reportedCostUsd: dist([]),
};
const current = {
  ...previous, weekId: "2027-W01", fingerprints: ["ab0123456789", "ba0123456789"],
  completed: 1, totalTokens: dist([80, 120]), durationMs: dist([2000, 10000]),
};

test("weekly comparisons reject gaps, partial weeks, mixed known/missing samples and zero baselines", () => {
  const compare = (a, b) => weeklyMedianDelta([a, b], "totalTokens");
  assert.equal(compare(previous, current), "-50.0%");
  assert.equal(weeklyMedianDelta([previous, current], "durationMs"), "+100.0%");
  assert.equal(weeklyMedianDelta([previous, current], "durationMs", "multiple"), null);
  assert.equal(weeklyMedianDelta([previous, current], "totalTokens", "Unknown model"), null);
  assert.equal(compare({ ...previous, weekId: "2026-W52" }, current), null);
  assert.equal(compare({ ...previous, partialWeek: true }, current), null);
  assert.equal(compare(previous, { ...current, partialWeek: true }), null);
  assert.equal(compare(previous, { ...current, totalTokens: dist([30]) }), null);
  assert.equal(compare({ ...previous, totalTokens: dist([0, 0]) }, current), null);
  assert.equal(compare(previous, { ...current, totalTokens: dist([0, 0]) }), "-100.0%");
  assert.equal(weeklyMedianDelta([current], "durationMs"), null);
});

test("weekly trend tables retain method, model, metric denominators, observed reads and quality before the private ledger", async t => {
  const dir = mkdtempSync(join(tmpdir(), "skill-comparison-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createAnalyticsStore({ directory: dir, now: () => Date.parse("2027-01-11T09:10:00+08:00") });
  t.after(() => store.close());
  await store.grantConsent(true);
  const input = await store.queryWeekData("2027-W01");
  const trends = [{
    skill: "diagnose", provider: "codex", model: "demo", method: "window", provisional: false,
    weeks: [previous, current],
    versions: current.fingerprints.map((fingerprint, i) => ({
      ...current, fingerprint, firstWeekId: i ? current.weekId : previous.weekId, lastWeekId: current.weekId,
    })),
  }];
  const model = analyticsSkillCostsOutputSchema.parse({ ...input.skillCosts, trends, weekId: "2027-W01" });
  const report = buildWeeklyReport({ ...input, skillTrends: model.trends }).markdown;
  const start = report.indexOf("### Skill performance by week");
  const end = report.indexOf("## 8. All-Session Breakdown");
  assert.ok(start > 0 && end > start);
  const section = report.slice(start, end);
  assert.match(section, /diagnose · codex · demo · window.*2027-W01.*1 \/ 2.*100 \/ 100 \/ 116 \(2\).*P50 -50\.0%.*P50 \+100\.0%.*N\/A/);
  assert.match(section, /Read ab0123456789/);
  assert.match(section, /Read ba0123456789/);
  trends[0].versions[0].fingerprint = "private data";
  assert.equal(analyticsSkillCostsOutputSchema.safeParse({ ...model, trends }).success, false);
});
