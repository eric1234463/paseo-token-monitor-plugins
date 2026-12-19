const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const {
  parseSimpleCatSkillCommand,
  extractShellCatSkillRead,
  extractTurnSkillEvidence,
} = require("../.test-build/shared/analytics-skills.js");
const { buildWeeklyReport } = require("../.test-build/shared/analytics-report.js");
const { createAnalyticsStore } = require("../.test-build/server/analytics-store.js");
const { createAnalyticsController } = require("../.test-build/server/analytics.js");

test("Codex bounded single-file cat SKILL.md recognition marks load-only and rejects unsafe shell expressions", () => {
  // Valid single-file cat forms
  assert.equal(parseSimpleCatSkillCommand("cat /Users/eric/.agents/skills/pr-review/SKILL.md"), "pr-review");
  assert.equal(parseSimpleCatSkillCommand('cat "/Users/eric/.agents/skills/paseo_audit/SKILL.md"'), "paseo_audit");
  assert.equal(parseSimpleCatSkillCommand("cat -- '/opt/skills/diff-review/SKILL.md'"), "diff-review");

  // Uncertain / unsafe shell expressions stay unknown (null)
  assert.equal(parseSimpleCatSkillCommand("cat /Users/eric/.agents/skills/pr-review/SKILL.md | head -n 20"), null);
  assert.equal(parseSimpleCatSkillCommand("cat a/SKILL.md b/SKILL.md"), null);
  assert.equal(parseSimpleCatSkillCommand("cat /Users/eric/.agents/skills/pr-review/SKILL.md && echo ok"), null);
  assert.equal(parseSimpleCatSkillCommand("cat $(echo /tmp)/pr-review/SKILL.md"), null);
  assert.equal(parseSimpleCatSkillCommand("cat /Users/eric/.agents/skills/*/SKILL.md"), null);
  assert.equal(parseSimpleCatSkillCommand("cat /Users/eric/project/README.md"), null);

  // Real-shaped Codex exec_command tool item
  const codexExecItem = {
    type: "tool_call",
    name: "exec_command",
    status: "completed",
    detail: {
      type: "unknown",
      input: { cmd: "cat /Users/eric/.agents/skills/paseo-plugin/SKILL.md" },
      output: "# Paseo Plugin Skill\nUse React Native primitives only.\n".repeat(10),
    },
  };
  const extracted = extractShellCatSkillRead(codexExecItem);
  assert.ok(extracted);
  assert.equal(extracted.skillSlug, "paseo-plugin");
  assert.ok(extracted.loadTokensEst > 0);

  // Failed shell call (exitCode !== 0) is ignored
  const failedShellItem = {
    type: "tool_call",
    name: "shell",
    status: "completed",
    detail: {
      type: "shell",
      command: "cat /Users/eric/.agents/skills/paseo-plugin/SKILL.md",
      output: "No such file",
      exitCode: 1,
    },
  };
  assert.equal(extractShellCatSkillRead(failedShellItem), null);
});

