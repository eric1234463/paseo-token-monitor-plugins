const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, renameSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { createAnalyticsController } = require("../.test-build/server/analytics.js");
const { reconcileLocalProviders } = require("../.test-build/server/analytics-reconcile.js");
const { parseGrokDocument, readAllDevinSqliteUnits, readProfileUsage } = require("../.test-build/server/profile-usage.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");

test("P0 #1 & #2: mid-turn pause/exclusion blocks turn timeline persistence, allows eligible native units, and strips unsafe workflow/error metadata", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-p0-"));
  const codexRoot = join(dir, "codex");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-10T10:00:00+08:00");
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const sessionId = "55555555-6666-7777-8888-999999999999";
  const hookAgent = {
    id: "agent-p0",
    workspaceId: "ws-p0",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: {
      skill: "diff-review",
      workflowLabel: "echo SECRET_123",
      workflowVersion: "rm -rf /",
    },
  };
  const liveAgent = {
    id: "agent-p0",
    workspaceId: "ws-p0",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId },
    lastUsage: null,
  };
  const mockPaseo = {
    agents: {
      ref: () => ({
        current: () => liveAgent,
        refresh: async () => {},
        commands: async () => [{ name: "diff-review" }],
        timeline: {
          refetch: async () => ({
            entries: [
              { id: "e1", turnId: "t-mid-pause", item: { type: "user_message", text: "/diff-review inspect" } },
            ],
          }),
        },
      }),
    },
  };

  // Start turn, pause mid-turn, resume BEFORE turn ends -> timeline MUST NOT be persisted!
  controller.handleTurnBefore(hookAgent, "t-mid-pause");
  clock += 2_000;
  await controller.store.pause();
  clock += 2_000;
  await controller.store.resume();
  clock += 2_000;

  // Write a native unit timestamped AFTER resume (eligible individually)
  const postResumeIso = new Date(clock - 500).toISOString();
  writeFileSync(
    join(codexRoot, `rollout-2026-12-10T10-00-00-${sessionId}.jsonl`),
    [
      JSON.stringify({ type: "turn_context", timestamp: postResumeIso, payload: { model: "gpt-5.4" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: postResumeIso,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 90, reasoning_output_tokens: 0 },
            last_token_usage: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 90, reasoning_output_tokens: 0 },
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  await controller.handleTurnAfter(hookAgent, "t-mid-pause", { kind: "completed" }, mockPaseo);
  await controller.flush();

  const statusAfterPauseTurn = await controller.store.getStatus();
  assert.equal(statusAfterPauseTurn.counts.turns, 0, "Mid-turn pause must block full turn timeline persistence");
  assert.equal(statusAfterPauseTurn.counts.usageUnits, 1, "Separately eligible native unit still allowed");

  // Eligible turn with unsafe workflowLabel / workflowVersion and unsafe error message -> ZERO secrets in SQLite!
  clock += 5_000;
  controller.handleTurnBefore(hookAgent, "t-clean");
  clock += 1_000;
  await controller.handleTurnAfter(hookAgent, "t-clean", { kind: "completed" }, mockPaseo);
  await controller.store.recordError(new Error("ghp_TOPSECRET_999 failed on /Users/eric/private"));
  await controller.flush();

  const st = await controller.store.getStatus();
  assert.equal(st.lastError, "analytics_error");
  const rawDb = readFileSync(controller.store.paths.dbPath).toString("latin1");
  for (const forbidden of ["echo SECRET_123", "SECRET_123", "rm -rf", "ghp_TOPSECRET_999"]) {
    assert.equal(rawDb.includes(forbidden), false, `SQLite leaked raw metadata/error: ${forbidden}`);
  }
});

test("P1 #3: Devin uses identical devin:<sessionId>:<msgId> across sources and Grok is inode-stable with turnInferred", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-p1-ids-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Devin SQLite fixture
  const devinDbPath = join(dir, "sessions.db");
  const ddb = new DatabaseSync(devinDbPath);
  ddb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
    CREATE TABLE message_nodes (id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT);
  `);
  const tsIso = "2026-12-10T10:05:00+08:00";
  ddb.prepare("INSERT INTO sessions(id, model) VALUES (?, ?)").run("devin-sess-42", "devin-ultrafast");
  ddb.prepare("INSERT INTO message_nodes(session_id, chat_message) VALUES (?, ?)").run(
    "devin-sess-42",
    JSON.stringify({
      role: "assistant",
      message_id: "msg-99",
      metadata: { created_at: tsIso, turn_id: "t-1", metrics: { input_tokens: 500, cache_read_tokens: 100, output_tokens: 80 } },
    }),
  );
  ddb.close();

  const fromReconcile = readAllDevinSqliteUnits(devinDbPath);
  const fromProfile = await readProfileUsage("devin", "devin-sess-42", new AbortController().signal, {
    roots: { devin: devinDbPath },
  });
  assert.equal(fromReconcile.length, 1);
  assert.equal(fromProfile.units.length, 1);
  assert.equal(fromReconcile[0].id, "devin:devin-sess-42:msg-99");
  assert.equal(fromReconcile[0].id, fromProfile.units[0].id);
  assert.equal(fromReconcile[0].sessionId, "devin-sess-42");

  // 2. Grok atomic replacement (different fileGen/inode) produces identical unit ID, and missing turnId sets turnInferred: true
  const grokDoc = {
    turns: [
      {
        startedAt: tsIso,
        modelUsage: { "grok-4": { inputTokens: 1200, cachedReadTokens: 200, outputTokens: 150 } },
      },
    ],
  };
  const u1 = parseGrokDocument(grokDoc, "grok-s1", "gen-inode-1");
  const u2 = parseGrokDocument(grokDoc, "grok-s1", "gen-inode-2");
  assert.equal(u1[0].id, u2[0].id);
  assert.equal(u1[0].turnInferred, true);
});

test("P1 #4, #5 & #6: reconcile-before-report, late-unit rebuild, future/expired guards, activation+read+unassigned+partial, and >40 oversized Grok fairness", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-p1-all-"));
  const grokRoot = join(dir, "grok");
  const codexRoot = join(dir, "codex");
  mkdirSync(grokRoot, { recursive: true });
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T10:00:00+08:00"); // Tue in 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { grok: grokRoot, codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const mockPaseo = { agents: { ref: () => ({ current: () => null, refresh: async () => {} }) } };

  // P1 #4: generate_weekly rejects current/future week
  const curRes = await controller.handleControl({ action: "generate_weekly", weekId: "2026-W50" }, { paseo: mockPaseo });
  assert.equal(curRes.ok, false);
  assert.match(curRes.message, /current or future/);

  // P1 #5: Explicit activation + SKILL.md read on same turn counts BOTH without double-counting singleSkillTurns,
  // and unmapped standalone native units count in unassigned totals + mixed null counters mark report partial!
  const hookAgent = {
    id: "agent-p1",
    workspaceId: "ws-p1",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: {},
  };
  const liveAgent = {
    id: "agent-p1",
    workspaceId: "ws-p1",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId: "sess-both" },
    lastUsage: null,
  };
  controller.handleTurnBefore(hookAgent, "t-both");
  clock += 2_000;
  await controller.handleTurnAfter(hookAgent, "t-both", { kind: "completed" }, {
    agents: {
      ref: () => ({
        current: () => liveAgent,
        refresh: async () => {},
        commands: async () => [{ name: "pr-review" }],
        timeline: {
          refetch: async () => ({
            entries: [
              { id: "b1", turnId: "t-both", item: { type: "user_message", text: "/pr-review check this" } },
              {
                id: "b2",
                turnId: "t-both",
                item: { type: "tool_call", name: "read_file", status: "completed", detail: { type: "read", filePath: "/s/pr-review/SKILL.md", content: "skill text" } },
              },
            ],
          }),
        },
      }),
    },
  });
  await controller.flush();

  // Insert 1 complete unmapped native unit + 1 native unit with null output -> unassigned includes unmapped AND report status is partial!
  await controller.store.upsertUsageUnits([
    {
      rawUnitId: "codex:orphan:1",
      rawSessionId: "orphan-cli",
      rawWorkspaceId: null,
      rawTurnId: null,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock + 1_000,
      inputTokens: 2000,
      cacheReadTokens: 500,
      cacheWriteTokens: null,
      nonReadInputTokens: 1500,
      outputTokens: 300,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    {
      rawUnitId: "codex:orphan:2",
      rawSessionId: "orphan-cli",
      rawWorkspaceId: null,
      rawTurnId: null,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock + 2_000,
      inputTokens: 1000,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 1000,
      outputTokens: null, // mixed unknown counter!
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const w50 = await controller.store.queryWeekData("2026-W50");
  const prSkill = w50.skills.find((s) => s.skillSlug === "pr-review");
  assert.ok(prSkill);
  assert.equal(prSkill.explicitActivationTurns, 1);
  assert.equal(prSkill.skillMdReadTurns, 1);
  assert.equal(prSkill.singleSkillTurns, 1);
  assert.equal(w50.skillBuckets.unassignedAlignedInputTokens, 3000);
  const built = buildWeeklyReport(w50);
  assert.equal(built.status, "partial");

  // P1 #4: Manual pre-due generation at Mon 01:00 HKT does NOT suppress Mon 09:00 HKT due generation!
  clock = Date.parse("2026-12-14T01:00:00+08:00");
  const manualEarly = await controller.handleControl({ action: "generate_weekly", weekId: "2026-W50" }, { paseo: mockPaseo });
  assert.equal(manualEarly.ok, true);

  // Late Codex file arrives before Mon 09:05 HKT catchup -> reconcile-before-report includes it!
  const lateTsIso = new Date(Date.parse("2026-12-13T23:00:00+08:00")).toISOString();
  writeFileSync(
    join(codexRoot, "rollout-2026-12-13T23-00-00-66666666-7777-8888-9999-000000000000.jsonl"),
    [
      JSON.stringify({ type: "turn_context", timestamp: lateTsIso, payload: { model: "gpt-5.4" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: lateTsIso,
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 4444, cached_input_tokens: 0, output_tokens: 111, reasoning_output_tokens: 0 },
            last_token_usage: { input_tokens: 4444, cached_input_tokens: 0, output_tokens: 111, reasoning_output_tokens: 0 },
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // P1 #6: 45 oversized Grok files (>4KB with maxBytesPerFile=4096) do NOT starve 1 valid small Grok file!
  for (let i = 0; i < 45; i++) {
    const sdir = join(grokRoot, `oversize-${String(i).padStart(2, "0")}`);
    mkdirSync(sdir, { recursive: true });
    writeFileSync(join(sdir, "usage.json"), JSON.stringify({ pad: "x".repeat(5000), turns: [] }), "utf8");
  }
  const smallGrokDir = join(grokRoot, "valid-small-grok");
  mkdirSync(smallGrokDir, { recursive: true });
  writeFileSync(
    join(smallGrokDir, "usage.json"),
    JSON.stringify({
      turns: [{ startedAt: lateTsIso, modelUsage: { "grok-4": { inputTokens: 600, cachedReadTokens: 100, outputTokens: 50 } } }],
    }),
    "utf8",
  );

  const fairRec = await reconcileLocalProviders(controller.store, ac.signal, {
    roots: { grok: grokRoot, codex: codexRoot },
    maxFilesPerPass: 10,
    maxBytesPerFile: 4096,
  });
  assert.equal(fairRec.oversizeFiles, 45);
  assert.equal(fairRec.unitsWritten, 2); // Both valid-small-grok AND late codex unit synced without starvation!

  // Second pass skips all 45 unchanged oversized files cleanly
  const fairRec2 = await reconcileLocalProviders(controller.store, ac.signal, {
    roots: { grok: grokRoot, codex: codexRoot },
    maxFilesPerPass: 10,
    maxBytesPerFile: 4096,
  });
  assert.equal(fairRec2.oversizeFiles, 0);
  assert.equal(fairRec2.filesScanned, 0);

  // Due catchup at Mon 09:05 HKT rebuilds over manual early report & includes late units!
  clock = Date.parse("2026-12-14T09:05:00+08:00");
  const dueReport = await controller.checkWeeklyCatchup();
  assert.ok(dueReport);
  assert.equal(dueReport.weekId, "2026-W50");
  assert.equal(dueReport.status, "partial");

  // Repeat catchup with no new data avoids unnecessary rebuild (returns null)
  const repeatCatchup = await controller.checkWeeklyCatchup();
  assert.equal(repeatCatchup, null);

  // P1 #4: Cannot overwrite retained report after 90-day detail expiration
  clock = Date.parse("2027-04-01T10:00:00+08:00");
  const expiredOverwrite = await controller.handleControl({ action: "generate_weekly", weekId: "2026-W50" }, { paseo: mockPaseo });
  assert.equal(expiredOverwrite.ok, false);
  assert.match(expiredOverwrite.message, /90-day detail expiration/);

  // P1 #6: Regular 90d pruning runs via checkWeeklyCatchup even when weeklyEnabled === false!
  await controller.store.setWeeklyEnabled(false);
  await controller.checkWeeklyCatchup();
  const afterPrune = await controller.store.getStatus();
  assert.equal(afterPrune.counts.usageUnits, 0);
  assert.equal(afterPrune.counts.reports, 1); // 12-month report still retained!
});

test("7 reviewer regressions: secret slugs/workflow drop, Devin rowid multi-session, >500 cursor, value correction reload, week-start 90d guard, 91d write reject, strictRoots", async (t) => {
  const { normalizeSkillSlug } = require("../.test-build/shared/analytics-skills.js");
  const { createReconcileCursorState } = require("../.test-build/server/analytics-reconcile.js");

  // 1. Secret-shaped skill slugs rejected & arbitrary workflow metadata dropped
  for (const secretSlug of ["ghp_topsecret_999", "sk_live_abc12345", "github_pat_12345", "akiaiosfodnn7example", "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4"]) {
    assert.equal(normalizeSkillSlug(secretSlug), null, `Must reject secret-like slug: ${secretSlug}`);
  }
  assert.equal(normalizeSkillSlug("diff-review"), "diff-review");

  const dir = mkdtempSync(join(tmpdir(), "analytics-7reg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 2. Devin multi-session missing message_id uses stable DB m.rowid across both queries
  const devinDb = join(dir, "devin.db");
  const ddb = new DatabaseSync(devinDb);
  ddb.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
    CREATE TABLE message_nodes (id INTEGER PRIMARY KEY, session_id TEXT, chat_message TEXT);
  `);
  const tsIso = "2026-12-10T10:05:00+08:00";
  ddb.prepare("INSERT INTO sessions(id, model) VALUES (?, ?)").run("sess-A", "devin-ultrafast");
  ddb.prepare("INSERT INTO sessions(id, model) VALUES (?, ?)").run("sess-B", "devin-ultrafast");
  ddb.prepare("INSERT INTO message_nodes(session_id, chat_message) VALUES (?, ?)").run(
    "sess-A",
    JSON.stringify({ role: "assistant", metadata: { created_at: tsIso, metrics: { input_tokens: 100, output_tokens: 10 } } }),
  );
  ddb.prepare("INSERT INTO message_nodes(session_id, chat_message) VALUES (?, ?)").run(
    "sess-B",
    JSON.stringify({ role: "assistant", metadata: { created_at: tsIso, metrics: { input_tokens: 200, output_tokens: 20 } } }),
  );
  ddb.close();

  const allDevin = readAllDevinSqliteUnits(devinDb);
  const sessBDevin = await readProfileUsage("devin", "sess-B", new AbortController().signal, {
    roots: { devin: devinDb },
    strictRoots: true,
  });
  const fromAllB = allDevin.find((u) => u.sessionId === "sess-B");
  assert.ok(fromAllB);
  assert.equal(sessBDevin.units.length, 1);
  assert.equal(fromAllB.id, sessBDevin.units[0].id);
  assert.match(fromAllB.id, /^devin:sess-B:rowid:\d+$/);

  // 3. >500 files fair cursor traversal reaches file #505 on second pass
  const bigCodexDir = join(dir, "codex-505");
  mkdirSync(bigCodexDir, { recursive: true });
  let clock = Date.parse("2026-12-10T10:00:00+08:00");
  const ac = new AbortController();
  const storeDir = join(dir, "store");
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: storeDir },
    roots: { codex: bigCodexDir },
    now: () => clock,
    disableTimers: true,
  });
  await controller.store.grantConsent(true);

  const uIso = new Date(clock + 1000).toISOString();
  const makeLine = (inp) =>
    JSON.stringify({ type: "turn_context", timestamp: uIso, payload: { model: "gpt-5.4" } }) +
    "\n" +
    JSON.stringify({
      type: "event_msg",
      timestamp: uIso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
        },
      },
    }) +
    "\n";

  // 504 empty/placeholder files + 505th file ("zzz-505-...") with real usage unit
  for (let i = 0; i < 504; i++) {
    writeFileSync(join(bigCodexDir, `a-${String(i).padStart(4, "0")}-sess${i}.jsonl`), "\n", "utf8");
  }
  writeFileSync(join(bigCodexDir, "zzz-0505-target505.jsonl"), makeLine(5050), "utf8");

  const cursor = createReconcileCursorState();
  await reconcileLocalProviders(controller.store, ac.signal, {
    roots: { codex: bigCodexDir },
    maxDiscoveredPerProvider: 500,
    maxFilesPerPass: 500,
    cursorState: cursor,
  });
  assert.ok(cursor.lastVisited.get("codex"), "Cursor must advance and persist after hitting 500 cap");

  const pass2 = await reconcileLocalProviders(controller.store, ac.signal, {
    roots: { codex: bigCodexDir },
    maxDiscoveredPerProvider: 500,
    maxFilesPerPass: 500,
    cursorState: cursor,
  });
  assert.equal(pass2.unitsWritten, 1, "Pass 2 must visit file #505 beyond the 500 cap");
  assert.equal(cursor.lastVisited.get("codex"), null, "Cursor wraps back to null after reaching end");

  // 4. Value correction (100 -> 150 on same native ID) after reload triggers ONE rebuild, then skips unchanged
  const unitTs = Date.parse("2026-12-10T11:00:00+08:00");
  await controller.store.upsertUsageUnits([
    {
      rawUnitId: "codex:corr:1",
      rawSessionId: "s-corr",
      rawWorkspaceId: "ws-corr",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: unitTs,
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

  clock = Date.parse("2026-12-14T09:05:00+08:00"); // Mon 09:05 HKT
  const r1 = await controller.checkWeeklyCatchup();
  assert.ok(r1);
  controller.stop();

  // Reload fresh controller, correct same native unit from 100 -> 150 -> catchup MUST rebuild once!
  const ac2 = new AbortController();
  const reloaded = createAnalyticsController(ac2.signal, {
    storeOptions: { directory: storeDir },
    roots: {},
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => reloaded.stop());
  await reloaded.store.upsertUsageUnits([
    {
      rawUnitId: "codex:corr:1",
      rawSessionId: "s-corr",
      rawWorkspaceId: "ws-corr",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: unitTs,
      inputTokens: 150,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 150,
      outputTokens: 10,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const r2 = await reloaded.checkWeeklyCatchup();
  assert.ok(r2, "Value correction 100->150 after reload must rebuild weekly report");
  assert.notEqual(r2.contentSha256, r1.contentSha256);
  const r3 = await reloaded.checkWeeklyCatchup();
  assert.equal(r3, null, "Unchanged tick after rebuild must not rebuild again");

  // 5. Week START before 90d retention cutoff (even while week END is still inside 90d!) rejects overwrite at write boundary & RPC
  // 2026-W50 starts 2026-12-07 00:00 HKT, ends 2026-12-14 00:00 HKT.
  // At 2027-03-09 00:00 HKT: startMs is 92 days ago (< 90d cutoff), endMs is 85 days ago (> 90d cutoff)!
  clock = Date.parse("2027-03-09T00:00:00+08:00");
  await assert.rejects(
    () => reloaded.store.saveWeeklyReport("2026-W50", "# overwrite attempt\n", { sessionCount: 0, turnCount: 0, status: "empty" }),
    /week start precedes 90-day detail retention/,
  );
  const rpcRes = await reloaded.handleControl(
    { action: "generate_weekly", weekId: "2026-W50" },
    { paseo: { agents: { ref: () => ({ current: () => null, refresh: async () => {} }) } } },
  );
  assert.equal(rpcRes.ok, false);

  // 6. 91-day-old data rejected at write boundary (including unmapped CLI!)
  const ninetyOneDaysAgo = clock - 91 * 24 * 60 * 60 * 1000;
  const oldWritten = await reloaded.store.upsertUsageUnits([
    {
      rawUnitId: "codex:91d:old",
      rawSessionId: "s-old-cli",
      rawWorkspaceId: null,
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: ninetyOneDaysAgo,
      inputTokens: 999,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 999,
      outputTokens: 50,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  assert.equal(oldWritten, 0, "91-day-old unit must be rejected at write boundary");

  // 7. strictRoots: true with roots: {} never falls back to defaultRoots
  const strictRes = await readProfileUsage("codex", "11111111-2222-3333-4444-555555555555", new AbortController().signal, {
    roots: {},
    strictRoots: true,
  });
  assert.equal(strictRes.status, "unavailable");
  assert.equal(strictRes.units.length, 0);
});

test("delta2 regressions: raw code-unit cursor with mixed-case/nested dirs, reasoning-only correction rebuild, and mid-save race rebuild", async (t) => {
  const { createReconcileCursorState } = require("../.test-build/server/analytics-reconcile.js");
  const dir = mkdtempSync(join(tmpdir(), "analytics-delta2-"));
  const codexDir = join(dir, "codex");
  mkdirSync(join(codexDir, "B-nested"), { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-10T10:00:00+08:00"); // 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { codex: codexDir },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const uIso = new Date(clock + 1000).toISOString();
  const makeUnitLine = (inp) =>
    JSON.stringify({ type: "turn_context", timestamp: uIso, payload: { model: "gpt-5.4" } }) +
    "\n" +
    JSON.stringify({
      type: "event_msg",
      timestamp: uIso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: inp, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
        },
      },
    }) +
    "\n";

  // 1. Mixed-case + nested directories: B001 and B-nested/sub.jsonl sort BEFORE a000..a499 in raw code-unit order.
  //    With maxDiscoveredPerProvider=200 across 502 files, all 3 real files (B001, B-nested/sub, a499) must be visited!
  writeFileSync(join(codexDir, "B001-upper.jsonl"), makeUnitLine(111), "utf8");
  writeFileSync(join(codexDir, "B-nested", "sub-nested.jsonl"), makeUnitLine(222), "utf8");
  for (let i = 0; i < 499; i++) {
    writeFileSync(join(codexDir, `a${String(i).padStart(3, "0")}-pad${i}.jsonl`), "\n", "utf8");
  }
  writeFileSync(join(codexDir, "a499-tail.jsonl"), makeUnitLine(333), "utf8");

  const cursor = createReconcileCursorState();
  let totalUnits = 0;
  for (let pass = 0; pass < 4; pass++) {
    const res = await reconcileLocalProviders(controller.store, ac.signal, {
      roots: { codex: codexDir },
      maxDiscoveredPerProvider: 200,
      maxFilesPerPass: 200,
      cursorState: cursor,
    });
    totalUnits += res.unitsWritten;
  }
  assert.equal(totalUnits, 3, "All 3 mixed-case and nested files must be visited across bounded passes");

  // Fill the minimum discovery page with project/ alone in the broken ordering.
  // A cursor there must never skip every file under project-api/.
  const prefixes = join(dir, "prefixes");
  for (const [name, file] of [["project", "log-alpha.jsonl"], ["project-api", "log-beta.jsonl"]]) {
    mkdirSync(join(prefixes, name), { recursive: true });
    writeFileSync(join(prefixes, name, file), makeUnitLine(444));
  }
  for (let i = 0; i < 9; i++) {
    writeFileSync(join(prefixes, "project", `log-empty${i}.jsonl`), "\n");
  }
  const prefixCursor = createReconcileCursorState();
  let prefixUnits = 0;
  for (let pass = 0; pass < 4; pass++) {
    const result = await reconcileLocalProviders(controller.store, ac.signal, {
      roots: { codex: prefixes },
      maxDiscoveredPerProvider: 10,
      maxFilesPerPass: 10,
      cursorState: prefixCursor,
    });
    prefixUnits += result.unitsWritten;
  }
  assert.equal(prefixUnits, 2, "both prefix-sharing directories must be visited");

  // 2. Reasoning-only correction (0 -> 450 with identical input/cache/output/cost) triggers ONE rebuild
  const unitTs = Date.parse("2026-12-10T12:00:00+08:00");
  await controller.store.upsertUsageUnits([
    {
      rawUnitId: "codex:reason:1",
      rawSessionId: "s-reason",
      rawWorkspaceId: "ws-reason",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: unitTs,
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: null,
      nonReadInputTokens: 800,
      outputTokens: 500,
      reasoningTokens: 0,
      reportedCostUsd: 0.01,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  clock = Date.parse("2026-12-14T09:05:00+08:00");
  const r1 = await controller.checkWeeklyCatchup();
  assert.ok(r1);
  assert.equal(await controller.checkWeeklyCatchup(), null);

  // Correct ONLY reasoningTokens from 0 -> 450 (all other fields identical!)
  await controller.store.upsertUsageUnits([
    {
      rawUnitId: "codex:reason:1",
      rawSessionId: "s-reason",
      rawWorkspaceId: "ws-reason",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: unitTs,
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: null,
      nonReadInputTokens: 800,
      outputTokens: 500,
      reasoningTokens: 450,
      reportedCostUsd: 0.01,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  const r2 = await controller.checkWeeklyCatchup();
  assert.ok(r2, "Reasoning-only correction must trigger weekly report rebuild");
  assert.match(readFileSync(r2.filePath, "utf8"), /450/);
  assert.equal(await controller.checkWeeklyCatchup(), null);

  // 3. Mid-save race: pre-read revision captured before a concurrent unit arrives during async save
  const { fingerprint: preReadRev } = await controller.store.getWeekDataWatermark("2026-W50");
  const staleData = await controller.store.queryWeekData("2026-W50");
  const staleBuilt = buildWeeklyReport(staleData);

  // Concurrent write arrives BEFORE saveWeeklyReport finishes!
  await controller.store.upsertUsageUnits([
    {
      rawUnitId: "codex:mid-save:1",
      rawSessionId: "s-race",
      rawWorkspaceId: "ws-reason",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: unitTs + 1000,
      inputTokens: 9999,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 9999,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  // Save stamps preReadRev (NOT the DB's later post-write revision!)
  await controller.store.saveWeeklyReport(
    "2026-W50",
    staleBuilt.markdown,
    { sessionCount: staleData.totals.sessionCount, turnCount: staleData.totals.turnCount, status: staleBuilt.status },
    preReadRev,
  );

  // Next tick MUST detect revision mismatch and rebuild to include the mid-save unit (9999)!
  const rRace = await controller.checkWeeklyCatchup();
  assert.ok(rRace, "Mid-save concurrent edit must be detected and rebuilt on next tick");
  assert.notEqual(rRace.contentSha256, r2.contentSha256);
  assert.equal(await controller.checkWeeklyCatchup(), null);
});
