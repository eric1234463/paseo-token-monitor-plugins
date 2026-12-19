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
            useAgent: () => "codex",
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

test("speed and cache TTL queries isolate provider switches with identical agent and timestamp", () => {
  let provider = "claude";
  const keys = [];
  const { UsageIcon, CacheIcon } = loadClientModule("client/usage.tsx", {
    "@getpaseo/plugin/client": { useAgent: (_, select) => select({ provider }), useRpc: () => () => ({}) },
    "@tanstack/react-query": { useQuery: ({ queryKey }) => { keys.push([...queryKey]); return {}; } },
  });
  const props = {
    context: "agent", agentId: "same", host: { id: "host" }, layout: { compact: false }, onLabel() {},
    cacheStore: { getSnapshot: () => ({ ratio: 42, updatedAtMs: 1000 }) },
  };
  for (provider of ["claude", "codex"]) {
    UsageIcon(props);
    CacheIcon(props);
  }
  assert.notDeepEqual(keys[0], keys[2]);
  assert.notDeepEqual(keys[1], keys[3]);
});

test("UsageIcon uses static Usage label without compact speed polling and polls speed on desktop", () => {
  const seenQueries = [];
  let isPending = false;
  let isError = false;
  let tokensPerSecond = 32.4;
  let label;
  let compact;
  const exports = loadClientModule("client/usage.tsx", {
    "@tanstack/react-query": {
      useQuery: (opts) => {
        seenQueries.push({ key: opts.queryKey[0], enabled: opts.enabled, refetchInterval: opts.refetchInterval });
        return { isPending, isError, data: { tokensPerSecond } };
      },
    },
  });
  const props = {
    context: "agent",
    agentId: "agent",
    host: { id: "host" },
    layout: { compact: true },
    onLabel: (value) => { label = value; },
    onCompact: (value) => { compact = value; },
  };
  exports.UsageIcon(props);
  assert.equal(label, "Usage");
  assert.equal(compact, true);
  assert.equal(seenQueries.length, 1);
  assert.equal(seenQueries[0].key, "token-speed");
  assert.equal(seenQueries[0].enabled, false);
  assert.equal(seenQueries[0].refetchInterval, false);

  seenQueries.length = 0;
  exports.UsageIcon({ ...props, layout: { compact: false } });
  assert.equal(label, "32.4tok/s");
  assert.equal(compact, false);
  assert.equal(seenQueries[0].enabled, true);
  assert.equal(seenQueries[0].refetchInterval, 5_000);

  isPending = true;
  exports.UsageIcon({ ...props, layout: { compact: false } });
  assert.equal(label, "Speed…");

  isPending = false;
  isError = true;
  exports.UsageIcon({ ...props, layout: { compact: false } });
  assert.equal(label, "—tok/s");
});

