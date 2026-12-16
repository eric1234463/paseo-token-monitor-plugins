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

test("compact composer keeps one usage trigger and restores all three on desktop", async () => {
  const component = () => null;
  const timestamps = [];
  const mocks = {
    "./client/usage": { UsageIcon: component, UsagePopover: component, CacheIcon: component, CachePopover: component },
    "./client/context": { ContextIcon: component, ContextPopover: component },
    "./client/mobile-usage": { MobileUsagePopover: () => null },
    "./shared/usage": { providerId: () => "codex" },
    "./client/cache": { createCacheStore: () => ({ update(agent, at) { timestamps.push(at); } }) },
    "./client/history": { TokenHistory: component },
  };
  const output = ts.transpileModule(readFileSync(resolve(__dirname, "../index.client.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  runInNewContext(output, {
    exports, AbortController, console,
    require: (id) => mocks[id] ?? require(id),
  });
  const pills = [];
  let observer;
  const release = () => {};
  const cleanup = exports.default({
    addSurface() {}, addSidebarItem() {},
    addComposerPill({ id, button }) {
      const entry = { id, ...button, removed: false };
      pills.push(entry);
      return { update: (patch) => Object.assign(entry, patch), remove: () => { entry.removed = true; } };
    },
    paseo: {
      agents: { list: async () => ({ subscription: { subscribe: (callbacks) => { observer = callbacks; }, release } }) },
    },
  });
  await Promise.resolve();
  const agent = { id: "agent", workspaceId: "workspace", provider: "codex", updatedAt: "2026-01-01T00:00:00Z" };
  const snapshot = () => observer.snapshot({ entries: [{ agent }] });
  snapshot();
  assert.deepEqual(pills.map((pill) => pill.id), ["usage-tokens", "usage-cache", "usage-context"]);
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
  observer.snapshot({ entries: [] });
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
  const { ContextPopover } = loadClientModule("client/context.tsx");
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  const baseProps = makePopoverProps(false);

  const cases = [
    { element: UsagePopover(baseProps), expectedEmbedded: false },
    { element: CachePopover({ ...baseProps, cacheStore }), expectedEmbedded: false },
    { element: ContextPopover(baseProps), expectedEmbedded: false },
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
  assert.equal(ContextPopover({ ...baseProps, embedded: true }).props.embedded, true);
});

test("MobileUsagePopover pins tab header and embeds Speed, Cache, and Context popovers without double scroll or padding", () => {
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

  for (const activeSection of ["Speed", "Cache", "Context"]) {
    const { MobileUsagePopover } = loadClientModule("client/mobile-usage.tsx", {
      react: {
        useEffect: (effect) => effect(),
        useState: () => [activeSection, () => {}],
        useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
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
    assert.deepEqual(tabs.map((t) => t.props.accessibilityLabel), ["Speed", "Cache", "Context"]);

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
  }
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

test("ContextPopover separates metadata from content, works without commands(), and bounds visible rows", () => {
  const skillRows = Array.from({ length: 10 }, (_, idx) => ({
    name: `skill-${idx + 1}`,
    used: true,
    reads: idx === 0 ? 2 : 1,
    unmeasuredReads: 0,
    contentTokens: 500 - idx * 20,
    metadataTokens: null,
    signals: { read: true, toolCall: false, slashMention: false },
  }));
  const breakdown = {
    usedTokens: 12000,
    maxTokens: 100000,
    estimatedTokens: 6000,
    itemCount: 1000,
    truncated: true,
    parts: [
      { part: "tools", tokens: 6000, items: 11, sharePct: 100, inputTokens: 200, outputTokens: 5800 },
    ],
    topTools: [],
    overheadTokens: 6000,
    skills: skillRows,
    usedSkillsCount: 14,
    loadedSkillsCount: null,
    skillReads: 16,
    unmeasuredSkillReads: 0,
    skillContentTokens: 5200,
    skillMetadataTokens: null,
    usedSkillMetadataTokens: null,
    skillsAvailable: false,
    fetchedAt: "2026-12-15T16:00:00.000Z",
  };
  const { ContextPopover } = loadClientModule("client/context.tsx", {
    "@tanstack/react-query": {
      useQuery: () => ({ isPending: false, isFetching: false, isError: false, refetch: async () => {}, data: breakdown }),
    },
  });
  const tree = ContextPopover(makePopoverProps(false));
  const text = collectText(tree).join("\n");
  assert.match(text, /14 used · 16 reads/);
  assert.match(text, /~5,200 tokens · 16 reads/);
  assert.match(text, /Unavailable/);
  assert.match(text, /skill-1/);
  assert.match(text, /skill-8/);
  assert.doesNotMatch(text, /\bskill-9\b/);
  assert.match(text, /Show all 10 listed skills/);
  assert.match(text, /Showing 8 of 14 used skills \(10 listed; totals include all 14\)/);
  assert.match(text, /latest 1000 items were scanned/);
  assert.match(text, /Tool calls or MCP tools/);
  assert.match(text, /exceed capped part rows/);
  assert.match(text, /not guaranteed still resident after compaction/);

  // Expanded state + available metadata shows both content and metadata totals separately.
  const { ContextPopover: ExpandedPopover } = loadClientModule("client/context.tsx", {
    react: {
      useEffect: (effect) => effect(),
      useState: () => [true, () => {}],
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    "@tanstack/react-query": {
      useQuery: () => ({
        isPending: false, isFetching: false, isError: false, refetch: async () => {},
        data: {
          ...breakdown,
          truncated: false,
          usedSkillsCount: 10,
          loadedSkillsCount: 25,
          skillMetadataTokens: 1200,
          usedSkillMetadataTokens: 480,
          skillsAvailable: true,
          skills: skillRows.map((row, idx) => ({
            ...row,
            metadataTokens: 48,
            signals: idx === 9 ? { read: false, toolCall: false, slashMention: true } : row.signals,
            reads: idx === 9 ? 0 : row.reads,
            contentTokens: idx === 9 ? 0 : row.contentTokens,
          })),
        },
      }),
    },
  });
  const expandedText = collectText(ExpandedPopover(makePopoverProps(false))).join("\n");
  assert.match(expandedText, /10 of 25 used · 16 reads/);
  assert.match(expandedText, /~1,200 tokens \(25 loaded, ~480 used\)/);
  assert.match(expandedText, /\bskill-10\b/);
  assert.match(expandedText, /0 reads · \/mention/);
  assert.match(expandedText, /meta ~48/);
  assert.match(expandedText, /Show fewer skills/);

  // Completed reads without returned text (e.g. Antigravity read_file) show unavailable content rather than 0.
  const { ContextPopover: UnmeasuredPopover } = loadClientModule("client/context.tsx", {
    "@tanstack/react-query": {
      useQuery: () => ({
        isPending: false, isFetching: false, isError: false, refetch: async () => {},
        data: {
          ...breakdown,
          truncated: false,
          usedSkillsCount: 1,
          skillReads: 2,
          unmeasuredSkillReads: 2,
          skillContentTokens: null,
          skills: [{
            name: "paseo-plugin",
            used: true,
            reads: 2,
            unmeasuredReads: 2,
            contentTokens: null,
            metadataTokens: null,
            signals: { read: true, toolCall: false, slashMention: false },
          }],
        },
      }),
    },
  });
  const unmeasuredText = collectText(UnmeasuredPopover(makePopoverProps(false))).join("\n");
  assert.match(unmeasuredText, /Unavailable · 2 reads \(no returned text\)/);
  assert.match(unmeasuredText, /Content unavailable/);
  assert.doesNotMatch(unmeasuredText, /~0/);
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