test("extractTurnSkillEvidence distinguishes explicit activation, load-only SKILL.md read, listed-only, multi-skill shared, and dispatch calls", () => {
  const fp = (s) => `fp-${s.length}`;

  // 1. Listed-only stays unassigned (never treated as execution)
  const listedOnly = extractTurnSkillEvidence([], { listedSkills: ["pr-review", "debugging"] }, fp);
  assert.equal(listedOnly.bucket, "unassigned");
  assert.equal(listedOnly.primarySkill, null);
  assert.equal(listedOnly.observations.length, 2);
  assert.ok(listedOnly.observations.every((o) => o.evidenceKind === "listed_or_mentioned"));

  // 2. Single-skill via Codex cat SKILL.md -> load-only (skill_md_read), single_skill bucket + dispatch counts
  const singleCat = extractTurnSkillEvidence(
    [
      {
        id: "t1",
        item: {
          type: "tool_call",
          name: "exec_command",
          status: "completed",
          detail: {
            type: "unknown",
            input: { cmd: "cat /Users/eric/.agents/skills/code-review/SKILL.md" },
            output: "SKILL BODY CONTENT",
          },
        },
      },
      {
        id: "t2",
        item: { type: "tool_call", name: "mcp__paseo__create_agent", status: "completed", detail: { type: "unknown" } },
      },
      {
        id: "t3",
        item: { type: "tool_call", name: "mcp__paseo__send_agent_prompt", status: "completed", detail: { type: "unknown" } },
      },
      {
        id: "t4",
        item: { type: "tool_call", name: "mcp__paseo__list_profiles", status: "completed", detail: { type: "unknown" } },
      },
    ],
    undefined,
    fp,
  );
  assert.equal(singleCat.bucket, "single_skill");
  assert.equal(singleCat.primarySkill, "code-review");
  assert.equal(singleCat.observations[0].evidenceKind, "skill_md_read");
  assert.equal(singleCat.observations[0].versionFingerprint, "fp-18");
  assert.equal(singleCat.dispatch.createAgentCount, 1);
  assert.equal(singleCat.dispatch.sendPromptCount, 1);
  assert.equal(singleCat.dispatch.listProfilesCount, 1);

  // 3. Multi-skill turn (verified leading /alpha + read beta/SKILL.md) -> shared bucket ONCE
  const multi = extractTurnSkillEvidence(
    [
      { id: "m1", item: { type: "user_message", text: "/alpha run checks on this repo" } },
      {
        id: "m2",
        item: {
          type: "tool_call",
          name: "read_file",
          status: "completed",
          detail: { type: "read", filePath: "/Users/eric/.agents/skills/beta/SKILL.md", content: "Beta content" },
        },
      },
    ],
    { knownCommandNames: ["alpha"], fingerprintFn: fp },
  );
  assert.equal(multi.bucket, "shared");
  assert.equal(multi.primarySkill, null);
  assert.deepEqual(
    multi.observations.map((o) => [o.skillSlug, o.evidenceKind]),
    [
      ["alpha", "explicit_activation"],
      ["beta", "skill_md_read"],
    ],
  );

  // 4. Privacy & attribution regression: arbitrary mid-message slash text and unverified leading slash text are NEVER persisted
  const bogusMid = extractTurnSkillEvidence(
    [{ id: "b1", item: { type: "user_message", text: "Review the bogus /private-label please" } }],
    { knownCommandNames: ["private-label", "diff-review"], fingerprintFn: fp },
  );
  assert.equal(bogusMid.bucket, "unassigned");
  assert.equal(bogusMid.primarySkill, null);
  assert.equal(bogusMid.observations.length, 0);

  const unverifiedLeading = extractTurnSkillEvidence(
    [{ id: "b2", item: { type: "user_message", text: "/secret-unverified-slug do something" } }],
    { knownCommandNames: ["diff-review"], fingerprintFn: fp },
  );
  assert.equal(unverifiedLeading.bucket, "unassigned");
  assert.equal(unverifiedLeading.primarySkill, null);
  assert.equal(unverifiedLeading.observations.length, 0);
});

