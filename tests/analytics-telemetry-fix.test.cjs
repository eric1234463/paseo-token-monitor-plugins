const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
  sanitizeProviderOrModel,
  canonicalizeModelForProvider,
  hktWeekBounds,
} = require("../.test-build/shared/analytics.js");
const {
  classifyWasteToolCategory,
  normalizeWasteToolCategory,
  detectWaste,
} = require("../.test-build/shared/profiler-waste.js");
const { attributeTimeline } = require("../.test-build/shared/profiler-attribution.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { openSqliteDatabase } = require("../.test-build/server/sqlite-driver.js");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("sanitizeProviderOrModel allows routing slashes safely and rejects traversal/edge inputs", () => {
  // Valid routing prefixes preserved
  assert.equal(sanitizeProviderOrModel("opencode-go/muse-ember-1.1", "unknown"), "opencode-go/muse-ember-1.1");
  assert.equal(sanitizeProviderOrModel("google-ai-ultra/gemini-helium", "unknown"), "google-ai-ultra/gemini-helium");
  assert.equal(sanitizeProviderOrModel("openai/gpt-6.2-sol", "unknown"), "openai/gpt-6.2-sol");
  assert.equal(sanitizeProviderOrModel("antigravity/gemini-4-neon-medium", "unknown"), "antigravity/gemini-4-neon-medium");

  // Traversal rejected
  assert.equal(sanitizeProviderOrModel("../../etc/passwd", "unknown"), "unknown");
  assert.equal(sanitizeProviderOrModel("a/../b", "unknown"), "unknown");
  assert.equal(sanitizeProviderOrModel("bad|..|name", "unknown"), "unknown");

  // Repeated/leading/trailing slashes normalized
  assert.equal(sanitizeProviderOrModel("foo//bar", "unknown"), "foo/bar");
  assert.equal(sanitizeProviderOrModel("foo///bar//baz", "unknown"), "foo/bar/baz");
  assert.equal(sanitizeProviderOrModel("/leading", "unknown"), "leading");
  assert.equal(sanitizeProviderOrModel("trailing/", "unknown"), "trailing");
  assert.equal(sanitizeProviderOrModel("///", "unknown"), "unknown");

  // Unsafe characters stripped
  assert.equal(sanitizeProviderOrModel("bad|name\n", "unknown"), "badname");

  // Empty / null / undefined fallback
  assert.equal(sanitizeProviderOrModel("", "unknown"), "unknown");
  assert.equal(sanitizeProviderOrModel(null, "unknown"), "unknown");
  assert.equal(sanitizeProviderOrModel(undefined, "unknown"), "unknown");

  // Length capped at 100 chars with no dangling trailing slash
  const over100 = "a".repeat(120);
  assert.equal(sanitizeProviderOrModel(over100, "unknown").length, 100);
  const slashAt99 = `${"a".repeat(99)}/b`;
  assert.equal(sanitizeProviderOrModel(slashAt99, "unknown"), "a".repeat(99));
});

