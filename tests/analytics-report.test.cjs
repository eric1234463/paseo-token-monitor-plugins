const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
  hktWeekId,
  hktWeekBounds,
  previousHktWeekId,
  weeklyReportDueMs,
  latestDueCompletedWeekId,
} = require("../.test-build/shared/analytics.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { createAnalyticsController } = require("../.test-build/server/analytics.js");

test("HKT week boundaries enforce Mon 00:00 UTC+8 to Mon 00:00 UTC+8 and Mon 09:00 UTC+8 schedule", () => {
  // Sunday 23:59:59.999 HKT vs Monday 00:00:00.000 HKT
  const sunLate = Date.parse("2026-12-13T23:59:59.999+08:00");
  const monStart = Date.parse("2026-12-14T00:00:00.000+08:00");
  assert.equal(hktWeekId(sunLate), "2026-W50");
  assert.equal(hktWeekId(monStart), "2026-W51");
  assert.equal(previousHktWeekId("2026-W51"), "2026-W50");

  // ISO year boundary 2026-W53 -> 2027-W01
  const w53End = Date.parse("2027-01-03T23:59:59.000+08:00");
  const w01Start = Date.parse("2027-01-04T00:00:00.000+08:00");
  assert.equal(hktWeekId(w53End), "2026-W53");
  assert.equal(hktWeekId(w01Start), "2027-W01");
  assert.equal(previousHktWeekId("2027-W01"), "2026-W53");

  const bounds = hktWeekBounds("2026-W50");
  assert.equal(bounds.startMs, Date.parse("2026-12-07T00:00:00.000+08:00"));
  assert.equal(bounds.endMs, Date.parse("2026-12-14T00:00:00.000+08:00"));
  assert.equal(weeklyReportDueMs("2026-W50"), Date.parse("2026-12-14T09:00:00.000+08:00"));

  const consentAt = Date.parse("2026-12-01T00:00:00+08:00");
  // Monday 08:59 HKT -> 2026-W50 is NOT due yet (2026-W49 is)
  assert.equal(latestDueCompletedWeekId(Date.parse("2026-12-14T08:59:00+08:00"), consentAt), "2026-W49");
  // Monday 09:00 HKT -> 2026-W50 IS due
  assert.equal(latestDueCompletedWeekId(Date.parse("2026-12-14T09:00:00+08:00"), consentAt), "2026-W50");
});

test("cross-week sessions split cleanly by unit timestamp and weekly catchup generates idempotent report & readiness index", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-weekly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-07T01:00:00+08:00"); // Start of 2026-W50
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  const sunNight = Date.parse("2026-12-13T23:55:00+08:00"); // 2026-W50
  const monMorning = Date.parse("2026-12-14T00:05:00+08:00"); // 2026-W51

  await store.upsertSession({
    rawSessionId: "cross-week-sess",
    rawWorkspaceId: "ws-main",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: sunNight,
    coverage: "complete",
    provisional: false,
  });
  await store.upsertSession({
    rawSessionId: "subagent-sess",
    rawWorkspaceId: "ws-main",
    rawParentAgentId: "parent-1",
    agentRole: "subagent",
    isBackground: false,
    provider: "claude",
    model: "claude-sonnet-4-6",
    sourceKind: "paseo",
    activityMs: sunNight,
    coverage: "partial",
    provisional: true,
    incompleteReason: "provisional_adapter",
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "u-w50",
      rawSessionId: "cross-week-sess",
      rawWorkspaceId: "ws-main",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: sunNight,
      inputTokens: 100_000,
      cacheReadTokens: 30_000,
      cacheWriteTokens: null,
      nonReadInputTokens: 70_000,
      outputTokens: 5_000,
      reasoningTokens: 1_000,
      reportedCostUsd: 0.25,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    {
      rawUnitId: "u-w50-sub",
      rawSessionId: "subagent-sess",
      rawWorkspaceId: "ws-main",
      provider: "claude",
      model: "claude-sonnet-4-6",
      timestampMs: sunNight + 1000,
      inputTokens: 25_000,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 2_000,
      nonReadInputTokens: 20_000,
      outputTokens: 2_000,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: true,
      source: "provider_reconcile",
      coverage: "partial",
    },
    {
      rawUnitId: "u-w51",
      rawSessionId: "cross-week-sess",
      rawWorkspaceId: "ws-main",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: monMorning,
      inputTokens: 50_000,
      cacheReadTokens: 40_000,
      cacheWriteTokens: null,
      nonReadInputTokens: 10_000,
      outputTokens: 3_000,
      reasoningTokens: null,
      reportedCostUsd: 0.1,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  await store.upsertWasteRecords([
    {
      rawWasteId: "w-dup-1",
      rawSessionId: "codex:cross-week-sess",
      rawWorkspaceId: "ws-main",
      timestampMs: sunNight,
      ruleId: "duplicate_read",
      confidence: "high",
      measured: true,
      affectedTokensEst: 12_500,
      matchedCount: 3,
    },
    {
      rawWasteId: "w-unknown-1",
      rawSessionId: "codex:cross-week-sess",
      rawWorkspaceId: "ws-main",
      timestampMs: sunNight,
      ruleId: "polling",
      confidence: "medium",
      measured: false,
      affectedTokensEst: 0,
      matchedCount: 2,
    },
  ]);

  // Verify cross-week split
  const w50Data = await store.queryWeekData("2026-W50");
  const w51Data = await store.queryWeekData("2026-W51");
  assert.equal(w50Data.totals.inputTokens, 125_000);
  assert.equal(w51Data.totals.inputTokens, 50_000);

  // Verify ranked actions <= 5, unknowns not counted as savings, parent vs subagent comparison present
  const built = buildWeeklyReport(w50Data);
  assert.ok(built.rankedActions.length > 0 && built.rankedActions.length <= 5);
  assert.match(built.markdown, /## 1\. Totals & Week-over-Week/);
  assert.match(built.markdown, /## 2\. Completeness & Coverage/);
  assert.match(built.markdown, /## 3\. Ranked Actions \(Top 5\)/);
  assert.match(built.markdown, /## 6\. Agent Role & Parent vs Subagent Comparison/);
  assert.match(built.markdown, /Parent vs Subagent share/);
  assert.match(built.markdown, /## 8\. All-Session Breakdown/);
  assert.match(built.markdown, /\*\*never\*\* counted as savings/);

  // Simulate Monday 09:05 HKT restart catchup
  clock = Date.parse("2026-12-14T09:05:00+08:00");
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, { store, roots: {}, now: () => clock, disableTimers: true });
  const generated = await controller.checkWeeklyCatchup();
  assert.ok(generated);
  assert.equal(generated.weekId, "2026-W50");

  // Second catchup is idempotent (already generated)
  const second = await controller.checkWeeklyCatchup();
  assert.equal(second, null);

  // Readiness file reflects control flag and SHA256
  const readiness = JSON.parse(readFileSync(store.paths.readinessPath, "utf8"));
  assert.equal(readiness.weeklyEnabled, true);
  assert.equal(readiness.latestWeekId, "2026-W50");
  assert.equal(readiness.readyForAiReview, true);
  assert.equal(readiness.latestContentSha256, generated.contentSha256);

  // Disabling weekly flag independently leaves recording active and flips readiness flag
  await store.setWeeklyEnabled(false);
  const readinessOff = JSON.parse(readFileSync(store.paths.readinessPath, "utf8"));
  assert.equal(readinessOff.recordingState, "active");
  assert.equal(readinessOff.weeklyEnabled, false);
  assert.equal(readinessOff.readyForAiReview, false);
});

async function readyStore(t) {
  const directory = mkdtempSync(join(tmpdir(), "weekly-readiness-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-07T00:00:00+08:00");
  const store = createAnalyticsStore({ directory, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);
  clock = Date.parse("2026-12-14T09:05:00+08:00");
  return { store, readIndex: () => JSON.parse(readFileSync(store.paths.readinessPath, "utf8")), now: () => clock };
}

test("disabling weekly review wins a race with an earlier readiness publication", async t => {
  const { store, readIndex } = await readyStore(t);
  const fs = require("node:fs/promises");
  const rename = fs.rename;
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  t.mock.method(fs, "rename", async (from, to) => {
    if (first && to === store.paths.readinessPath) {
      first = false;
      blocked.resolve();
      await release.promise;
    }
    return rename(from, to);
  });
  const publication = store.saveWeeklyReport("2026-W50", "report", { sessionCount: 1, turnCount: 1, status: "ready" });
  await blocked.promise;
  const disable = store.setWeeklyEnabled(false);
  // Allow the second write to overtake the first if the publisher is not serialized.
  await Promise.race([disable, new Promise(resolve => setTimeout(resolve, 60))]);
  release.resolve();
  await Promise.all([publication, disable]);
  assert.equal(readIndex().weeklyEnabled, false);
  assert.equal(readIndex().readyForAiReview, false);
});

test("weekly catchup repairs a missing readiness index without new data and then stops", async t => {
  const { store, readIndex, now } = await readyStore(t);
  const c = createAnalyticsController(new AbortController().signal, { store, roots: {}, now, disableTimers: true });
  t.after(() => c.stop());
  rmSync(store.paths.readinessPath);
  mkdirSync(store.paths.readinessPath);
  await assert.rejects(c.checkWeeklyCatchup());
  rmSync(store.paths.readinessPath, { recursive: true });
  const saved = await c.checkWeeklyCatchup();
  assert.ok(saved);
  assert.equal(readIndex().latestContentSha256, saved.contentSha256);
  assert.equal(await c.checkWeeklyCatchup(), null);
});

test("overlapping same-revision reports recover when the second index rename fails", async t => {
  const { store, readIndex, now } = await readyStore(t);
  const c = createAnalyticsController(new AbortController().signal, { store, roots: {}, now, disableTimers: true });
  t.after(() => c.stop());
  const fs = require("node:fs/promises");
  const rename = fs.rename;
  const blocked = Promise.withResolvers();
  const release = Promise.withResolvers();
  let writes = 0;
  t.mock.method(fs, "rename", async (from, to) => {
    if (to === store.paths.readinessPath) {
      writes++;
      if (writes === 1) {
        blocked.resolve();
        await release.promise;
      } else if (writes === 2) throw new Error("index rename failed");
    }
    return rename(from, to);
  });
  const save = body => store.saveWeeklyReport("2026-W50", body, { sessionCount: 1, turnCount: 1, status: "ready" });
  const first = save("report A");
  await blocked.promise;
  const second = assert.rejects(save("report B"), /index rename failed/);
  // While A is waiting on the index, let B attempt to publish its distinct report.
  await new Promise(resolve => setTimeout(resolve, 60));
  release.resolve();
  await Promise.all([first, second]);
  const repair = await c.checkWeeklyCatchup();
  assert.ok(repair, "failed second publication must invalidate the first saved revision");
  assert.equal(readIndex().latestContentSha256, repair.contentSha256);
  assert.equal(await c.checkWeeklyCatchup(), null);
});

test("queued weekly publication cannot restore a report after deletion revokes consent", async t => {
  const { store, readIndex } = await readyStore(t);
  const save = () => store.saveWeeklyReport("2026-W50", "report", { sessionCount: 1, turnCount: 1, status: "ready" });
  const pending = save();
  const deletion = store.deleteAllData();
  const stale = assert.rejects(save(), /consent/);
  const [report, deleted] = await Promise.all([pending, deletion, stale]);
  assert.equal(deleted.ok, true);
  assert.equal(require("node:fs").existsSync(report.filePath), false);
  assert.equal(readIndex().readyForAiReview, false);
  assert.equal(readIndex().latestWeekId, null);
});

test("another client enabling recording during cleanup cannot authorize queued pre-delete Markdown", async t => {
  const { store, readIndex } = await readyStore(t);
  const fs = require("node:fs/promises");
  const rm = fs.rm;
  const cleaning = Promise.withResolvers();
  const resume = Promise.withResolvers();
  t.mock.method(fs, "rm", async (path, opts) => {
    if (path === store.paths.readinessPath) {
      cleaning.resolve();
      await resume.promise;
    }
    return rm(path, opts);
  });
  const deletion = store.deleteAllData();
  const stale = store.saveWeeklyReport("2026-W50", "old data", { sessionCount: 1, turnCount: 1, status: "ready" });
  await cleaning.promise;
  const grant = store.grantConsent(true);
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  const rejected = assert.rejects(stale, /consent/i);
  await Promise.all([deletion, grant, rejected]);
  assert.equal(readIndex().consentGranted, true);
  assert.equal(readIndex().latestWeekId, null);
  assert.equal((await store.readWeeklyReport()).found, false);
});

test("re-enabling after the weekly query cannot restore data from a previous consent period", async t => {
  const { store, readIndex, now } = await readyStore(t);
  const c = createAnalyticsController(new AbortController().signal, { store, roots: {}, now, disableTimers: true });
  t.after(() => c.stop());
  const query = store.queryWeekData;
  t.mock.method(store, "queryWeekData", async id => {
    const data = await query(id);
    await store.deleteAllData();
    await store.grantConsent(true);
    return data;
  }, { times: 1 });
  await assert.rejects(c.generateWeeklyReport("2026-W50"), /consent/i);
  assert.equal(readIndex().latestWeekId, null);
  assert.ok(await c.generateWeeklyReport("2026-W50"));
});