test("weekly report includes Skill + Workflow and Paseo Dispatch sections with single/shared/unassigned bucketing and zero payload leaks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-skill-weekly-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T10:00:00+08:00"); // Tue in 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: dir },
    roots: {},
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const mockPaseo = (entries, agent, commands = []) => ({
    agents: {
      ref: () => ({
        current: () => agent,
        refresh: async () => {},
        commands: async () => commands,
        timeline: { refetch: async () => ({ entries }) },
      }),
    },
  });

  const parentHookAgent = {
    id: "parent-agent-1",
    workspaceId: "ws-proj-alpha",
    parentAgentId: null,
    provider: "codex",
    cwd: "/Users/eric/secret-repo",
    title: "Secret title never saved",
    background: false,
    metadata: {},
  };
  const parentLive = {
    id: "parent-agent-1",
    workspaceId: "ws-proj-alpha",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId: "sess-p1" },
    lastUsage: { inputTokens: 8000, outputTokens: 400 },
  };

  // Turn 1: Single-skill Codex cat SKILL.md + dispatch calls
  controller.handleTurnBefore(parentHookAgent, "t-single");
  clock += 3000;
  await controller.handleTurnAfter(
    parentHookAgent,
    "t-single",
    { kind: "completed" },
    mockPaseo(
      [
        {
          id: "e1",
          turnId: "t-single",
          item: {
            type: "tool_call",
            name: "exec_command",
            status: "completed",
            detail: {
              type: "unknown",
              input: { cmd: "cat /Users/eric/.agents/skills/diff-review/SKILL.md" },
              output: "SECRET_SKILL_BODY_DO_NOT_SAVE ".repeat(20),
            },
          },
        },
        {
          id: "e2",
          turnId: "t-single",
          item: { type: "tool_call", name: "mcp__paseo__create_agent", status: "completed", detail: { type: "unknown" } },
        },
        {
          id: "e3",
          turnId: "t-single",
          item: { type: "tool_call", name: "mcp__paseo__send_agent_prompt", status: "completed", detail: { type: "unknown" } },
        },
      ],
      parentLive,
    ),
  );

  // Turn 2: Multi-skill (explicit /alpha + read beta/SKILL.md) -> shared ONCE
  controller.handleTurnBefore(parentHookAgent, "t-multi");
  clock += 2000;
  await controller.handleTurnAfter(
    parentHookAgent,
    "t-multi",
    { kind: "completed" },
    mockPaseo(
      [
        { id: "m1", turnId: "t-multi", item: { type: "user_message", text: "/alpha run checks" } },
        {
          id: "m2",
          turnId: "t-multi",
          item: {
            type: "tool_call",
            name: "read_file",
            status: "completed",
            detail: { type: "read", filePath: "/Users/eric/.agents/skills/beta/SKILL.md", content: "Beta content" },
          },
        },
      ],
      parentLive,
      [{ name: "alpha" }],
    ),
  );

  // Turn 3: No-skill failed child agent turn (generic failure must NOT count as retry!)
  const childHookAgent = { ...parentHookAgent, id: "child-agent-1", parentAgentId: "parent-agent-1" };
  const childLive = { ...parentLive, id: "child-agent-1", parentAgentId: "parent-agent-1", persistence: { sessionId: "sess-c1" } };
  controller.handleTurnBefore(childHookAgent, "t-child-fail");
  clock += 1000;
  await controller.handleTurnAfter(
    childHookAgent,
    "t-child-fail",
    { kind: "failed", error: { message: "generic timeout" } },
    mockPaseo(
      [{ id: "c1", turnId: "t-child-fail", item: { type: "user_message", text: "plain question without skills" } }],
      childLive,
    ),
  );

  await controller.flush();

  const weekData = await controller.store.queryWeekData("2026-W50");
  assert.equal(weekData.skillBuckets.singleSkillTurns, 1);
  assert.equal(weekData.skillBuckets.sharedTurns, 1);
  assert.equal(weekData.skillBuckets.unassignedTurns, 1);
  assert.equal(weekData.totals.retryCount, 0); // generic failure did NOT count as retry
  assert.equal(weekData.dispatch.createAgentCalls, 1);
  assert.equal(weekData.dispatch.sendPromptCalls, 1);
  assert.equal(weekData.dispatch.followUpSharePct, 50);
  assert.equal(weekData.dispatch.activeChildAgentsCount, 1);
  assert.equal(weekData.dispatch.singleTurnChildAgentsCount, 1);

  const built = buildWeeklyReport(weekData);
  assert.match(built.markdown, /## 7\. Skill & Workflow Analysis/);
  assert.match(built.markdown, /diff-review/);
  assert.match(built.markdown, /alpha \+ beta/);
  assert.match(built.markdown, /### Observed Paseo Dispatch & Subagent Signals/);
  assert.match(built.markdown, /observed follow-up share=50\.0%/);
  assert.match(built.markdown, /single-turn child agents=1/);
  // Privacy check: no raw command, content, path, or title leaked
  for (const forbidden of ["SECRET_SKILL_BODY_DO_NOT_SAVE", "/Users/eric/.agents/skills", "Secret title never saved"]) {
    assert.equal(built.markdown.includes(forbidden), false, `Report leaked: ${forbidden}`);
  }
});

