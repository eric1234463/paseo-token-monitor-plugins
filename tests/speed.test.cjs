const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, writeFile, rm } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { averageSpeed, formatTtft, speedLabel, ttftLabel } = require("../.test-build/shared/speed.js");
const { acpTurnOutput, devinSessionId, isFirstTokenItem, unwrapSessionId, readTurnOutput, readCompletedSpeed, registerSpeed } = require("../.test-build/server/speed.js");

test("Codex completed speed recovers after reload from exact duration and all output requests, ignoring a later running turn", async () => {
  const directory = await mkdtemp(join(tmpdir(), "token-speed-recovery-"));
  const roots = { codex: join(directory, "sessions"), codexArchive: join(directory, "archive"), claude: join(directory, "claude"), grok: join(directory, "grok") };
  const at = Date.parse("2026-09-30T01:00:00Z");
  const event = (offset, payload) => JSON.stringify({ type: "event_msg", timestamp: new Date(at + offset).toISOString(), payload });
  const tokens = (output, lastOutput) => ({ type: "token_count", info: { total_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: output },
    last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: lastOutput } } });
  try {
    await mkdir(roots.codexArchive);
    await writeFile(join(roots.codexArchive, "rollout-session-one.jsonl"), [
      event(0, { type: "task_started", turn_id: "old" }),
      event(1000, tokens(30, 30)), event(5000, tokens(100, 70)),
      event(6000, { type: "task_complete", turn_id: "old", duration_ms: 6000, started_at: at / 1000, completed_at: at / 1000 + 6 }),
      event(7000, { type: "task_started", turn_id: "new" }), event(8000, tokens(300, 200)),
    ].join("\n"));
    const result = await readCompletedSpeed("codex", "session-one", new AbortController().signal, roots);
    assert.equal(result.outputTokens, 100);
    assert.equal(result.elapsedMs, 6000);
    assert.equal(result.tokensPerSecond, 100 / 6);
    assert.equal(result.completedAt, new Date(at + 6000).toISOString());
    assert.equal(await readCompletedSpeed("codex", "../session-one", new AbortController().signal, roots), null);
    assert.equal(await readCompletedSpeed("claude", "session-one", new AbortController().signal, roots), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("completed speed cache survives a new monitor and rejects corrupt data or another provider session", async () => {
  const { createSpeedStore } = require("../.test-build/server/speed-store.js");
  const directory = await mkdtemp(join(tmpdir(), "token-speed-store-"));
  const reading = { status: "available", outputTokens: 300, elapsedMs: 6000, tokensPerSecond: 50, ttftMs: 850, completedAt: "2026-09-30T01:00:06Z" };
  try {
    await createSpeedStore(directory).save("agent-one", "claude", "session-one", reading);
    const restored = createSpeedStore(directory);
    assert.deepEqual(await restored.read("agent-one", "claude", "session-one"), reading);
    assert.equal(await restored.read("agent-one", "codex", "session-one"), null);
    assert.equal(await restored.read("agent-one", "claude", "session-two"), null);
    assert.equal(await restored.read("../agent-one", "claude", "session-one"), null);
    const newer = { ...reading, outputTokens: 600, tokensPerSecond: 100, ttftMs: 420, completedAt: "2026-09-30T01:01:06Z" };
    await Promise.all([restored.save("agent-one", "claude", "session-one", reading), restored.save("agent-one", "claude", "session-one", newer)]);
    assert.deepEqual(await restored.read("agent-one", "claude", "session-one"), newer);
    // Legacy cache entry written before ttftMs existed defaults ttftMs to null.
    const legacy = { provider: "claude", sessionId: "session-one", reading: { status: "available", outputTokens: 300, elapsedMs: 6000, tokensPerSecond: 50, completedAt: "2026-09-30T01:00:06Z" } };
    await writeFile(join(directory, "agent-one.json"), JSON.stringify(legacy));
    assert.deepEqual(await restored.read("agent-one", "claude", "session-one"), { ...legacy.reading, ttftMs: null });
    await writeFile(join(directory, "agent-one.json"), "invalid JSON");
    assert.equal(await restored.read("agent-one", "claude", "session-one"), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("turn throughput uses output only and preserves reported zero without inventing missing data", () => {
  assert.equal(averageSpeed(300, 6000), 50);
  assert.equal(averageSpeed(0, 6000), 0);
  for (const [output, elapsed] of [[null, 6000], [-1, 6000], [1.5, 6000], [Infinity, 6000], [30, 0], [30, -1], [30, Infinity]]) {
    assert.equal(averageSpeed(output, elapsed), null);
  }
  assert.equal(speedLabel(null), "Avg — tok/s");
  assert.equal(speedLabel(50.125), "Avg 50.1 tok/s");
  assert.equal(formatTtft(null), "—");
  assert.equal(formatTtft(-1), "—");
  assert.equal(formatTtft(Infinity), "—");
  assert.equal(formatTtft(0), "0ms");
  assert.equal(formatTtft(420.4), "420ms");
  assert.equal(formatTtft(999.6), "1.00s");
  assert.equal(formatTtft(1234), "1.23s");
  assert.equal(formatTtft(12340), "12.3s");
  assert.equal(ttftLabel(null), "TTFT —");
  assert.equal(ttftLabel(1234), "TTFT 1.23s");
});

test("TTFT measures first model output from live timeline events, ignores non-model items, and releases subscriptions", async () => {
  assert.equal(isFirstTokenItem({ type: "reasoning", text: "hmm" }), true);
  assert.equal(isFirstTokenItem({ type: "assistant_message", text: "hi" }), true);
  assert.equal(isFirstTokenItem({ type: "tool_call", callId: "c1", name: "read", detail: { type: "read", filePath: "a.ts" }, status: "running", error: null }), true);
  assert.equal(isFirstTokenItem({ type: "reasoning", text: "" }), false);
  assert.equal(isFirstTokenItem({ type: "assistant_message", text: "" }), false);
  assert.equal(isFirstTokenItem({ type: "user_message", text: "prompt" }), false);
  assert.equal(isFirstTokenItem({ type: "notification", level: "info", message: "note" }), false);
  assert.equal(isFirstTokenItem(null), false);

  const handlers = new Map();
  let query;
  let time = { wall: 200000, monotonic: 5000 };
  let streamHandler = null;
  let subscribeCount = 0;
  let releaseCount = 0;
  const saved = new Map();
  const lifetime = new AbortController();
  const remove = registerSpeed({
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    handle(_contract, handler) { query = handler; },
  }, lifetime.signal, async () => 200, () => ({ ...time }), {
    readCompleted: async () => null,
    store: { read: async (id) => saved.get(id) ?? null, save: async (id, _p, _s, reading) => { saved.set(id, reading); } },
  });
  const agent = { id: "agent-ttft", provider: "claude" };
  const context = {
    paseo: {
      agents: {
        ref() {
          return {
            refresh: async () => {},
            current: () => ({ provider: "claude", status: "running", persistence: { sessionId: "sess-ttft" } }),
            timeline: {
              subscribe(fn) {
                subscribeCount += 1;
                streamHandler = fn;
                const unsub = () => { releaseCount += 1; streamHandler = null; };
                unsub.ready = Promise.resolve();
                unsub.release = async () => { unsub(); };
                return unsub;
              },
            },
          };
        },
      },
    },
  };
  try {
    // Warm subscription on agent.created (single subscription reused across turns).
    handlers.get("agent.created")({ agent }, context);
    assert.equal(subscribeCount, 1);

    // Turn 1: ignore user_message, empty assistant_message, and wrong turnId; lock on first reasoning token.
    handlers.get("agent.turn_started")({ agent, turnId: "t1" }, context);
    assert.equal(subscribeCount, 1);
    time = { wall: 200300, monotonic: 5300 };
    streamHandler({ agentId: agent.id, event: { type: "timeline", turnId: "t1", item: { type: "user_message", text: "hi" } } });
    streamHandler({ agentId: agent.id, event: { type: "timeline", turnId: "t1", item: { type: "assistant_message", text: "" } } });
    streamHandler({ agentId: agent.id, event: { type: "timeline", turnId: "t0", item: { type: "reasoning", text: "stale" } } });
    assert.equal((await query({ agentId: agent.id }, context)).ttftMs, null);

    // First valid model token arrives at +1250ms while turn is still running.
    time = { wall: 201250, monotonic: 6250 };
    streamHandler({ agentId: agent.id, event: { type: "timeline", turnId: "t1", item: { type: "reasoning", text: "Thinking..." } } });
    let running = await query({ agentId: agent.id }, context);
    assert.equal(running.status, "running");
    assert.equal(running.ttftMs, 1250);
    assert.equal(running.tokensPerSecond, null);

    // Subsequent assistant_message does not overwrite TTFT.
    time = { wall: 203000, monotonic: 8000 };
    streamHandler({ agentId: agent.id, event: { type: "timeline", turnId: "t1", item: { type: "assistant_message", text: "Answer" } } });
    time = { wall: 205000, monotonic: 10000 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t1", outcome: { kind: "completed" } }, context);
    const done1 = await query({ agentId: agent.id }, context);
    assert.equal(done1.status, "available");
    assert.equal(done1.ttftMs, 1250);
    assert.equal(done1.tokensPerSecond, 40);
    assert.equal(saved.get(agent.id).ttftMs, 1250);

    // Turn 2: direct tool_call without preamble counts as first token.
    time = { wall: 210000, monotonic: 15000 };
    handlers.get("agent.turn_started")({ agent, turnId: "t2" }, context);
    time = { wall: 210450, monotonic: 15450 };
    streamHandler({ agentId: agent.id, event: { type: "timeline", item: { type: "tool_call", callId: "c1", name: "shell", detail: { type: "shell", command: "ls" }, status: "running", error: null } } });
    time = { wall: 212000, monotonic: 17000 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t2", outcome: { kind: "completed" } }, context);
    const done2 = await query({ agentId: agent.id }, context);
    assert.equal(done2.ttftMs, 450);

    // agent.closed releases the timeline subscription.
    handlers.get("agent.closed")({ agent });
    assert.equal(releaseCount, 1);
  } finally {
    remove();
  }
});

test("matching session and exact turn timestamps count every request once across all supported providers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "token-speed-"));
  const roots = Object.fromEntries(["codex", "claude", "grok", "pi"].map((provider) => [provider, join(directory, provider)]));
  const start = Date.parse("2026-09-30T01:00:00Z");
  const end = start + 60000;
  const token = (offset, output) => ({ type: "event_msg", timestamp: new Date(start + offset).toISOString(), payload: {
    type: "token_count", info: { total_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: output },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 20 } },
  } });
  const assistant = (id, offset, output) => ({ type: "assistant", timestamp: new Date(start + offset).toISOString(), message: {
    id, model: "claude-sonnet", usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: output },
  } });
  try {
    for (const root of Object.values(roots)) await mkdir(root);
    await writeFile(join(roots.codex, "rollout-session-one.jsonl"), [token(-1000, 100), token(1000, 150), token(2000, 150), token(60000, 200), token(61000, 300)].map(JSON.stringify).join("\n"));
    await writeFile(join(roots.codex, "rollout-other-session.jsonl"), JSON.stringify(token(1000, 1000000)));
    await writeFile(join(roots.claude, "session-one.jsonl"), [assistant("old", -1000, 99), assistant("a", 1000, 10), assistant("a", 2000, 30), assistant("b", 60000, 20), assistant("later", 61000, 99)].map(JSON.stringify).join("\n"));
    await mkdir(join(roots.grok, "session-one"));
    const grok = { turns: [-1000, 1000, 61000].map((offset) => ({ endedAt: new Date(start + offset).toISOString(), modelUsage: {
      "grok-one": { inputTokens: 100, cachedReadTokens: 0, outputTokens: 20 },
      "grok-two": { inputTokens: 100, cachedReadTokens: 0, outputTokens: 30 },
    } })) };
    await writeFile(join(roots.grok, "session-one", "usage.json"), JSON.stringify(grok));
    await mkdir(join(roots.pi, "--Users-test--"), { recursive: true });
    const piMessage = (id, offset, output) => ({ type: "message", id, timestamp: new Date(start + offset).toISOString(), message: {
      role: "assistant", model: "gemini-4-neon", usage: { input: 10, cacheWrite: 0, cacheRead: 0, output },
    } });
    await writeFile(join(roots.pi, "--Users-test--", "2026-09-30T01-00-00-000Z_session-one.jsonl"), [
      piMessage("old", -1000, 99), piMessage("a", 1000, 20), piMessage("a", 2000, 40), piMessage("b", 60000, 30), piMessage("later", 61000, 99),
    ].map(JSON.stringify).join("\n"));
    await writeFile(join(roots.pi, "--Users-test--", "2026-09-30T01-00-00-000Z_other-session.jsonl"), JSON.stringify(piMessage("x", 1000, 1000000)));
    const signal = new AbortController().signal;
    assert.equal(await readTurnOutput("codex", "session-one", start, end, signal, roots), 100);
    assert.equal(await readTurnOutput("claude", "session-one", start, end, signal, roots), 50);
    assert.equal(await readTurnOutput("grok", "session-one", start, end, signal, roots), 50);
    assert.equal(await readTurnOutput("pi", "session-one", start, end, signal, roots), 70);
    assert.equal(await readTurnOutput("pi", "missing", start, end, signal, roots), null);
    assert.equal(await readTurnOutput("pi", "../session-one", start, end, signal, roots), null);
    assert.equal(await readTurnOutput("codex", "missing", start, end, signal, roots), null);
    assert.equal(await readTurnOutput("codex", "../session-one", start, end, signal, roots), null);
    assert.equal(await readTurnOutput("codex", "session-one", end + 100000, end + 200000, signal, roots), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function monitor(readOutput, options = {}) {
  const handlers = new Map();
  let query;
  let time = { wall: 100000, monotonic: 1000 };
  let activeTurn = null;
  const saved = new Map();
  const lifetime = new AbortController();
  const remove = registerSpeed({
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    handle(_contract, handler) { query = handler; },
  }, lifetime.signal, readOutput, () => ({ ...time }), {
    readCompleted: async () => null,
    store: { read: async (id) => saved.get(id) ?? null, save: async (id, _provider, _session, reading) => { saved.set(id, reading); } },
    ...options,
  });
  const agent = { id: "agent-one", provider: "codex" };
  const context = { paseo: { agents: { ref() { return { refresh: async () => { if (agent.offline) throw Error("offline"); }, current: () => ({ provider: agent.provider, status: activeTurn ? "running" : "idle", activeTurn, persistence: { sessionId: "session-one" } }) }; } } } };
  return {
    agent,
    setTime(value) { time = value; },
    read: () => query({ agentId: agent.id }, context),
    start: (turnId = "turn-one") => { activeTurn = { turnId, startedAt: new Date(time.wall).toISOString() }; handlers.get("agent.turn_started")({ agent, turnId }); },
    end: (kind = "completed", turnId = "turn-one") => { if (activeTurn?.turnId === turnId) activeTurn = null; return handlers.get("agent.turn_ended")({ agent, turnId, outcome: { kind } }, context); },
    archive: () => handlers.get("agent.archived")({ agent }),
    remove, handlers, lifetime,
  };
}

test("a transient refresh failure retains speed only for the matching provider and session", async () => {
  const m = monitor(async () => 300);
  m.start();
  m.setTime({ wall: 107000, monotonic: 7000 });
  await m.end();
  m.agent.offline = true;
  assert.equal((await m.read()).tokensPerSecond, 50);
  m.agent.provider = "claude";
  assert.equal((await m.read()).tokensPerSecond, null);
  m.remove();
});

test("switching provider on the same agent drops the previous turn speed", async () => {
  const m = monitor(async () => 300, { store: { read: async () => null, save: async () => {} } });
  m.start();
  m.setTime({ wall: 107000, monotonic: 7000 });
  await m.end();
  assert.equal((await m.read()).tokensPerSecond, 50);
  m.agent.provider = "claude";
  assert.equal((await m.read()).tokensPerSecond, null);
  assert.equal((await m.read()).status, "waiting");
  m.remove();
});

test("lifecycle measurement includes waits, retains the completed reading on new turns and uses monotonic elapsed time", async () => {
  const m = monitor(async (...args) => { assert.deepEqual(args.slice(0, 4), ["codex", "session-one", 100000, 107000]); return 300; });
  assert.equal((await m.read()).status, "waiting");
  m.start();
  assert.equal((await m.read()).tokensPerSecond, null);
  m.setTime({ wall: 107000, monotonic: 7000 });
  await m.end();
  assert.equal((await m.read()).tokensPerSecond, 50);
  assert.equal((await m.read()).elapsedMs, 6000);
  assert.equal((await m.read()).outputTokens, 300);
  m.start("turn-two");
  assert.equal((await m.read()).tokensPerSecond, 50);
  assert.equal((await m.read()).completedAt, new Date(107000).toISOString());
  await m.end("completed", "turn-one");
  assert.equal((await m.read()).status, "running");
  await m.end("canceled", "turn-two");
  assert.equal((await m.read()).status, "unavailable");
  m.archive();
  assert.equal((await m.read()).tokensPerSecond, 50);
  m.remove();
  assert.equal(m.handlers.size, 0);
});

test("unobserved, failed, missing and unreadable turns do not report zero throughput", async () => {
  for (const read of [async () => null, async () => { throw new Error("unreadable"); }]) {
    const m = monitor(read);
    await m.end();
    assert.equal((await m.read()).status, "waiting");
    m.start();
    m.setTime({ wall: 106000, monotonic: 7000 });
    await m.end();
    assert.equal((await m.read()).status, "unavailable");
    assert.equal((await m.read()).tokensPerSecond, null);
    m.start();
    await m.end("failed");
    assert.equal((await m.read()).tokensPerSecond, null);
    m.remove();
  }
});

test("running turns retain the last completed speed until a new completed measurement replaces it", async () => {
  let output = 360;
  const previous = { status: "available", outputTokens: 300, elapsedMs: 6000, tokensPerSecond: 50, completedAt: "2026-09-30T01:00:06Z" };
  const m = monitor(async () => output, { readCompleted: async () => previous });
  assert.equal((await m.read()).tokensPerSecond, 50);
  m.start();
  m.setTime({ wall: 106000, monotonic: 7000 });
  let reading = await m.read();
  assert.equal(reading.status, "running");
  assert.equal(reading.tokensPerSecond, 50);
  assert.equal(reading.completedAt, previous.completedAt);
  m.setTime({ wall: 112000, monotonic: 13000 });
  assert.equal((await m.read()).tokensPerSecond, 50);
  await m.end();
  reading = await m.read();
  assert.equal(reading.tokensPerSecond, 30);
  assert.equal(reading.completedAt, new Date(112000).toISOString());
  m.remove();
});

test("unobserved completed turns recover through the speed RPC without starting another turn", async () => {
  let previous = { status: "available", outputTokens: 100, elapsedMs: 5000, tokensPerSecond: 20, completedAt: "2026-09-30T01:00:05Z" };
  const m = monitor(async () => null, { readCompleted: async () => previous });
  assert.deepEqual(await m.read(), previous);
  previous = { ...previous, outputTokens: 200, tokensPerSecond: 40, completedAt: "2026-09-30T01:01:05Z" };
  await m.end(); // The plugin reloaded during this turn, so its start was not observed.
  assert.deepEqual(await m.read(), previous);
  m.remove();
});

test("a valid saved reading remains available when native recovery or cache writing fails", async () => {
  const reading = { status: "available", outputTokens: 100, elapsedMs: 5000, tokensPerSecond: 20, completedAt: "2026-09-30T01:00:05Z" };
  const m = monitor(async () => 300, {
    readCompleted: async () => { throw new Error("session unreadable"); },
    store: { read: async () => reading, save: async () => { throw new Error("disk full"); } },
  });
  assert.deepEqual(await m.read(), reading);
  m.start(); m.setTime({ wall: 106000, monotonic: 7000 }); await m.end();
  assert.equal((await m.read()).tokensPerSecond, 50);
  m.remove();
});

test("a completion during slow recovery cannot cache an older native reading", async () => {
  const old = { status: "available", outputTokens: 100, elapsedMs: 5000, tokensPerSecond: 20, completedAt: "2026-09-30T01:00:05Z" };
  const newer = { ...old, outputTokens: 200, tokensPerSecond: 40, completedAt: "2026-09-30T01:01:05Z" };
  let resolve, first = true;
  const m = monitor(async () => null, { readCompleted: () => first ? (first = false, new Promise(done => { resolve = done; })) : Promise.resolve(newer) });
  const pending = m.read();
  while (!resolve) await Promise.resolve();
  await m.end();
  resolve(old); await pending;
  assert.deepEqual(await m.read(), newer);
  m.remove();
});

test("a slow reading from an older turn cannot overwrite a newer turn or survive unload", async () => {
  let resolve;
  const m = monitor(() => new Promise((done) => { resolve = done; }));
  m.start();
  m.setTime({ wall: 106000, monotonic: 7000 });
  const finishing = m.end();
  await Promise.resolve();
  m.start("turn-two");
  resolve(300);
  await finishing;
  assert.equal((await m.read()).status, "running");
  const unloading = m.end("completed", "turn-two");
  await Promise.resolve();
  m.lifetime.abort();
  m.remove();
  resolve(300);
  await unloading;
  assert.equal((await m.read()).status, "waiting");
});

test("Devin turn output unwraps the plugin session envelope and filters rows by session and time", async () => {
  const { execFileSync } = require("node:child_process");
  const { devinSessionId } = require("../.test-build/server/speed.js");
  const directory = await mkdtemp(join(tmpdir(), "token-speed-devin-"));
  const db = join(directory, "sessions.db");
  const message = (id, at, output) => JSON.stringify({
    message_id: id, role: "assistant", content: "",
    metadata: { created_at: at, metrics: { input_tokens: 100, cache_read_tokens: 50, output_tokens: output } },
  });
  try {
    execFileSync("sqlite3", [db, `
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT);
      INSERT INTO sessions VALUES ('sess-a', 'swe-test'), ('sess-b', 'swe-test');
      INSERT INTO message_nodes VALUES
        ('sess-a', '${message("m1", "2026-09-30T01:00:01Z", 10)}'),
        ('sess-a', '${message("m2", "2026-09-30T01:00:05Z", 20)}'),
        ('sess-b', '${message("m3", "2026-09-30T01:00:03Z", 999)}');
    `]);
    const roots = { codex: join(directory, "codex"), claude: join(directory, "claude"), grok: join(directory, "grok"), devin: db };
    const start = Date.parse("2026-09-30T01:00:00Z");
    const end = Date.parse("2026-09-30T01:00:06Z");
    const wrapped = `plugin:{"version":1,"data":{"sessionId":"sess-a"}}`;
    assert.equal(devinSessionId(wrapped), "sess-a");
    assert.equal(devinSessionId("sess-a"), "sess-a");
    assert.equal(devinSessionId("plugin:{broken"), "plugin:{broken");
    assert.equal(await readTurnOutput("devin", wrapped, start, end, new AbortController().signal, roots), 30);
    assert.equal(await readTurnOutput("devin", "sess-b", start, end, new AbortController().signal, roots), 999);
    assert.equal(await readTurnOutput("devin", "sess-a", start, Date.parse("2026-09-30T01:00:02Z"), new AbortController().signal, roots), 10);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Antigravity turn output unwraps session envelopes, handles whole-second timestamps, and rejects traversal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "token-speed-agy-"));
  const roots = { codex: join(directory, "codex"), claude: join(directory, "claude"), grok: join(directory, "grok"), devin: join(directory, "devin"), antigravity: join(directory, "brain") };
  const signal = new AbortController().signal;
  try {
    await mkdir(join(roots.antigravity, "agy-sess", ".system_generated", "logs"), { recursive: true });
    await writeFile(join(roots.antigravity, "agy-sess", ".system_generated", "logs", "transcript.jsonl"), [
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T15:56:34Z", model: "gemini-4-neon", input_tokens: 10, cache_read_tokens: 0, output_tokens: 999 }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T15:56:35Z", model: "gemini-4-neon", input_tokens: 20, cache_read_tokens: 100, output_tokens: 40 }),
      JSON.stringify({ step_index: 3, type: "CHECKPOINT", status: "DONE", created_at: "2026-12-03T15:56:38Z", input_tokens: 30, cache_read_tokens: 120, output_tokens: 60 }),
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-03T15:56:41Z", model: "gemini-4-neon", input_tokens: 10, cache_read_tokens: 0, output_tokens: 888 }),
    ].join("\n"));
    const wrapped = 'plugin:{"version":1,"data":{"sessionId":"agy-sess"}}';
    const legacy = 'plugin:{"version":1,"data":{"conversationId":"agy-sess"}}';
    assert.equal(unwrapSessionId(wrapped), "agy-sess");
    assert.equal(unwrapSessionId(legacy), "agy-sess");
    assert.equal(devinSessionId(legacy), "agy-sess");
    const start = Date.parse("2026-12-03T15:56:35.597Z");
    const end = Date.parse("2026-12-03T15:56:40.200Z");
    assert.equal(await readTurnOutput("antigravity", wrapped, start, end, signal, roots), 100);
    assert.equal(await readTurnOutput("antigravity", legacy, start, end, signal, roots), 100);
    assert.equal(await readTurnOutput("antigravity", "../agy-sess", start, end, signal, roots), null);
    assert.equal(await readTurnOutput("antigravity", "missing", start, end, signal, roots), null);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Antigravity speed falls back to ACP lastUsage, takes max on steered turns, and rejects stale carryover", async () => {
  assert.equal(acpTurnOutput(null, { outputTokens: 120 }), 120);
  assert.equal(acpTurnOutput(
    { inputTokens: 100, cachedInputTokens: 50, outputTokens: 120 },
    { inputTokens: 100, cachedInputTokens: 50, outputTokens: 120, contextWindowUsedTokens: 300 },
  ), null);
  assert.equal(acpTurnOutput(
    { inputTokens: 100, cachedInputTokens: 50, outputTokens: 120 },
    { inputTokens: 200, cachedInputTokens: 80, outputTokens: 120 },
  ), 120);

  let transcriptResult = null;
  let throwOnRead = false;
  const handlers = new Map();
  let query;
  let time = { wall: 100000, monotonic: 1000 };
  let lastUsage = null;
  const lifetime = new AbortController();
  const remove = registerSpeed({
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); },
    handle(_contract, handler) { query = handler; },
  }, lifetime.signal, async () => {
    if (throwOnRead) throw new Error("unreadable");
    return transcriptResult;
  }, () => ({ ...time }), {
    readCompleted: async () => null,
    store: { read: async () => null, save: async () => {} },
  });
  const agent = { id: "agent-agy", provider: "antigravity" };
  const context = {
    paseo: {
      agents: {
        ref() {
          return {
            refresh: async () => {},
            current: () => ({
              provider: "antigravity",
              status: "idle",
              lastUsage,
              persistence: { sessionId: 'plugin:{"version":1,"data":{"sessionId":"agy-sess"}}' },
            }),
          };
        },
      },
    },
  };
  try {
    // Turn 1: transcript unavailable (throws), ACP fallback supplies output tokens.
    throwOnRead = true;
    handlers.get("agent.turn_started")({ agent, turnId: "t1" }, context);
    await Promise.resolve();
    time = { wall: 106000, monotonic: 7000 };
    lastUsage = { inputTokens: 100, cachedInputTokens: 50, outputTokens: 240, contextWindowUsedTokens: 150 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t1", outcome: { kind: "completed" } }, context);
    let reading = await query({ agentId: agent.id }, context);
    assert.equal(reading.status, "available");
    assert.equal(reading.outputTokens, 240);
    assert.equal(reading.tokensPerSecond, 40);

    // Turn 2: stale carryover (only contextWindowUsedTokens changed) -> unavailable, retains Turn 1 reading.
    throwOnRead = false;
    transcriptResult = null;
    handlers.get("agent.turn_started")({ agent, turnId: "t2" }, context);
    time = { wall: 118000, monotonic: 19000 };
    lastUsage = { inputTokens: 100, cachedInputTokens: 50, outputTokens: 240, contextWindowUsedTokens: 250 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t2", outcome: { kind: "completed" } }, context);
    reading = await query({ agentId: agent.id }, context);
    assert.equal(reading.status, "unavailable");
    assert.equal(reading.tokensPerSecond, 40);
    assert.equal(reading.completedAt, new Date(106000).toISOString());

    // Turn 3: steered turn where transcript captures more than ACP last prompt -> Math.max.
    transcriptResult = 360;
    handlers.get("agent.turn_started")({ agent, turnId: "t3" }, context);
    time = { wall: 124000, monotonic: 25000 };
    lastUsage = { inputTokens: 150, cachedInputTokens: 100, outputTokens: 120 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t3", outcome: { kind: "completed" } }, context);
    reading = await query({ agentId: agent.id }, context);
    assert.equal(reading.status, "available");
    assert.equal(reading.outputTokens, 360);
    assert.equal(reading.tokensPerSecond, 60);

    // Turn 4: updated input/cached counters with identical outputTokens still counts.
    transcriptResult = null;
    handlers.get("agent.turn_started")({ agent, turnId: "t4" }, context);
    time = { wall: 130000, monotonic: 31000 };
    lastUsage = { inputTokens: 220, cachedInputTokens: 140, outputTokens: 120 };
    await handlers.get("agent.turn_ended")({ agent, turnId: "t4", outcome: { kind: "completed" } }, context);
    reading = await query({ agentId: agent.id }, context);
    assert.equal(reading.status, "available");
    assert.equal(reading.outputTokens, 120);
    assert.equal(reading.tokensPerSecond, 20);
  } finally {
    remove();
  }
});