async function loadClientEntry() {
  const component = () => null;
  const TokenHistory = () => null;
  const SidebarRow = () => null;
  const timestamps = [];
  const mocks = {
    "@getpaseo/plugin/client/ui": { SidebarRow },
    "./client/usage": { UsageIcon: component, UsagePopover: component, CacheIcon: component, CachePopover: component },
    "./client/mobile-usage": { MobileUsagePopover: () => null },
    "./client/breakdown": { BreakdownPopover: () => null },
    "./shared/usage": { providerId: () => "codex" },
    "./client/cache": { createCacheStore: () => ({ update(agent, at) { timestamps.push(at); } }) },
    "./client/history": { TokenHistory },
  };
  const output = ts.transpileModule(readFileSync(resolve(__dirname, "../index.client.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  runInNewContext(output, {
    exports, AbortController, console,
    require: (id) => mocks[id] ?? require(id),
  });
  const screens = [];
  const headerItems = [];
  const pills = [];
  let observer;
  const release = () => {};
  const cleanup = exports.default({
    addScreen: (entry) => screens.push(entry),
    addSidebarHeaderItem: (entry) => headerItems.push(entry),
    addComposerPill({ id, agentId, workspaceId, button }) {
      const entry = { id, agentId, workspaceId, ...button, removed: false };
      pills.push(entry);
      return { update: (patch) => Object.assign(entry, patch), remove: () => { entry.removed = true; } };
    },
    paseo: {
      agents: { list: async () => ({ subscription: { subscribe: (callbacks) => { observer = callbacks; }, release } }) },
    },
  });
  await Promise.resolve();
  return { mocks, timestamps, screens, headerItems, pills, get observer() { return observer; }, cleanup };
}

test("Token usage registers a screen and standard SidebarRow header item", async () => {
  const { mocks, screens, headerItems, cleanup } = await loadClientEntry();
  assert.equal(screens.length, 1);
  assert.equal(screens[0].id, "token-history");
  assert.equal(screens[0].title, "Token usage");
  assert.equal(screens[0].Component, mocks["./client/history"].TokenHistory);
  assert.equal(headerItems.length, 1);
  assert.equal(headerItems[0].id, "token-history");
  assert.equal(headerItems[0].title, "Token usage");
  const opened = [];
  const openScreen = (input) => opened.push(input);
  const inactive = headerItems[0].Component({ currentScreen: null, openScreen });
  assert.equal(inactive.type, mocks["@getpaseo/plugin/client/ui"].SidebarRow);
  assert.equal(inactive.props.icon, "ChartColumn");
  assert.equal(inactive.props.label, "Token usage");
  assert.equal(inactive.props.active, false);
  inactive.props.onPress();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].screenId, "token-history");
  assert.equal(headerItems[0].Component({ currentScreen: { screenId: "other", params: {} }, openScreen }).props.active, false);
  assert.equal(headerItems[0].Component({ currentScreen: { screenId: "token-history", params: {} }, openScreen }).props.active, true);
  await cleanup();
});

test("compact composer keeps one trigger and restores Speed, Cache and a static Breakdown pill on desktop", async () => {
  const entry = await loadClientEntry();
  const { mocks, timestamps, pills, cleanup } = entry;
  const agent = { id: "agent", workspaceId: "workspace", provider: "codex", updatedAt: "2026-01-01T00:00:00Z" };
  const snapshot = () => entry.observer.snapshot({ entries: [{ agent }] });
  snapshot();
  assert.deepEqual(pills.map((pill) => pill.id), ["usage-tokens", "usage-cache", "usage-context"]);
  assert.equal(pills[2].label, "Breakdown");
  assert.equal(typeof pills[2].icon, "string");
  assert.equal(pills[2].agentId, agent.id);
  assert.equal(pills[2].workspaceId, agent.workspaceId);
  assert.equal(pills[2].behavior.Content, mocks["./client/breakdown"].BreakdownPopover);
  const icon = pills[0].icon({ layout: { compact: true } });
  assert.equal(typeof icon.props.onCompact, "function");
  icon.props.onCompact(true);
  assert.deepEqual(pills.filter((pill) => pill.visible !== false), [pills[0]]);
  const Content = pills[0].behavior.Content;
  assert.equal(Content({ layout: { compact: true } }).type, mocks["./client/mobile-usage"].MobileUsagePopover);
  assert.equal(Content({ layout: { compact: false } }).type, mocks["./client/usage"].UsagePopover);
  icon.props.onCompact(false);
  assert.equal(pills.filter((pill) => pill.visible !== false).length, 3);
  // Reconnection must not restart cache expiry or discard layout state.
  snapshot();
  assert.equal(pills.length, 3);
  assert.equal(timestamps[0], Date.parse(agent.updatedAt));
  assert.ok(pills.every(pill => !pill.removed));
  entry.observer.snapshot({ entries: [] });
  assert.ok(pills.every(pill => pill.removed));
  await cleanup();
  assert.ok(pills.every((pill) => pill.removed));
});

