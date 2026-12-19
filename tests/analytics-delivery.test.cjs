const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, appendFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { createAnalyticsController } = require("../.test-build/server/analytics.js");
const { reconcileLocalProviders } = require("../.test-build/server/analytics-reconcile.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");

function makeCodexSessionLog(codexRoot, sessionId, lines, mtimeDate) {
  const dir = join(codexRoot, "2026", "12", "19");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `rollout-2026-12-19T10-00-00-${sessionId}.jsonl`);
  writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
  if (mtimeDate) utimesSync(filePath, mtimeDate, mtimeDate);
  return filePath;
}

function openRawSqlite(dbPath) {
  const { DatabaseSync } = require("node:sqlite");
  return new DatabaseSync(dbPath);
}

test("#1 deleteAllData & delete_all RPC report sanitized failures truthfully, do not count failed removals, and allow safe retry", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "analytics-del-f1-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const clock = Date.parse("2026-12-15T10:00:00+08:00");
  const store = createAnalyticsStore({ directory: base, now: () => clock });
  t.after(() => store.close());
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    store,
    now: () => clock,
    roots: {},
    enableBackgroundTimers: false,
  });
  t.after(() => ac.abort());

  await store.grantConsent(true);
  await store.saveWeeklyReport("2026-W50", "# Weekly\n", {
    sessionCount: 1,
    turnCount: 1,
    status: "ready",
  });

  // Replace owned report file with a directory so rm(full, { force: true }) fails with EISDIR!
  const blockedReport = join(store.paths.reportsDir, "2026-W50.md");
  rmSync(blockedReport, { force: true });
  mkdirSync(blockedReport);

  const failed = await controller.handleControl(
    { action: "delete_all", confirm: true },
    { paseo: {} },
  );
  assert.equal(failed.ok, false, "RPC must not falsely claim success when report removal fails");
  assert.equal(failed.deletedReports, 0, "failed report removal must not be counted");
  assert.ok(!failed.message.includes(base), "failure message must not leak raw filesystem paths");
  assert.ok(failed.status.lastError && !failed.status.lastError.includes(base), "lastError must be sanitized");

  // Resolve obstacle and retry cleanly
  rmSync(blockedReport, { recursive: true, force: true });
  writeFileSync(join(store.paths.reportsDir, "2026-W49.md"), "# Old\n", "utf8");
  const retried = await controller.handleControl(
    { action: "delete_all", confirm: true },
    { paseo: {} },
  );
  assert.equal(retried.ok, true, "retry after resolving obstacle must succeed");
  assert.equal(retried.status.lastError, null, "successful retry clears the previous failure");
  assert.equal(retried.deletedReports, 1, "retry must accurately count removed owned report");
  assert.equal(retried.rotatedKey, true, "key rotation must succeed on retry");
});

