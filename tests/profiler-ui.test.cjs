const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { dirname, resolve } = require("node:path");
const { runInNewContext } = require("node:vm");
const ts = require("typescript");

function loadClientModule(relativePath, overrides = {}) {
  const cache = new Map();
  const load = (filePath) => {
    if (cache.has(filePath)) return cache.get(filePath);
    const output = ts.transpileModule(readFileSync(filePath, "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    const exports = {};
    cache.set(filePath, exports);
    runInNewContext(output, {
      exports,
      console,
      require(id) {
        if (id in overrides) return overrides[id];
        if (id === "react") {
          return {
            useEffect: (effect) => effect(),
            useState: (init) => [typeof init === "function" ? init() : init, () => {}],
            useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
          };
        }
        if (id === "react-native") return { Pressable: "Pressable", Text: "Text", View: "View" };
        if (id === "@getpaseo/plugin/client/react-native") {
          return { ScrollView: "ScrollView", TextInput: "TextInput", copyText: async () => {} };
        }
        if (id === "@getpaseo/plugin/client") {
          return {
            useAgent: (_id, selector) =>
              selector
                ? selector({
                    provider: "codex/gpt-6-sol",
                    model: "gpt-6-sol",
                    status: "idle",
                    lastActivityAt: "2026-12-16T14:00:00.000Z",
                  })
                : null,
            usePaseo: () => ({
              providers: { listUsage: async () => ({}), listAvailable: async () => ({ providers: [] }), listModels: async () => ({ models: [] }) },
              agents: { ref: () => ({}) },
              workspaces: { ref: () => ({}) },
            }),
            useRpc: () => () => ({}),
          };
        }
        if (id === "@tanstack/react-query") {
          return { useQuery: () => ({ isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined }) };
        }
        if (id.startsWith("../shared/")) return require(`../.test-build/shared/${id.split("/").at(-1)}.js`);
        if (id.startsWith("./")) return load(resolve(dirname(filePath), `${id}.tsx`));
        return require(id);
      },
    });
    return exports;
  };
  return load(resolve(__dirname, "..", relativePath));
}

const theme = {
  colors: {
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#09f",
    accentForeground: "#000",
    surface1: "#111",
    surface2: "#222",
    border: "#333",
    statusWarning: "#fa0",
    statusDanger: "#f44",
  },
};

function makeProps(compact = false, agentId = "agent-1") {
  return {
    context: "agent",
    agentId,
    workspaceId: "ws-1",
    host: { id: "host-1", label: "Local" },
    theme,
    layout: { compact, platform: "web" },
    close: () => {},
  };
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (typeof node === "object") {
    if (typeof node.type === "function") return collectText(node.type(node.props), out);
    if (node.type === "Text") {
      out.push(collectText(node.props?.children, []).join(""));
      return out;
    }
    collectText(node.props?.children, out);
  }
  return out;
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out);
    return out;
  }
  if (typeof node.type === "function") {
    return findElements(node.type(node.props), predicate, out);
  }
  if (predicate(node)) out.push(node);
  findElements(node.props?.children, predicate, out);
  return out;
}

function makeMetric(value, overrides = {}) {
  return {
    value,
    unit: "tokens",
    source: "native_log",
    scope: "session",
    asOf: "2026-12-16T14:00:00.000Z",
    quality: value === null ? "unknown" : "reported",
    coverage: value === null ? "unavailable" : "complete",
    reason: null,
    provisional: false,
    diagnosticFlags: [],
    ...overrides,
  };
}

