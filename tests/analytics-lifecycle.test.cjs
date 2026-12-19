const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync, appendFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { createAnalyticsController, registerAnalytics } = require("../.test-build/server/analytics.js");
const { reconcileLocalProviders } = require("../.test-build/server/analytics-reconcile.js");
const {
  analyticsStatusRpc, analyticsControlRpc, analyticsReportRpc,
  analyticsSkillCostsRpc, analyticsSkillCostsInputSchema,
} = require("../.test-build/shared/analytics.js");

function makeCodexSessionLog(dir, sessionId, entries, mtimeDate) {
  const file = join(dir, `rollout-2026-12-19T10-00-00-${sessionId}.jsonl`);
  const lines = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  writeFileSync(file, lines, "utf8");
  if (mtimeDate) utimesSync(file, mtimeDate, mtimeDate);
  return file;
}

test("lifecycle capture handles completed/failed/canceled, null turnId, stale timeline, background/subagent, and competing source dedup", async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "analytics-life-"));
  const codexRoot = join(baseDir, "codex-sessions");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-19T10:00:00+08:00");
  const ac = new AbortController();

  const sessionId = "11111111-2222-3333-4444-555555555555";
  const ts1Iso = new Date(clock + 5_000).toISOString();
  makeCodexSessionLog(codexRoot, sessionId, [
    { type: "turn_context", timestamp: ts1Iso, payload: { model: "gpt-5.4", turn_id: "turn-1" } },
    {
      type: "event_msg",
      timestamp: ts1Iso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 4000, cached_input_tokens: 2500, output_tokens: 300, reasoning_output_tokens: 50 },
          last_token_usage: { input_tokens: 4000, cached_input_tokens: 2500, output_tokens: 300, reasoning_output_tokens: 50 },
        },
      },
    },
  ]);

  // Pre-consent file should be skipped without reading
  const preSession = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const preTime = new Date(clock - 3_600_000);
  makeCodexSessionLog(
    codexRoot,
    preSession,
    [
      { type: "turn_context", timestamp: preTime.toISOString(), payload: { model: "gpt-5.4" } },
      {
        type: "event_msg",
        timestamp: preTime.toISOString(),
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 99999, cached_input_tokens: 0, output_tokens: 999 },
            last_token_usage: { input_tokens: 99999, cached_input_tokens: 0, output_tokens: 999 },
          },
        },
      },
    ],
    preTime,
  );

  // Mock Paseo server registration & API
  const handlers = new Map();
  const hooks = new Map();
  const mockServer = {
    handle(contract, handler) {
      handlers.set(contract.name, handler);
    },
    addHook(name, handler) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };

  let timelineEntries = [
    {
      id: "e1",
      turnId: "turn-1",
      timestamp: ts1Iso,
      item: { type: "tool_call", name: "read_file", arguments: { path: "/secret/file.ts" }, output: "content".repeat(20) },
    },
  ];
  const mockAgent = {
    id: "agent-1",
    workspaceId: "ws-trusted-1",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId },
    lastUsage: { inputTokens: 4000, outputTokens: 300, contextWindowUsedTokens: 12000, contextWindowMaxTokens: 200000 },
  };
  const mockPaseo = {
    agents: {
      ref(id) {
        return {
          current: () => (id === "agent-1" ? mockAgent : { ...mockAgent, id, persistence: { sessionId: id } }),
          refresh: async () => {},
          timeline: {
            refetch: async () => ({ entries: timelineEntries }),
          },
        };
      },
    },
  };

  const stop = registerAnalytics(mockServer, ac.signal, {
    storeOptions: { directory: join(baseDir, "store") },
    roots: { codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => {
    ac.abort();
    stop();
  });

  // Enable consent via RPC
  const control = handlers.get(analyticsControlRpc.name);
  const statusHandler = handlers.get(analyticsStatusRpc.name);
  const reportHandler = handlers.get(analyticsReportRpc.name);
  const costs = handlers.get(analyticsSkillCostsRpc.name);
  assert.ok(control && statusHandler && reportHandler && costs);
  assert.equal(analyticsSkillCostsInputSchema.safeParse({ period: "all" }).success, false);
  await assert.rejects(costs({ period: "current" }), /consent/);

  const enabled = await control({ action: "enable_consent", weeklyEnabled: true }, { paseo: mockPaseo });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.status.recordingState, "active");

  // 1. Completed turn with matching timeline
  const hookAgent = {
    id: "agent-1",
    workspaceId: "ws-trusted-1",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: { skill: "code-review", workflowLabel: "pr-check", workflowVersion: "v2" },
  };
  await hooks.get("agent.turn.before")({ agent: hookAgent, turnId: "turn-1" }, { paseo: mockPaseo });
  clock += 2500;
  await hooks.get("agent.turn.after")({ agent: hookAgent, turnId: "turn-1", outcome: { kind: "completed" } }, { paseo: mockPaseo });
  // The after hook is detached. Keep this turn's timeline available until the queue drains.
  await control({ action: "reconcile_now" }, { paseo: mockPaseo });

  // 2. Failed turn with moved-on timeline (latest is turn-99 != turn-2)
  timelineEntries = [{ id: "e99", turnId: "turn-99", timestamp: new Date(clock).toISOString(), item: { type: "assistant_message", text: "newer" } }];
  await hooks.get("agent.turn.before")({ agent: hookAgent, turnId: "turn-2" }, { paseo: mockPaseo });
  clock += 1000;
  await hooks.get("agent.turn.after")({ agent: hookAgent, turnId: "turn-2", outcome: { kind: "failed", error: { message: "boom" } } }, { paseo: mockPaseo });

  // 3. Canceled background subagent turn with null turnId
  const bgSubagent = { ...hookAgent, id: "agent-bg-2", parentAgentId: "agent-1", background: true };
  await hooks.get("agent.turn.before")({ agent: bgSubagent, turnId: null }, { paseo: mockPaseo });
  clock += 1000;
  await hooks.get("agent.turn.after")({ agent: bgSubagent, turnId: null, outcome: { kind: "canceled", reason: "user" } }, { paseo: mockPaseo });

  // Allow detached hook queue to settle by calling reconcile_now via RPC (also tests competing source dedup!)
  const rec1 = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(rec1.ok, true);

  // Verify no double counting: Codex native unit from live hook + reconcile_now must still be 1 native unit for sessionId
  const stAfter = await statusHandler({ agentId: "agent-1" }, { paseo: mockPaseo });
  assert.equal(stAfter.counts.turns, 3);
  // Pre-consent session was skipped, so only 2 sessions (agent-1 + agent-bg-2)
  assert.equal(stAfter.counts.sessions, 2);

  const current = await costs({ period: "current" });
  assert.equal(current.weekId, "2026-W51");
  assert.equal(current.totalUnits, 1);
  const series = current.trends.find(row => row.skill === "code-review" && row.method === "exact");
  assert.equal(series.weeks.length, 6);
  const latest = series.weeks.at(-1);
  assert.equal(latest.weekId, current.weekId);
  assert.equal(latest.partialWeek, true);
  assert.equal(latest.totalTokens.mean, 4300);
  assert.equal(latest.freshTokens.p50, 1800);
  assert.equal(latest.durationMs.p90, 2500);
  assert.equal(latest.reportedCostUsd.n, 0);
  assert.deepEqual(current.rows.map(row => [row.skill, row.method, row.inputTokens, row.nonReadInputTokens, row.outputTokens]),
    [["code-review", "exact", 4000, 1500, 300]]);
  assert.doesNotMatch(JSON.stringify(current), /secret|turn-1|agent-1|11111111|ws-trusted/);
  const previous = await costs({ period: "previous" });
  assert.equal(previous.weekId, "2026-W50");
  assert.equal(previous.totalUnits, 0);
  assert.deepEqual(previous.trends, []);

  // Delete without confirmation is rejected
  const deniedDel = await control({ action: "delete_all" }, { paseo: mockPaseo });
  assert.equal(deniedDel.ok, false);

  // Appending a new standalone Codex CLI log line is picked up incrementally on reconcile (while no workspace exclusions exist)
  const standaloneId = "99999999-8888-7777-6666-555555555555";
  const ts2Iso = new Date(clock + 5_000).toISOString();
  const standaloneFile = makeCodexSessionLog(codexRoot, standaloneId, [
    { type: "turn_context", timestamp: ts2Iso, payload: { model: "gpt-5.4" } },
    {
      type: "event_msg",
      timestamp: ts2Iso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 100, reasoning_output_tokens: 0 },
        },
      },
    },
  ]);

  const rec2 = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(rec2.reconciledUnits, 1);

  // Reconciling again with no file changes writes 0 units
  const rec3 = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(rec3.reconciledUnits, 0);

  // Appending a second line picks up ONLY the new unit incrementally
  const ts3Iso = new Date(clock + 15_000).toISOString();
  appendFileSync(
    standaloneFile,
    JSON.stringify({
      type: "event_msg",
      timestamp: ts3Iso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 2500, cached_input_tokens: 1000, output_tokens: 250, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: 1500, cached_input_tokens: 800, output_tokens: 150, reasoning_output_tokens: 0 },
        },
      },
    }) + "\n",
    "utf8",
  );
  const rec4 = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(rec4.reconciledUnits, 1);

  // Workspace exclusion via trusted agentId lookup causes unmapped CLI reconciliation to fail closed
  const exRes = await control({ action: "exclude_workspace", agentId: "agent-1" }, { paseo: mockPaseo });
  assert.equal(exRes.status.workspaceStatus.excluded, true);
  const ts4Iso = new Date(clock + 25_000).toISOString();
  appendFileSync(
    standaloneFile,
    JSON.stringify({
      type: "event_msg",
      timestamp: ts4Iso,
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 3500, cached_input_tokens: 1000, output_tokens: 350, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 0 },
        },
      },
    }) + "\n",
    "utf8",
  );
  const recExcluded = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(recExcluded.reconciledUnits, 0);

  // Pause immediately stops recording and prevents new reconcile writes
  await control({ action: "pause" }, { paseo: mockPaseo });
  const recPaused = await control({ action: "reconcile_now" }, { paseo: mockPaseo });
  assert.equal(recPaused.reconciledUnits, 0);
});