test("#2 Codex checkpoints never persist raw currentTurnId, clean plaintext on open, and preserve resumed turn attribution", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "analytics-ckpt-f2-"));
  const codexRoot = join(base, "codex");
  const storeDir = join(base, "store");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const start = Date.parse("2026-12-19T10:00:00+08:00");
  let clock = start;
  const store = createAnalyticsStore({ directory: storeDir, now: () => clock });
  await store.grantConsent(true);
  clock += 5_000;

  const sessionId = "33333333-4444-5555-6666-777777777777";
  const rawSecretTurnId = "turn-secret-raw-id-987654";
  const filePath = makeCodexSessionLog(
    codexRoot,
    sessionId,
    [
      { type: "event_msg", timestamp: new Date(start + 1000).toISOString(), payload: { type: "task_started", turn_id: rawSecretTurnId } },
      { type: "turn_context", timestamp: new Date(start + 1100).toISOString(), payload: { model: "gpt-5.4" } },
    ],
    new Date(clock),
  );

  const signal = new AbortController().signal;
  await reconcileLocalProviders(store, signal, { roots: { codex: codexRoot } });

  // Verify SQLite checkpoint contains ZERO raw turn IDs and uses pseudonymous keyed reference
  let rawDb = openRawSqlite(store.paths.dbPath);
  try {
    const rows = rawDb.prepare("SELECT resume_state_json FROM reconcile_checkpoints WHERE provider = 'codex'").all();
    assert.equal(rows.length, 1);
    const json = rows[0].resume_state_json;
    assert.ok(!json.includes(rawSecretTurnId), "raw Codex turn_id must NEVER be persisted in checkpoint JSON");
    const parsed = JSON.parse(json);
    assert.equal(parsed.codex.currentTurnId, null, "persisted currentTurnId must be null");
    assert.match(parsed.codex.currentTurnKey, /^[a-f0-9]{32}$/, "persisted currentTurnKey must be 32-hex HMAC");
  } finally {
    rawDb.close();
  }

  // Record the turn with a single skill, append a token_count without payload.turn_id, and resume reconcile
  await store.upsertTurn({
    rawTurnKey: `codex:${sessionId}:${rawSecretTurnId}`,
    rawSessionId: sessionId,
    rawWorkspaceId: "ws-ckpt",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: start + 4000,
    outcome: "completed",
    latencyMs: 3000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 0,
    repeatedSequenceCount: 0,
    skillLabel: "resume-skill",
    skillBucket: "single_skill",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  clock += 5_000;
  const resumedLine = {
    type: "event_msg",
    timestamp: new Date(start + 3500).toISOString(),
    payload: {
      type: "token_count",
      info: {
        total_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 80 },
        last_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 80 },
      },
    },
  };
  appendFileSync(filePath, `${JSON.stringify(resumedLine)}\n`, "utf8");
  utimesSync(filePath, new Date(clock), new Date(clock));

  await reconcileLocalProviders(store, signal, { roots: { codex: codexRoot } });
  const costs = await store.querySkillCosts("2026-W51");
  const exactRow = costs.rows.find((r) => r.skill === "resume-skill" && r.method === "exact");
  assert.ok(exactRow, "resumed native unit must align with the in-progress turn via keyed reference");
  assert.equal(exactRow.inputTokens, 800);

  // Test open-time cleanup of pre-existing plaintext checkpoint WITHOUT needing a file scan
  store.close();
  rawDb = openRawSqlite(store.paths.dbPath);
  try {
    rawDb
      .prepare(
        `INSERT OR REPLACE INTO reconcile_checkpoints(
           source_key, provider, file_size, file_mtime_ms, byte_offset, resume_state_json, last_reconciled_at, status
         ) VALUES ('legacy-plaintext-key', 'codex', 100, ?, 100, ?, ?, 'ok')`,
      )
      .run(
        clock,
        JSON.stringify({
          fileGen: "1:2:3",
          boundaryDigest: "abc",
          size: 100,
          modified: clock,
          offset: 100,
          skippingLine: false,
          oversize: 0,
          lineSeq: 2,
          codex: {
            model: "gpt-5.4",
            parserVersion: "2026-12-19.1",
            currentTurnId: "leaked-plaintext-turn-777",
            missingIntervals: 0,
          },
        }),
        clock,
      );
  } finally {
    rawDb.close();
  }

  const reopened = createAnalyticsStore({ directory: storeDir, now: () => clock });
  t.after(() => reopened.close());
  await reopened.getStatus(); // triggers ensureOpen WITHOUT any reconcile file scan

  rawDb = openRawSqlite(reopened.paths.dbPath);
  try {
    const leaked = rawDb
      .prepare("SELECT resume_state_json FROM reconcile_checkpoints WHERE resume_state_json LIKE '%leaked-plaintext-turn-777%'")
      .all();
    assert.equal(leaked.length, 0, "plaintext currentTurnId checkpoint must be cleaned immediately on DB open");
  } finally {
    rawDb.close();
  }
});

