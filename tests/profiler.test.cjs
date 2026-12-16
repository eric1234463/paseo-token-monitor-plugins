const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
  estimateSpanTokens,
  makeMetric,
  profileRpc,
  profileConsentRpc,
  profileTaskLabelRpc,
  profileDeleteDataRpc,
} = require("../.test-build/shared/profiler.js");
const { attributeTimeline } = require("../.test-build/shared/profiler-attribution.js");
const { detectWaste } = require("../.test-build/shared/profiler-waste.js");
const {
  extractAllowlistedTraces,
  mineAutomationPatterns,
} = require("../.test-build/shared/profiler-automation.js");
const { compareWorkflowCohorts } = require("../.test-build/shared/profiler-comparisons.js");
const { createProfilerStore } = require("../.test-build/server/profiler-store.js");
const {
  createProfileHandlers,
  normalizeAccountingTotals,
} = require("../.test-build/server/profiler.js");

function makeFakePaseo({ agent, entries = [], commands = [], commandsError = false }) {
  const ref = {
    async refresh() {},
    current() {
      return agent;
    },
    timeline: {
      async refetch() {
        return { entries, hasOlder: false, startCursor: null };
      },
    },
    async commands() {
      if (commandsError) throw new Error("commands failed");
      return { commands };
    },
  };
  return {
    agents: {
      ref(id) {
        if (id !== agent.id) throw new Error(`unexpected agentId ${id}`);
        return ref;
      },
    },
  };
}

test("A05: missing context, positive output, unknown reasoning, malformed cache > input", () => {
  const totals = normalizeAccountingTotals(
    {
      input: 100,
      cacheRead: 150, // malformed: cache > input
      output: 42,
      reasoning: null,
      reasoningIncludedInOutput: null,
      coveredUnits: 1,
      observedUnits: 1,
    },
    "session",
    "2026-12-16T14:00:00.000Z",
    false,
  );

  // Output stays visible; dependent cache/non-read split is unavailable (never substituted with 0).
  assert.equal(totals.output.value, 42);
  assert.equal(totals.input.value, 100);
  assert.equal(totals.cacheRead.value, null);
  assert.equal(totals.nonReadInput.value, null);
  assert.ok(totals.nonReadInput.diagnosticFlags.includes("inconsistent_cache_exceeds_input"));
  assert.equal(totals.reasoning.value, null);
  assert.equal(totals.nonReasoningOutput.value, null);

  // Negative or fractional values rejected by makeMetric.
  const bad = makeMetric({
    value: -5,
    unit: "tokens",
    source: "native_log",
    scope: "session",
    asOf: null,
    quality: "reported",
    coverage: "complete",
  });
  assert.equal(bad.value, null);
  assert.equal(bad.quality, "unknown");
});

test("A06: MCP skill read with 40,000 chars and command listing stays separate and uncapped, missing body stays unknown", () => {
  assert.equal(estimateSpanTokens(""), 0);
  assert.equal(estimateSpanTokens("x".repeat(40_000)), 10_000);

  const res = attributeTimeline(
    [
      {
        id: "call-1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "call-1",
          name: "mcp__fs__read_file",
          status: "completed",
          detail: {
            type: "read",
            filePath: "/repo/.agents/skills/alpha-skill/SKILL.md",
            content: "a".repeat(40_000),
          },
        },
      },
      {
        id: "call-2",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "call-2",
          name: "read_file",
          status: "completed",
          detail: {
            type: "read",
            filePath: "/repo/missing.ts",
            // content omitted -> missing body must not become 0
          },
        },
      },
    ],
    {
      scope: "current_segment",
      usedTokens: null,
      alignedSnapshot: false,
      commandsAvailable: true,
      commands: [
        { name: "alpha-skill", kind: "skill", description: "Alpha skill description", argumentHint: "[arg]" },
        { name: "unused-skill", kind: "skill", description: "Unused catalog entry" },
      ],
    },
  );

  // Exactly one ~10K skill body span (not double-counted under tool_mcp).
  const skillSpans = res.scopedSpans.filter((s) => s.category === "tool_skill_body");
  assert.equal(skillSpans.length, 1);
  assert.equal(skillSpans[0].estimatedTokens, 10_000);
  assert.equal(skillSpans[0].transport, "mcp");
  assert.equal(skillSpans[0].skillName, "alpha-skill");

  const mcpSpans = res.scopedSpans.filter((s) => s.category === "tool_mcp");
  assert.equal(mcpSpans.length, 0);

  // Catalog metadata stays outside visible sum.
  assert.ok(res.attribution.catalogEstimatedTokens > 0);
  const expectedVisible = res.scopedSpans.reduce((s, x) => s + x.estimatedTokens, 0);
  assert.equal(res.attribution.totalEstimatedTokens, expectedVisible);

  // Missing body counted as unknown, never emitted as a 0-token result span.
  assert.equal(res.attribution.unknownResultCount, 1);
  assert.equal(res.scopedSpans.filter((s) => s.itemId === "call-2" && s.spanRole === "tool_result").length, 0);

  // Skill summary distinguishes available vs read.
  const alpha = res.attribution.skills.find((s) => s.name === "alpha-skill");
  const unused = res.attribution.skills.find((s) => s.name === "unused-skill");
  assert.ok(alpha && alpha.available && alpha.read && alpha.readBodyTokens === 10_000 && alpha.transport === "mcp");
  assert.ok(unused && unused.available && !unused.read && !unused.invoked && !unused.injected);
});