function makeSampleSnapshot(overrides = {}) {
  return {
    snapshotId: "snap-1",
    schemaVersion: 1,
    ruleVersion: "2026-12-16.1",
    agentId: "agent-1",
    view: "overview",
    scope: "current_segment",
    asOf: "2026-12-16T14:00:00.000Z",
    asOfHkt: "2026-12-16 22:00:00 UTC+8",
    capabilities: {
      window: { status: "available", source: "acp_usage", verified: true, provisional: false, reason: null },
      nativeUsage: { status: "available", source: "native_log", verified: true, provisional: false, reason: null },
      timeline: { status: "available", source: "timeline", verified: true, provisional: false, reason: null },
      commands: { status: "available", source: "commands", verified: true, provisional: false, reason: null },
      persistence: { status: "available", source: "private_store", verified: true, provisional: false, reason: null },
    },
    coverage: {
      status: "complete",
      scannedItems: 42,
      maxItems: 1000,
      truncated: false,
      missingSummary: false,
      unknownBoundary: false,
      incompletePages: false,
      compactionsCount: 1,
      observedUnits: 4,
      coveredUnits: 4,
      missingIntervals: 0,
    },
    warnings: [],
    overview: {
      window: {
        used: makeMetric(25_000, { source: "acp_usage", scope: "window" }),
        max: makeMetric(100_000, { source: "acp_usage", scope: "window" }),
        utilizationPct: makeMetric(25, { unit: "percent", source: "derived", scope: "window", quality: "derived" }),
        stale: false,
        staleReason: null,
        visibleEstimateFallback: makeMetric(12_000, { source: "timeline", scope: "segment", quality: "estimated" }),
        asOf: "2026-12-16T14:00:00.000Z",
      },
      lastTurnOutput: makeMetric(420, { scope: "turn" }),
      sessionOutput: makeMetric(1_680, { scope: "session" }),
      topFinding: {
        id: "find-dup-1",
        ruleId: "duplicate_read",
        ruleVersion: "2026-12-16.1",
        scope: "current_segment",
        confidence: "high",
        measured: true,
        affectedTokens: 10_000,
        overlapTokens: 10_000,
        matchedCount: 2,
        evidenceIds: ["ev-1", "ev-2", "ev-3"],
        affectedSpanIds: ["sp-2", "sp-3"],
        firstEventId: "ev-1",
        repeatedEventIds: ["ev-2", "ev-3"],
        toolName: "read",
        skillName: "paseo-plugin",
        turnId: "turn-2",
        title: "Repeated SKILL.md read",
        reason: "Identical complete read repeated twice in same segment.",
        limitations: ["No rule infers the model ignored content."],
        suggestedAction: "Reuse earlier read or request targeted line ranges.",
      },
      model: "gpt-6-sol",
      provider: "codex",
      asOf: "2026-12-16T14:00:00.000Z",
      asOfHkt: "2026-12-16 22:00:00 UTC+8",
    },
    context: {
      scope: "current_segment",
      totalEstimatedTokens: 18_500,
      catalogEstimatedTokens: 900,
      reportedMinusVisible: { value: 6_500, aligned: true, negativeWarning: false, reason: null },
      skippedBinaryCount: 1,
      skippedModalityCount: 0,
      partialSpanCount: 1,
      unknownResultCount: 0,
      categories: [
        {
          category: "tool_file",
          label: "File tool results",
          tokens: 15_000,
          spanCount: 3,
          sharePct: 81.1,
          partialCount: 0,
          tools: [
            { name: "read", transport: "builtin", tokens: 15_000, spanCount: 3, sharePct: 81.1, eventIds: ["ev-1", "ev-2"] },
          ],
          eventIds: ["ev-1", "ev-2", "ev-3"],
        },
        {
          category: "rules",
          label: "User & project rules",
          tokens: 3_500,
          spanCount: 1,
          sharePct: 18.9,
          partialCount: 0,
          tools: [],
          eventIds: ["ev-rule-1"],
        },
      ],
      skills: [
        {
          name: "paseo-plugin",
          available: true,
          invoked: true,
          read: true,
          injected: false,
          metadataTokens: 120,
          readBodyTokens: 5_000,
          injectedBodyTokens: null,
          readCount: 3,
          transport: "mcp",
        },
      ],
      compaction: {
        count: 1,
        failedCount: 1,
        pendingCount: 0,
        currentSegmentIndex: 1,
        missingSummary: false,
        unknownBoundary: false,
      },
      heuristicNote: "ceil(UTF-16 code units / 4); empty = 0.",
    },
    consumption: {
      sessionTotals: {
        input: makeMetric(160),
        cacheRead: makeMetric(90),
        nonReadInput: makeMetric(70),
        cacheWrite: makeMetric(0),
        output: makeMetric(32),
        reasoning: makeMetric(12),
        nonReasoningOutput: makeMetric(20),
        reasoningIncludedInOutput: true,
        totalCostUsd: makeMetric(0.0123, { unit: "usd", scope: "session" }),
        totalInputPlusOutput: makeMetric(192),
        isPartialSubtotal: true,
        coveredUnits: 3,
        observedUnits: 4,
        missingIntervals: 1,
      },
      unassignedSubtotal: {
        input: makeMetric(40, { scope: "unknown" }),
        cacheRead: makeMetric(0, { scope: "unknown" }),
        nonReadInput: makeMetric(40, { scope: "unknown" }),
        cacheWrite: makeMetric(null, { scope: "unknown" }),
        output: makeMetric(10, { scope: "unknown" }),
        reasoning: makeMetric(null, { scope: "unknown" }),
        nonReasoningOutput: makeMetric(null, { scope: "unknown" }),
        reasoningIncludedInOutput: null,
        totalCostUsd: makeMetric(null, { unit: "usd", scope: "unknown" }),
        totalInputPlusOutput: makeMetric(50, { scope: "unknown" }),
        isPartialSubtotal: false,
        coveredUnits: 1,
        observedUnits: 1,
        missingIntervals: 0,
      },
      byModel: [
        {
          model: "gpt-6-sol",
          provisional: false,
          totals: {
            input: makeMetric(160),
            cacheRead: makeMetric(90),
            nonReadInput: makeMetric(70),
            cacheWrite: makeMetric(0),
            output: makeMetric(32),
            reasoning: makeMetric(12),
            nonReasoningOutput: makeMetric(20),
            reasoningIncludedInOutput: true,
            totalCostUsd: makeMetric(0.0123, { unit: "usd" }),
            totalInputPlusOutput: makeMetric(192),
            isPartialSubtotal: false,
            coveredUnits: 3,
            observedUnits: 3,
            missingIntervals: 0,
          },
        },
      ],
      byTurn: [
        {
          turnId: "turn-1",
          label: "Turn 1",
          inferred: false,
          startedAt: "2026-12-16T13:50:00.000Z",
          endedAt: "2026-12-16T13:51:00.000Z",
          totals: {
            input: makeMetric(100, { scope: "turn" }),
            cacheRead: makeMetric(60, { scope: "turn" }),
            nonReadInput: makeMetric(40, { scope: "turn" }),
            cacheWrite: makeMetric(null, { scope: "turn" }),
            output: makeMetric(20, { scope: "turn" }),
            reasoning: makeMetric(8, { scope: "turn" }),
            nonReasoningOutput: makeMetric(12, { scope: "turn" }),
            reasoningIncludedInOutput: true,
            totalCostUsd: makeMetric(null, { unit: "usd", scope: "turn" }),
            totalInputPlusOutput: makeMetric(120, { scope: "turn" }),
            isPartialSubtotal: false,
            coveredUnits: 1,
            observedUnits: 1,
            missingIntervals: 0,
          },
        },
      ],
      visibleOutputEstimate: {
        toolArgumentsTokens: 110,
        assistantRepliesTokens: 320,
        reasoningTokens: 80,
        totalTokens: 510,
      },
      sourceStatus: "available",
      parserVersion: "1.0.0",
      verified: true,
      provisional: false,
      unitCount: 4,
      warnings: [],
    },
    waste: {
      ruleVersion: "2026-12-16.1",
      headlineUnionTokens: 15_000,
      measuredFindings: [
        {
          id: "find-dup-1",
          ruleId: "duplicate_read",
          ruleVersion: "2026-12-16.1",
          scope: "current_segment",
          confidence: "high",
          measured: true,
          affectedTokens: 10_000,
          overlapTokens: 10_000,
          matchedCount: 2,
          evidenceIds: ["ev-1", "ev-2", "ev-3"],
          affectedSpanIds: ["sp-2", "sp-3"],
          firstEventId: "ev-1",
          repeatedEventIds: ["ev-2", "ev-3"],
          toolName: "read",
          skillName: "paseo-plugin",
          turnId: "turn-2",
          title: "Repeated SKILL.md read",
          reason: "Identical complete read repeated twice in same segment.",
          limitations: ["Does not assume the model ignored prior reads."],
          suggestedAction: "Reuse earlier read or request targeted line ranges.",
        },
        {
          id: "find-large-1",
          ruleId: "large_result",
          ruleVersion: "2026-12-16.1",
          scope: "current_segment",
          confidence: "medium",
          measured: true,
          affectedTokens: 15_000,
          overlapTokens: 10_000,
          matchedCount: 3,
          evidenceIds: ["ev-1", "ev-2", "ev-3"],
          affectedSpanIds: ["sp-1", "sp-2", "sp-3"],
          firstEventId: "ev-1",
          repeatedEventIds: ["ev-2", "ev-3"],
          toolName: "read",
          skillName: null,
          turnId: "turn-2",
          title: "Large read output >= 4,096 tokens",
          reason: "Three 5K-token read outputs.",
          limitations: ["Lower-bound if truncated."],
          suggestedAction: "Project or filter output locally.",
        },
      ],
      unmeasuredFindings: [
        {
          id: "find-pressure-1",
          ruleId: "context_pressure",
          ruleVersion: "2026-12-16.1",
          scope: "scanned_history",
          confidence: "low",
          measured: false,
          affectedTokens: null,
          overlapTokens: 0,
          matchedCount: 2,
          evidenceIds: ["cmp-1", "cmp-2"],
          affectedSpanIds: [],
          firstEventId: "cmp-1",
          repeatedEventIds: ["cmp-2"],
          toolName: null,
          skillName: null,
          turnId: null,
          title: "Repeated compactions (2)",
          reason: "Two successful compactions in one task.",
          limitations: ["No causal attribution or savings number."],
          suggestedAction: "Inspect largest pre-compaction spans.",
        },
      ],
      totalFindings: 3,
    },
    automation: {
      optInEnabled: true,
      persistenceAvailable: true,
      windowDays: 30,
      sampledSessionCount: 4,
      incompleteHistory: false,
      localHints: [
        {
          id: "hint-1",
          kind: "filter",
          scope: "local_hint",
          signatureKey: "read:large",
          steps: [{ signature: "read(path, range)", toolFamily: "fs", operation: "read", slots: ["slot_1:path"], resultShape: "text" }],
          distinctSessions: 1,
          occurrenceCount: 2,
          medianCalls: 2,
          repeatedSpanTokens: 5_000,
          argumentTokens: 40,
          returnTokens: 10_000,
          confidence: "medium",
          hasStructuredDependency: false,
          proposedInputSlots: ["slot_1:path"],
          minimalResultFields: ["lineCount"],
          decisionsLeftToModel: ["Choose target slice"],
          reviewChecklist: ["Verify freshness"],
          missingCoverage: [],
          exampleEventIds: ["ev-1"],
        },
      ],
      recurringRecommendations: [
        {
          id: "rec-1",
          kind: "cli",
          scope: "recurring",
          signatureKey: "grep->read->stat",
          steps: [
            { signature: "grep(pattern)", toolFamily: "search", operation: "grep", slots: ["slot_1:pattern"], resultShape: "paths" },
            { signature: "read(slot_1)", toolFamily: "fs", operation: "read", slots: ["slot_1:path"], resultShape: "lines" },
          ],
          distinctSessions: 2,
          occurrenceCount: 3,
          medianCalls: 3,
          repeatedSpanTokens: 4_200,
          argumentTokens: 120,
          returnTokens: 4_080,
          confidence: "high",
          hasStructuredDependency: true,
          proposedInputSlots: ["slot_1:pattern"],
          minimalResultFields: ["matchLine", "symbol"],
          decisionsLeftToModel: ["Interpret whether refactor is needed"],
          reviewChecklist: ["Check permissions", "Check freshness", "Check error handling"],
          missingCoverage: [],
          exampleEventIds: ["ev-1", "ev-2"],
        },
      ],
      comparisons: [
        {
          id: "cmp-v1-v2",
          workspaceKey: "ws-key",
          taskClass: "bugfix",
          provider: "codex",
          model: "gpt-6-sol",
          scope: "session",
          workloadBand: "medium",
          baseline: {
            workflowVersion: "v1",
            taskClass: "bugfix",
            attempts: 6,
            successes: 5,
            failures: 1,
            excludedUnknown: 0,
            excludedIncomplete: 0,
            successRate: 5 / 6,
            tokensPerSuccess: makeMetric(120, { scope: "cohort", quality: "derived" }),
            inputPerSuccess: makeMetric(100, { scope: "cohort", quality: "derived" }),
            cacheReadPerSuccess: makeMetric(40, { scope: "cohort", quality: "derived" }),
            nonReadInputPerSuccess: makeMetric(60, { scope: "cohort", quality: "derived" }),
            outputPerSuccess: makeMetric(20, { scope: "cohort", quality: "derived" }),
            medianElapsedMs: 12000,
            medianRetries: 1,
            coveragePct: 100,
            costPerSuccess: null,
          },
          candidate: {
            workflowVersion: "v2",
            taskClass: "bugfix",
            attempts: 5,
            successes: 5,
            failures: 0,
            excludedUnknown: 0,
            excludedIncomplete: 0,
            successRate: 1,
            tokensPerSuccess: makeMetric(90, { scope: "cohort", quality: "derived" }),
            inputPerSuccess: makeMetric(75, { scope: "cohort", quality: "derived" }),
            cacheReadPerSuccess: makeMetric(35, { scope: "cohort", quality: "derived" }),
            nonReadInputPerSuccess: makeMetric(40, { scope: "cohort", quality: "derived" }),
            outputPerSuccess: makeMetric(15, { scope: "cohort", quality: "derived" }),
            medianElapsedMs: 9000,
            medianRetries: 0,
            coveragePct: 100,
            costPerSuccess: null,
          },
          reductionPct: 25,
          directionalLabel: "improved",
          endorsementWithheld: false,
          suppressionReasons: [],
          observationalNote: "Observational comparison across matched cohorts.",
        },
      ],
      taskLabels: [],
    },
    rows: [
      {
        kind: "span",
        span: {
          id: "ev-1",
          itemId: "item-1",
          turnId: "turn-1",
          segmentIndex: 1,
          category: "tool_file",
          origin: null,
          transport: "builtin",
          toolName: "read",
          skillName: "paseo-plugin",
          charCount: 20_000,
          estimatedTokens: 5_000,
          partial: false,
          clipped: false,
          isError: false,
          status: "completed",
          previewLabel: "read SKILL.md [1-200]",
        },
      },
    ],
    nextCursor: "cursor-page-2",
    totalRows: 25,
    ...overrides,
  };
}