test("canonicalizeModelForProvider strips pi routing/legacy prefixes without merging non-pi variants", () => {
  // Slash routing prefixes stripped for pi
  assert.equal(canonicalizeModelForProvider("pi", "opencode-go/muse-ember-1.1"), "muse-ember-1.1");
  assert.equal(canonicalizeModelForProvider("pi", "google-ai-ultra/gemini-helium"), "gemini-helium");
  assert.equal(canonicalizeModelForProvider("pi", "openai/gpt-6.2-sol"), "gpt-6.2-sol");

  // Historical slash-stripped prefixes stripped ONLY when stripLegacyPrefixes is true
  assert.equal(canonicalizeModelForProvider("pi", "opencode-gomuse-ember-1.1"), "opencode-gomuse-ember-1.1");
  assert.equal(
    canonicalizeModelForProvider("pi", "opencode-gomuse-ember-1.1", { stripLegacyPrefixes: true }),
    "muse-ember-1.1",
  );
  assert.equal(
    canonicalizeModelForProvider("pi", "google-ai-ultragemini-helium", { stripLegacyPrefixes: true }),
    "gemini-helium",
  );
  assert.equal(
    canonicalizeModelForProvider("pi", "openaigpt-6.2-sol", { stripLegacyPrefixes: true }),
    "gpt-6.2-sol",
  );

  // Exact prefix with no suffix MUST NOT strip to empty string
  assert.equal(canonicalizeModelForProvider("pi", "openai", { stripLegacyPrefixes: true }), "openai");
  assert.equal(canonicalizeModelForProvider("pi", "opencode-go", { stripLegacyPrefixes: true }), "opencode-go");
  assert.equal(canonicalizeModelForProvider("pi", "google-ai-ultra", { stripLegacyPrefixes: true }), "google-ai-ultra");

  // Legitimate hyphenated model starting with prefix stays intact
  assert.equal(canonicalizeModelForProvider("pi", "openai-o3", { stripLegacyPrefixes: true }), "openai-o3");

  // Non-pi providers untouched; Antigravity effort variants remain distinct
  assert.equal(
    canonicalizeModelForProvider("antigravity", "antigravity/gemini-4-neon", { stripLegacyPrefixes: true }),
    "antigravity/gemini-4-neon",
  );
  assert.equal(
    canonicalizeModelForProvider("antigravity", "antigravity/gemini-4-neon-medium", { stripLegacyPrefixes: true }),
    "antigravity/gemini-4-neon-medium",
  );
  assert.notEqual(
    canonicalizeModelForProvider("antigravity", "antigravity/gemini-4-neon", { stripLegacyPrefixes: true }),
    canonicalizeModelForProvider("antigravity", "antigravity/gemini-4-neon-medium", { stripLegacyPrefixes: true }),
  );
  assert.equal(
    canonicalizeModelForProvider("codex", "openai/gpt-5.4", { stripLegacyPrefixes: true }),
    "openai/gpt-5.4",
  );
  assert.equal(
    canonicalizeModelForProvider("claude", "claude-sonnet-4-6", { stripLegacyPrefixes: true }),
    "claude-sonnet-4-6",
  );
});