test("A07: failed then successful compaction, no cross-boundary duplicate, no Harness residual, clipped history", () => {
  const entries = [
    {
      id: "r1",
      turnId: "t1",
      item: {
        type: "tool_call",
        callId: "r1",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/repo/a.ts", content: "x".repeat(20_000) },
      },
    },
    // Failed compaction does NOT reset segment
    { id: "c-fail", item: { type: "compaction", status: "failed" } },
    // Successful compaction DOES reset segment
    { id: "c-ok", item: { type: "compaction", status: "completed", summary: "Compacted summary" } },
    {
      id: "r2",
      turnId: "t2",
      item: {
        type: "tool_call",
        callId: "r2",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/repo/a.ts", content: "x".repeat(20_000) },
      },
    },
  ];

  const current = attributeTimeline(entries, {
    scope: "current_segment",
    usedTokens: 20_000,
    alignedSnapshot: true,
    truncated: true,
  });
  const history = attributeTimeline(entries, {
    scope: "scanned_history",
    usedTokens: 20_000,
    alignedSnapshot: true,
    truncated: true,
  });

  // Current segment vs history differ visibly.
  assert.ok(history.attribution.totalEstimatedTokens > current.attribution.totalEstimatedTokens);
  assert.equal(current.attribution.compaction.count, 1);
  assert.equal(current.attribution.compaction.failedCount, 1);

  // No residual assigned to Harness, and reportedMinusVisible hidden because truncated=true.
  assert.equal(current.attribution.categories.some((c) => c.category === "harness"), false);
  assert.equal(current.attribution.reportedMinusVisible.value, null);

  // Even in scanned_history, r1 (segment 0) and r2 (segment 1) must NOT match as a duplicate_read across compaction!
  const wasteHistory = detectWaste(history, { scope: "scanned_history" });
  assert.equal(wasteHistory.measuredFindings.filter((f) => f.ruleId === "duplicate_read").length, 0);
});

test("A08: three identical complete 5K-token reads -> duplicate 10K, large-result 15K, union 15K; mutation or change breaks duplicate", () => {
  const body5k = "z".repeat(20_000); // 20,000 / 4 = 5,000 tokens
  const makeRead = (id, content = body5k) => ({
    id,
    turnId: "t1",
    item: {
      type: "tool_call",
      callId: id,
      name: "read",
      status: "completed",
      detail: { type: "read", filePath: "/repo/big.ts", content },
    },
  });

  const attr = attributeTimeline([makeRead("r1"), makeRead("r2"), makeRead("r3")], {
    scope: "current_segment",
    usedTokens: null,
    alignedSnapshot: false,
  });
  const waste = detectWaste(attr, { scope: "current_segment" });

  const dup = waste.measuredFindings.find((f) => f.ruleId === "duplicate_read");
  const large = waste.measuredFindings.find((f) => f.ruleId === "large_result");
  assert.ok(dup && large);
  assert.equal(dup.affectedTokens, 10_000);
  assert.equal(dup.firstEventId, "r1");
  assert.deepEqual(dup.repeatedEventIds, ["r2", "r3"]);
  assert.equal(large.affectedTokens, 15_000);
  assert.equal(waste.headlineUnionTokens, 15_000);
  assert.equal(dup.overlapTokens, 10_000);

  // Intervening write breaks duplicate_read
  const withWrite = attributeTimeline(
    [
      makeRead("r1"),
      {
        id: "w1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "w1",
          name: "edit",
          status: "completed",
          detail: { type: "edit", filePath: "/repo/big.ts", oldString: "z", newString: "y" },
        },
      },
      makeRead("r2"),
    ],
    { scope: "current_segment", usedTokens: null, alignedSnapshot: false },
  );
  const wasteAfterWrite = detectWaste(withWrite, { scope: "current_segment" });
  assert.equal(wasteAfterWrite.measuredFindings.filter((f) => f.ruleId === "duplicate_read").length, 0);

  // Changed content breaks duplicate_read
  const changed = attributeTimeline([makeRead("r1", body5k), makeRead("r2", "w".repeat(20_000))], {
    scope: "current_segment",
    usedTokens: null,
    alignedSnapshot: false,
  });
  assert.equal(detectWaste(changed, { scope: "current_segment" }).measuredFindings.filter((f) => f.ruleId === "duplicate_read").length, 0);
});