const popoverTestTheme = {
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

function makePopoverProps(compact = false) {
  return {
    context: "agent",
    agentId: "agent-1",
    workspaceId: "ws-1",
    host: { id: "host-1", label: "Local" },
    theme: popoverTestTheme,
    layout: { compact },
    close: () => {},
  };
}

const plain = (value) => Object.assign({}, value);

test("PopoverContainer standalone renders flex-bounded View with Paseo ScrollView padding and gap", () => {
  const { PopoverContainer, POPOVER_DESKTOP_WIDTH, POPOVER_PADDING, POPOVER_GAP } = loadClientModule("client/popover.tsx");
  const desktop = PopoverContainer({ compact: false, children: "body" });
  assert.equal(desktop.type, "View");
  assert.deepEqual(plain(desktop.props.style), {
    width: POPOVER_DESKTOP_WIDTH,
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 0,
  });
  const [desktopHeader, desktopScroll] = desktop.props.children;
  assert.equal(desktopHeader, undefined);
  assert.equal(desktopScroll.type, "ScrollView");
  assert.deepEqual(plain(desktopScroll.props.style), { flexGrow: 1, flexShrink: 1, minHeight: 0 });
  assert.deepEqual(plain(desktopScroll.props.contentContainerStyle), { padding: POPOVER_PADDING, gap: POPOVER_GAP });
  assert.equal(desktopScroll.props.keyboardShouldPersistTaps, "handled");
  assert.equal(desktopScroll.props.children, "body");

  const compact = PopoverContainer({ compact: true, header: "hdr", children: "body" });
  assert.equal(compact.props.style.width, "100%");
  assert.equal(compact.props.children[0], "hdr");
  assert.equal(compact.props.children[1].type, "ScrollView");
});

test("PopoverContainer embedded omits outer padding and ScrollView", () => {
  const { PopoverContainer, POPOVER_GAP } = loadClientModule("client/popover.tsx");
  const embedded = PopoverContainer({ compact: false, embedded: true, header: "ignored", children: "body" });
  assert.equal(embedded.type, "View");
  assert.deepEqual(plain(embedded.props.style), { width: "100%", gap: POPOVER_GAP });
  assert.equal(embedded.props.children, "body");
});

test("Standalone popovers wrap content in PopoverContainer with embedded defaulting to false", () => {
  const { PopoverContainer } = loadClientModule("client/popover.tsx");
  const { UsagePopover, CachePopover } = loadClientModule("client/usage.tsx");
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  const baseProps = makePopoverProps(false);

  const cases = [
    { element: UsagePopover(baseProps), expectedEmbedded: false },
    { element: CachePopover({ ...baseProps, cacheStore }), expectedEmbedded: false },
  ];
  for (const { element, expectedEmbedded } of cases) {
    assert.equal(element.type.name, "PopoverContainer");
    assert.equal(element.props.compact, false);
    assert.equal(element.props.embedded, expectedEmbedded);
    const rendered = PopoverContainer(element.props);
    const scroll = rendered.props.children[1];
    assert.equal(scroll.type, "ScrollView");
    assert.deepEqual(plain(scroll.props.contentContainerStyle), { padding: 12, gap: 12 });
  }

  assert.equal(UsagePopover({ ...baseProps, embedded: true }).props.embedded, true);
  assert.equal(CachePopover({ ...baseProps, cacheStore, embedded: true }).props.embedded, true);
});

test("MobileUsagePopover mounts context only on the Breakdown tab and never mounts the profiler", () => {
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  let initialSection;
  const { MobileUsagePopover: DefaultMobile } = loadClientModule("client/mobile-usage.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: (init) => {
        initialSection = typeof init === "function" ? init() : init;
        return [initialSection, () => {}];
      },
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
  });
  DefaultMobile({ ...makePopoverProps(true), cacheStore });
  assert.equal(initialSection, "Speed");

  for (const activeSection of ["Speed", "Cache", "Breakdown"]) {
    const queryKeys = [];
    const { MobileUsagePopover } = loadClientModule("client/mobile-usage.tsx", {
      react: {
        useEffect: (effect) => effect(),
        useState: () => [activeSection, () => {}],
        useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
      },
      "@tanstack/react-query": {
        useQuery: (opts) => {
          if (Array.isArray(opts?.queryKey)) queryKeys.push(opts.queryKey[0]);
          return { isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: undefined };
        },
      },
    });
    const element = MobileUsagePopover({ ...makePopoverProps(true), cacheStore });
    assert.equal(element.type.name, "PopoverContainer");
    assert.equal(element.props.compact, true);
    assert.equal(element.props.header.type, "View");
    assert.equal(element.props.header.props.style.paddingHorizontal, 12);
    assert.equal(element.props.header.props.style.paddingTop, 4);
    assert.equal(element.props.header.props.style.paddingBottom, 12);
    const tabs = findElements(element.props.header, (n) => n.type === "Pressable" && n.props?.accessibilityRole === "tab");
    assert.deepEqual(tabs.map((t) => t.props.accessibilityLabel), ["Speed", "Cache", "Breakdown"]);

    const outer = element.type(element.props);
    const scroll = outer.props.children[1];
    assert.equal(scroll.type, "ScrollView");

    const sectionEl = scroll.props.children;
    assert.equal(sectionEl.props.embedded, true);
    const innerWrapper = sectionEl.type(sectionEl.props);
    assert.equal(innerWrapper.type.name, "PopoverContainer");
    assert.equal(innerWrapper.props.embedded, true);
    const innerView = innerWrapper.type(innerWrapper.props);
    assert.equal(innerView.type, "View");
    assert.deepEqual(plain(innerView.props.style), { width: "100%", gap: 12 });
    assert.equal(queryKeys.includes("token-context"), activeSection === "Breakdown");
    assert.equal(queryKeys.includes("token-profiler"), false, "MobileUsagePopover must not issue hidden profiler requests");
  }
});

