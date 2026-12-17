const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const {
  dateBounds,
  periodRange,
  dailySeries,
  unifiedDailySeries,
  summarizeHistory,
  assessCacheHealth,
  assessBurnEfficiency,
  assessOutputYield,
} = require("../.test-build/shared/history.js");
const { antigravityParser, claudeRecord, codexParser, grokRecords, piRecord, aggregateHistory, aggregateDailyHistory, createHistoryReader } = require("../.test-build/server/history.js");

const claude = (id, at, output = 10, model = "claude-sonnet") => ({
  type: "assistant", timestamp: at,
  message: { id, model, usage: { input_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 150, output_tokens: output } },
});
const codex = (at, input, cached, output, last = { input_tokens: input, cached_input_tokens: cached, output_tokens: output }) => ({
  type: "event_msg", timestamp: at, payload: { type: "token_count", info: {
    total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output }, last_token_usage: last,
  } },
});

test("HKT ranges are inclusive, weekly is the latest seven days, and months have real lengths", () => {
  assert.deepEqual(periodRange("daily", "2026-09-30"), { from: "2026-09-30", to: "2026-09-30" });
  assert.deepEqual(periodRange("weekly", "2026-09-30"), { from: "2026-09-24", to: "2026-09-30" });
  assert.deepEqual(periodRange("weekly", "2026-09-30", -1), { from: "2026-09-17", to: "2026-09-23" });
  assert.deepEqual(periodRange("weekly", "2026-01-03"), { from: "2025-12-28", to: "2026-01-03" });
  assert.deepEqual(periodRange("monthly", "2026-01-31", 1), { from: "2026-02-01", to: "2026-02-28" });
  assert.deepEqual(periodRange("monthly", "2024-02-02"), { from: "2024-02-01", to: "2024-02-29" });
  assert.deepEqual(dateBounds("2026-09-30", "2026-09-30"), {
    start: Date.parse("2026-09-29T16:00:00Z"), end: Date.parse("2026-09-30T16:00:00Z"),
  });
  assert.throws(() => dateBounds("2026-02-30", "2026-03-01"));
  assert.throws(() => dateBounds("2026-10-01", "2026-09-01"));
});

test("daily totals use HKT dates, combine models, deduplicate records and include cache only once", () => {
  const records = [
    claudeRecord(claude("before", "2026-09-28T15:59:59Z", 999)),
    claudeRecord(claude("a", "2026-09-28T16:00:00Z", 10)),
    claudeRecord(claude("a", "2026-09-28T16:01:00Z", 30)),
    claudeRecord(claude("b", "2026-09-29T15:59:59Z", 20, "claude-opus")),
    claudeRecord(claude("c", "2026-09-29T16:00:00Z", 40)),
    claudeRecord(claude("after", "2026-09-30T16:00:00Z", 999)),
    ...grokRecords({ turns: [{ endedAt: "2026-09-29T16:00:00Z", modelUsage: {
      "grok-test": { inputTokens: 100, cachedReadTokens: 80, outputTokens: 10 },
    } }] }),
  ];
  const days = aggregateDailyHistory([...records, ...records], "2026-09-29", "2026-09-30");
  const points = dailySeries(days, "claude", "2026-09-29", "2026-09-30", true);
  assert.deepEqual(points.map(row => [row.input, row.cacheInput, row.output, row.totalTokens]), [
    [100, 300, 50, 450], [50, 150, 40, 240],
  ]);
  const claudeDays = days.filter(row => row.provider === "claude");
  assert.deepEqual(claudeDays.map(row => [row.date, row.totalInput, row.output, row.totalTokens]), [
    ["2026-09-29", 400, 50, 450], ["2026-09-30", 200, 40, 240],
  ]);
  assert.equal(days.find(row => row.provider === "grok").totalTokens, 110);
  const rows = aggregateHistory(records, "2026-09-29", "2026-09-30").filter(row => row.provider === "claude");
  assert.equal(claudeDays.reduce((sum, row) => sum + row.totalTokens, 0), rows.reduce((sum, row) => sum + row.totalInput + row.output, 0));
});