test("A09: consecutive failures trigger retry_loop; polls, approvals, and cancellations are exempt", () => {
  const attr = attributeTimeline(
    [
      {
        id: "f1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "f1",
          name: "shell",
          status: "failed",
          error: { code: "ENOENT" },
          detail: { type: "shell", command: "cat missing", exitCode: 1, output: "No such file" },
        },
      },
      {
        id: "f2",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "f2",
          name: "shell",
          status: "failed",
          error: { code: "ENOENT" },
          detail: { type: "shell", command: "cat missing", exitCode: 1, output: "No such file" },
        },
      },
      {
        id: "ok1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "ok1",
          name: "shell",
          status: "completed",
          detail: { type: "shell", command: "cat exists", exitCode: 0, output: "hello" },
        },
      },
      // Polling / approval / canceled failures must be exempt
      {
        id: "p1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "p1",
          name: "poll_status",
          status: "failed",
          error: { code: "PENDING" },
          detail: { type: "unknown", input: { id: 1 }, output: "pending" },
        },
      },
      {
        id: "p2",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "p2",
          name: "poll_status",
          status: "failed",
          error: { code: "PENDING" },
          detail: { type: "unknown", input: { id: 1 }, output: "pending" },
        },
      },
      {
        id: "c1",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "c1",
          name: "shell",
          status: "canceled",
          error: { code: "CANCELED" },
          detail: { type: "shell", command: "npm test", exitCode: 130, output: "canceled" },
        },
      },
      {
        id: "c2",
        turnId: "t1",
        item: {
          type: "tool_call",
          callId: "c2",
          name: "shell",
          status: "canceled",
          error: { code: "CANCELED" },
          detail: { type: "shell", command: "npm test", exitCode: 130, output: "canceled" },
        },
      },
    ],
    { scope: "current_segment", usedTokens: null, alignedSnapshot: false },
  );

  const waste = detectWaste(attr, { scope: "current_segment" });
  const retries = waste.measuredFindings.filter((f) => f.ruleId === "retry_loop");
  assert.equal(retries.length, 1);
  assert.equal(retries[0].matchedCount, 2);
  assert.deepEqual(retries[0].evidenceIds, ["f1", "f2"]);
  assert.match(retries[0].reason, /recovered/i);
});