test("#3 weekly byProviderModel groups per native usage units and turns/waste and stays stable after future model switches", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-model-f3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-07T01:00:00+08:00");
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  const tsW50a = Date.parse("2026-12-09T10:00:00+08:00");
  const tsW50b = Date.parse("2026-12-09T11:00:00+08:00");
  const tsW51 = Date.parse("2026-12-15T10:00:00+08:00");

  await store.upsertSession({
    rawSessionId: "s-multi",
    rawWorkspaceId: "ws-m",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: tsW50a,
    coverage: "complete",
    provisional: false,
  });
  await store.upsertTurn({
    rawTurnKey: "codex:s-multi:t1",
    rawSessionId: "s-multi",
    rawWorkspaceId: "ws-m",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: tsW50a,
    outcome: "completed",
    latencyMs: 1000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 50,
    repeatedSequenceCount: 0,
    skillLabel: null,
    skillBucket: "unassigned",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });
  await store.upsertTurn({
    rawTurnKey: "codex:s-multi:t2",
    rawSessionId: "s-multi",
    rawWorkspaceId: "ws-m",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4-mini",
    timestampMs: tsW50b,
    outcome: "completed",
    latencyMs: 1000,
    contextWindowUsed: null,
    contextWindowMax: null,
    compactionCount: 0,
    toolCallsCount: 1,
    toolErrorsCount: 0,
    toolArgTokensEst: 0,
    toolResultTokensEst: 0,
    duplicateReadCount: 0,
    pollingCount: 0,
    retryCount: 0,
    wasteTokensEst: 20,
    repeatedSequenceCount: 0,
    skillLabel: null,
    skillBucket: "unassigned",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:m1",
      rawSessionId: "s-multi",
      rawWorkspaceId: "ws-m",
      rawTurnId: "t1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: tsW50a - 100,
      inputTokens: 1000,
      cacheReadTokens: 400,
      cacheWriteTokens: null,
      nonReadInputTokens: 600,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: 0.02,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    {
      rawUnitId: "codex:u:m2",
      rawSessionId: "s-multi",
      rawWorkspaceId: "ws-m",
      rawTurnId: "t2",
      provider: "codex",
      model: "gpt-5.4-mini",
      timestampMs: tsW50b - 100,
      inputTokens: 400,
      cacheReadTokens: 100,
      cacheWriteTokens: null,
      nonReadInputTokens: 300,
      outputTokens: 40,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  // Future week W51 switches the SAME session to gpt-5.5
  clock = tsW51;
  await store.upsertSession({
    rawSessionId: "s-multi",
    rawWorkspaceId: "ws-m",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.5",
    sourceKind: "paseo",
    activityMs: tsW51,
    coverage: "complete",
    provisional: false,
  });

  const w50 = await store.queryWeekData("2026-W50");
  assert.ok(w50);
  const byKey = new Map(w50.byProviderModel.map((r) => [r.key, r]));
  assert.equal(byKey.has("codex/gpt-5.5"), false, "future W51 model switch must not rewrite W50 byProviderModel");
  assert.equal(w50.byProviderModel.length, 2);

  const m1 = byKey.get("codex/gpt-5.4");
  const m2 = byKey.get("codex/gpt-5.4-mini");
  assert.ok(m1 && m2);
  assert.equal(m1.sessionCount, 1);
  assert.equal(m1.turnCount, 1);
  assert.equal(m1.inputTokens, 1000);
  assert.equal(m1.outputTokens, 100);
  assert.equal(m1.reportedCostUsd, 0.02);
  assert.equal(m1.wasteTokensEst, 50);
  assert.equal(m1.provisionalSharePct, 0);

  assert.equal(m2.sessionCount, 1);
  assert.equal(m2.turnCount, 1);
  assert.equal(m2.inputTokens, 400);
  assert.equal(m2.outputTokens, 40);
  assert.equal(m2.reportedCostUsd, null);
  assert.equal(m2.wasteTokensEst, 20);
  assert.equal(m2.provisionalSharePct, 100);

  // Sum of inputTokens across byProviderModel equals week total (no double counts)
  const sumIn = w50.byProviderModel.reduce((acc, r) => acc + (r.inputTokens ?? 0), 0);
  assert.equal(sumIn, w50.totals.inputTokens);
});

test("#4 missingIntervals/partial parser signals propagate (incl zero-unit reset), do not get overwritten by complete, and spare unaffected turns", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "analytics-gap-f4-"));
  const codexRoot = join(base, "codex");
  const storeDir = join(base, "store");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const start = Date.parse("2026-12-19T10:00:00+08:00");
  let clock = start;
  const store = createAnalyticsStore({ directory: storeDir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);
  clock += 10_000;

  // Session A: turn 1 has counter reset without last_token_usage + later unit; turn 2 is completely unaffected!
  const sessionA = "44444444-5555-6666-7777-888888888888";
  makeCodexSessionLog(
    codexRoot,
    sessionA,
    [
      { type: "event_msg", timestamp: new Date(start + 1000).toISOString(), payload: { type: "task_started", turn_id: "t1" } },
      { type: "turn_context", timestamp: new Date(start + 1100).toISOString(), payload: { model: "gpt-5.4" } },
      { type: "event_msg", timestamp: new Date(start + 1200).toISOString(), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 }, last_token_usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 50 } } } },
      // Counter reset WITHOUT last_token_usage -> missing interval on t1!
      { type: "event_msg", timestamp: new Date(start + 1500).toISOString(), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 200, cached_input_tokens: 0, output_tokens: 20 } } } },
      // Later unit in SAME turn t1 -> understated!
      { type: "event_msg", timestamp: new Date(start + 1800).toISOString(), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } } } },
      { type: "event_msg", timestamp: new Date(start + 2000).toISOString(), payload: { type: "task_complete" } },
      // Turn 2: clean, unaffected turn!
      { type: "event_msg", timestamp: new Date(start + 3000).toISOString(), payload: { type: "task_started", turn_id: "t2" } },
      { type: "turn_context", timestamp: new Date(start + 3100).toISOString(), payload: { model: "gpt-5.4" } },
      { type: "event_msg", timestamp: new Date(start + 3500).toISOString(), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 450, cached_input_tokens: 50, output_tokens: 45 }, last_token_usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 15 } } } },
      { type: "event_msg", timestamp: new Date(start + 4000).toISOString(), payload: { type: "task_complete" } },
    ],
    new Date(clock),
  );

  // Session B: ONLY a missing-last_token_usage initial snapshot -> 0 units emitted!
  const sessionB = "55555555-6666-7777-8888-999999999999";
  makeCodexSessionLog(
    codexRoot,
    sessionB,
    [
      { type: "turn_context", timestamp: new Date(start + 5000).toISOString(), payload: { model: "gpt-5.4" } },
      { type: "event_msg", timestamp: new Date(start + 5100).toISOString(), payload: { type: "token_count", info: { total_token_usage: { input_tokens: 900, cached_input_tokens: 0, output_tokens: 90 } } } },
    ],
    new Date(clock),
  );

  for (const [id, ts, skill] of [
    ["t1", start + 2000, "gap-skill"],
    ["t2", start + 4000, "clean-skill"],
  ]) {
    await store.upsertTurn({
      rawTurnKey: `codex:${sessionA}:${id}`,
      rawSessionId: sessionA,
      rawWorkspaceId: "ws-gap",
      agentRole: "parent",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: ts,
      outcome: "completed",
      latencyMs: 1000,
      contextWindowUsed: null,
      contextWindowMax: null,
      compactionCount: 0,
      toolCallsCount: 1,
      toolErrorsCount: 0,
      toolArgTokensEst: 0,
      toolResultTokensEst: 0,
      duplicateReadCount: 0,
      pollingCount: 0,
      retryCount: 0,
      wasteTokensEst: 0,
      repeatedSequenceCount: 0,
      skillLabel: skill,
      skillBucket: "single_skill",
      skillLoadTokensEst: 0,
      workflowLabel: null,
      workflowVersion: null,
      coverage: "complete",
      source: "live_hook",
    });
  }

  const signal = new AbortController().signal;
  await reconcileLocalProviders(store, signal, { roots: { codex: codexRoot } });

  // Understated turn t1 must NOT produce a complete skill token sample; unaffected turn t2 MUST!
  const trends = await store.querySkillTrends("2026-W51");
  const gapTrend = trends.find((tr) => tr.skill === "gap-skill");
  const cleanTrend = trends.find((tr) => tr.skill === "clean-skill");
  assert.ok(gapTrend && cleanTrend);
  assert.equal(gapTrend.weeks[5].totalTokens.n, 0, "turn with counter reset without last_token_usage must omit token sample");
  assert.equal(cleanTrend.weeks[5].totalTokens.n, 1, "unaffected turn t2 must retain complete coverage");

  // Session B (0 units) must propagate incomplete coverage / coverage gap to weekly report
  const w51 = await store.queryWeekData("2026-W51");
  assert.ok(w51);
  assert.equal(w51.coverage.hasCoverageGaps, true, "zero-unit missing reset must surface coverage gap");

  // Later complete upsert must NOT overwrite an existing genuine partial unit/session/turn
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:partial-sticky",
      rawSessionId: sessionA,
      rawWorkspaceId: "ws-gap",
      rawTurnId: "t1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: start + 1900,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 100,
      outputTokens: 10,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "partial",
    },
  ]);
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:partial-sticky",
      rawSessionId: sessionA,
      rawWorkspaceId: "ws-gap",
      rawTurnId: "t1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: start + 1900,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 100,
      outputTokens: 10,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  const rawDb = openRawSqlite(store.paths.dbPath);
  try {
    const covRow = rawDb
      .prepare("SELECT coverage FROM usage_units WHERE timestamp_ms = ?")
      .get(start + 1900);
    assert.equal(covRow.coverage, "partial", "later complete upsert must not overwrite genuine partial gap");
  } finally {
    rawDb.close();
  }
});

