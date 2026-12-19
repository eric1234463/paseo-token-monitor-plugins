const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const { readProfileUsage } = require("../.test-build/server/profile-usage.js");
const { PROVIDER_ACCOUNTING_META } = require("../.test-build/shared/profile-usage.js");
const { createProfileHandlers } = require("../.test-build/server/profiler.js");
const { createProfilerStore } = require("../.test-build/server/profiler-store.js");

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "profile-usage-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("A01: Codex cumulative deltas, replay suppression, reasoning within output, and separate cache writes", async () => {
  await withTempDir(async (dir) => {
    const sessId = "codex-a01";
    const file = join(dir, `rollout-2026-12-16-${sessId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", turn_id: "turn-1" } }),
      // First snapshot: total = last (I=100, C=60, O=20, R=8, W=5)
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, cache_write_input_tokens: 5 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, cache_write_input_tokens: 5 },
          },
        },
      }),
      // Identical replay -> must contribute 0
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:02.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, cache_write_input_tokens: 5 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 8, cache_write_input_tokens: 5 },
          },
        },
      }),
      // Second increment: totals I=160 C=90 O=32 R=12 W=5 -> delta I=60 C=30 N=30 O=12 R=4 W=0
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:05.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 160, cached_input_tokens: 90, output_tokens: 32, reasoning_output_tokens: 12, cache_write_input_tokens: 5 },
            last_token_usage: { input_tokens: 60, cached_input_tokens: 30, output_tokens: 12, reasoning_output_tokens: 4, cache_write_input_tokens: 0 },
          },
        },
      }),
    ];
    await writeFile(file, lines.join("\n") + "\n", "utf8");

    const usage = await readProfileUsage("codex", sessId, new AbortController().signal, {
      roots: { codex: dir },
    });

    assert.equal(usage.status, "available");
    assert.equal(usage.verified, true);
    assert.equal(usage.provisional, false);
    assert.equal(usage.unitCount, 2);

    // Second increment exact check
    const second = usage.units[1];
    assert.equal(second.input, 60);
    assert.equal(second.cacheRead, 30);
    assert.equal(second.nonReadInput, 30);
    assert.equal(second.output, 12);
    assert.equal(second.reasoning, 4);

    // Combined totals: I=160, C=90, N=70, O=32, R=12, nonReasoning=20, I+O=192
    assert.equal(usage.sessionTotals.input.value, 160);
    assert.equal(usage.sessionTotals.cacheRead.value, 90);
    assert.equal(usage.sessionTotals.nonReadInput.value, 70);
    assert.equal(usage.sessionTotals.output.value, 32);
    assert.equal(usage.sessionTotals.reasoning.value, 12);
    assert.equal(usage.sessionTotals.reasoningIncludedInOutput, true);
    assert.equal(usage.sessionTotals.nonReasoningOutput.value, 20);
    assert.equal(usage.sessionTotals.cacheWrite.value, 5);
    assert.equal(usage.sessionTotals.totalInputPlusOutput.value, 192);
    assert.equal(usage.byTurn.length, 1);
    assert.equal(usage.byModel.length, 1);
    assert.equal(usage.byModel[0].model, "gpt-5.2-codex");
  });
});

test("A02: Codex counter reset, missing last_token_usage, and resumed session do not fabricate negative deltas or inherit history", async () => {
  await withTempDir(async (dir) => {
    const sessId = "codex-a02";
    const file = join(dir, `rollout-${sessId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex" } }),
      // Resumed session: total=5000 exceeds last=100 -> count ONLY last=100 and record gap
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 800 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20 },
          },
        },
      }),
      // Counter reset WITHOUT last_token_usage -> no negative delta, gap visible
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:02.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 5 },
          },
        },
      }),
      // Next monotone increment after reset: delta from 50->90 = 40, 10->20 = 10, 5->15 = 10
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:03.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 90, cached_input_tokens: 20, output_tokens: 15 },
          },
        },
      }),
    ];
    await writeFile(file, lines.join("\n") + "\n", "utf8");

    const usage = await readProfileUsage("codex", sessId, new AbortController().signal, {
      roots: { codex: dir },
    });

    assert.equal(usage.status, "partial");
    assert.equal(usage.unitCount, 2);
    // 100 + 40 = 140 (never inherited 5000, never negative)
    assert.equal(usage.sessionTotals.input.value, 140);
    assert.equal(usage.sessionTotals.output.value, 30);
    assert.ok(usage.sessionTotals.missingIntervals >= 2);
    assert.equal(usage.sessionTotals.isPartialSubtotal, true);
    assert.ok(usage.warnings.some((w) => w.code === "codex_reset_missing_last_usage"));
    assert.ok(usage.warnings.some((w) => w.code === "codex_resumed_session_gap"));
  });
});