test("safety regressions: exclusion invalidates stale reports, delete preserves non-owned .md, resets consent & cutoff prevents replay, late boot catches up", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-safety-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T10:00:00+08:00"); // 2026-W50
  const store = createAnalyticsStore({ directory: dir, now: () => clock });
  t.after(() => store.close());
  await store.grantConsent(true);

  await store.upsertUsageUnits([
    {
      rawUnitId: "u-1",
      rawSessionId: "s-1",
      rawWorkspaceId: "ws-1",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock + 1000,
      inputTokens: 1000,
      cacheReadTokens: 200,
      cacheWriteTokens: null,
      nonReadInputTokens: 800,
      outputTokens: 100,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);

  // Late-boot catchup on Tuesday 14:00 UTC+8 generates 2026-W50
  clock = Date.parse("2026-12-15T14:00:00+08:00");
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, { store, roots: {}, now: () => clock, disableTimers: true });
  const caughtUp = await controller.checkWeeklyCatchup();
  assert.ok(caughtUp);
  assert.equal(caughtUp.weekId, "2026-W50");
  assert.equal(existsSync(caughtUp.filePath), true);

  // Place a non-owned .md file inside reports/ — must NEVER be deleted by exclusion or deleteAllData!
  const userNotePath = join(store.paths.reportsDir, "my-personal-notes.md");
  writeFileSync(userNotePath, "# Keep me\n", "utf8");

  // Excluding workspace is prospective: previously authorized 2026-W50 report and user notes are preserved!
  await store.excludeWorkspace("ws-1");
  assert.equal(existsSync(caughtUp.filePath), true);
  assert.equal(existsSync(userNotePath), true);

  // deleteAllData removes ONLY owned YYYY-Www.md reports, preserves personal .md AND preserves workspace exclusions,
  // resets consent to false, and advances cutoff_at so pre-delete units cannot replay even after new consent!
  const deleteTime = clock + 60_000;
  clock = deleteTime;
  await store.deleteAllData();

  assert.equal(existsSync(userNotePath), true);
  assert.equal(existsSync(join(store.paths.reportsDir, "2026-W50.md")), false);
  const stAfterDel = await store.getStatus("ws-1");
  assert.equal(stAfterDel.consentGranted, false);
  assert.equal(stAfterDel.recordingState, "disabled");
  assert.equal(stAfterDel.workspaceStatus.excluded, true);
  assert.equal(stAfterDel.counts.excludedWorkspaces, 1);

  // Re-grant consent later: ws-1 is STILL excluded and pre-delete units are rejected by cutoff_at!
  clock = deleteTime + 120_000;
  await store.grantConsent(true);
  const replayed = await store.upsertUsageUnits([
    {
      rawUnitId: "u-replay-pre-delete",
      rawSessionId: "s-1",
      rawWorkspaceId: "ws-other",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: deleteTime - 10_000,
      inputTokens: 9999,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 9999,
      outputTokens: 500,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: false,
      source: "provider_reconcile",
      coverage: "complete",
    },
  ]);
  assert.equal(replayed, 0);
});