test("daily chart fills all calendar days, isolates provider tabs, and preserves missing counters or coverage", () => {
  const incomplete = claude("unknown", "2026-09-29T16:00:00Z");
  delete incomplete.message.usage.cache_read_input_tokens;
  const days = aggregateDailyHistory([claudeRecord(incomplete)], "2026-09-29", "2026-09-30");
  assert.equal(days[0].totalTokens, null);
  assert.deepEqual(dailySeries(days, "claude", "2026-09-29", "2026-09-30", true).map(({ date, totalTokens }) => ({ date, totalTokens })), [
    { date: "2026-09-29", totalTokens: 0 }, { date: "2026-09-30", totalTokens: null },
  ]);
  assert.deepEqual(dailySeries(days, "grok", "2026-09-29", "2026-09-30", false).map(({ date, totalTokens }) => ({ date, totalTokens })), [
    { date: "2026-09-29", totalTokens: null }, { date: "2026-09-30", totalTokens: null },
  ]);
  assert.deepEqual(dailySeries(days, "grok", "2026-09-29", "2026-09-29", true)[0], {
    date: "2026-09-29", input: 0, cacheInput: 0, output: 0, totalTokens: 0,
  });
  assert.equal(dailySeries(days, "grok", "2026-09-29", "2026-09-29", false)[0].cacheInput, null);
  assert.equal(dailySeries(days, "claude", "2026-09-30", "2026-09-30", true)[0].cacheInput, null);
  assert.equal(dailySeries([], "codex", "2024-02-01", "2024-02-29", true).length, 29);
});

test("Claude includes cache writes as non-cache-read input and deduplicates streaming/forked messages", () => {
  const first = claudeRecord(claude("msg-1", "2026-09-30T01:00:00Z"));
  const last = claudeRecord(claude("msg-1", "2026-09-30T01:00:01Z", 30));
  const rows = aggregateHistory([first, last, last], "2026-09-30", "2026-09-30");
  assert.deepEqual(rows, [{ provider: "claude", model: "claude-sonnet", input: 50, cacheInput: 150, totalInput: 200, output: 30 }]);
  assert.equal(claudeRecord(claude("error", "2026-09-30T01:00:00Z", 0, "<synthetic>")), null);
});

test("Codex cumulative snapshots count deltas once and attribute model changes to the right request", () => {
  const parse = codexParser();
  parse({ type: "turn_context", payload: { model: "gpt-one" } });
  const first = parse(codex("2026-09-30T01:00:00Z", 200, 150, 10));
  assert.equal(parse(codex("2026-09-30T01:00:01Z", 200, 150, 10)), null);
  parse({ type: "turn_context", payload: { model: "gpt-two" } });
  const second = parse(codex("2026-09-30T01:00:02Z", 500, 350, 30));
  const rows = aggregateHistory([first, first, second], "2026-09-30", "2026-09-30");
  assert.equal(rows.find(r => r.model === "gpt-one").totalInput, 200);
  assert.equal(rows.find(r => r.model === "gpt-two").totalInput, 300);
  assert.equal(rows.find(r => r.model === "gpt-two").input, 100);
  const reset = parse(codex("2026-09-30T01:00:03Z", 100, 80, 5));
  assert.equal(reset.totalInput, 100);
});

test("a fork's inherited Codex total is not billed as a new request", () => {
  const parse = codexParser();
  const row = parse(codex("2026-09-30T01:00:00Z", 10000, 9000, 500, { input_tokens: 100, cached_input_tokens: 80, output_tokens: 5 }));
  assert.equal(row.totalInput, 100);
  assert.equal(row.input, 20);
});