test("standalone reconcileLocalProviders skips pre-consent files and respects AbortSignal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-rec-abort-"));
  const codexRoot = join(dir, "codex");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const clock = Date.parse("2026-12-19T12:00:00+08:00");
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const oldDate = new Date(clock - 10_000);
  makeCodexSessionLog(codexRoot, "22222222-3333-4444-5555-666666666666", [{ type: "turn_context" }], oldDate);

  const res = await reconcileLocalProviders(controller.store, ac.signal, { roots: { codex: codexRoot } });
  assert.equal(res.skippedPreConsent, 1);
  assert.equal(res.filesScanned, 0);

  ac.abort();
  const abortedRes = await reconcileLocalProviders(controller.store, ac.signal, { roots: { codex: codexRoot } });
  assert.equal(abortedRes.filesScanned, 0);
});

test("a legacy Codex checkpoint is replayed once and clears the stale exact ID without adding usage", async (t) => {
  const { readProfileUsage, createCodexUsageParser } = require("../.test-build/server/profile-usage.js");
  const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
  const base = mkdtempSync(join(tmpdir(), "legacy-turn-"));
  const root = join(base, "codex");
  mkdirSync(root);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const start = Date.parse("2026-12-19T10:00:00+08:00");
  let clock = start;
  const store = createAnalyticsStore({ directory: join(base, "store"), now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);
  clock += 5000;
  const session = "22222222-3333-4444-5555-666666666666";
  const timestamp = new Date(start + 1500).toISOString();
  const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 };
  const count = { type: "event_msg", timestamp, payload: {
    type: "token_count", info: { total_token_usage: usage, last_token_usage: usage },
  } };
  const file = makeCodexSessionLog(root, session, [
    { type: "turn_context", payload: { turn_id: "a" } },
    { type: "event_msg", payload: { type: "task_complete" } },
    { type: "turn_context", payload: {} },
    count,
  ], new Date(clock));
  const roots = { codex: root };
  const signal = new AbortController().signal;
  const parsed = await readProfileUsage("codex", session, signal, { roots, strictRoots: true });
  const state = parsed.resumeState;
  delete state.codex.awaitingTurnContext;
  delete state.codex.parserVersion;
  state.codex.currentTurnId = "a";
  const common = { provider: "codex", model: "demo", rawSessionId: session, rawWorkspaceId: "project", coverage: "complete" };
  for (const [i, id] of ["a", "b"].entries()) {
    await store.upsertTurn({
      ...common, rawTurnKey: `codex:${session}:${id}`, agentRole: "parent", timestampMs: start + (i + 1) * 1000,
      latencyMs: 1000, outcome: "completed", skillLabel: i ? "beta" : "alpha", skillBucket: "single_skill",
      skillLoadTokensEst: 0, compactionCount: 0, toolCallsCount: 0, toolErrorsCount: 0, toolArgTokensEst: 0,
      toolResultTokensEst: 0, duplicateReadCount: 0, pollingCount: 0, retryCount: 0, wasteTokensEst: 0,
      repeatedSequenceCount: 0, source: "live_hook",
    });
  }
  await store.upsertUsageUnits([{ ...common, rawUnitId: parsed.units[0].id, rawTurnId: "a", timestampMs: start + 1500,
    inputTokens: 100, nonReadInputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: null, outputTokens: 20,
    reasoningTokens: null, reportedCostUsd: null, provisional: false, source: "provider_reconcile" }]);
  await store.saveCheckpoint("codex", file, { fileSize: state.size, fileMtimeMs: Math.floor(state.modified),
    byteOffset: state.offset, resumeStateJson: JSON.stringify(state), status: "ok" });
  const costs = async () => (await store.querySkillCosts("2026-W51")).rows.map(r => [r.skill, r.method, r.inputTokens]);
  assert.deepEqual(await costs(), [["alpha", "exact", 100]]);
  await reconcileLocalProviders(store, signal, { roots });
  assert.deepEqual(await costs(), [["beta", "window", 100]]);
  const next = await reconcileLocalProviders(store, signal, { roots });
  assert.equal(next.unitsWritten, 0);
  const staleParser = createCodexUsageParser(session, "0", { ...state.codex, previous: undefined });
  assert.equal(staleParser.parseLine(count).turnId, null);
});
