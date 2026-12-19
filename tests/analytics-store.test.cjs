const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, symlinkSync, mkdirSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { ANALYTICS_SCHEMA_VERSION } = require("../.test-build/shared/analytics.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("analytics store defaults to disabled with zero footprint until consent or local activation file", async (t) => {
  const dir = makeTempDir("analytics-default-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = createAnalyticsStore({ directory: dir });
  t.after(() => store.close());

  await store.initialize();
  const status = await store.getStatus();
  assert.equal(status.consentGranted, false);
  assert.equal(status.recordingState, "disabled");
  assert.equal(existsSync(store.paths.dbPath), false);

  // Explicit local activation file enables one-time consent on startup
  writeFileSync(store.paths.activationPath, JSON.stringify({ consent: true, weeklyEnabled: true }), { mode: 0o600 });
  const store2 = createAnalyticsStore({ directory: dir });
  t.after(() => store2.close());
  await store2.initialize();
  const status2 = await store2.getStatus();
  assert.equal(status2.consentGranted, true);
  assert.equal(status2.recordingState, "active");
  assert.equal(status2.weeklyEnabled, true);
  assert.equal(existsSync(store2.paths.dbPath), true);
  assert.equal(existsSync(store2.paths.keyPath), true);

  if (process.platform !== "win32") {
    assert.equal(statSync(store2.paths.dbPath).mode & 0o777, 0o600);
    assert.equal(statSync(store2.paths.keyPath).mode & 0o777, 0o600);
    assert.equal(statSync(store2.paths.keyDir).mode & 0o777, 0o700);
  }
});