test("Additional waste rules: repeated_generation, instruction_overhead, and context_pressure", () => {
  const bigArg = "p".repeat(1200); // 300 tokens >= 256
  const dupInst = "r".repeat(1200);
  const attr = attributeTimeline(
    [
      { id: "i1", turnId: "t1", item: { type: "user_message", requestId: "req", origin: "harness", text: dupInst } },
      { id: "i2", turnId: "t1", item: { type: "user_message", requestId: "req", origin: "rules", text: dupInst } },
      { id: "g1", turnId: "t1", item: { type: "tool_call", callId: "g1", name: "mcp__db__query", detail: { type: "unknown", input: { sql: bigArg }, output: "ok" } } },
      { id: "g2", turnId: "t1", item: { type: "tool_call", callId: "g2", name: "mcp__db__query", detail: { type: "unknown", input: { sql: bigArg }, output: "ok" } } },
      { id: "g3", turnId: "t1", item: { type: "tool_call", callId: "g3", name: "mcp__db__query", detail: { type: "unknown", input: { sql: bigArg }, output: "ok" } } },
      { id: "cp1", item: { type: "compaction", status: "completed", summary: "s1" } },
      { id: "cp2", item: { type: "compaction", status: "completed", summary: "s2" } },
    ],
    { scope: "scanned_history", usedTokens: null, alignedSnapshot: false },
  );

  const waste = detectWaste(attr, { scope: "scanned_history" });
  const repGen = waste.measuredFindings.find((f) => f.ruleId === "repeated_generation");
  const inst = waste.measuredFindings.find((f) => f.ruleId === "instruction_overhead");
  const pressure = waste.unmeasuredFindings.find((f) => f.ruleId === "context_pressure");

  assert.ok(repGen && repGen.matchedCount === 2);
  assert.ok(inst && inst.matchedCount === 1);
  assert.ok(pressure && pressure.measured === false && pressure.affectedTokens === null && pressure.matchedCount === 2);
});

test("A10: A->B->C twice in session 1 and once in session 2 yields one maximal recurring recommendation after opt-in", () => {
  const makeChainEntries = (prefix) => [
    {
      id: `${prefix}-a`,
      turnId: `${prefix}-t`,
      item: {
        type: "tool_call",
        callId: `${prefix}-a`,
        name: "search",
        status: "completed",
        detail: { type: "search", query: "findAuth", toolName: "grep", content: "src/auth.ts" },
      },
    },
    {
      id: `${prefix}-b`,
      turnId: `${prefix}-t`,
      item: {
        type: "tool_call",
        callId: `${prefix}-b`,
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "src/auth.ts", content: "export function login() { return token_id_12345; }" },
      },
    },
    {
      id: `${prefix}-c`,
      turnId: `${prefix}-t`,
      item: {
        type: "tool_call",
        callId: `${prefix}-c`,
        name: "fetch",
        status: "completed",
        detail: { type: "fetch", url: "https://docs.example.com/auth", result: "docs" },
      },
    },
  ];

  const s1Attr = attributeTimeline(
    [
      ...makeChainEntries("s1-1"),
      { id: "u-break", item: { type: "user_message", text: "again" } },
      ...makeChainEntries("s1-2"),
    ],
    { scope: "scanned_history", usedTokens: null, alignedSnapshot: false },
  );
  const s2Attr = attributeTimeline(makeChainEntries("s2-1"), {
    scope: "scanned_history",
    usedTokens: null,
    alignedSnapshot: false,
  });
  const otherWsAttr = attributeTimeline(makeChainEntries("ws2-1"), {
    scope: "scanned_history",
    usedTokens: null,
    alignedSnapshot: false,
  });

  const traces = [
    ...extractAllowlistedTraces(s1Attr.allSpans, "ws_1", "sess_1"),
    ...extractAllowlistedTraces(s2Attr.allSpans, "ws_1", "sess_2"),
    ...extractAllowlistedTraces(otherWsAttr.allSpans, "ws_other", "sess_3"),
  ];

  // With opt-in: one maximal A->B->C recurring recommendation across 2 sessions, 3 occurrences; no ws_other bleed.
  const optedIn = mineAutomationPatterns(traces, {
    workspaceKey: "ws_1",
    currentSessionKey: "sess_1",
    optInEnabled: true,
  });
  assert.equal(optedIn.recurringRecommendations.length, 1);
  assert.equal(optedIn.recurringRecommendations[0].steps.length, 3);
  assert.equal(optedIn.recurringRecommendations[0].distinctSessions, 2);
  assert.equal(optedIn.recurringRecommendations[0].occurrenceCount, 3);
  assert.equal(optedIn.sampledSessionCount, 2);

  // Without opt-in: no recurring cross-session recommendation, only local hint for sess_1.
  const optedOut = mineAutomationPatterns(traces, {
    workspaceKey: "ws_1",
    currentSessionKey: "sess_1",
    optInEnabled: false,
  });
  assert.equal(optedOut.recurringRecommendations.length, 0);
  assert.equal(optedOut.localHints.length, 1);
  assert.equal(optedOut.localHints[0].steps.length, 3);
});