test("reviewer regressions: multi-interval exclusions, mapped session immunity, unmapped recovery after re-include, >2MiB incremental cursor, and queue overflow coverage gap", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-reviewer-"));
  const codexRoot = join(dir, "codex");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-10T10:00:00+08:00"); // 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  // 1. Multi-interval exclusions: exclude -> include -> exclude -> include twice
  const tExcl1 = clock + 10_000;
  clock = tExcl1;
  await controller.store.excludeWorkspace("ws-alpha");
  const tIncl1 = clock + 20_000;
  clock = tIncl1;
  await controller.store.includeWorkspace("ws-alpha");
  const tExcl2 = clock + 20_000;
  clock = tExcl2;
  await controller.store.excludeWorkspace("ws-alpha");
  const tIncl2 = clock + 20_000;
  clock = tIncl2;
  await controller.store.includeWorkspace("ws-alpha");

  const makeUnit = (id, ws, ts, sess = "s-alpha") => ({
    rawUnitId: id,
    rawSessionId: sess,
    rawWorkspaceId: ws,
    provider: "codex",
    model: "gpt-5.4",
    timestampMs: ts,
    inputTokens: 500,
    cacheReadTokens: 100,
    cacheWriteTokens: null,
    nonReadInputTokens: 400,
    outputTokens: 50,
    reasoningTokens: null,
    reportedCostUsd: null,
    provisional: false,
    source: "provider_reconcile",
    coverage: "complete",
  });

  // Timestamps in BOTH past exclusion intervals must remain blocked (no backfill!), while post-include2 is allowed!
  const w1 = await controller.store.upsertUsageUnits([
    makeUnit("u-excl-1", "ws-alpha", tExcl1 + 5_000),
    makeUnit("u-excl-2", "ws-alpha", tExcl2 + 5_000),
    makeUnit("u-after-incl-2", "ws-alpha", tIncl2 + 5_000),
  ]);
  assert.equal(w1, 1);

  // 2. While ws-alpha is actively excluded again:
  //    - Known eligible Paseo session in ws-beta STILL syncs even with rawWorkspaceId=null (mapped session -> workspace_key, never demoted!)
  //    - Unmapped standalone CLI unit during active exclusion is skipped & surfaces coverage gap
  //    - After ws-alpha is re-included, future unmapped standalone CLI unit syncs again!
  clock = tIncl2 + 20_000;
  await controller.store.upsertSession({
    rawSessionId: "sess-beta-mapped",
    rawWorkspaceId: "ws-beta",
    agentRole: "parent",
    isBackground: false,
    provider: "codex",
    model: "gpt-5.4",
    sourceKind: "paseo",
    activityMs: clock,
    coverage: "complete",
    provisional: false,
  });

  clock += 10_000;
  await controller.store.excludeWorkspace("ws-alpha");
  const duringActiveExcl = clock + 5_000;

  // Mapped session in ws-beta with rawWorkspaceId=null MUST succeed!
  const mappedBeta = await controller.store.upsertUsageUnits([
    makeUnit("u-beta-cli", null, duringActiveExcl, "sess-beta-mapped"),
  ]);
  assert.equal(mappedBeta, 1);

  // Truly unmapped standalone session during active exclusion MUST fail closed!
  const unmappedSkipped = await controller.store.upsertUsageUnits([
    makeUnit("u-unmapped-skip", null, duringActiveExcl, "sess-unknown-cli"),
  ]);
  assert.equal(unmappedSkipped, 0);

  // Re-include ws-alpha -> future unmapped standalone CLI unit syncs again!
  clock += 20_000;
  await controller.store.includeWorkspace("ws-alpha");
  const unmappedAfter = await controller.store.upsertUsageUnits([
    makeUnit("u-unmapped-ok", null, clock + 5_000, "sess-unknown-cli"),
  ]);
  assert.equal(unmappedAfter, 1);

  // 3. >2 MiB incremental live-turn log cursor advances past 2 MiB without rescanning from offset 0
  const bigSessionId = "44444444-5555-6666-7777-888888888888";
  const bigFile = join(codexRoot, `rollout-2026-12-10T10-00-00-${bigSessionId}.jsonl`);
  const fillerLine = JSON.stringify({ type: "response_item", payload: { text: "x".repeat(4000) } }) + "\n";
  // ~2.2 MiB of filler lines before the final token_count unit
  writeFileSync(bigFile, fillerLine.repeat(580), "utf8");
  const tailTs = clock + 15_000;
  const tailLines =
    JSON.stringify({ type: "turn_context", timestamp: new Date(tailTs).toISOString(), payload: { model: "gpt-5.4", turn_id: "t-big-2" } }) +
    "\n" +
    JSON.stringify({
      type: "event_msg",
      timestamp: new Date(tailTs).toISOString(),
      payload: {
        type: "token_count",
        info: {
          total_token_usage: { input_tokens: 7777, cached_input_tokens: 2000, output_tokens: 333, reasoning_output_tokens: 0 },
          last_token_usage: { input_tokens: 7777, cached_input_tokens: 2000, output_tokens: 333, reasoning_output_tokens: 0 },
        },
      },
    }) +
    "\n";
  writeFileSync(bigFile, fillerLine.repeat(580) + tailLines, "utf8");

  const bigHookAgent = {
    id: "agent-big",
    workspaceId: "ws-beta",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: {},
  };
  const bigLiveAgent = {
    id: "agent-big",
    workspaceId: "ws-beta",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId: bigSessionId },
    lastUsage: null,
  };
  const bigPaseo = {
    agents: {
      ref: () => ({
        current: () => bigLiveAgent,
        refresh: async () => {},
        commands: async () => [],
        timeline: { refetch: async () => ({ entries: [] }) },
      }),
    },
  };

  // Turn 1 reads first 2 MiB chunk (truncated), Turn 2 advances from saved offset and captures the tail unit!
  clock = tailTs + 1000;
  controller.handleTurnBefore(bigHookAgent, "t-big-1");
  await controller.handleTurnAfter(bigHookAgent, "t-big-1", { kind: "completed" }, bigPaseo);
  controller.handleTurnBefore(bigHookAgent, "t-big-2");
  await controller.handleTurnAfter(bigHookAgent, "t-big-2", { kind: "completed" }, bigPaseo);
  await controller.flush();

  // 4. Queue overflow coverage gap surfaces honestly in week data & report
  await controller.store.recordCoverageGap("queue_overflow", 3, clock);
  const weekData = await controller.store.queryWeekData("2026-W50");
  assert.ok(weekData.totals.inputTokens >= 7777, "Tail unit past 2 MiB must be captured via incremental live cursor");
  assert.equal(weekData.coverage.turnCoverage, "partial");
  assert.ok(weekData.coverage.cutoffNotes.some((n) => n.includes("queue overflow")));
  assert.ok(weekData.coverage.cutoffNotes.some((n) => n.includes("unmapped standalone CLI")));
});