test("skill costs separate ID and window results, preserve unknowns, and show unallocated units", () => {
  const { SkillCostResults } = loadClientModule("client/skill-costs.tsx");
  const common = { skill: "diagnose", turns: 1, inputTokens: 1200, nonReadInputTokens: 150, outputTokens: 20 };
  const data = {
    weekId: "2026-W51", totalUnits: 10, unmatchedUnits: 3, ambiguousUnits: 1, sharedUnits: 2, unassignedUnits: 1,
    rows: [
      { ...common, provider: "pi", method: "window", units: 2, outputTokens: null, reportedCostUsd: null, provisional: true, partial: true },
      { ...common, provider: "codex", method: "exact", units: 1, reportedCostUsd: 0.02, provisional: false, partial: false },
    ],
  };
  const content = collectText(SkillCostResults({ data, theme: { colors: {} } })).join("");
  const [exact, window] = content.split("Time-window estimate");
  assert.match(exact, /Exact turn ID.*diagnose · Codex.*Input 1,200.*Non-read 150.*Output 20.*\$0\.0200/);
  assert.doesNotMatch(exact, /Pi|Provisional|Partial/);
  assert.match(window, /diagnose · Pi.*Provisional.*Partial.*Output N\/A.*Reported USD N\/A/);
  assert.doesNotMatch(window, /Codex/);
  assert.match(window, /Shared 2.*No skill 1.*Ambiguous 1.*Unmatched 3/);
});