test("A03: Claude and Pi separate reads/writes, deduplicate message IDs, and keep missing writes unknown", async () => {
  await withTempDir(async (dir) => {
    const claudeDir = join(dir, "claude");
    const piDir = join(dir, "pi");
    await mkdir(claudeDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    const claudeSess = "claude-a03";
    await writeFile(
      join(claudeDir, `${claudeSess}.jsonl`),
      [
        // Streaming partial revision of msg-1
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T10:00:01.000Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 150, output_tokens: 4 },
          },
        }),
        // Final revision of msg-1
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T10:00:02.000Z",
          message: {
            id: "msg-1",
            model: "claude-sonnet-4-5",
            usage: { input_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 150, output_tokens: 10 },
          },
        }),
        // Synthetic message must be ignored
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T10:00:03.000Z",
          message: {
            id: "msg-syn",
            model: "<synthetic>",
            usage: { input_tokens: 999, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 999 },
          },
        }),
      ].join("\n") + "\n",
    );

    const claudeUsage = await readProfileUsage("claude", claudeSess, new AbortController().signal, {
      roots: { claude: claudeDir },
    });
    assert.equal(claudeUsage.unitCount, 1);
    assert.equal(claudeUsage.verified, false);
    assert.equal(claudeUsage.provisional, true);
    assert.equal(claudeUsage.sessionTotals.input.value, 200);
    assert.equal(claudeUsage.sessionTotals.nonReadInput.value, 50);
    assert.equal(claudeUsage.sessionTotals.cacheRead.value, 150);
    assert.equal(claudeUsage.sessionTotals.cacheWrite.value, 30);
    assert.equal(claudeUsage.sessionTotals.output.value, 10);

    // Pi equivalent + a second entry missing cacheWrite (missing writes stay unknown, output stays visible)
    const piSess = "pi-a03";
    await writeFile(
      join(piDir, `2026-12-16_${piSess}.jsonl`),
      [
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-12-16T10:00:01.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-4-5",
            usage: { input: 20, cacheWrite: 30, cacheRead: 150, output: 10, reasoning: 0 },
          },
        }),
        JSON.stringify({
          type: "message",
          id: "entry-1",
          timestamp: "2026-12-16T10:00:01.000Z",
          message: {
            role: "assistant",
            model: "claude-opus-4-5",
            usage: { input: 20, cacheWrite: 30, cacheRead: 150, output: 10, reasoning: 0 },
          },
        }),
      ].join("\n") + "\n",
    );

    const piUsage = await readProfileUsage("pi", piSess, new AbortController().signal, {
      roots: { pi: piDir },
    });
    assert.equal(piUsage.unitCount, 1);
    assert.equal(piUsage.verified, false);
    assert.equal(piUsage.provisional, true);
    assert.equal(piUsage.sessionTotals.input.value, 200);
    assert.equal(piUsage.sessionTotals.nonReadInput.value, 50);
    assert.equal(piUsage.sessionTotals.output.value, 10);
    assert.equal(piUsage.sessionTotals.reasoningIncludedInOutput, null);

    // Missing writes stay unknown when required
    const piMissingSess = "pi-missing-write";
    await writeFile(
      join(piDir, `2026-12-16_${piMissingSess}.jsonl`),
      JSON.stringify({
        type: "message",
        id: "entry-mw",
        timestamp: "2026-12-16T10:00:01.000Z",
        message: {
          role: "assistant",
          model: "claude-opus-4-5",
          usage: { input: 20, cacheRead: 150, output: 10 },
        },
      }) + "\n",
    );
    const piMissing = await readProfileUsage("pi", piMissingSess, new AbortController().signal, {
      roots: { pi: piDir },
    });
    assert.equal(piMissing.sessionTotals.nonReadInput.value, null);
    assert.equal(piMissing.sessionTotals.input.value, null);
    assert.equal(piMissing.sessionTotals.output.value, 10);
  });
});