test("interim adapter translates legacy breakdown + speed without fabricating zero session output", () => {
  const { adaptContextToProfileSnapshot } = loadClientModule("client/profiler-adapter.tsx");
  const snap = adaptContextToProfileSnapshot({
    agentId: "agent-1",
    providerSelection: "codex/gpt-6-sol",
    model: "gpt-6-sol",
    breakdown: {
      usedTokens: null,
      maxTokens: null,
      estimatedTokens: 4_000,
      itemCount: 12,
      truncated: false,
      parts: [{ part: "tools", tokens: 4_000, items: 2, sharePct: 100, inputTokens: 100, outputTokens: 3_900 }],
      topTools: [{ name: "read", tokens: 4_000, calls: 2, sharePct: 100, inputTokens: 100, outputTokens: 3_900 }],
      overheadTokens: null,
      skills: [],
      usedSkillsCount: 0,
      loadedSkillsCount: null,
      skillReads: 0,
      unmeasuredSkillReads: 0,
      skillContentTokens: 0,
      skillMetadataTokens: null,
      usedSkillMetadataTokens: null,
      skillsAvailable: false,
      fetchedAt: "2026-12-16T14:00:00.000Z",
    },
    speed: {
      status: "available",
      tokensPerSecond: 30,
      outputTokens: 350,
      elapsedMs: 11_600,
      ttftMs: 420,
      completedAt: "2026-12-16T14:00:00.000Z",
    },
  });
  assert.equal(snap.overview.lastTurnOutput.value, 350);
  assert.equal(snap.overview.sessionOutput.value, null);
  assert.equal(snap.overview.window.utilizationPct.value, null);
  assert.equal(snap.overview.window.visibleEstimateFallback.value, 4_000);
  assert.equal(snap.capabilities.nativeUsage.status, "unavailable");
  assert.equal(snap.context.categories[0].tools[0].name, "read");
  // M4 + L3: fallback omits uncollected waste/automation/consumption and never marks unknownBoundary aligned
  assert.equal(snap.consumption, undefined);
  assert.equal(snap.waste, undefined);
  assert.equal(snap.automation, undefined);
  assert.equal(snap.context.reportedMinusVisible.aligned, false);
  assert.equal(snap.context.reportedMinusVisible.value, null);
});