test("Section 4 merges historical slash-stripped and slash-prefixed pi rows with distinct sessions and preserves Antigravity variants", async (t) => {
  const dir = makeTempDir("analytics-pm-merge-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const weekId = "2026-W50";
  const { startMs } = hktWeekBounds(weekId);
  const ts = startMs + 3_600_000;
  const store = createAnalyticsStore({ directory: dir, now: () => ts });
  t.after(() => store.close());
  await store.grantConsent(true);

  // Write slash-prefixed pi turn via public store API — slash MUST be preserved in DB!
  await store.upsertSession({
    rawSessionId: "pi-s1",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    isBackground: false,
    provider: "pi",
    model: "opencode-go/muse-ember-1.1",
    sourceKind: "paseo",
    activityMs: ts,
    coverage: "complete",
    provisional: false,
  });
  await store.upsertTurn({
    rawTurnKey: "pi:pi-s1:t1",
    rawSessionId: "pi-s1",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "pi",
    model: "opencode-go/muse-ember-1.1",
    timestampMs: ts,
    outcome: "completed",
    latencyMs: 1000,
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
    wasteTokensEst: 150,
    repeatedSequenceCount: 0,
    skillLabel: null,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });

  // Historical slash-stripped pi turn in the SAME session (pi-s1) + bare native unit in pi-s1
  await store.upsertTurn({
    rawTurnKey: "pi:pi-s1:t2-legacy",
    rawSessionId: "pi-s1",
    rawWorkspaceId: "ws-1",
    agentRole: "parent",
    provider: "pi",
    model: "opencode-gomuse-ember-1.1",
    timestampMs: ts + 1000,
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
    wasteTokensEst: 250,
    repeatedSequenceCount: 0,
    skillLabel: null,
    workflowLabel: null,
    workflowVersion: null,
    coverage: "complete",
    source: "live_hook",
  });
  await store.upsertUsageUnits([
    {
      rawUnitId: "pi-u1",
      rawSessionId: "pi-s1",
      rawWorkspaceId: "ws-1",
      provider: "pi",
      model: "muse-ember-1.1",
      timestampMs: ts + 500,
      inputTokens: 1000,
      cacheReadTokens: 400,
      cacheWriteTokens: 0,
      nonReadInputTokens: 600,
      outputTokens: 200,
      reasoningTokens: null,
      reportedCostUsd: 0.12,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    // Second session with slash-prefixed unit (provisional)
    {
      rawUnitId: "pi-u2",
      rawSessionId: "pi-s2",
      rawWorkspaceId: "ws-1",
      provider: "pi",
      model: "opencode-go/muse-ember-1.1",
      timestampMs: ts + 2000,
      inputTokens: 500,
      cacheReadTokens: null,
      cacheWriteTokens: 0,
      nonReadInputTokens: 500,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: 0.08,
      provisional: true,
      source: "provider_reconcile",
      coverage: "complete",
    },
    // Antigravity effort variants must remain distinct!
    {
      rawUnitId: "ag-u1",
      rawSessionId: "ag-s1",
      rawWorkspaceId: "ws-1",
      provider: "antigravity",
      model: "antigravity/gemini-4-neon",
      timestampMs: ts + 3000,
      inputTokens: 300,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      nonReadInputTokens: 300,
      outputTokens: 50,
      reasoningTokens: null,
      reportedCostUsd: 0.05,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
    {
      rawUnitId: "ag-u2",
      rawSessionId: "ag-s1",
      rawWorkspaceId: "ws-1",
      provider: "antigravity",
      model: "antigravity/gemini-4-neon-medium",
      timestampMs: ts + 3500,
      inputTokens: 400,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      nonReadInputTokens: 400,
      outputTokens: 60,
      reasoningTokens: null,
      reportedCostUsd: 0.07,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  // Verify raw slash was preserved in SQLite turns table
  const rawDb = await openSqliteDatabase(store.paths.dbPath);
  const storedModels = rawDb
    .prepare("SELECT model FROM turns WHERE provider = 'pi' ORDER BY timestamp_ms ASC")
    .all()
    .map((r) => r.model);
  rawDb.close();
  assert.deepEqual(storedModels, ["opencode-go/muse-ember-1.1", "opencode-gomuse-ember-1.1"]);

  const weekData = await store.queryWeekData(weekId);
  assert.ok(weekData);
  const byKey = new Map(weekData.byProviderModel.map((r) => [r.key, r]));

  // All 3 pi raw model keys merge into ONE canonical row with 2 distinct sessions (NOT 3!)
  const piRow = byKey.get("pi/muse-ember-1.1");
  assert.ok(piRow, "Expected merged pi/muse-ember-1.1 row");
  assert.equal(byKey.has("pi/opencode-go/muse-ember-1.1"), false);
  assert.equal(byKey.has("pi/opencode-gomuse-ember-1.1"), false);
  assert.equal(piRow.sessionCount, 2);
  assert.equal(piRow.turnCount, 2);
  assert.equal(piRow.inputTokens, 1500);
  assert.equal(piRow.cacheReadTokens, 400);
  assert.equal(piRow.outputTokens, 300);
  assert.equal(Math.round(piRow.reportedCostUsd * 100) / 100, 0.2);
  assert.equal(piRow.wasteTokensEst, 400);
  assert.equal(piRow.provisionalSharePct, 50);

  // Antigravity variants remain 2 distinct rows
  const agBase = byKey.get("antigravity/antigravity/gemini-4-neon");
  const agMed = byKey.get("antigravity/antigravity/gemini-4-neon-medium");
  assert.ok(agBase && agMed, "Antigravity effort variants must stay distinct");
  assert.equal(agBase.inputTokens, 300);
  assert.equal(agMed.inputTokens, 400);
});

test("classifyWasteToolCategory and normalizeWasteToolCategory enforce closed allowlist with zero MCP leakage", () => {
  // Sensitive MCP names -> strictly closed categories
  assert.equal(classifyWasteToolCategory("mcp__secret-corp-prod__pg_query"), "mcp_search");
  assert.equal(classifyWasteToolCategory("dash-mcp-prod:notion_create_page", true), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp_private-db_delete_row"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp__evil_server|inj\n__mystery"), "mcp_other");
  assert.equal(classifyWasteToolCategory("mcp__corp-wiki__read_page"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp__corp-wiki__notion_comments"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp__corp-wiki__notion_create_comment"), "mcp_write");

  // Single-underscore MCP names: write verb in server name must NOT override tool action verb
  assert.equal(classifyWasteToolCategory("mcp_server-write_get_item"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_sync-hub_read_doc"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_corp_write_get_item"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_agy-fast_fast_batch_search"), "mcp_search");
  assert.equal(classifyWasteToolCategory("mcp_server-write_mystery"), "mcp_other");
  assert.equal(classifyWasteToolCategory("mcp_corp_db_create_page"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp_corp_wiki_comments"), "mcp_read");

  // Plural MCP verbs
  assert.equal(classifyWasteToolCategory("mcp__agy-fast__apply_edits"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp__corp__batch_updates"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp__corp__bulk_deletes"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp_corp_apply_edits"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp_corp_batch_updates"), "mcp_write");
  assert.equal(classifyWasteToolCategory("mcp_corp_run_deletes"), "mcp_write");

  // Plural object nouns in read/list tools must NOT be misclassified as mcp_write
  assert.equal(classifyWasteToolCategory("mcp__github__list_workflow_runs"), "mcp_search");
  assert.equal(classifyWasteToolCategory("mcp__blog__get_posts"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp__slack__get_thread_replies"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp__tg__get_updates"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_gh_list_workflow_runs"), "mcp_search");
  assert.equal(classifyWasteToolCategory("mcp_blog_get_posts"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_slack_get_thread_replies"), "mcp_read");
  assert.equal(classifyWasteToolCategory("mcp_tg_get_updates"), "mcp_read");

  // Non-MCP categories
  assert.equal(classifyWasteToolCategory("run_command"), "shell");
  assert.equal(classifyWasteToolCategory("bash"), "shell");
  assert.equal(classifyWasteToolCategory("read_file"), "read");
  assert.equal(classifyWasteToolCategory("batch_search"), "search");
  assert.equal(classifyWasteToolCategory("grep"), "search");
  assert.equal(classifyWasteToolCategory("apply_edits"), "edit");
  assert.equal(classifyWasteToolCategory("write_file"), "edit");
  assert.equal(classifyWasteToolCategory("invoke_subagent"), "dispatch");
  assert.equal(classifyWasteToolCategory("browser_click"), "browser");
  assert.equal(classifyWasteToolCategory("custom_calculator"), "other");

  // Missing / unknown
  assert.equal(classifyWasteToolCategory(null), "unknown");
  assert.equal(classifyWasteToolCategory(undefined), "unknown");
  assert.equal(classifyWasteToolCategory(""), "unknown");
  assert.equal(classifyWasteToolCategory("unknown"), "unknown");

  // Allowlist normalization
  assert.equal(normalizeWasteToolCategory("mcp_search"), "mcp_search");
  assert.equal(normalizeWasteToolCategory("shell"), "shell");
  assert.equal(normalizeWasteToolCategory("mcp__secret-corp-prod__pg_query"), "unknown");
  assert.equal(normalizeWasteToolCategory("bad|cat\n"), "unknown");
  assert.equal(normalizeWasteToolCategory(null), "unknown");
  assert.equal(normalizeWasteToolCategory(undefined), "unknown");
  assert.equal(normalizeWasteToolCategory(""), "unknown");
  assert.equal(normalizeWasteToolCategory(42), "unknown");
  assert.equal(normalizeWasteToolCategory("__proto__"), "unknown");
  assert.equal(normalizeWasteToolCategory("constructor"), "unknown");

  // detectWaste attaches homogeneous toolCategory (no leakage!)
  const largeText = "x".repeat(20_000);
  const attribution = attributeTimeline(
    [
      {
        id: "t1",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          name: "mcp__secret-corp-prod__pg_query",
          mcp: { server: "secret-corp-prod", tool: "pg_query" },
          status: "completed",
          detail: { type: "unknown", input: { query: "SELECT 1" }, output: largeText },
        },
      },
      {
        id: "r1",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          name: "run_command",
          input: { command: "ls" },
          output: "fail",
          status: "failed",
          detail: { type: "shell", command: "ls", exitCode: 1 },
        },
      },
      {
        id: "r2",
        turnId: "turn-1",
        item: {
          type: "tool_call",
          name: "run_command",
          input: { command: "ls" },
          output: "fail",
          status: "failed",
          detail: { type: "shell", command: "ls", exitCode: 1 },
        },
      },
    ],
    { scope: "current_segment", alignedSnapshot: true },
  );
  const waste = detectWaste(attribution, { scope: "current_segment" });
  const largeFinding = waste.measuredFindings.find((f) => f.ruleId === "large_result");
  const retryFinding = waste.measuredFindings.find((f) => f.ruleId === "retry_loop");
  assert.equal(largeFinding?.toolCategory, "mcp_search");
  assert.equal(retryFinding?.toolCategory, "shell");
});

test("waste_records migration, allowlist enforcement, unmeasured N/A semantics, and compact report table", async (t) => {
  const dir = makeTempDir("analytics-waste-cat-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const weekId = "2026-W50";
  const { startMs } = hktWeekBounds(weekId);
  const ts = startMs + 7_200_000;

  // 1. Pre-migration DB without tool_category column upgrades idempotently
  const store1 = createAnalyticsStore({ directory: dir, now: () => ts });
  await store1.grantConsent(true);
  await store1.close();

  const rawDb = await openSqliteDatabase(store1.paths.dbPath);
  rawDb.exec("DROP TABLE waste_records;");
  rawDb.exec(`
    CREATE TABLE waste_records (
      waste_key TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      workspace_key TEXT NOT NULL,
      turn_key TEXT,
      timestamp_ms INTEGER NOT NULL,
      rule_id TEXT NOT NULL,
      confidence TEXT NOT NULL,
      measured INTEGER NOT NULL DEFAULT 1,
      affected_tokens_est INTEGER NOT NULL DEFAULT 0,
      matched_count INTEGER NOT NULL DEFAULT 1
    );
  `);
  rawDb.prepare(
    `INSERT INTO waste_records(waste_key, session_key, workspace_key, turn_key, timestamp_ms, rule_id, confidence, measured, affected_tokens_est, matched_count)
     VALUES ('legacy-w1', 'legacy-s1', 'legacy-ws1', 'legacy-t1', ?, 'large_result', 'medium', 1, 5000, 1)`,
  ).run(ts);
  rawDb.close();

  const store = createAnalyticsStore({ directory: dir, now: () => ts });
  t.after(() => store.close());
  await store.initialize();

  // Write mix of valid, untrusted, and unmeasured waste records
  const records = [
    {
      rawWasteId: "w-mcp-search",
      rawSessionId: "codex:s1",
      rawWorkspaceId: "ws-1",
      rawTurnKey: "codex:s1:t1",
      timestampMs: ts,
      ruleId: "large_result",
      toolCategory: "mcp_search",
      confidence: "medium",
      measured: true,
      affectedTokensEst: 12000,
      matchedCount: 2,
    },
    {
      rawWasteId: "w-untrusted",
      rawSessionId: "codex:s1",
      rawWorkspaceId: "ws-1",
      rawTurnKey: "codex:s1:t2",
      timestampMs: ts + 1000,
      ruleId: "retry_loop",
      toolCategory: "mcp__secret-corp-prod__pg_query",
      confidence: "high",
      measured: true,
      affectedTokensEst: 3000,
      matchedCount: 2,
    },
    {
      rawWasteId: "w-polling",
      rawSessionId: "codex:s2",
      rawWorkspaceId: "ws-1",
      rawTurnKey: "codex:s2:t1",
      timestampMs: ts + 2000,
      ruleId: "polling",
      toolCategory: "shell",
      confidence: "medium",
      measured: false,
      affectedTokensEst: 0,
      matchedCount: 4,
    },
    {
      rawWasteId: "w-pressure",
      rawSessionId: "codex:s2",
      rawWorkspaceId: "ws-1",
      rawTurnKey: "codex:s2:t2",
      timestampMs: ts + 3000,
      ruleId: "context_pressure",
      toolCategory: null,
      confidence: "medium",
      measured: false,
      affectedTokensEst: 0,
      matchedCount: 2,
    },
  ];
  // Add >12 categories to verify report capping at 12 rows
  const extraCats = ["read", "search", "edit", "dispatch", "browser", "other", "mcp_read", "mcp_write", "mcp_other", "shell"];
  for (let i = 0; i < extraCats.length; i += 1) {
    records.push({
      rawWasteId: `w-extra-${i}`,
      rawSessionId: "codex:s3",
      rawWorkspaceId: "ws-1",
      rawTurnKey: `codex:s3:t${i}`,
      timestampMs: ts + 4000 + i,
      ruleId: "large_result",
      toolCategory: extraCats[i],
      confidence: "medium",
      measured: true,
      affectedTokensEst: 1000 + i * 100,
      matchedCount: 1,
    });
  }
  await store.upsertWasteRecords(records);

  const weekData = await store.queryWeekData(weekId);
  assert.ok(weekData);
  // Existing wasteSummary stays backward-compatible and untouched in shape
  assert.ok(weekData.waste.some((w) => w.ruleId === "large_result"));
  assert.ok(Array.isArray(weekData.wasteByToolCategory));

  // Pre-migration NULL row maps honestly to "unknown"
  const legacyGroup = weekData.wasteByToolCategory.find((w) => w.ruleId === "large_result" && w.toolCategory === "unknown");
  assert.ok(legacyGroup);
  assert.equal(legacyGroup.affectedTokensEst, 5000);

  // Untrusted toolCategory stored strictly as "unknown"
  const untrustedGroup = weekData.wasteByToolCategory.find((w) => w.ruleId === "retry_loop" && w.toolCategory === "unknown");
  assert.ok(untrustedGroup);
  assert.equal(untrustedGroup.affectedTokensEst, 3000);

  // Unmeasured rules keep affectedTokensEst === null (never 0)
  const pollingGroup = weekData.wasteByToolCategory.find((w) => w.ruleId === "polling");
  const pressureGroup = weekData.wasteByToolCategory.find((w) => w.ruleId === "context_pressure");
  assert.equal(pollingGroup?.affectedTokensEst, null);
  assert.equal(pressureGroup?.affectedTokensEst, null);
  assert.equal(pressureGroup?.toolCategory, "unknown");

  // Report rendering: zero leakage, N/A for unmeasured, capped to 12 rows, well under 3200 chars
  const report = buildWeeklyReport(weekData);
  assert.match(report.markdown, /\*\*Waste by Rule & Tool Category\*\*/);
  assert.doesNotMatch(report.markdown, /secret-corp-prod|private-db|evil_server|dash-mcp-prod/);
  assert.match(report.markdown, /_Showing top 12 of \d+ rule\/category rows\._/);

  const wasteSection = report.markdown.split(/^(?=##+ )/m).find((s) => s.startsWith("### Waste & Automation Candidates"));
  assert.ok(wasteSection, "Expected Waste & Automation Candidates section");
  assert.ok(wasteSection.length < 3200, `Waste section too long (${wasteSection.length} chars)`);
  assert.equal((wasteSection.match(/\| large_result \|/g) || []).length > 0, true);
  // Check top 12 cap (count data rows between **Waste by Rule & Tool Category** and _Showing top 12)
  const subTable = wasteSection.split("**Waste by Rule & Tool Category**")[1].split("_Showing top 12")[0];
  const dataRowCount = subTable.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Rule ") && !l.startsWith("| :---")).length;
  assert.equal(dataRowCount, 12);
});