test("skill trends show per-turn distributions, performance changes, versions and missing samples", () => {
  const { SkillTrends } = loadClientModule("client/skill-trends.tsx");
  const { computeDistribution: stats } = require("../.test-build/shared/skill-trends.js");
  const sample = {
    totalTokens: stats([50, 100, 150]), freshTokens: stats([35, 70]),
    durationMs: stats([1000, 4000, 10000]), reportedCostUsd: stats([]),
    turns: 3, completed: 2, partialWeek: false, fingerprints: [], unknownVersions: 0,
  };
  const series = {
    provider: "pi", model: "demo", skill: "alpha", method: "mixed", provisional: true,
    weeks: [
      { ...sample, weekId: "2026-W53", totalTokens: stats([100, 200, 300]) },
      { ...sample, weekId: "2027-W01" },
    ],
    versions: [{ ...sample, fingerprint: "00000a0bbbbb", firstWeekId: "2026-W53", lastWeekId: "2027-W01" }],
  };
  const content = collectText(SkillTrends({ trends: [series], theme: { colors: {} } })).join(" ");
  assert.match(content, /alpha · Pi.*demo.*Mixed ID and window.*Provisional/);
  assert.match(content, /2\/3 completed/);
  assert.match(content, /Total tokens · Mean 100 P50 100 P90 140/);
  assert.match(content, /Fresh \+ output.*2 of 3 turns/);
  assert.match(content, /Elapsed · Mean 5.0s P50 4.0s P90 8.8s/);
  assert.match(content, /Reported USD · Mean N\/A/);
  assert.match(content, /P50 -50.0% vs previous week/);
  assert.match(content, /26-W53.*27-W01.*00000a0/);
});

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
    if (typeof node.type === "function") {
      return collectText(node.type(node.props), out);
    }
    if (node.type === "Text") {
      out.push(collectText(node.props?.children, []).join(""));
      return out;
    }
    collectText(node.props?.children, out);
  }
  return out;
}

test("Breakdown shows only this session's visible token shares, ordered by size, with honest coverage and missing states", async () => {
  let state = { isPending: true };
  const calls = [];
  let query;
  const { BreakdownPopover } = loadClientModule("client/breakdown.tsx", {
    "@getpaseo/plugin/client": {
      useAgent: (_, select) => select({ provider: "pi" }),
      useRpc: rpc => args => calls.push([rpc.name, args.agentId]),
    },
    "@tanstack/react-query": { useQuery: opts => { query = opts; return state; } },
  });
  const render = (agentId = "agent-1") => BreakdownPopover({ ...makePopoverProps(), agentId });
  const content = () => collectText(render()).join(" ");
  assert.match(content(), /Loading/);
  assert.deepEqual([...query.queryKey], ["token-context", "host-1", "agent-1", "pi"]);
  await query.queryFn({});
  render("other");
  await query.queryFn({});
  assert.deepEqual(calls, [["context.breakdown", "agent-1"], ["context.breakdown", "other"]]);
  state = { isError: true };
  assert.match(content(), /unavailable/i);
  state = { data: { parts: [], estimatedTokens: 0 } };
  assert.match(content(), /No visible/i);
  state = { data: {
    estimatedTokens: 2000, usedTokens: 98765, maxTokens: 123456, truncated: true,
    parts: [
      { part: "user", tokens: 500, sharePct: 25 },
      { part: "other", tokens: 0, sharePct: 0 },
      { part: "tools", tokens: 1500, sharePct: 75 },
    ],
  } };
  const text = content();
  assert.match(text, /Estimated.*visible/i);
  assert.match(text, /Partial/i);
  assert.match(text, /Tool calls.*1,500.*75.*%.*User messages.*500.*25.*%/);
  assert.doesNotMatch(text, /System & other|98,?765|123,?456|Pause|Resume|Profiler|Recording/);
  assert.equal(findElements(render(), n => n.type === "Pressable").length, 0);
  state.data.truncated = false;
  assert.doesNotMatch(content(), /Partial/i);
});