test("sidebar opens the requested Context breakdown with the native profiler", () => {
  const snapshot = makeSampleSnapshot({ view: "context" });
  const { ProfilerBody } = loadClientModule("client/context.tsx", {
    "@tanstack/react-query": {
      useQuery: () => ({ data: snapshot, isPending: false, isFetching: false, isError: false }),
    },
  });
  const tree = ProfilerBody({ ...makeProps(true, "agent-1"), initialView: "context" });
  const selected = findElements(tree, el =>
    el.props?.accessibilityRole === "tab" && el.props.accessibilityState?.selected);
  assert.deepEqual(selected.map(tab => tab.props.accessibilityLabel), ["Context view"]);
  assert.match(collectText(tree).join("\n"), /Visible composition/);
});

test("ProfilerBody opens Overview first for native profiler and inspects top finding into Waste", () => {
  const snapshot = makeSampleSnapshot();
  const capturedViews = [];
  const capturedFindings = [];
  let hookIdx = 0;

  const { ProfilerBody } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = hookIdx++;
        const val = typeof init === "function" ? init() : init;
        if (idx === 1) return [val, (next) => { capturedViews.push(next); }];
        if (idx === 5) return [val, (next) => { capturedFindings.push(next); }];
        return [val, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: () => ({ isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: snapshot }),
    },
  });

  const tree = ProfilerBody(makeProps(false, "agent-1"));
  const text = collectText(tree).join("\n");
  assert.match(text, /Window used \/ max/);
  assert.match(text, /25,000 \/ 100,000 tokens \(25\.0%\)/);
  assert.match(text, /Last completed turn output/);
  assert.match(text, /420 tokens/);
  assert.match(text, /Session output/);
  assert.match(text, /1,680 tokens/);
  assert.match(text, /Updated 16 Dec, 22:00 HKT/);
  assert.match(text, /Repeated SKILL\.md read/);
  assert.match(text, /High confidence/);

  hookIdx = 0;
  const inspectBtn = findElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Open evidence for Repeated SKILL.md read")[0];
  assert.ok(inspectBtn);
  inspectBtn.props.onPress();
  assert.equal(capturedViews.at(-1), "waste");
  assert.equal(capturedFindings.at(-1), "find-dup-1");
});