test("#6 mid-week activation with otherwise complete data marks report partial via hasCoverageGaps", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-midweek-f6-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Activate on Wednesday of 2026-W50 (mid-week!)
  const wedMs = Date.parse("2026-12-09T12:00:00+08:00");
  const store = createAnalyticsStore({ directory: dir, now: () => wedMs });
  t.after(() => store.close());
  await store.grantConsent(true);

  const ts = wedMs + 60_000;
  await store.upsertSession({
    rawSessionId: "s-complete",
    rawWorkspaceId: "ws-complete",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: ts,
    coverage: "complete",
    provisional: false,
  });
  await store.upsertTurn({
    rawTurnKey: "codex:s-complete:t1",
    rawSessionId: "s-complete",
    rawWorkspaceId: "ws-complete",
    agentRole: "parent",
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: ts,
    outcome: "completed",
    latencyMs: 1000,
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
    skillLabel: null,
    skillBucket: "unassigned",
    skillLoadTokensEst: 0,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:complete-1",
      rawSessionId: "s-complete",
      rawWorkspaceId: "ws-complete",
      rawTurnId: "t1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: ts - 100,
      inputTokens: 1000,
      cacheReadTokens: 500,
      cacheWriteTokens: 0,
      nonReadInputTokens: 500,
      outputTokens: 100,
      reasoningTokens: 0,
      reportedCostUsd: 0.01,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const data = await store.queryWeekData("2026-W50");
  assert.ok(data);
  assert.equal(data.coverage.hasCoverageGaps, true, "mid-week activation must set hasCoverageGaps=true");
  const built = buildWeeklyReport(data);
  assert.equal(built.status, "partial", "mid-week activation report must have status='partial'");
});

test("#9 stale enable_consent after pause stays paused until explicit resume and never claims active", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-pause-f9-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-10T10:00:00+08:00");
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    store,
    now: () => clock,
    roots: {},
    enableBackgroundTimers: false,
  });
  t.after(() => ac.abort());

  await controller.handleControl({ action: "enable_consent", weeklyEnabled: true }, { paseo: {} });
  clock += 60_000;
  await controller.handleControl({ action: "pause" }, { paseo: {} });
  clock += 60_000;

  // Stale enable_consent while paused
  const stale = await controller.handleControl({ action: "enable_consent", weeklyEnabled: true }, { paseo: {} });
  assert.equal(stale.status.recordingState, "paused", "stale enable_consent must remain paused");
  assert.equal(stale.status.recordingEnabled, false, "recordingEnabled must remain false while paused");
  assert.ok(stale.status.pausedAt !== null, "pausedAt must be preserved");
  assert.ok(!/enabled/i.test(stale.message) || /paused/i.test(stale.message), "message must not claim active");

  // Writes during pause must still be rejected
  const wrote = await store.upsertUsageUnits([
    {
      rawUnitId: "codex:u:paused-attempt",
      rawSessionId: "s-paused",
      rawWorkspaceId: "ws-p",
      rawTurnId: null,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock,
      inputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 100,
      outputTokens: 10,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  assert.equal(wrote, 0);

  // Explicit resume restores active state
  clock += 60_000;
  const resumed = await controller.handleControl({ action: "resume" }, { paseo: {} });
  assert.equal(resumed.status.recordingState, "active");
  assert.equal(resumed.status.recordingEnabled, true);
});

test("#10 Grok unit Sunday->Monday timestamp correction updates timestamp_ms, bumps old+new week revisions, and obeys guards", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-grok-f10-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-07T01:00:00+08:00");
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  const sunW50 = Date.parse("2026-12-13T23:55:00+08:00"); // Sunday 2026-W50
  const monW51 = Date.parse("2026-12-14T00:05:00+08:00"); // Monday 2026-W51
  clock = sunW50 + 1000;

  await store.upsertUsageUnits([
    {
      rawUnitId: "grok:s-cross:req-1",
      rawSessionId: "s-cross",
      rawWorkspaceId: "ws-g",
      rawTurnId: null,
      provider: "grok",
      model: "grok-3",
      timestampMs: sunW50,
      inputTokens: 500,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      nonReadInputTokens: null,
      outputTokens: 50,
      reasoningTokens: null,
      reportedCostUsd: 0.01,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const wmW50Before = await store.getWeekDataWatermark("2026-W50");
  const wmW51Before = await store.getWeekDataWatermark("2026-W51");

  // Same stable Grok unit ID corrected to Monday W51 end timestamp
  clock = monW51 + 1000;
  await store.upsertUsageUnits([
    {
      rawUnitId: "grok:s-cross:req-1",
      rawSessionId: "s-cross",
      rawWorkspaceId: "ws-g",
      rawTurnId: null,
      provider: "grok",
      model: "grok-3",
      timestampMs: monW51,
      inputTokens: 500,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      nonReadInputTokens: null,
      outputTokens: 50,
      reasoningTokens: null,
      reportedCostUsd: 0.01,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const wmW50After = await store.getWeekDataWatermark("2026-W50");
  const wmW51After = await store.getWeekDataWatermark("2026-W51");
  assert.notEqual(wmW50After.fingerprint, wmW50Before.fingerprint, "old week W50 revision must bump");
  assert.notEqual(wmW51After.fingerprint, wmW51Before.fingerprint, "new week W51 revision must bump");

  const dW50 = await store.queryWeekData("2026-W50");
  const dW51 = await store.queryWeekData("2026-W51");
  assert.equal(dW50.totals.unitCount, 0, "corrected unit must move out of W50");
  assert.equal(dW51.totals.unitCount, 1, "corrected unit must move into W51");

  // Guard check: pausing prevents moving the unit into a paused timestamp
  clock = monW51 + 5 * 60_000;
  await store.pause();
  const pausedTs = clock + 60_000;
  const blocked = await store.upsertUsageUnits([
    {
      rawUnitId: "grok:s-cross:req-1",
      rawSessionId: "s-cross",
      rawWorkspaceId: "ws-g",
      rawTurnId: null,
      provider: "grok",
      model: "grok-3",
      timestampMs: pausedTs,
      inputTokens: 600,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      nonReadInputTokens: null,
      outputTokens: 60,
      reasoningTokens: null,
      reportedCostUsd: 0.02,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  assert.equal(blocked, 0, "timestamp correction into paused interval must be rejected");
});