test("A11: cohort comparisons compute tokens/success including failures, hide zero-success ratio, and withhold endorsement on regression", () => {
  const baseSample = (overrides) => ({
    workspaceKey: "ws_1",
    sessionKey: "s",
    taskClass: "triage",
    workflowVersion: "v1",
    outcome: "success",
    workloadBand: "small",
    provider: "codex",
    model: "gpt-5",
    scope: "session",
    accountingComplete: true,
    provisional: false,
    inputTokens: 80,
    cacheReadTokens: 40,
    nonReadInputTokens: 40,
    outputTokens: 20,
    totalCostUsd: null,
    costScope: null,
    elapsedMs: 1000,
    retries: 0,
    requiredChecksPassed: true,
    recordedAt: "2026-12-16T10:00:00.000Z",
    ...overrides,
  });

  // Baseline: 5 successes + 1 failure totaling 600 tokens (100 each) -> 600 / 5 = 120 per success
  // Candidate: 5 successes totaling 450 tokens (90 each) -> 450 / 5 = 90 per success -> 25% reduction
  const samples = [
    ...Array.from({ length: 5 }, (_, i) => baseSample({ sessionKey: `b${i}`, workflowVersion: "v1", inputTokens: 80, outputTokens: 20 })),
    baseSample({ sessionKey: "bf", workflowVersion: "v1", outcome: "failure", inputTokens: 80, outputTokens: 20 }),
    ...Array.from({ length: 5 }, (_, i) => baseSample({ sessionKey: `c${i}`, workflowVersion: "v2", inputTokens: 70, outputTokens: 20, recordedAt: "2026-12-16T11:00:00.000Z" })),
  ];

  const [cmp] = compareWorkflowCohorts(samples);
  assert.ok(cmp);
  assert.equal(cmp.baseline.tokensPerSuccess.value, 120);
  assert.equal(cmp.candidate.tokensPerSuccess.value, 90);
  assert.equal(cmp.reductionPct, 25);
  assert.equal(cmp.directionalLabel, "improved");
  assert.equal(cmp.endorsementWithheld, false);

  // Zero successes hides ratio
  const zeroSamples = [
    baseSample({ sessionKey: "z1", workflowVersion: "v1", outcome: "failure" }),
    baseSample({ sessionKey: "z2", workflowVersion: "v2", outcome: "success", recordedAt: "2026-12-16T11:00:00.000Z" }),
  ];
  const [zeroCmp] = compareWorkflowCohorts(zeroSamples);
  assert.equal(zeroCmp.baseline.tokensPerSuccess.value, null);
  assert.equal(zeroCmp.reductionPct, null);
  assert.equal(zeroCmp.directionalLabel, "suppressed");

  // Quality regression (failed required check) withholds endorsement
  const regressedSamples = [
    ...Array.from({ length: 5 }, (_, i) => baseSample({ sessionKey: `b${i}`, workflowVersion: "v1", inputTokens: 80, outputTokens: 20 })),
    ...Array.from({ length: 5 }, (_, i) => baseSample({
      sessionKey: `c${i}`,
      workflowVersion: "v2",
      inputTokens: 60,
      outputTokens: 10,
      requiredChecksPassed: i === 0 ? false : true,
      recordedAt: "2026-12-16T11:00:00.000Z",
    })),
  ];
  const [regCmp] = compareWorkflowCohorts(regressedSamples);
  assert.equal(regCmp.endorsementWithheld, true);
  assert.equal(regCmp.directionalLabel, "suppressed");
});