test("Grok splits modelUsage and ignores session totals so completed turns are not double-counted", () => {
  const rows = grokRecords({ session: { inputTokens: 999999 }, turns: [{ endedAt: "2026-09-30T01:00:00Z", modelUsage: {
    "grok-one": { inputTokens: 200, cachedReadTokens: 150, outputTokens: 10 },
    "grok-two": { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20 },
  } }] });
  const totals = aggregateHistory([...rows, ...rows], "2026-09-30", "2026-09-30");
  assert.equal(totals.length, 2);
  assert.equal(totals.find(r => r.model === "grok-one").input, 50);
  assert.equal(totals.find(r => r.model === "grok-two").cacheInput, 0);
  assert.throws(() => grokRecords({}));
});

test("date filtering uses HKT boundaries and incomplete counters stay unknown without losing output", () => {
  const records = [
    claudeRecord(claude("before", "2026-09-29T15:59:59Z")),
    claudeRecord(claude("start", "2026-09-29T16:00:00Z")),
    claudeRecord(claude("end", "2026-09-30T16:00:00Z")),
  ];
  assert.equal(aggregateHistory(records, "2026-09-30", "2026-09-30")[0].totalInput, 200);
  const incomplete = claude("unknown", "2026-09-30T02:00:00Z");
  delete incomplete.message.usage.cache_read_input_tokens;
  const result = aggregateHistory([records[1], claudeRecord(incomplete)], "2026-09-30", "2026-09-30")[0];
  assert.equal(result.cacheInput, null);
  assert.equal(result.totalInput, null);
  assert.equal(result.output, 20);
});