test("accounting regression: live_hook lastUsage never double-counts with delayed native reconcile and untagged units do not bind to latest skill", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-acct-reg-"));
  const codexRoot = join(dir, "codex");
  mkdirSync(codexRoot, { recursive: true });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-08T12:00:00+08:00"); // 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: join(dir, "store") },
    roots: { codex: codexRoot },
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const sessionId = "33333333-4444-5555-6666-777777777777";
  const hookAgent = {
    id: "agent-acct-1",
    workspaceId: "ws-acct-1",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: { skill: "diff-review" },
  };
  const liveAgent = {
    id: "agent-acct-1",
    workspaceId: "ws-acct-1",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId },
    // lastUsage present BEFORE native JSONL file exists on disk
    lastUsage: { inputTokens: 1500, outputTokens: 200, contextWindowUsedTokens: 1500, contextWindowMaxTokens: 200000 },
  };
  const mockPaseo = {
    agents: {
      ref: () => ({
        current: () => liveAgent,
        refresh: async () => {},
        commands: async () => [],
        timeline: { refetch: async () => ({ entries: [
          { id: "event-1", turnId: "turn-latest", item: { type: "user_message", text: "review" } },
        ] }) },
      }),
    },
  };

  // Turn completes while native log is not yet flushed -> lastUsage must NOT enter usage_units
  controller.handleTurnBefore(hookAgent, "turn-latest");
  clock += 5_000;
  await controller.handleTurnAfter(hookAgent, "turn-latest", { kind: "completed" }, mockPaseo);
  await controller.flush();

  const beforeNative = await controller.store.queryWeekData("2026-W50");
  assert.equal(beforeNative.totals.unitCount, 0);
  assert.equal(beforeNative.totals.inputTokens, null);

  // Direct store guard: explicit live_hook unit is also rejected from usage_units
  const liveHookWritten = await controller.store.upsertUsageUnits([
    {
      rawUnitId: "live_hook:should-be-ignored",
      rawSessionId: sessionId,
      rawWorkspaceId: "ws-acct-1",
      rawTurnId: "turn-latest",
      provider: "codex",
      model: "gpt-5.4",
      timestampMs: clock,
      inputTokens: 1500,
      cacheReadTokens: 0,
      cacheWriteTokens: null,
      nonReadInputTokens: 1500,
      outputTokens: 200,
      reasoningTokens: null,
      reportedCostUsd: null,
      provisional: true,
      source: "live_hook",
      coverage: "partial",
    },
  ]);
  assert.equal(liveHookWritten, 0);

  // Delayed native Codex log appears WITHOUT turn_id (untagged unit) -> counted ONCE (1500/200, NOT 3000/400)
  // and NOT falsely attributed to the latest turn's skill ("diff-review")!
  const logFile = join(codexRoot, `rollout-2026-12-08T12-00-00-${sessionId}.jsonl`);
  writeFileSync(
    logFile,
    [
      JSON.stringify({ type: "turn_context", timestamp: new Date(clock + 1000).toISOString(), payload: { model: "gpt-5.4" } }),
      JSON.stringify({
        type: "event_msg",
        timestamp: new Date(clock + 1000).toISOString(),
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1500, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 },
            last_token_usage: { input_tokens: 1500, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0 },
          },
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  // Reconcile native log + trigger another turn read against the same file -> still exactly 1500/200!
  await controller.runBackgroundReconcile();
  await controller.flush();

  const afterNative = await controller.store.queryWeekData("2026-W50");
  assert.equal(afterNative.totals.unitCount, 1);
  assert.equal(afterNative.totals.inputTokens, 1500);
  assert.equal(afterNative.totals.outputTokens, 200);

  // Untagged native unit must NOT be aligned to "diff-review" single-skill turn
  const diffSkill = afterNative.skills.find((s) => s.skillSlug === "diff-review");
  assert.ok(diffSkill);
  assert.equal(diffSkill.alignedSingleSkillTurns, 0);
  assert.equal(diffSkill.medianAlignedInputTokens, null);

  // A subsequent native record has a real turn id. Only its deltas belong to this skill.
  require("node:fs").appendFileSync(logFile, [
    { type: "turn_context", payload: { model: "gpt-5.4", turn_id: "turn-latest" } },
    { type: "event_msg", timestamp: new Date(clock + 2000).toISOString(), payload: {
      type: "token_count", info: {
        total_token_usage: { input_tokens: 1600, cached_input_tokens: 0, output_tokens: 220 },
        last_token_usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 },
      },
    } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  await controller.runBackgroundReconcile();
  const perf = await controller.store.querySkillPerformance("2026-W50");
  assert.equal(perf.summary.rows.find(r => r.method === "exact")?.inputTokens, 100);
  assert.equal(perf.trends.find(r => r.method === "exact")?.weeks.at(-1).totalTokens.p50, 120);
});

test("context composition records disjoint per-category visible estimates, preserves unknown on missing timeline, and avoids double-summing SKILL.md load", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "analytics-ctx-comp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let clock = Date.parse("2026-12-09T10:00:00+08:00"); // 2026-W50
  const ac = new AbortController();
  const controller = createAnalyticsController(ac.signal, {
    storeOptions: { directory: dir },
    roots: {},
    now: () => clock,
    disableTimers: true,
  });
  t.after(() => controller.stop());
  await controller.store.grantConsent(true);

  const hookAgent = {
    id: "agent-ctx-1",
    workspaceId: "ws-ctx-1",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: null,
    background: false,
    metadata: {},
  };
  const liveAgent = {
    id: "agent-ctx-1",
    workspaceId: "ws-ctx-1",
    parentAgentId: null,
    provider: "codex/gpt-5.4",
    model: "gpt-5.4",
    persistence: { sessionId: "sess-ctx-1" },
    lastUsage: null,
  };
  const makePaseo = (entries) => ({
    agents: {
      ref: () => ({
        current: () => liveAgent,
        refresh: async () => {},
        commands: async () => [],
        timeline: { refetch: async () => ({ entries }) },
      }),
    },
  });

  // Turn 1: Observed timeline with user, reasoning, assistant, tools (including SKILL.md read), MCP, and todo
  controller.handleTurnBefore(hookAgent, "turn-ctx-1");
  clock += 1_000;
  await controller.handleTurnAfter(
    hookAgent,
    "turn-ctx-1",
    { kind: "completed" },
    makePaseo([
      { id: "u1", turnId: "turn-ctx-1", item: { type: "user_message", text: "Please inspect this module carefully." } },
      { id: "r1", turnId: "turn-ctx-1", item: { type: "reasoning", text: "Thinking through the structure step by step." } },
      {
        id: "t1",
        turnId: "turn-ctx-1",
        item: {
          type: "tool_call",
          name: "read_file",
          status: "completed",
          detail: { type: "read", filePath: "/Users/eric/.agents/skills/pr-review/SKILL.md", content: "Skill guidance body. ".repeat(30) },
        },
      },
      {
        id: "m1",
        turnId: "turn-ctx-1",
        item: {
          type: "tool_call",
          name: "wiki_search",
          mcp: { server: "dash", tool: "wiki_search" },
          status: "completed",
          detail: { type: "unknown", input: { query: "token analytics" }, output: "Wiki result text. ".repeat(15) },
        },
      },
      { id: "td1", turnId: "turn-ctx-1", item: { type: "todo", items: [{ text: "Verify context composition" }] } },
      { id: "a1", turnId: "turn-ctx-1", item: { type: "assistant_message", text: "Here is the summary of findings." } },
    ]),
  );

  // Turn 2: Missing timeline (null turnId) -> must stay NULL/unknown, counted in missingTimelineTurnsCount
  controller.handleTurnBefore(hookAgent, null);
  clock += 5_000;
  await controller.handleTurnAfter(hookAgent, null, { kind: "completed" }, makePaseo([]));
  await controller.flush();

  const weekData = await controller.store.queryWeekData("2026-W50");
  const cc = weekData.contextComposition;
  assert.ok(cc);
  assert.equal(cc.observedTurnsCount, 1);
  assert.equal(cc.missingTimelineTurnsCount, 1);
  assert.ok(cc.totalVisibleTokensEst > 0);
  assert.ok(cc.skillLoadTokensEstSeparate > 0);

  // Disjoint categories must sum exactly to totalVisibleTokensEst (SKILL.md load NOT double-summed!)
  const sumCategories = cc.categories.reduce((acc, c) => acc + c.estimatedTokens, 0);
  assert.equal(sumCategories, cc.totalVisibleTokensEst);

  const toolsCat = cc.categories.find((c) => c.category === "tools");
  const mcpCat = cc.categories.find((c) => c.category === "mcp");
  assert.ok(toolsCat && toolsCat.argTokensEst !== null && toolsCat.resultTokensEst !== null);
  assert.ok(mcpCat && mcpCat.argTokensEst !== null && mcpCat.resultTokensEst !== null);

  const built = buildWeeklyReport(weekData);
  assert.match(built.markdown, /### Context Composition \(Observed Turn Estimates\)/);
  assert.match(built.markdown, /missing timeline \(unknown\)=1 turn\(s\)/);
  assert.match(built.markdown, /never double-summed/);
  assert.match(built.markdown, /Tool calls/);
  assert.match(built.markdown, /MCP tools/);
});

test("conflicting SKILL.md reads within one turn cannot identify an observed version", () => {
  const observe = (...contents) => extractTurnSkillEvidence(
    contents.map(content => ({
      item: { type: "tool_call", name: "Read", detail: { type: "read", filePath: "/skills/alpha/SKILL.md", content } },
    })),
    { fingerprintFn: text => text === "v1" ? "aaaaaaaaaaaa" : "bbbbbbbbbbbb" },
  ).observations[0];
  assert.equal(observe("v1", "v1").versionFingerprint, "aaaaaaaaaaaa");
  const conflict = observe("v1", "v2", "v1");
  assert.equal(conflict.readCount, 3);
  assert.equal(conflict.versionFingerprint, null);
});

test("unavailable skill read output propagates through single and repeated observations", () => {
  const observe = (...outputs) => extractTurnSkillEvidence(outputs.map(output => ({ item: {
    type: "tool_call", name: "exec_command", status: "completed",
    detail: { type: "unknown", input: { cmd: "cat /skills/alpha/SKILL.md" }, output },
  }})));
  assert.equal(observe().totalSkillLoadTokensEst, 0);
  for (const row of [observe(null), observe("known", null), observe(null, "known")]) {
    assert.equal(row.observations[0].loadTokensEst, null);
    assert.equal(row.totalSkillLoadTokensEst, null);
  }
});