test("A12: invalid session ID, symlink escape, cursor isolation, abort, and revoked opt-in cleanup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profiler-test-"));
  try {
    const store = createProfilerStore({ directory: join(dir, "store") });
    const ac = new AbortController();
    let nativeCalls = 0;

    const handlers = createProfileHandlers(ac.signal, {
      store,
      readUsage: async () => {
        nativeCalls += 1;
        return {
          status: "available",
          verified: true,
          provisional: false,
          sessionTotals: { input: 200, cacheRead: 100, nonReadInput: 100, output: 50, coveredUnits: 1, observedUnits: 1 },
        };
      },
    });

    // 1. Invalid agentId rejected before any read
    await assert.rejects(
      () => handlers.query({ agentId: "../etc/passwd", view: "overview", scope: "current_segment", pageSize: 20 }, { paseo: makeFakePaseo({ agent: { id: "a1" } }) }),
      /Invalid agent ID/,
    );

    // 2. Invalid sessionId rejected BEFORE calling readProfileUsage (no broad DB query)
    const badSessionAgent = { id: "agent_1", provider: "devin/default", sessionId: "../../escape;DROP TABLE", workspaceId: "ws-secret-path" };
    const snapBad = await handlers.query(
      { agentId: "agent_1", view: "overview", scope: "current_segment", pageSize: 20 },
      { paseo: makeFakePaseo({ agent: badSessionAgent }) },
    );
    assert.equal(nativeCalls, 0);
    assert.equal(snapBad.capabilities.nativeUsage.status, "denied");
    assert.ok(snapBad.warnings.some((w) => w.code === "invalid_session_id"));

    // 3. Valid agent + pagination cursor bound to agent & scope
    const goodAgent = { id: "agent_2", provider: "codex/gpt-5", sessionId: "sess_ok_123", workspaceId: "/Users/alice/secret-repo" };
    const manyEntries = Array.from({ length: 5 }, (_, i) => ({
      id: `m-${i}`,
      turnId: "t1",
      item: { type: "user_message", text: `message ${i}` },
    }));
    const paseoGood = makeFakePaseo({ agent: goodAgent, entries: manyEntries });
    const page1 = await handlers.query(
      { agentId: "agent_2", view: "context", scope: "current_segment", pageSize: 2 },
      { paseo: paseoGood },
    );
    assert.equal(nativeCalls, 1);
    assert.equal(page1.rows.length, 2);
    assert.ok(page1.nextCursor);

    // Cross-agent cursor rejected
    await assert.rejects(
      () => handlers.query(
        { agentId: "agent_1", view: "context", scope: "current_segment", pageSize: 2, cursor: page1.nextCursor },
        { paseo: paseoGood },
      ),
      /does not match/,
    );

    // Valid next page works
    const page2 = await handlers.query(
      { agentId: "agent_2", view: "context", scope: "current_segment", pageSize: 2, cursor: page1.nextCursor },
      { paseo: paseoGood },
    );
    assert.equal(page2.rows.length, 2);

    // 4. Opt-in persists keyed digests only (no raw workspace path!), and revoking opt-in deletes summaries
    const optInRes = await handlers.setConsent({ agentId: "agent_2", optIn: true }, { paseo: paseoGood });
    assert.equal(optInRes.optInEnabled, true);

    const labelRes = await handlers.setTaskLabel(
      { agentId: "agent_2", taskClass: "bugfix", workflowVersion: "v1", outcome: "success", workloadBand: "small", retries: 0 },
      { paseo: paseoGood },
    );
    assert.equal(labelRes.saved, true);

    const rawDisk = await readFile(join(dir, "store", "summaries.v1.json"), "utf8");
    assert.ok(!rawDisk.includes("/Users/alice/secret-repo"), "raw workspace path must never be persisted");
    assert.ok(!rawDisk.includes("sess_ok_123"), "raw sessionId must never be persisted");

    const optOutRes = await handlers.setConsent({ agentId: "agent_2", optIn: false }, { paseo: paseoGood });
    assert.equal(optOutRes.optInEnabled, false);
    assert.ok(optOutRes.deletedSummaries >= 1);

    // 5. Symlink escape on storage directory disables persistence cleanly instead of following symlink
    const targetFile = join(dir, "outside.txt");
    await writeFile(targetFile, "do-not-touch");
    const symlinkStoreDir = join(dir, "sym-store");
    await symlink(targetFile, symlinkStoreDir);
    const symStore = createProfilerStore({ directory: symlinkStoreDir });
    assert.equal(await symStore.isPersistenceAvailable(), false);
    assert.equal(await readFile(targetFile, "utf8"), "do-not-touch");

    // 6. Aborted signal cancels mid-read
    ac.abort();
    await assert.rejects(
      () => handlers.query({ agentId: "agent_2", view: "overview", scope: "current_segment", pageSize: 20 }, { paseo: paseoGood }),
      /cancelled/i,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("RPC contracts export valid schemas for profileRpc and action RPCs", () => {
  assert.equal(profileRpc.name, "profiler.query");
  assert.equal(profileConsentRpc.name, "profiler.set-consent");
  assert.equal(profileTaskLabelRpc.name, "profiler.set-task-label");
  assert.equal(profileDeleteDataRpc.name, "profiler.delete-data");
});