test("Breakdown distinguishes skill triggers from loads and shows call-ranked tools and MCP usage without extra RPCs", () => {
  const activity = {
    skills: [
      { name: "review", commands: 2, invocations: 1, reads: 1, loadTokens: 450 },
      { name: "docs", commands: 0, invocations: 0, reads: 2, loadTokens: null },
    ],
    skillCount: 2,
    topCalls: [{ name: "read", calls: 12, tokens: 423 }, { name: "prod__wiki / search", calls: 3, tokens: 600 }],
    mcpServers: [{ name: "wiki", calls: 3, tokens: 600 }],
    mcpServerCount: 1,
  };
  const data = { skillsAvailable: true, activity, parts: [
    { part: "mcp", tokens: 600, items: 3, sharePct: 60, inputTokens: 50, outputTokens: 550 },
  ] };
  const queries = [];
  const { BreakdownPopover } = loadClientModule("client/breakdown.tsx", {
    "@tanstack/react-query": { useQuery: opts => { queries.push(opts.queryKey[0]); return { data }; } },
  });
  const render = () => collectText(BreakdownPopover(makePopoverProps(true))).join(" ");
  const text = render();
  assert.deepEqual(queries, ["token-context"]);
  assert.match(text, /Skill activity.*review.*450.*2 commands.*1 invocation.*1 read/);
  assert.match(text, /docs.*N\/A.*Read only.*2 reads/);
  assert.match(text, /Top 5 tools.*read.*12.*423.*prod__wiki \/ search.*3.*600/);
  assert.match(text, /MCP usage.*3 calls.*50.*550.*wiki.*3.*600/);
  data.skillsAvailable = false;
  data.activity = { skills: [], skillCount: 0, topCalls: [], mcpServers: [], mcpServerCount: 0 };
  data.parts = [];
  assert.match(render(), /command.*unavailable/i);
  assert.match(render(), /No tool calls/);
  assert.match(render(), /No MCP calls/);
});

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const item of node) findElements(item, predicate, out);
    return out;
  }
  if (typeof node.type === "function") {
    return findElements(node.type(node.props), predicate, out);
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children !== undefined) {
    findElements(node.props.children, predicate, out);
  }
  return out;
}

test("UsagePopover polls speed, renders loading/error/metrics states, and refreshes speed", () => {
  const seenQueries = [];
  let speedRefetches = 0;
  let speedPending = true;
  let speedError = false;

  const { UsagePopover } = loadClientModule("client/usage.tsx", {
    "@tanstack/react-query": {
      useQuery: (opts) => {
        seenQueries.push({ key: opts.queryKey[0], enabled: opts.enabled, refetchInterval: opts.refetchInterval });
        return {
          isPending: speedPending,
          isFetching: false,
          isError: speedError,
          refetch: async () => { speedRefetches++; },
          data: { status: "available", tokensPerSecond: 32.4, ttftMs: 850, outputTokens: 120, elapsedMs: 3700, completedAt: "2026-12-16T10:00:00.000Z" },
        };
      },
    },
  });

  // 1. Loading state & popover speed polling enabled (no account quota query).
  const loadingTree = UsagePopover(makePopoverProps(false));
  assert.equal(seenQueries.length, 1);
  assert.equal(seenQueries[0].key, "token-speed");
  assert.equal(seenQueries[0].enabled, true);
  assert.equal(seenQueries[0].refetchInterval, 5_000);
  assert.match(collectText(loadingTree).join("\n"), /Loading turn speed…/);

  // 2. Refresh button has >= 44px touch target and refetches speed.
  const buttons = findElements(loadingTree, (n) => n.type === "Pressable" && n.props?.accessibilityRole === "button");
  assert.equal(buttons.length, 1);
  assert.ok(buttons[0].props.style.minHeight >= 44);
  buttons[0].props.onPress();
  assert.equal(speedRefetches, 1);

  // 3. Available state shows heading, throughput, TTFT, and completed turn summary.
  speedPending = false;
  const readyText = collectText(UsagePopover(makePopoverProps(false))).join("\n");
  assert.match(readyText, /Codex speed/);
  assert.match(readyText, /32\.4 tok\/s/);
  assert.match(readyText, /850ms/);
  assert.match(readyText, /120 output tokens/);

  // 4. Error state renders alert without stale speed numbers.
  speedError = true;
  const errTree = UsagePopover(makePopoverProps(false));
  const errText = collectText(errTree).join("\n");
  assert.match(errText, /Could not refresh turn speed/);
  assert.ok(!errText.includes("32.4 tok/s"));
});
