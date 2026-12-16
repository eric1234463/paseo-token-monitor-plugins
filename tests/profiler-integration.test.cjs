const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createProfileHandlers } = require("../.test-build/server/profiler.js");
const { profileRpc } = require("../.test-build/shared/profiler.js");

test("profiler resolves the persisted Paseo session and never sends raw read results to the client", async () => {
  const reads = [];
  const handlers = createProfileHandlers(new AbortController().signal, {
    readUsage: async (provider, sessionId) => { reads.push([provider, sessionId]); return null; },
  });
  const entries = [1, 2, 3].map(i => ({
    id: "item-" + i, turnId: "turn-1",
    item: { type: "tool_call", name: "read", status: "completed",
      detail: { type: "read", filePath: "/private/fixture/SKILL.md", content: "sensitive!".repeat(4000) } },
  }));
  const agent = { id: "agent-1", provider: "codex", persistence: { sessionId: "session-1" }, workspaceId: "workspace-1" };
  const ref = { refresh: async () => {}, current: () => agent, commands: async () => [],
    timeline: { refetch: async () => ({ entries, hasOlder: false }) } };
  const context = { paseo: { agents: { ref: () => ref } } };
  const query = async view => profileRpc.output.parse(await handlers.query(profileRpc.input.parse({ agentId: agent.id, view }), context));
  const waste = await query("waste");
  assert.deepEqual(reads, [["codex", "session-1"]]);
  assert.equal(waste.waste.headlineUnionTokens, 30000);
  const response = JSON.stringify(await query("context"));
  assert.doesNotMatch(response, /sensitive!|\/private\/fixture/);
});

test("profiler cursors round-trip through SDK limits with a full Paseo UUID and reject changed filters", async () => {
  const handlers = createProfileHandlers(new AbortController().signal);
  const agentId = "a832b93a-b741-402d-870c-bf136f503041";
  const ref = { refresh: async () => {}, current: () => ({ id: agentId, provider: "codex" }), commands: async () => [],
    timeline: { refetch: async () => ({ entries: [1,2,3].map(i => ({ id: "row"+i, item: { type: "user_message", text: "a" } })), hasOlder: false }) } };
  const context = { paseo: { agents: { ref: () => ref } } };
  const args = { agentId, view: "context", scope: "current_segment", pageSize: 1, model: "a".repeat(100) };
  const first = await handlers.query(args, context);
  assert.ok(first.nextCursor);
  const next = profileRpc.input.parse({ ...args, cursor: first.nextCursor });
  const second = await handlers.query(next, context);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.notDeepEqual(first.rows, second.rows);
  await assert.rejects(handlers.query({ ...next, model: "other" }, context), /cursor/);
});