test("history reader reloads changed files, removes deleted data, and reports malformed/missing sources", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-history-test-"));
  const roots = { claude: join(directory, "claude"), codex: join(directory, "codex"), grok: join(directory, "grok") };
  try {
    await mkdir(roots.claude);
    await mkdir(roots.grok);
    const file = join(roots.claude, "session.jsonl");
    await writeFile(file, JSON.stringify(claude("first", "2026-09-30T01:00:00Z")) + "\n{unfinished");
    await writeFile(join(roots.grok, "usage.json"), "{}");
    const read = createHistoryReader(new AbortController().signal, roots);
    const first = await read({ from: "2026-09-30", to: "2026-09-30" });
    assert.equal(first.rows[0].output, 10);
    assert.equal(first.days[0].totalTokens, 210);
    assert.equal(first.sources.find(s => s.provider === "codex").status, "missing");
    assert.equal(first.sources.find(s => s.provider === "grok").status, "error");
    await writeFile(file, JSON.stringify(claude("first", "2026-09-30T01:00:00Z", 40)) + "\n");
    assert.equal((await read({ from: "2026-09-30", to: "2026-09-30" })).rows[0].output, 40);
    assert.equal((await read({ from: "2026-09-30", to: "2026-09-30" })).days[0].totalTokens, 240);
    await rm(file);
    assert.equal((await read({ from: "2026-09-30", to: "2026-09-30" })).rows.length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Codex archived history is included without counting replayed active logs again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-history-archive-test-"));
  const roots = { claude: join(directory, "missing-claude"), codex: join(directory, "active"), grok: join(directory, "missing-grok"), codexArchive: join(directory, "archive") };
  try {
    await mkdir(roots.codex); await mkdir(roots.codexArchive);
    const log = JSON.stringify({ type: "turn_context", payload: { model: "gpt-test" } }) + "\n"
      + JSON.stringify(codex("2026-09-30T01:00:00Z", 200, 150, 10)) + "\n";
    await writeFile(join(roots.codex, "active.jsonl"), log);
    await writeFile(join(roots.codexArchive, "archived.jsonl"), log);
    const result = await createHistoryReader(new AbortController().signal, roots)({ from: "2026-09-30", to: "2026-09-30" });
    assert.equal(result.rows[0].totalInput, 200);
    assert.equal(result.sources.find(s => s.provider === "codex").files, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Devin history reads assistant metrics from the sessions database, filtered by session", async () => {
  const { execFileSync } = require("node:child_process");
  const { devinRecords } = require("../.test-build/server/history.js");
  const directory = await mkdtemp(join(tmpdir(), "paseo-history-devin-"));
  const db = join(directory, "sessions.db");
  const message = (id, at, input, cached, output) => JSON.stringify({
    message_id: id, role: "assistant", content: "",
    metadata: { created_at: at, metrics: { input_tokens: input, cache_read_tokens: cached, output_tokens: output } },
  });
  try {
    execFileSync("sqlite3", [db, `
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT);
      INSERT INTO sessions VALUES ('sess-a', 'swe-test'), ('sess-b', 'swe-other');
      INSERT INTO message_nodes VALUES
        ('sess-a', '${message("m1", "2026-09-30T01:00:00Z", 100, 150, 10)}'),
        ('sess-a', '${message("m2", "2026-09-30T01:01:00Z", 200, 50, 20)}'),
        ('sess-a', '${JSON.stringify({ message_id: "skip", role: "user", content: "hi", metadata: { created_at: "2026-09-30T01:00:30Z", metrics: null } })}'),
        ('sess-b', '${message("m3", "2026-09-30T01:02:00Z", 500, 0, 30)}');
    `]);
    const all = await devinRecords(db, new AbortController().signal);
    assert.equal(all.length, 3);
    const first = all.find(row => row.id === "devin:m1");
    assert.deepEqual([first.provider, first.model, first.input, first.cacheInput, first.totalInput, first.output],
      ["devin", "swe-test", 100, 150, 250, 10]);
    assert.equal(first.timestamp, Date.parse("2026-09-30T01:00:00Z"));
    const filtered = await devinRecords(db, new AbortController().signal, "sess-b");
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].model, "swe-other");
    const rows = aggregateHistory(all, "2026-09-30", "2026-09-30").filter(row => row.provider === "devin");
    assert.deepEqual(rows.map(row => [row.model, row.totalInput, row.output]), [["swe-other", 500, 30], ["swe-test", 500, 30]]);
    // createHistoryReader accepts the database file itself as the Devin root.
    const roots = { claude: join(directory, "no-claude"), codex: join(directory, "no-codex"), grok: join(directory, "no-grok"), devin: db };
    const report = await createHistoryReader(new AbortController().signal, roots)({ from: "2026-09-30", to: "2026-09-30" });
    assert.equal(report.sources.find(s => s.provider === "devin").status, "available");
    // Antigravity is in historyProviders, so omitting its root reports missing.
    assert.equal(report.sources.find(s => s.provider === "antigravity").status, "missing");
    assert.equal(report.rows.filter(row => row.provider === "devin").length, 2);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Antigravity parser handles PLANNER_RESPONSE, CHECKPOINT inheritance, missing cache, and dedup", () => {
  const parse = antigravityParser("sess-1");
  assert.equal(parse({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-09-30T01:00:00Z" }), null);
  assert.equal(parse({ step_index: 1, type: "GENERIC", status: "DONE", created_at: "2026-09-30T01:00:00Z", output_tokens: 99 }), null);
  assert.equal(parse({ step_index: 2, type: "PLANNER_RESPONSE", status: "RUNNING", created_at: "2026-09-30T01:00:01Z", model: "gemini-pro", input_tokens: 10, output_tokens: 5 }), null);
  const first = parse({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-09-30T01:00:02Z", model: "gemini-pro", input_tokens: 100, cache_read_tokens: 300, output_tokens: 20 });
  const duplicate = parse({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-09-30T01:00:02Z", model: "gemini-pro", input_tokens: 100, cache_read_tokens: 300, output_tokens: 25 });
  const checkpoint = parse({ step_index: 3, type: "CHECKPOINT", status: "DONE", created_at: "2026-09-30T01:00:03Z", input_tokens: 50, cache_read_tokens: 100, output_tokens: 10 });
  const noCache = parse({ step_index: 4, type: "CHECKPOINT", status: "DONE", created_at: "2026-09-30T01:00:04Z", input_tokens: 40, output_tokens: 15 });
  assert.deepEqual([first.provider, first.model, first.input, first.cacheInput, first.totalInput, first.output],
    ["antigravity", "gemini-pro", 100, 300, 400, 20]);
  assert.equal(checkpoint.model, "gemini-pro");
  assert.equal(noCache.model, "gemini-pro");
  assert.equal(noCache.cacheInput, null);
  assert.equal(noCache.totalInput, null);
  assert.equal(noCache.output, 15);
  const rows = aggregateHistory([first, duplicate, checkpoint, noCache], "2026-09-30", "2026-09-30");
  assert.deepEqual(rows, [{ provider: "antigravity", model: "gemini-pro", input: 190, cacheInput: null, totalInput: null, output: 50 }]);
});

test("Antigravity history reader scans only .system_generated/logs/transcript.jsonl and ignores scratch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-history-agy-"));
  const roots = {
    claude: join(directory, "no-claude"),
    codex: join(directory, "no-codex"),
    grok: join(directory, "no-grok"),
    devin: join(directory, "no-devin"),
    antigravity: join(directory, "brain"),
  };
  try {
    await mkdir(join(roots.antigravity, "sess-1", ".system_generated", "logs"), { recursive: true });
    await mkdir(join(roots.antigravity, "sess-1", "scratch"), { recursive: true });
    await writeFile(join(roots.antigravity, "sess-1", ".system_generated", "logs", "transcript.jsonl"), [
      JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: "2026-09-30T01:00:00Z" }),
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-09-30T01:00:01Z", model: "gemini-pro", input_tokens: 100, cache_read_tokens: 200, output_tokens: 30 }),
      JSON.stringify({ step_index: 2, type: "CHECKPOINT", status: "DONE", created_at: "2026-09-30T01:00:02Z", input_tokens: 50, cache_read_tokens: 100, output_tokens: 10 }),
    ].join("\n"));
    await writeFile(join(roots.antigravity, "sess-1", "scratch", "transcript.jsonl"),
      JSON.stringify({ step_index: 99, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-09-30T01:00:03Z", model: "stray-model", input_tokens: 9999, cache_read_tokens: 0, output_tokens: 9999 }));
    const report = await createHistoryReader(new AbortController().signal, roots)({ from: "2026-09-30", to: "2026-09-30" });
    const source = report.sources.find(s => s.provider === "antigravity");
    assert.equal(source.status, "available");
    assert.equal(source.files, 1);
    assert.deepEqual(report.rows, [{ provider: "antigravity", model: "gemini-pro", input: 150, cacheInput: 300, totalInput: 450, output: 40 }]);
    assert.deepEqual(report.days, [{ provider: "antigravity", date: "2026-09-30", input: 150, cacheInput: 300, totalInput: 450, output: 40, totalTokens: 490 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Pi record parser counts fresh input + cacheWrite, preserves cacheRead, ignores non-assistant/zero rows, and deduplicates per session", () => {
  assert.equal(piRecord({ type: "session", id: "s1", timestamp: "2026-09-30T01:00:00Z" }, "s1"), null);
  assert.equal(piRecord({ type: "message", id: "u1", timestamp: "2026-09-30T01:00:00Z", message: { role: "user", content: "hi" } }, "s1"), null);
  assert.equal(piRecord({ type: "message", id: "z1", timestamp: "2026-09-30T01:00:00Z", message: { role: "assistant", model: "glm-5", usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } } }, "s1"), null);
  const first = piRecord({
    type: "message", id: "a1", timestamp: "2026-09-30T01:00:01Z",
    message: { role: "assistant", provider: "opencode-go", model: "claude-haiku-5-5", usage: { input: 10, cacheWrite: 90, cacheRead: 200, output: 30 } },
  }, "s1");
  const duplicate = piRecord({
    type: "message", id: "a1", timestamp: "2026-09-30T01:00:01Z",
    message: { role: "assistant", provider: "opencode-go", model: "claude-haiku-5-5", usage: { input: 10, cacheWrite: 90, cacheRead: 200, output: 99 } },
  }, "s1");
  const otherSessionSameId = piRecord({
    type: "message", id: "a1", timestamp: "2026-09-30T01:00:02Z",
    message: { role: "assistant", provider: "google-ai-ultra", model: "gemini-4-neon", usage: { input: 50, cacheRead: 150, output: 20 } },
  }, "s2");
  assert.deepEqual([first.provider, first.model, first.input, first.cacheInput, first.totalInput, first.output],
    ["pi", "claude-haiku-5-5", 100, 200, 300, 30]);
  assert.deepEqual([otherSessionSameId.provider, otherSessionSameId.model, otherSessionSameId.input, otherSessionSameId.cacheInput, otherSessionSameId.totalInput, otherSessionSameId.output],
    ["pi", "gemini-4-neon", 50, 150, 200, 20]);
  const rows = aggregateHistory([first, duplicate, otherSessionSameId], "2026-09-30", "2026-09-30");
  assert.deepEqual(rows, [
    { provider: "pi", model: "claude-haiku-5-5", input: 100, cacheInput: 200, totalInput: 300, output: 99 },
    { provider: "pi", model: "gemini-4-neon", input: 50, cacheInput: 150, totalInput: 200, output: 20 },
  ]);
});

test("Pi history reader scans nested session JSONL files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "paseo-history-pi-"));
  const roots = {
    claude: join(directory, "no-claude"),
    codex: join(directory, "no-codex"),
    grok: join(directory, "no-grok"),
    devin: join(directory, "no-devin"),
    antigravity: join(directory, "no-agy"),
    pi: join(directory, "pi-sessions"),
  };
  try {
    await mkdir(join(roots.pi, "--Users-test-project--"), { recursive: true });
    await writeFile(join(roots.pi, "--Users-test-project--", "2026-09-30T01-00-00-000Z_sess-pi-1.jsonl"), [
      JSON.stringify({ type: "session", version: 3, id: "sess-pi-1", timestamp: "2026-09-30T01:00:00.000Z" }),
      JSON.stringify({ type: "message", id: "m1", timestamp: "2026-09-30T01:00:01.000Z", message: { role: "assistant", model: "gemini-4-neon", usage: { input: 100, cacheWrite: 0, cacheRead: 200, output: 30 } } }),
      JSON.stringify({ type: "message", id: "m2", timestamp: "2026-09-30T01:00:02.000Z", message: { role: "assistant", model: "gemini-4-neon", usage: { input: 50, cacheWrite: 50, cacheRead: 100, output: 20 } } }),
    ].join("\n"));
    const report = await createHistoryReader(new AbortController().signal, roots)({ from: "2026-09-30", to: "2026-09-30" });
    const source = report.sources.find(s => s.provider === "pi");
    assert.equal(source.status, "available");
    assert.equal(source.files, 1);
    assert.deepEqual(report.rows, [{ provider: "pi", model: "gemini-4-neon", input: 200, cacheInput: 300, totalInput: 500, output: 50 }]);
    assert.deepEqual(report.days, [{ provider: "pi", date: "2026-09-30", input: 200, cacheInput: 300, totalInput: 500, output: 50, totalTokens: 550 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("summarizeHistory merges all providers, groups segments by provider, and computes cache & burn efficiency", () => {
  const report = {
    rows: [
      { provider: "claude", model: "claude-sonnet", input: 100, cacheInput: 900, totalInput: 1000, output: 100 },
      { provider: "claude", model: "claude-haiku", input: 50, cacheInput: 150, totalInput: 200, output: 50 },
      { provider: "codex", model: "gpt-5", input: 400, cacheInput: 100, totalInput: 500, output: 50 },
    ],
    days: [
      { provider: "claude", date: "2026-09-29", input: 100, cacheInput: 900, totalInput: 1000, output: 100, totalTokens: 1100 },
      { provider: "claude", date: "2026-09-30", input: 50, cacheInput: 150, totalInput: 200, output: 50, totalTokens: 250 },
      { provider: "codex", date: "2026-09-29", input: 400, cacheInput: 100, totalInput: 500, output: 50, totalTokens: 550 },
    ],
    sources: [
      { provider: "claude", status: "available", files: 2, message: "ok" },
      { provider: "codex", status: "available", files: 1, message: "ok" },
    ],
  };

  const summary = summarizeHistory(report, "2026-09-29", "2026-09-30");
  assert.equal(summary.totalTokens, 1900);
  assert.equal(summary.freshInput, 550);
  assert.equal(summary.cacheInput, 1150);
  assert.equal(summary.output, 200);
  assert.equal(summary.providers.length, 2);
  assert.equal(summary.providers[0].provider, "claude");
  assert.equal(summary.providers[0].totalTokens, 1350);
  assert.equal(summary.providers[1].provider, "codex");
  // Segments stay contiguously grouped by provider (claude models first, then codex).
  assert.deepEqual(summary.segments.map((s) => `${s.provider}:${s.model}`), [
    "claude:claude-sonnet",
    "claude:claude-haiku",
    "codex:gpt-5",
  ]);
  // Overall cache hit: 1150 / 1700 = 67.65% -> Good
  assert.equal(Math.round(summary.cacheHitPct), 68);
  assert.equal(assessCacheHealth(summary.cacheHitPct).label, "Good");
  // Fresh burn: ~32.4% -> Moderate
  assert.equal(assessBurnEfficiency(summary.freshBurnPct).label, "Moderate");
  // Output yield: 550 / 200 = 2.75 -> High yield
  assert.equal(assessOutputYield(summary.freshInput, summary.output).label, "High yield");
  // Should surface top burn driver, low-cache hotspot (codex at 20%), and peak day (2026-09-29 = 1650 vs 950 avg).
  assert.deepEqual(summary.insights.map((i) => i.id), ["top-driver", "low-cache-hotspot", "peak-day"]);

  // Filtering to claude isolates KPIs & models cleanly.
  const claudeOnly = summarizeHistory(report, "2026-09-29", "2026-09-30", "claude");
  assert.equal(claudeOnly.totalTokens, 1350);
  assert.equal(claudeOnly.providers.length, 1);
  assert.equal(Math.round(claudeOnly.cacheHitPct), 88);
  assert.equal(assessCacheHealth(claudeOnly.cacheHitPct).label, "Excellent");
});

test("unifiedDailySeries merges daily provider stacks and preserves missing coverage", () => {
  const days = [
    { provider: "claude", date: "2026-09-29", input: 100, cacheInput: 300, totalInput: 400, output: 50, totalTokens: 450 },
    { provider: "codex", date: "2026-09-29", input: 200, cacheInput: 100, totalInput: 300, output: 50, totalTokens: 350 },
  ];
  const sources = [
    { provider: "claude", status: "available", files: 1, message: "ok" },
    { provider: "codex", status: "available", files: 1, message: "ok" },
  ];
  const points = unifiedDailySeries(days, sources, "2026-09-29", "2026-09-30");
  assert.equal(points.length, 2);
  assert.equal(points[0].totalTokens, 800);
  assert.deepEqual(points[0].byProvider, [
    { provider: "claude", totalTokens: 450 },
    { provider: "codex", totalTokens: 350 },
  ]);
  assert.equal(Math.round(points[0].cacheHitPct), 57);
  assert.equal(points[1].totalTokens, 0);
  assert.deepEqual(points[1].byProvider, []);

  // When no sources are available, empty days remain null rather than misleading zeros.
  const unavailable = unifiedDailySeries([], [{ provider: "claude", status: "missing", files: 0, message: "none" }], "2026-09-29", "2026-09-29");
  assert.equal(unavailable[0].totalTokens, null);
});