test("analytics store refuses symlinked db path gracefully without crashing", { skip: process.platform === "win32" }, async (t) => {
  const dir = makeTempDir("analytics-symlink-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const decoy = join(dir, "decoy.sqlite");
  writeFileSync(decoy, "decoy");
  symlinkSync(decoy, join(dir, "analytics.sqlite"));

  const store = createAnalyticsStore({ directory: dir });
  t.after(() => store.close());
  await store.initialize();
  const status = await store.getStatus();
  assert.equal(status.storageAvailable, false);
  assert.equal(status.recordingState, "unavailable");
  assert.ok(status.lastError && status.lastError.includes("symlink"));
  const deletion = await store.deleteAllData();
  assert.equal(deletion.ok, false);
  assert.equal(deletion.rotatedKey, false);
  assert.equal(readFileSync(decoy, "utf8"), "decoy");
  assert.equal(existsSync(store.paths.keyPath), false);
  assert.equal((await store.getStatus()).lastError, status.lastError);
});

test("deletion leaves the key and weekly reports intact when the database cannot open", async (t) => {
  const directory = makeTempDir("analytics-failed-open-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createAnalyticsStore({ directory });
  t.after(() => store.close());
  mkdirSync(store.paths.keyDir, { recursive: true });
  mkdirSync(store.paths.reportsDir, { recursive: true });
  const report = join(store.paths.reportsDir, "2026-W50.md");
  const key = Buffer.alloc(32, 23);
  writeFileSync(store.paths.keyPath, key);
  writeFileSync(report, "weekly report");
  writeFileSync(store.paths.dbPath, "invalid sqlite database");
  const deletion = await store.deleteAllData();
  assert.equal(deletion.ok, false);
  assert.equal(deletion.rotatedKey, false);
  assert.equal(deletion.deletedReports, 0);
  assert.deepEqual(readFileSync(store.paths.keyPath), key);
  assert.equal(readFileSync(report, "utf8"), "weekly report");
});

test("analytics store persists across reload, dedupes units, honors pause/exclude, deletes with key rotation, and keeps raw data private", async (t) => {
  const dir = makeTempDir("analytics-full-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-14T02:00:00+08:00"); // Mon 02:00 HKT (2026-W51)
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  await store.grantConsent(true);

  const rawWs = "ws-secret-acme-prod-999";
  const rawSession = "sess-raw-token-abc12345";
  const rawAgent = "agent-raw-id-xyz789";
  const rawPath = "/Users/eric/secret-repo/credentials.ts";

  // Pre-consent timestamp should be rejected (no backfill)
  const preWritten = await store.upsertUsageUnits([
    {
      rawUnitId: "codex:pre:1",
      rawSessionId: rawSession,
      rawWorkspaceId: rawWs,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock - 60_000,
      inputTokens: 9999,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 9999,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: 0.5,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  assert.equal(preWritten, 0);

  // Eligible unit written twice -> deduped to 1 row
  const unit = {
    rawUnitId: "codex:u:1",
    rawSessionId: rawSession,
    rawWorkspaceId: rawWs,
    rawTurnId: "turn-1",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: clock + 10_000,
    inputTokens: 10_000,
    cacheReadTokens: 6_000,
    cacheWriteTokens: null,
    nonReadInputTokens: 4_000,
    outputTokens: 800,
    reasoningTokens: 200,
    reportedCostUsd: 0.04,
    provisional: false,
    source: "provider_reconcile",
    coverage: "complete",
  };
  await store.upsertSession({
    rawSessionId: rawSession,
    rawWorkspaceId: rawWs,
    rawAgentId: rawAgent,
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: clock + 10_000,
    coverage: "complete",
    provisional: false,
    incompleteReason: null,
  });
  await store.upsertUsageUnits([unit, unit]);
  await store.recordError(new Error(`Failed reading ${rawPath}`));

  // Pause -> disabled interval -> resume: timestamps during pause are never backfilled
  clock += 60_000;
  const pausedAt = clock;
  await store.pause();
  clock += 120_000;
  await store.resume();

  const duringPauseWritten = await store.upsertUsageUnits([
    { ...unit, rawUnitId: "codex:during-pause", timestampMs: pausedAt + 30_000 },
  ]);
  assert.equal(duringPauseWritten, 0);

  // Exclude workspace -> events dropped; re-include -> future events accepted, excluded window not backfilled
  const excludedAt = clock + 10_000;
  clock = excludedAt;
  const { workspaceKey: wsKeyBeforeRotate } = await store.excludeWorkspace(rawWs);
  const duringExcludeWritten = await store.upsertUsageUnits([
    { ...unit, rawUnitId: "codex:excluded", timestampMs: excludedAt + 5_000 },
  ]);
  assert.equal(duringExcludeWritten, 0);

  clock = excludedAt + 30_000;
  await store.includeWorkspace(rawWs);
  const backfillExcluded = await store.upsertUsageUnits([
    { ...unit, rawUnitId: "codex:excluded-backfill", timestampMs: excludedAt + 5_000 },
  ]);
  assert.equal(backfillExcluded, 0);

  // Close & reopen to verify reload persistence and schema_version
  store.close();
  const reloaded = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => reloaded.close());
  const reloadedStatus = await reloaded.getStatus(rawWs);
  assert.equal(reloadedStatus.schemaVersion, ANALYTICS_SCHEMA_VERSION);
  assert.equal(reloadedStatus.counts.usageUnits, 1);
  assert.equal(reloadedStatus.counts.sessions, 1);
  assert.equal(reloadedStatus.workspaceStatus.excluded, false);
  assert.equal(reloadedStatus.workspaceStatus.workspaceKey, wsKeyBeforeRotate);

  // Build & save a weekly report and audit BOTH raw SQLite bytes and Markdown report for privacy leaks
  const weekData = await reloaded.queryWeekData("2026-W51");
  const report = buildWeeklyReport(weekData);
  const meta = await reloaded.saveWeeklyReport("2026-W51", report.markdown, {
    sessionCount: weekData.totals.sessionCount,
    turnCount: weekData.totals.turnCount,
    status: report.status,
  });

  const rawDbBytes = readFileSync(reloaded.paths.dbPath).toString("latin1");
  const reportText = readFileSync(meta.filePath, "utf8");
  for (const secret of [rawWs, rawSession, rawAgent, rawPath, "credentials.ts"]) {
    assert.equal(rawDbBytes.includes(secret), false, `SQLite DB leaked raw string: ${secret}`);
    assert.equal(reportText.includes(secret), false, `Report leaked raw string: ${secret}`);
  }

  // Delete all wipes DB + reports + rotates HMAC key
  const deleted = await reloaded.deleteAllData();
  assert.ok(deleted.deletedRows >= 2);
  assert.equal(deleted.deletedReports, 1);
  assert.equal(deleted.rotatedKey, true);
  assert.equal(existsSync(meta.filePath), false);

  const afterDelete = await reloaded.getStatus(rawWs);
  assert.equal(afterDelete.consentGranted, false);
  assert.equal(afterDelete.recordingState, "disabled");
  assert.equal(afterDelete.counts.usageUnits, 0);
  assert.equal(afterDelete.counts.sessions, 0);
  assert.equal(afterDelete.counts.reports, 0);
  // Exclusion HMAC key is preserved across delete_all so user workspace exclusions remain intact.
  assert.equal(afterDelete.workspaceStatus.workspaceKey, wsKeyBeforeRotate);
});

test("retention prunes detail rows older than 90 days and reports older than 12 months", async (t) => {
  const dir = makeTempDir("analytics-retention-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const oldTs = Date.parse("2025-01-06T10:00:00+08:00");
  const recentTs = Date.parse("2026-12-15T10:00:00+08:00");
  let clock = oldTs - 60_000;
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());

  await store.grantConsent(true);
  await store.upsertSession({
    rawSessionId: "s-old",
    rawWorkspaceId: "w-1",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: oldTs,
    coverage: "complete",
    provisional: false,
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "u-old",
      rawSessionId: "s-old",
      rawWorkspaceId: "w-1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: oldTs,
      inputTokens: 100,
      cacheReadTokens: 50,
      cacheWriteTokens: null,
      nonReadInputTokens: 50,
      outputTokens: 20,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    {
      rawUnitId: "u-recent",
      rawSessionId: "s-recent",
      rawWorkspaceId: "w-1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: recentTs,
      inputTokens: 200,
      cacheReadTokens: 100,
      cacheWriteTokens: null,
      nonReadInputTokens: 100,
      outputTokens: 40,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const oldReport = await store.saveWeeklyReport("2025-W02", "# Old report\n", { sessionCount: 1, turnCount: 1, status: "ready" });
  const recentReport = await store.saveWeeklyReport("2026-W50", "# Recent report\n", { sessionCount: 1, turnCount: 1, status: "ready" });

  clock = Date.parse("2026-12-19T12:00:00+08:00");
  const pruned = await store.pruneRetention(clock);
  assert.ok(pruned.prunedDetailRows >= 2);
  assert.equal(pruned.prunedReports, 1);
  assert.equal(existsSync(oldReport.filePath), false);
  assert.equal(existsSync(recentReport.filePath), true);

  const status = await store.getStatus();
  assert.equal(status.counts.usageUnits, 1);
  assert.equal(status.counts.reports, 1);
});

test("retention retries a failed report removal and counts only successful deletions", async t => {
  const directory = makeTempDir("analytics-retention-retry-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createAnalyticsStore({ directory });
  t.after(() => store.close());
  await store.grantConsent(true);
  const report = await store.saveWeeklyReport("2025-W02", "old", { sessionCount: 1, turnCount: 1, status: "ready" });
  rmSync(report.filePath);
  mkdirSync(report.filePath);
  const now = Date.parse("2026-12-19T12:00:00+08:00");
  assert.equal((await store.pruneRetention(now)).prunedReports, 0);
  assert.equal((await store.getStatus()).counts.reports, 1);
  rmSync(report.filePath, { recursive: true });
  writeFileSync(report.filePath, "old");
  assert.equal((await store.pruneRetention(now)).prunedReports, 1);
  assert.equal(existsSync(report.filePath), false);
});