test("concurrent consent changes preserve independent workspaces and never restore revoked consent", async t => {
  const fs = require("node:fs/promises");
  const directory = await fs.mkdtemp(require("node:path").join(require("node:os").tmpdir(), "profile-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { createProfilerStore } = require("../.test-build/server/profiler-store.js");
  const store = createProfilerStore({ directory });
  await store.setConsent("first", true);
  await Promise.all([store.setConsent("first", false), store.setConsent("second", true)]);
  assert.equal(await store.isOptIn("first"), false);
  assert.equal(await store.isOptIn("second"), true);
});

test("automation separates repeated parameter identity, rejects raw scope paths and excludes parallel groups", () => {
  const { attributeTimeline } = require("../.test-build/shared/profiler-attribution.js");
  const { extractAllowlistedTraces } = require("../.test-build/shared/profiler-automation.js");
  const trace = (paths, parallelGroupId, scope) => {
    const entries = paths.map((path, i) => ({ id: String(i), turnId: "t1", item: { type: "tool_call", name: "read", status: "completed", parallelGroupId,
      detail: { type: "unknown", input: { path, scope }, output: "done" } } }));
    const { allSpans } = attributeTimeline(entries, { scope: "current_segment", usedTokens: null, alignedSnapshot: false });
    return extractAllowlistedTraces(allSpans, "w", "s");
  };
  const shapes = paths => trace(paths)[0].steps.map(s => s.signature);
  assert.notDeepEqual(shapes(["a","a"]), shapes(["a","b"]));
  assert.deepEqual(shapes(["a","b"]), shapes(["c","d"]));
  assert.doesNotMatch(JSON.stringify(trace(["a","b"], null, "/private/project")), /private/);
  assert.equal(trace(["a","b"], "parallel").length, 0);
});

test("first profile view stays memory-only and corrupt saved data cannot be replaced", async t => {
  const fs = require("node:fs/promises");
  const directory = await fs.mkdtemp(require("node:path").join(require("node:os").tmpdir(), "profile-store-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { createProfilerStore } = require("../.test-build/server/profiler-store.js");
  const store = createProfilerStore({ directory });
  await store.isPersistenceAvailable();
  await store.keyForSession("s");
  await store.isOptIn("w");
  assert.equal((await store.deleteData("w", "workspace")).clearedRecords, 0);
  assert.equal((await store.setConsent("w", false)).deletedSummaries, 0);
  assert.deepEqual(await fs.readdir(directory), []);
  await store.setConsent("w", true);
  const file = directory + "/summaries.v1.json";
  await fs.writeFile(file, "corrupt");
  assert.equal((await store.setConsent("w", true)).optInEnabled, false);
  await assert.rejects(store.setConsent("w", false), /revoke/);
  await assert.rejects(store.deleteData("w", "workspace"), /deletion/);
  assert.equal(await fs.readFile(file, "utf8"), "corrupt");
});

test("cancellation is isolated to one agent and stops before the next read", async () => {
  const handlers = createProfileHandlers(new AbortController().signal);
  const request = { agentId: "agent", requestKey: "example-key" };
  const ref = { refresh: async () => {}, current: () => { throw Error("Should not scan"); } };
  const pending = handlers.query(profileRpc.input.parse(request), { paseo: { agents: { ref: () => ref } } });
  assert.equal(handlers.cancel({ ...request, agentId: "other" }), false);
  assert.equal(handlers.cancel(request), true);
  await assert.rejects(pending, /cancelled/);
  assert.equal(handlers.cancel(request), false);
});

test("link only verified local children, reject duplicate accounting, replace prior session label", async t => {
  const fs = require("node:fs/promises");
  const directory = await fs.mkdtemp(require("node:path").join(require("node:os").tmpdir(), "profile-child-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const { createProfilerStore } = require("../.test-build/server/profiler-store.js");
  const store = createProfilerStore({ directory });
  await store.setConsent("w", true);
  const handlers = createProfileHandlers(new AbortController().signal, { store, readUsage: async (_, session) => ({
    status: "available", verified: true, sessionTotals: { input: 50, output: session === "s-parent" ? 20 : 10, coveredUnits: 1, observedUnits: 1 }
  }) });
  const ref = id => ({ refresh: async () => {}, current: () => ({ id, workspaceId: "w", provider: "codex",
    persistence: { sessionId: "s-" + id }, labels: id === "child" ? { "paseo.parent-agent-id": "parent" } : {} }) });
  const save = (agentId, workflowVersion, linkedChildAgentIds) => handlers.setTaskLabel({
    agentId, workflowVersion, linkedChildAgentIds, taskClass: "demo", outcome: "success"
  }, { paseo: { agents: { ref } } });
  assert.equal((await save("parent","v1",["unrelated"])).saved, false);
  assert.equal((await save("parent","v1",["child","child"])).saved, false);
  assert.equal((await save("parent","v1",[])).saved, true);
  assert.equal((await save("parent","v2",["child"])).saved, true);
  assert.equal((await save("child","v2",[])).saved, false);
  const samples = await store.getSamples("w");
  assert.equal(samples.length, 1);
  assert.equal(samples[0].outputTokens, 30);
  assert.equal(samples[0].inputTokens, 100);
});