test("Context view renders 2-level drill-down, instruction evidence, aligned vs negative residual, and compaction notes", () => {
  const snapshot = makeSampleSnapshot();
  const { ProfilerContextView } = loadClientModule("client/profiler-context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      // Expand first category and first tool
      useState: (init) => {
        if (init === null) return ["tool_file", () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });

  // First render with category expanded
  const tree = ProfilerContextView({
    snapshot,
    legacyBreakdown: null,
    isNativeProfile: true,
    scope: "current_segment",
    onScopeChange: () => {},
    compact: false,
    theme,
  });
  const text = collectText(tree).join("\n");
  assert.match(text, /File tool results/);
  assert.match(text, /read \(builtin\)/);
  assert.match(text, /User & project rules/);
  assert.match(text, /Reported minus visible/);
  assert.match(text, /6,500 tokens/);
  assert.match(text, /1 failed \(did not reset segment\)/);
  assert.match(text, /Catalog ~900/);

  // Expand tool as well to reveal event ref details (ev-1 resolved from rows, ev-2 local fallback)
  let stateCall = 0;
  const { ProfilerContextView: ToolExpandedView } = loadClientModule("client/profiler-context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const call = stateCall++;
        if (call === 0) return ["tool_file", () => {}];
        if (call === 1) return ["tool_file:read", () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });
  const expandedText = collectText(
    ToolExpandedView({
      snapshot,
      legacyBreakdown: null,
      isNativeProfile: true,
      scope: "current_segment",
      onScopeChange: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(expandedText, /read SKILL\.md \[1-200\]/);
  assert.match(expandedText, /Ref item-1/);
  assert.match(expandedText, /Event ref ev-2 \(timeline navigation unavailable; local reference only\)/);

  // Negative unexplained difference warning & unaligned hiding
  const negativeSnap = makeSampleSnapshot({
    context: {
      ...snapshot.context,
      reportedMinusVisible: { value: -500, aligned: true, negativeWarning: true, reason: null },
    },
  });
  const negText = collectText(
    ProfilerContextView({
      snapshot: negativeSnap,
      legacyBreakdown: null,
      isNativeProfile: true,
      scope: "current_segment",
      onScopeChange: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(negText, /Negative unexplained difference/);

  const unalignedSnap = makeSampleSnapshot({
    context: {
      ...snapshot.context,
      reportedMinusVisible: { value: 1200, aligned: false, negativeWarning: false, reason: "Incomplete scan." },
    },
  });
  const unalignedText = collectText(
    ProfilerContextView({
      snapshot: unalignedSnap,
      legacyBreakdown: null,
      isNativeProfile: true,
      scope: "current_segment",
      onScopeChange: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(unalignedText, /Unexplained difference hidden: Incomplete scan/);
});

test("Consumption view displays plain-language accounting, keeps R separate when overlap unknown, shows partial/unassigned subtotals, details toggle and pagination", () => {
  const { ProfilerConsumptionView } = loadClientModule("client/profiler-consumption.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => [init === false ? true : init, () => {}],
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });
  const snapshot = makeSampleSnapshot();
  let loadedMore = false;
  const tree = ProfilerConsumptionView({
    snapshot,
    selectedModel: null,
    onSelectModel: () => {},
    selectedTurnId: "turn-1",
    onSelectTurn: () => {},
    onLoadMore: () => { loadedMore = true; },
    isLoadingMore: false,
    compact: false,
    theme,
  });
  const text = collectText(tree).join("\n");
  assert.match(text, /Known subtotal \(3\/4\)/);
  assert.match(text, /Combined \(input \+ output\)/);
  assert.match(text, /192/);
  assert.match(text, /Total input/);
  assert.match(text, /160/);
  assert.match(text, /Fresh input: 70 · Cached read: 90/);
  assert.match(text, /Reasoning \(within output\)/);
  assert.match(text, /12 of 32/);
  assert.match(text, /Non-reasoning output: 20/);
  assert.match(text, /Input: Fresh 40 \+ Cached 60/);
  assert.match(text, /Output: 20 \(includes 8 reasoning\)/);
  assert.match(text, /Unassigned subtotal/);
  assert.match(text, /Turn details · Turn 1/);
  assert.match(text, /2026-12-16 21:50:00 UTC\+8/);
  assert.match(text, /Generated tool arguments/);
  assert.match(text, /~110/);

  const loadMoreBtn = findElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Load more turns")[0];
  assert.ok(loadMoreBtn);
  loadMoreBtn.props.onPress();
  assert.equal(loadedMore, true);

  // Unknown reasoning overlap must NOT show "within output" or stack above output
  const unknownOverlapSnap = makeSampleSnapshot({
    consumption: {
      ...snapshot.consumption,
      provisional: true,
      sessionTotals: {
        ...snapshot.consumption.sessionTotals,
        reasoningIncludedInOutput: null,
        reasoning: makeMetric(15),
      },
    },
  });
  const unknownText = collectText(
    ProfilerConsumptionView({
      snapshot: unknownOverlapSnap,
      selectedModel: null,
      onSelectModel: () => {},
      selectedTurnId: null,
      onSelectTurn: () => {},
      compact: true,
      theme,
    })
  ).join("\n");
  assert.match(unknownText, /Provisional/);
  assert.match(unknownText, /Overlap with output unknown — shown separately \(never stacked above output\)/);
  assert.doesNotMatch(unknownText, /15 of /);
});

test("Waste view deduplicates headline union (A08), separates unmeasured findings, filters, and opens local evidence", () => {
  const { ProfilerWasteView } = loadClientModule("client/profiler-waste.tsx");
  const snapshot = makeSampleSnapshot();
  const tree = ProfilerWasteView({
    snapshot,
    expandedFindingId: "find-dup-1",
    onToggleFinding: () => {},
    compact: false,
    theme,
  });
  const text = collectText(tree).join("\n");
  assert.match(text, /~15,000 tokens/);
  assert.match(text, /Measured findings \(2\)/);
  assert.match(text, /Unmeasured findings \(1\)/);
  assert.match(text, /Overlap ~10,000/);
  assert.match(text, /High confidence/);
  assert.match(text, /First event: read SKILL\.md \[1-200\]/);
  assert.match(text, /Local event reference ev-2/);

  // Filter mismatch shows "No matching patterns"
  let filterCall = 0;
  const { ProfilerWasteView: FilteredView } = loadClientModule("client/profiler-waste.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = filterCall++;
        if (idx === 0) return ["retry_loop", () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });
  const emptyFilterText = collectText(
    FilteredView({
      snapshot,
      expandedFindingId: null,
      onToggleFinding: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(emptyFilterText, /No matching patterns/);
});

test("Automation view covers two-step destructive confirmations, accessible field labels, unavailable storage, sequence safeguards, and cohort verification (A11)", () => {
  const pendingConfirmCalls = [];
  const { ProfilerAutomationView } = loadClientModule("client/profiler-automation.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        if (init === null) {
          // First null state is expandedTraceId -> "rec-1"; second null state is pendingConfirm -> null initially
          const call = pendingConfirmCalls.length;
          pendingConfirmCalls.push(init);
          return [call === 0 ? "rec-1" : null, (next) => pendingConfirmCalls.push(next)];
        }
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });
  const snapshot = makeSampleSnapshot();
  const calls = [];
  const tree = ProfilerAutomationView({
    agentId: "agent-1",
    snapshot,
    onSetConsent: async (input) => calls.push(["consent", input]),
    onSetTaskLabel: async (input) => calls.push(["label", input]),
    onDeleteData: async (input) => calls.push(["delete", input]),
    compact: false,
    theme,
  });
  const text = collectText(tree).join("\n");
  assert.match(text, /Opted in/);
  assert.match(text, /Review sequence/); // localHint has hasStructuredDependency: false
  assert.match(text, /CLI helper/); // rec-1 has hasStructuredDependency: true
  assert.match(text, /args ~120 · returns ~4,080/);
  assert.match(text, /Safeguards \(advisory only — never auto-executed or installed\)/);
  assert.match(text, /120 \/ success/);
  assert.match(text, /90 \/ success/);
  assert.match(text, /25\.0%/);
  // Accessible field labels for all inputs
  assert.match(text, /Task class/);
  assert.match(text, /Workflow version/);
  assert.match(text, /Outcome & checks/);
  assert.match(text, /Child agent IDs \(optional\)/);

  // First click on destructive buttons opens confirmation instead of executing immediately
  const optOutBtn = findElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Opt out & delete saved summaries")[0];
  const clearBtn = findElements(tree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Clear saved analysis")[0];
  optOutBtn.props.onPress();
  clearBtn.props.onPress();
  assert.equal(calls.length, 0);
  assert.ok(pendingConfirmCalls.includes("opt_out"));
  assert.ok(pendingConfirmCalls.includes("clear"));

  // Confirm step executes the destructive action
  const confirmCases = [
    ["opt_out", "Confirm opt-out", ["consent", { agentId: "agent-1", optIn: false }]],
    ["clear", "Confirm clear", ["delete", { agentId: "agent-1", scope: "workspace" }]],
  ];
  for (const [confirmMode, btnLabel, expectedCall] of confirmCases) {
    let nullIdx = 0;
    const confirmedCalls = [];
    const { ProfilerAutomationView: ConfirmView } = loadClientModule("client/profiler-automation.tsx", {
      react: {
        useEffect: (effect) => effect(),
        useState: (init) => {
          if (init === null) {
            const idx = nullIdx++;
            return [idx === 1 ? confirmMode : null, () => {}];
          }
          return [typeof init === "function" ? init() : init, () => {}];
        },
        useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
      },
    });
    const cTree = ConfirmView({
      agentId: "agent-1",
      snapshot,
      onSetConsent: async (input) => confirmedCalls.push(["consent", input]),
      onDeleteData: async (input) => confirmedCalls.push(["delete", input]),
      compact: false,
      theme,
    });
    const confirmBtn = findElements(cTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === btnLabel)[0];
    assert.ok(confirmBtn);
    confirmBtn.props.onPress();
    assert.deepStrictEqual(JSON.parse(JSON.stringify(confirmedCalls[0])), expectedCall);
  }

  // Private storage unavailable disables opt-in / clear / save label + suppressed comparison hides ratio
  const blockedSnap = makeSampleSnapshot({
    automation: {
      ...snapshot.automation,
      optInEnabled: false,
      persistenceAvailable: false,
      comparisons: [
        {
          ...snapshot.automation.comparisons[0],
          reductionPct: 25,
          directionalLabel: "suppressed",
          endorsementWithheld: true,
          suppressionReasons: ["Coverage differs by >10 percentage points."],
        },
      ],
    },
  });
  const blockedTree = ProfilerAutomationView({
    agentId: "agent-1",
    snapshot: blockedSnap,
    onSetConsent: async () => {},
    onSetTaskLabel: async () => {},
    onDeleteData: async () => {},
    compact: false,
    theme,
  });
  const blockedText = collectText(blockedTree).join("\n");
  assert.match(blockedText, /Private storage unavailable/);
  assert.match(blockedText, /Endorsement withheld/);
  assert.match(blockedText, /Unavailable \/ suppressed/);
  const enableBtn = findElements(blockedTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Enable workspace opt-in")[0];
  assert.equal(enableBtn.props.disabled, true);
});

test("DiagnosticBanners distinguish all required states and ContextPopover ignores mismatched agentId snapshots", () => {
  const { DiagnosticBanners } = loadClientModule("client/profiler-components.tsx");

  const loadingText = collectText(DiagnosticBanners({ snapshot: null, isPending: true, isError: false, theme })).join("\n");
  assert.match(loadingText, /Loading profiler snapshot/);

  const multiSnap = makeSampleSnapshot({
    capabilities: {
      window: { status: "unavailable", source: null, verified: false, provisional: false, reason: "Missing" },
      nativeUsage: { status: "denied", source: "native_log", verified: false, provisional: false, reason: "Permission denied" },
      timeline: { status: "partial", source: "timeline", verified: false, provisional: false, reason: null },
      commands: { status: "unavailable", source: null, verified: false, provisional: false, reason: null },
      persistence: { status: "unavailable", source: null, verified: false, provisional: false, reason: null },
    },
    coverage: {
      status: "partial",
      scannedItems: 0,
      maxItems: 1000,
      truncated: true,
      missingSummary: true,
      unknownBoundary: true,
      incompletePages: true,
      compactionsCount: 0,
    },
    overview: {
      ...makeSampleSnapshot().overview,
      provider: null,
      window: {
        ...makeSampleSnapshot().overview.window,
        stale: true,
        staleReason: "Turn ended without a new usage sample.",
      },
    },
    context: { ...makeSampleSnapshot().context, categories: [] },
    consumption: { ...makeSampleSnapshot().consumption, byTurn: [] },
  });
  const bannersText = collectText(DiagnosticBanners({ snapshot: multiSnap, isPending: false, isError: false, theme })).join("\n");
  assert.match(bannersText, /Denied source/);
  assert.match(bannersText, /Unsupported provider log source/);
  assert.match(bannersText, /Stale snapshot/);
  assert.match(bannersText, /Partial scan/);
  assert.match(bannersText, /No events/);

  // Stale agentId snapshot must be ignored by ProfilerBody
  const staleAgentSnap = makeSampleSnapshot({ agentId: "other-agent" });
  const { ProfilerBody } = loadClientModule("client/context.tsx", {
    "@tanstack/react-query": {
      useQuery: () => ({ isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: staleAgentSnap }),
    },
  });
  const rendered = ProfilerBody(makeProps(true, "agent-1"));
  const renderedText = collectText(rendered).join("\n");
  assert.doesNotMatch(renderedText, /25,000 \/ 100,000/);

  // Compact layout renders wrapping tablist (no sideways hunting) with 44px touch targets and 8px gaps
  const tablists = findElements(rendered, (el) => el.props?.accessibilityRole === "tablist");
  assert.equal(tablists.length, 1);
  assert.equal(tablists[0].props.style.flexWrap, "wrap");
  assert.equal(tablists[0].props.style.gap, 8);
  const tabs = findElements(rendered, (el) => el.props?.accessibilityRole === "tab");
  assert.equal(tabs.length, 5);
  assert.ok(tabs.every((t) => t.props.style.minHeight >= 44));
});

test("Context view hides utilization % when max absent, supports Load more spans, and Consumption keeps All models filter", () => {
  const snapshot = makeSampleSnapshot();
  const noMaxSnap = makeSampleSnapshot({
    overview: {
      ...snapshot.overview,
      window: {
        ...snapshot.overview.window,
        used: makeMetric(null, { source: "unknown", scope: "window" }),
        max: makeMetric(null, { source: "unknown", scope: "window" }),
        utilizationPct: makeMetric(null, { unit: "percent", source: "unknown", scope: "window" }),
      },
    },
  });
  let spansLoaded = false;
  const { ProfilerContextView } = loadClientModule("client/profiler-context.tsx");
  const ctxTree = ProfilerContextView({
    snapshot: noMaxSnap,
    legacyBreakdown: null,
    isNativeProfile: true,
    scope: "current_segment",
    onScopeChange: () => {},
    onLoadMore: () => { spansLoaded = true; },
    isLoadingMore: false,
    compact: true,
    theme,
  });
  const ctxText = collectText(ctxTree).join("\n");
  assert.match(ctxText, /~12,000 tokens/);
  assert.match(ctxText, /utilization percentage is hidden/);
  assert.doesNotMatch(ctxText, /0\.0%/);

  const loadSpansBtn = findElements(ctxTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Load more spans")[0];
  assert.ok(loadSpansBtn);
  loadSpansBtn.props.onPress();
  assert.equal(spansLoaded, true);

  const { ProfilerConsumptionView } = loadClientModule("client/profiler-consumption.tsx");
  const filteredEmptyModelSnap = makeSampleSnapshot({
    consumption: {
      ...snapshot.consumption,
      byModel: [],
    },
  });
  let clearedModel = "gpt-6-sol";
  const consTree = ProfilerConsumptionView({
    snapshot: filteredEmptyModelSnap,
    selectedModel: "gpt-6-sol",
    onSelectModel: (m) => { clearedModel = m; },
    selectedTurnId: null,
    onSelectTurn: () => {},
    compact: false,
    theme,
  });
  const allModelsBtn = findElements(consTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "All models")[0];
  assert.ok(allModelsBtn);
  allModelsBtn.props.onPress();
  assert.equal(clearedModel, null);
});

test("MobileUsagePopover offers Breakdown at 320px without requesting context or profiler data on the Speed tab", () => {
  const queryKeys = [];
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  const { MobileUsagePopover } = loadClientModule("client/mobile-usage.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => [typeof init === "function" ? init() : init, () => {}],
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey)) queryKeys.push(opts.queryKey[0]);
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  const tree = MobileUsagePopover({ ...makeProps(true), cacheStore });
  const text = collectText(tree).join("\n");
  assert.match(text, /Speed/);
  assert.match(text, /Cache/);
  assert.match(text, /Breakdown/);
  assert.doesNotMatch(text, /\bContext\b/);
  assert.equal(queryKeys.includes("token-context"), false, "Speed must not invoke contextBreakdownRpc");
  assert.equal(queryKeys.includes("token-profiler"), false, "MobileUsagePopover must not invoke profileRpc");
});

test("M4/L3: fallback mode shows unavailable banners instead of fake zeros and preserves unknown scope label", () => {
  const { adaptContextToProfileSnapshot } = loadClientModule("client/profiler-adapter.tsx");
  const { ProfilerOverviewView } = loadClientModule("client/profiler-overview.tsx");
  const { ProfilerWasteView } = loadClientModule("client/profiler-waste.tsx");
  const { ProfilerAutomationView } = loadClientModule("client/profiler-automation.tsx");
  const { ProfilerConsumptionView } = loadClientModule("client/profiler-consumption.tsx");

  const fallbackSnap = adaptContextToProfileSnapshot({
    agentId: "agent-1",
    providerSelection: "codex/gpt-6-sol",
    model: "gpt-6-sol",
    breakdown: {
      usedTokens: 10_000,
      maxTokens: 100_000,
      estimatedTokens: 4_000,
      itemCount: 12,
      truncated: false,
      parts: [{ part: "tools", tokens: 4_000, items: 2, sharePct: 100, inputTokens: 100, outputTokens: 3_900 }],
      topTools: [],
      overheadTokens: 6_000,
      skills: [],
      usedSkillsCount: 0,
      loadedSkillsCount: null,
      skillReads: 0,
      unmeasuredSkillReads: 0,
      skillContentTokens: 0,
      skillMetadataTokens: null,
      usedSkillMetadataTokens: null,
      skillsAvailable: false,
      fetchedAt: "2026-12-16T14:00:00.000Z",
    },
    speed: null,
  });

  const ovText = collectText(
    ProfilerOverviewView({
      snapshot: fallbackSnap,
      compact: false,
      onSelectView: () => {},
      onInspectFinding: () => {},
      theme,
    })
  ).join("\n");
  assert.match(ovText, /Unavailable/);
  assert.doesNotMatch(ovText, /0 finding\(s\)/);

  const wasteText = collectText(
    ProfilerWasteView({
      snapshot: fallbackSnap,
      expandedFindingId: null,
      onToggleFinding: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(wasteText, /Waste analysis unavailable/);
  assert.doesNotMatch(wasteText, /No waste patterns flagged/);

  const autoText = collectText(
    ProfilerAutomationView({
      agentId: "agent-1",
      snapshot: fallbackSnap,
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(autoText, /Automation discovery unavailable/);

  const consText = collectText(
    ProfilerConsumptionView({
      snapshot: fallbackSnap,
      selectedModel: null,
      onSelectModel: () => {},
      selectedTurnId: null,
      onSelectTurn: () => {},
      compact: false,
      theme,
    })
  ).join("\n");
  assert.match(consText, /Consumption unavailable/);

  // Preserve unknown scope label on Overview
  const unknownScopeSnap = makeSampleSnapshot({
    overview: {
      ...makeSampleSnapshot().overview,
      lastTurnOutput: makeMetric(310, { scope: "unknown" }),
    },
  });
  const unknownScopeText = collectText(
    ProfilerOverviewView({
      snapshot: unknownScopeSnap,
      compact: false,
      onSelectView: () => {},
      onInspectFinding: () => {},
      theme,
    })
  ).join("\n");
  assert.match(unknownScopeText, /Latest reported output \(scope unknown\)/);
  assert.match(unknownScopeText, /310 tokens/);
});

test("L1/M5/L2: scoped cache isolates scope/view changes, exposes refresh error as stale, drops old spans on compaction, and checks AbortSignal", async () => {
  const snapshot = makeSampleSnapshot();
  // L1: when cachedNative matches current scope/view and refetch fails (e.g. expired cursor),
  // isError + Stale indicator remain visible instead of being masked.
  const cachedEntry = {
    key: "agent-1|overview|current_segment||",
    snapshot,
  };
  let callIdx = 0;
  const { ProfilerBody: ErrorWithCachePopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = callIdx++;
        if (typeof init === "object" && init === null && idx === 13) return [cachedEntry, () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          return {
            isPending: false,
            isFetching: false,
            isError: true,
            error: new Error("Profiler cursor has expired."),
            refetch: async () => {},
            data: undefined,
          };
        }
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });

  const errTree = ErrorWithCachePopover(makeProps(false, "agent-1"));
  const errText = collectText(errTree).join("\n");
  assert.match(errText, /Stale/);
  assert.match(errText, /Could not refresh profiler \(stale\)/);
  assert.match(errText, /Profiler cursor has expired\./);
  assert.match(errText, /25,000 \/ 100,000 tokens/);

  // Scoped cache must NOT leak across scope change (scanned_history vs current_segment).
  let scopeCallIdx = 0;
  const { ProfilerBody: SwitchedScopePopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = scopeCallIdx++;
        if (init === "current_segment") return ["scanned_history", () => {}];
        if (idx === 13) return [cachedEntry, () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          return { isPending: true, isFetching: true, isError: false, refetch: async () => {}, data: undefined };
        }
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  const switchedText = collectText(SwitchedScopePopover(makeProps(false, "agent-1"))).join("\n");
  assert.match(switchedText, /Loading profiler snapshot/);
  assert.doesNotMatch(switchedText, /25,000 \/ 100,000 tokens/);

  // M5: spans cache with old compactionsCount (1) must NOT merge into a newer compaction snapshot (2).
  let m5Idx = 0;
  const newCompactionSnap = makeSampleSnapshot({
    snapshotId: "snap-2",
    view: "context",
    coverage: { ...snapshot.coverage, compactionsCount: 2 },
    rows: [],
  });
  const staleSpansCache = {
    key: "agent-1|current_segment||",
    snapshotId: "snap-1",
    compactionsCount: 1,
    rows: snapshot.rows,
  };
  const { ProfilerBody: CompactionIsolatedPopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = m5Idx++;
        if (idx === 1) return ["context", () => {}];
        if (idx === 14) return [staleSpansCache, () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: newCompactionSnap };
        }
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  // Expanding tool_file inside Context should NOT resolve old ev-1 span from compactionsCount=1
  const compText = collectText(CompactionIsolatedPopover(makeProps(false, "agent-1"))).join("\n");
  assert.doesNotMatch(compText, /read SKILL\.md \[1-200\]/);

  // L2: queryFn checks AbortSignal before and after readProfile within useRpc limits
  let capturedQueryFn;
  const controller = new AbortController();
  const { ProfilerBody: CancelCheckPopover } = loadClientModule("client/context.tsx", {
    "@getpaseo/plugin/client": {
      useAgent: (_id, selector) => (selector ? selector({ provider: "codex/gpt-6-sol", model: "gpt-6-sol", status: "idle", lastActivityAt: "2026-12-16T14:00:00.000Z" }) : null),
      usePaseo: () => ({}),
      useRpc: () => async () => {
        controller.abort();
        return snapshot;
      },
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          capturedQueryFn = opts.queryFn;
        }
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  collectText(CancelCheckPopover(makeProps(false, "agent-1")));
  assert.ok(typeof capturedQueryFn === "function");
  await assert.rejects(() => capturedQueryFn({ signal: controller.signal }), /Cancelled/);
});

test("UI/UX conformance: semantic colors only, heading 18px, >=12px text, >=44px touch targets, no duplicate nav, and cursor/agent isolation", () => {
  const clientFiles = [
    "client/breakdown.tsx",
    "client/context.tsx",
    "client/profiler-adapter.tsx",
    "client/profiler-components.tsx",
    "client/profiler-overview.tsx",
    "client/profiler-context.tsx",
    "client/profiler-consumption.tsx",
    "client/profiler-waste.tsx",
    "client/profiler-automation.tsx",
  ];
  for (const rel of clientFiles) {
    const src = readFileSync(resolve(__dirname, "..", rel), "utf8");
    assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b/, `${rel} must use Paseo theme colors instead of hardcoded hex`);
  }

  for (const viewId of ["overview", "context", "consumption", "waste", "automation"]) {
    const snapshot = makeSampleSnapshot({ view: viewId });
    const { ProfilerBody } = loadClientModule("client/context.tsx", {
      react: {
        useEffect: (effect) => effect(),
        useState: (init) => [init === null ? viewId : (typeof init === "function" ? init() : init), () => {}],
        useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
      },
      "@tanstack/react-query": {
        useQuery: (opts) => {
          if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
            return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: snapshot };
          }
          return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
        },
      },
    });
    const tree = ProfilerBody(makeProps(true, "agent-1"));
    const texts = findElements(tree, (el) => el.type === "Text");
    for (const t of texts) {
      const fs = t.props?.style?.fontSize;
      if (fs !== undefined) {
        assert.ok(fs >= 12, `Text fontSize in ${viewId} must be >= 12, got ${fs}`);
      }
    }
    const heading = texts.find((t) => t.props?.accessibilityRole === "header" && t.props?.style?.fontSize === 18);
    assert.ok(heading, `Main 18px heading missing in ${viewId}`);

    const pressables = findElements(tree, (el) => el.type === "Pressable");
    for (const p of pressables) {
      const mh = p.props?.style?.minHeight;
      assert.ok(mh >= 44, `Pressable minHeight in ${viewId} must be >= 44, got ${mh}`);
    }

    if (viewId === "overview") {
      const ovText = collectText(tree).join("\n");
      assert.doesNotMatch(ovText, /Profiler views/);
    }
  }

  // Cursor error renders Reset pagination button; agent switch drops stale cursor from queryKey
  let switchIdx = 0;
  let seenQueryKey;
  const cachedConsumption = {
    key: "agent-1|consumption|current_segment||",
    snapshot: makeSampleSnapshot({ view: "consumption" }),
  };
  const { ProfilerBody: CursorErrPopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = switchIdx++;
        if (idx === 1) return ["consumption", () => {}];
        if (idx === 6) return ["cursor-page-2", () => {}];
        if (idx === 13) return [cachedConsumption, () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          seenQueryKey = opts.queryKey;
          return {
            isPending: false,
            isFetching: false,
            isError: true,
            error: new Error("Profiler cursor has expired."),
            refetch: async () => {},
            data: undefined,
          };
        }
        return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  const cursorErrTree = CursorErrPopover(makeProps(false, "agent-1"));
  collectText(cursorErrTree);
  assert.equal(seenQueryKey.at(-1), "cursor-page-2");
  switchIdx = 0;
  const resetBtn = findElements(cursorErrTree, (el) => el.type === "Pressable" && el.props?.accessibilityLabel === "Reset pagination to first page")[0];
  assert.ok(resetBtn);

  // When trackedAgent differs from agentId on first render, effectiveCursor in queryKey is null
  let agentSwitchIdx = 0;
  let switchedQueryKey;
  const { ProfilerBody: AgentSwitchCursorPopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        const idx = agentSwitchIdx++;
        if (idx === 0) return ["agent-old", () => {}];
        if (idx === 6) return ["cursor-from-old-agent", () => {}];
        return [typeof init === "function" ? init() : init, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: (opts) => {
        if (Array.isArray(opts?.queryKey) && opts.queryKey[0] === "token-profiler") {
          switchedQueryKey = opts.queryKey;
        }
        return { isPending: true, isFetching: true, isError: false, refetch: async () => {}, data: undefined };
      },
    },
  });
  collectText(AgentSwitchCursorPopover(makeProps(false, "agent-new")));
  assert.equal(switchedQueryKey.at(-1), null);
});