test("A04: Devin SQLite separate reads, Antigravity dedup by step_index, and Grok multi-model provisional split", async () => {
  await withTempDir(async (dir) => {
    // 1. Devin read-only SQLite fixture with two sessions (must isolate strictly by sessionId)
    const dbPath = join(dir, "sessions.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, model TEXT);
      CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT);
    `);
    db.prepare("INSERT INTO sessions (id, model) VALUES (?, ?)").run("devin-s1", "devin-v2");
    db.prepare("INSERT INTO sessions (id, model) VALUES (?, ?)").run("devin-other", "devin-v2");
    db.prepare("INSERT INTO message_nodes (session_id, chat_message) VALUES (?, ?)").run(
      "devin-s1",
      JSON.stringify({
        role: "assistant",
        message_id: "m1",
        metadata: {
          created_at: "2026-12-16T10:00:00.000Z",
          metrics: { input_tokens: 20, cache_read_tokens: 80, context_input_tokens: 100, output_tokens: 15 },
        },
      }),
    );
    db.prepare("INSERT INTO message_nodes (session_id, chat_message) VALUES (?, ?)").run(
      "devin-other",
      JSON.stringify({
        role: "assistant",
        message_id: "m-other",
        metadata: {
          created_at: "2026-12-16T10:00:00.000Z",
          metrics: { input_tokens: 9999, cache_read_tokens: 9999, context_input_tokens: 19998, output_tokens: 9999 },
        },
      }),
    );
    db.close();

    const devinUsage = await readProfileUsage("devin", "devin-s1", new AbortController().signal, {
      roots: { devin: dbPath },
    });
    assert.equal(devinUsage.unitCount, 1);
    assert.equal(devinUsage.sessionTotals.input.value, 100);
    assert.equal(devinUsage.sessionTotals.nonReadInput.value, 20);
    assert.equal(devinUsage.sessionTotals.cacheRead.value, 80);
    assert.equal(devinUsage.sessionTotals.output.value, 15);

    // 2. Antigravity duplicate step_index counted once, provisional=true
    const agDir = join(dir, "ag");
    const agSess = "ag-s1";
    const agLogDir = join(agDir, agSess, ".system_generated", "logs");
    await mkdir(agLogDir, { recursive: true });
    await writeFile(
      join(agLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", model: "gemini-3", step_index: 4, created_at: "2026-12-16T10:00:00.000Z", input_tokens: 30, cache_read_tokens: 70, output_tokens: 12 }),
        JSON.stringify({ type: "CHECKPOINT", status: "DONE", step_index: 4, created_at: "2026-12-16T10:00:01.000Z", input_tokens: 30, cache_read_tokens: 70, output_tokens: 12 }),
      ].join("\n") + "\n",
    );
    const agUsage = await readProfileUsage("antigravity", agSess, new AbortController().signal, {
      roots: { antigravity: agDir },
    });
    assert.equal(agUsage.unitCount, 1);
    assert.equal(agUsage.provisional, true);
    assert.equal(agUsage.sessionTotals.input.value, 100);
    assert.equal(agUsage.sessionTotals.output.value, 12);

    // 3. Grok multi-model turn: provisional N=20 for model-a, no synthetic request split
    const grokDir = join(dir, "grok");
    const grokSess = "grok-s1";
    await mkdir(join(grokDir, grokSess), { recursive: true });
    await writeFile(
      join(grokDir, grokSess, "usage.json"),
      JSON.stringify({
        turns: [
          {
            turnId: "t1",
            endedAt: "2026-12-16T10:01:00.000Z",
            modelUsage: {
              "grok-4": { inputTokens: 100, cachedReadTokens: 80, outputTokens: 25 },
              "grok-4-fast": { inputTokens: 50, cachedReadTokens: 10, outputTokens: 10 },
            },
          },
        ],
      }),
    );
    const grokUsage = await readProfileUsage("grok", grokSess, new AbortController().signal, {
      roots: { grok: grokDir },
    });
    assert.equal(grokUsage.provisional, true);
    assert.equal(grokUsage.verified, false);
    assert.equal(grokUsage.unitCount, 2);
    const grok4 = grokUsage.byModel.find((m) => m.model === "grok-4");
    assert.ok(grok4);
    assert.equal(grok4.totals.nonReadInput.value, 20);
    assert.equal(grok4.totals.input.value, 100);
    assert.equal(grok4.provisional, true);
  });
});

test("A12 & paging: invalid sessionId, symlink escape, inferred turn intervals, and bounded byte paging", async () => {
  await withTempDir(async (dir) => {
    // 1. Invalid session ID denied before any filesystem or DB access
    const bad = await readProfileUsage("devin", "../escape; DROP TABLE sessions;", new AbortController().signal, {
      roots: { devin: join(dir, "nonexistent.db") },
    });
    assert.equal(bad.status, "denied");
    assert.ok(bad.warnings.some((w) => w.code === "invalid_session_id"));

    // 2. Symlink escape denied
    const agDir = join(dir, "ag-root");
    const outsideFile = join(dir, "outside.jsonl");
    await writeFile(outsideFile, '{"type":"PLANNER_RESPONSE","step_index":1,"input_tokens":10,"cache_read_tokens":0,"output_tokens":5}\n');
    const symDir = join(agDir, "sym-sess", ".system_generated", "logs");
    await mkdir(symDir, { recursive: true });
    await symlink(outsideFile, join(symDir, "transcript.jsonl"));

    const escaped = await readProfileUsage("antigravity", "sym-sess", new AbortController().signal, {
      roots: { antigravity: agDir },
    });
    assert.equal(escaped.status, "denied");
    assert.ok(escaped.warnings.some((w) => w.code === "symlink_escape"));

    // 3. Inferred turn interval matching + byte paging
    const piDir = join(dir, "pi-turn");
    await mkdir(piDir, { recursive: true });
    const piSess = "pi-paged";
    const t1 = Date.parse("2026-12-16T10:00:05.000Z");
    const t2 = Date.parse("2026-12-16T10:05:00.000Z");
    const bigPad = "x".repeat(600);
    await writeFile(
      join(piDir, `2026-12-16_${piSess}.jsonl`),
      [
        JSON.stringify({ type: "message", id: "e1", timestamp: new Date(t1).toISOString(), pad: bigPad, message: { role: "assistant", model: "m1", usage: { input: 10, cacheWrite: 0, cacheRead: 0, output: 5 } } }),
        JSON.stringify({ type: "message", id: "e2", timestamp: new Date(t2).toISOString(), pad: bigPad, message: { role: "assistant", model: "m1", usage: { input: 20, cacheWrite: 0, cacheRead: 0, output: 8 } } }),
      ].join("\n") + "\n",
    );

    // Turn interval covers e1 only; e2 remains unassigned.
    const full = await readProfileUsage("pi", piSess, new AbortController().signal, {
      roots: { pi: piDir },
      turnIntervals: [{ turnId: "turn-a", startMs: t1 - 10_000, endMs: t1 + 10_000 }],
    });
    assert.equal(full.byTurn.length, 1);
    assert.equal(full.byTurn[0].turnId, "turn-a");
    assert.equal(full.byTurn[0].inferred, true);
    assert.ok(full.unassignedSubtotal && full.unassignedSubtotal.output.value === 8);

    // Small byte cap triggers truncation + nextByteOffset cursor + partial coverage on totals (H1)
    const paged = await readProfileUsage("pi", piSess, new AbortController().signal, {
      roots: { pi: piDir },
      maxBytes: 1024,
    });
    assert.equal(paged.truncated, true);
    assert.equal(paged.status, "partial");
    assert.equal(paged.sessionTotals.isPartialSubtotal, true);
    assert.equal(paged.sessionTotals.output.coverage, "partial");
    assert.equal(paged.sessionTotals.input.coverage, "partial");
    assert.ok(typeof paged.nextByteOffset === "number" && paged.nextByteOffset > 0);
  });
});

test("H2: only live-reconciled Codex is verified; all other providers remain unverified and provisional", () => {
  assert.equal(PROVIDER_ACCOUNTING_META.codex.verified, true);
  assert.equal(PROVIDER_ACCOUNTING_META.codex.provisional, false);
  assert.equal(PROVIDER_ACCOUNTING_META.codex.reasoningIncludedInOutput, true);
  assert.equal(PROVIDER_ACCOUNTING_META.codex.reconciliation.status, "verified");

  for (const id of ["pi", "devin", "antigravity", "claude", "grok"]) {
    const meta = PROVIDER_ACCOUNTING_META[id];
    assert.equal(meta.verified, false, `${id} must remain unverified until live reconciliation`);
    assert.equal(meta.provisional, true, `${id} must remain provisional until live reconciliation`);
    assert.equal(meta.reconciliation.status, "unverified");
  }
});

test("H1: truncated native log marks totals partial, avoids stale lastTurnOutput, and resumes losslessly on next bounded read", async () => {
  await withTempDir(async (dir) => {
    const sessId = "codex-h1-resume";
    const file = join(dir, `rollout-${sessId}.jsonl`);
    const pad = "p".repeat(700);
    const lines = [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", turn_id: "turn-1", pad } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20, reasoning_output_tokens: 5 },
          },
        },
      }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", turn_id: "turn-2", pad } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:01:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 250, cached_input_tokens: 100, output_tokens: 65, reasoning_output_tokens: 15 },
            last_token_usage: { input_tokens: 150, cached_input_tokens: 60, output_tokens: 45, reasoning_output_tokens: 10 },
          },
        },
      }),
    ];
    await writeFile(file, lines.join("\n") + "\n", "utf8");

    const agent = { id: "agent-h1", provider: "codex/gpt-5.2-codex", sessionId: sessId, workspaceId: "ws-h1", lastUsage: null };
    const paseo = {
      agents: {
        ref: () => ({
          async refresh() {},
          current: () => agent,
          timeline: { async refetch() { return { entries: [], hasOlder: false, startCursor: null }; } },
          async commands() { return { commands: [] }; },
        }),
      },
    };

    const handlers = createProfileHandlers(new AbortController().signal, {
      store: createProfilerStore({ directory: join(dir, "store") }),
      readUsage: (prov, sid, sig, opts) =>
        readProfileUsage(prov, sid, sig, { ...(opts ?? {}), roots: { codex: dir }, maxBytes: 1200 }),
    });

    // First bounded query reads only the first chunk (truncated):
    const snap1 = await handlers.query(
      { agentId: "agent-h1", view: "overview", scope: "current_segment", pageSize: 20 },
      { paseo },
    );
    assert.equal(snap1.consumption.sourceStatus, "partial");
    assert.equal(snap1.consumption.sessionTotals.isPartialSubtotal, true);
    assert.equal(snap1.consumption.sessionTotals.output.coverage, "partial");
    // Must NOT publish old turn-1 output (20) as latest completed turn output!
    assert.equal(snap1.overview.lastTurnOutput.value, null);

    await require("node:fs/promises").appendFile(file, "{}\n");
    // Second query resumes from nextByteOffset + codex resumeState and completes losslessly:
    const snap2 = await handlers.query(
      { agentId: "agent-h1", view: "overview", scope: "current_segment", pageSize: 20 },
      { paseo },
    );
    assert.equal(snap2.consumption.sourceStatus, "available");
    assert.equal(snap2.consumption.sessionTotals.isPartialSubtotal, false);
    assert.equal(snap2.consumption.sessionTotals.output.coverage, "complete");
    assert.equal(snap2.consumption.sessionTotals.input.value, 250);
    assert.equal(snap2.consumption.sessionTotals.output.value, 65);
    assert.equal(snap2.consumption.sessionTotals.reasoning.value, 15);
    assert.equal(snap2.overview.lastTurnOutput.value, 45);
    await require("node:fs/promises").appendFile(file, "{}\n");
    const snap3 = await handlers.query({ agentId: agent.id, view: "overview" }, { paseo });
    assert.equal(snap3.overview.sessionOutput.value, 65);
    assert.equal(snap3.consumption.sourceStatus, "available");
    await writeFile(file, JSON.stringify({ data: "x".repeat(1700) }) + "\n" + lines[1] + "\n");
    const partial = await handlers.query({ agentId: agent.id, view: "overview" }, { paseo });
    assert.ok(partial.warnings.some(w => w.code === "native_record_oversize"));
    const resumed = await handlers.query({ agentId: agent.id, view: "overview" }, { paseo });
    assert.equal(resumed.consumption.sessionTotals.output.coverage, "partial");
  });
});

test("M6: model filter recomputes sessionTotals, byTurn, overview, and consumption rows from native units", async () => {
  await withTempDir(async (dir) => {
    const sessId = "codex-m6";
    const file = join(dir, `rollout-${sessId}.jsonl`);
    const lines = [
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.2-codex", turn_id: "turn-1" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:00:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 5 },
            last_token_usage: { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, reasoning_output_tokens: 5 },
          },
        },
      }),
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-5-mini", turn_id: "turn-2" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T10:01:01.000Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 150, cached_input_tokens: 70, output_tokens: 35, reasoning_output_tokens: 8 },
            last_token_usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 15, reasoning_output_tokens: 3 },
          },
        },
      }),
    ];
    await writeFile(file, lines.join("\n") + "\n", "utf8");

    const agent = { id: "agent-m6", provider: "codex/gpt-5.2-codex", sessionId: sessId, workspaceId: "ws-m6", lastUsage: null };
    const paseo = {
      agents: {
        ref: () => ({
          async refresh() {},
          current: () => agent,
          timeline: { async refetch() { return { entries: [], hasOlder: false, startCursor: null }; } },
          async commands() { return { commands: [] }; },
        }),
      },
    };

    const handlers = createProfileHandlers(new AbortController().signal, {
      store: createProfilerStore({ directory: join(dir, "store") }),
      readUsage: (prov, sid, sig, opts) =>
        readProfileUsage(prov, sid, sig, { ...(opts ?? {}), roots: { codex: dir } }),
    });

    const filtered = await handlers.query(
      { agentId: "agent-m6", view: "consumption", scope: "current_segment", model: "gpt-5-mini", pageSize: 20 },
      { paseo },
    );

    assert.equal(filtered.consumption.byModel.length, 1);
    assert.equal(filtered.consumption.byModel[0].model, "gpt-5-mini");
    // Session totals reflect ONLY gpt-5-mini (I=50, C=10, N=40, O=15, R=3), NOT combined 150/35!
    assert.equal(filtered.consumption.sessionTotals.input.value, 50);
    assert.equal(filtered.consumption.sessionTotals.cacheRead.value, 10);
    assert.equal(filtered.consumption.sessionTotals.nonReadInput.value, 40);
    assert.equal(filtered.consumption.sessionTotals.output.value, 15);
    assert.equal(filtered.consumption.sessionTotals.reasoning.value, 3);
    assert.equal(filtered.overview.sessionOutput.value, 15);
    // Turns & rows contain ONLY turn-2 for gpt-5-mini
    assert.equal(filtered.consumption.byTurn.length, 1);
    assert.equal(filtered.consumption.byTurn[0].turnId, "turn-2");
    assert.equal(filtered.consumption.byTurn[0].totals.output.value, 15);
    assert.equal(filtered.rows.length, 1);
    assert.equal(filtered.rows[0].kind, "turn");
    assert.equal(filtered.rows[0].turn.turnId, "turn-2");
    assert.equal(filtered.rows[0].turn.totals.output.value, 15);
  });
});

test("a split Pi record is counted once, and regrowth after copytruncate rebuilds the session", async () => {
  await withTempDir(async dir => {
    const file = join(dir, "demo_partial.jsonl");
    const line = (id, output) => JSON.stringify({ type: "message", id, timestamp: new Date().toISOString(),
      message: { role: "assistant", model: "m", usage: { input: 5, cacheRead: 0, cacheWrite: 0, output } } }) + "\n";
    const read = previous => readProfileUsage("pi", "partial", new AbortController().signal, {
      roots: { pi: dir }, priorUnits: previous?.units, byteOffset: previous?.resumeState.offset, resumeState: previous?.resumeState,
    });
    const tail = line("second", 11);
    await writeFile(file, line("first", 9) + tail.slice(0, 65));
    const first = await read();
    assert.equal(first.status, "partial");
    await require("node:fs/promises").appendFile(file, tail.slice(65));
    const second = await read(first);
    assert.equal(second.sessionTotals.output.value, 20);
    assert.equal(second.status, "available");
    await writeFile(file, line("other", 2) + line("next", 1) + line("last", 4).trimEnd());
    assert.equal((await read(second)).sessionTotals.output.value, 7);
  });
});

test("Codex turn boundaries prevent stale exact skill attribution across chunks", () => {
  const { createCodexUsageParser } = require("../.test-build/server/profile-usage.js");
  const { computeSkillCosts } = require("../.test-build/shared/skill-costs.js");
  let parser = createCodexUsageParser("session");
  const event = (type, fields = {}) => parser.parseLine({
    type: "event_msg", timestamp: "2026-12-19T02:00:00Z", payload: { type, ...fields },
  });
  const context = (turn_id) => parser.parseLine({ type: "turn_context", payload: { turn_id } });
  let total = 0;
  const usage = (turn_id) => event("token_count", {
    turn_id,
    info: {
      total_token_usage: { input_tokens: total += 100, cached_input_tokens: 0, output_tokens: 10 },
      last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 },
    },
  });

  context("a");
  assert.equal(usage().turnId, "a");
  event("task_complete", { turn_id: "a" });
  event("task_started");
  context();
  const anonymous = usage();
  const unit = {
    provider: "codex", sessionKey: "session", turnKey: anonymous.turnId, timestampMs: anonymous.timestamp,
    inputTokens: anonymous.input, nonReadInputTokens: anonymous.nonReadInput, outputTokens: anonymous.output,
    reportedCostUsd: null, provisional: false,
  };
  const turns = ["a", "b"].map((turnKey, i) => ({
    provider: "codex", sessionKey: "session", turnKey, endMs: unit.timestampMs - (1 - i) * 1000,
    latencyMs: 1000, skillBucket: "single_skill", skillLabel: i ? "beta" : "alpha",
  }));
  const result = computeSkillCosts([unit], turns);
  assert.deepEqual(result.rows.map(r => [r.skill, r.method, r.inputTokens]), [["beta", "window", 100]]);

  event("task_started", { turn_id: "c" });
  parser = createCodexUsageParser("session", "0", parser.getState());
  context();
  assert.equal(usage().turnId, "c");
  context();
  assert.equal(usage().turnId, null);
  context("d");
  event("turn_aborted");
  assert.equal(usage().turnId, null);
  assert.equal(usage("direct").turnId, "direct");
  assert.equal(usage().turnId, null);
});
