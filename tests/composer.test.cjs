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

test("compact usage label preserves STOP and does not warn from stale quota data", () => {
  let usedPct = 20;
  let isError = false;
  let label;
  let compact;
  const exports = loadClientModule("client/usage.tsx", {
    "@tanstack/react-query": {
      useQuery: () => ({ isError, data: { providers: [{ providerId: "codex", status: "available", windows: [{ id: "session", usedPct }] }] } }),
    },
  });
  const props = { context: "agent", agentId: "agent", host: { id: "host" }, layout: { compact: true },
    section: "limits", onLabel: (value) => { label = value; }, onCompact: (value) => { compact = value; } };
  exports.UsageIcon(props);
  assert.equal(label, "Usage");
  assert.equal(compact, true);
  usedPct = 92;
  assert.equal(exports.UsageIcon(props).props.style.backgroundColor, "#ef4444");
  assert.equal(label, "STOP");
  isError = true;
  exports.UsageIcon(props);
  assert.equal(label, "Usage");
  isError = false;
  exports.UsageIcon({ ...props, layout: { compact: false } });
  assert.equal(label, "STOP 5h 8% · W —");
  assert.equal(compact, false);
});

test("compact composer keeps one usage trigger and restores all four on desktop", async () => {
  const component = () => null;
  const mocks = {
    "./client/usage": { UsageIcon: component, UsagePopover: component },
    "./client/context": { ContextIcon: component, ContextPopover: component },
    "./client/mobile-usage": { MobileUsagePopover: () => null },
    "./shared/usage": { providerId: () => "codex" },
    "./client/cache": { createCacheStore: () => ({ update() {} }) },
    "./client/history": { TokenHistory: component },
    "./client/resume": { ResumeIcon: component, ResumePopover: component },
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
    addComposerPill({ button }) {
      const entry = { ...button, removed: false };
      pills.push(entry);
      return { update: (patch) => Object.assign(entry, patch), remove: () => { entry.removed = true; } };
    },
    paseo: {
      agents: { list: async () => ({ subscription: { subscribe: (callbacks) => { observer = callbacks; }, release } }) },
      workspaces: { list: async () => ({ entries: [], subscription: { release } }) },
    },
  });
  await Promise.resolve();
  observer.snapshot({ entries: [{ agent: { id: "agent", workspaceId: "workspace", provider: "codex" } }] });
  assert.equal(pills.length, 4);
  const icon = pills[0].icon({ layout: { compact: true } });
  assert.equal(typeof icon.props.onCompact, "function");
  icon.props.onCompact(true);
  assert.deepEqual(pills.filter((pill) => pill.visible !== false), [pills[0]]);
  const Content = pills[0].behavior.Content;
  assert.equal(Content({ layout: { compact: true } }).type, mocks["./client/mobile-usage"].MobileUsagePopover);
  assert.equal(Content({ layout: { compact: false } }).type, mocks["./client/usage"].UsagePopover);
  icon.props.onCompact(false);
  assert.equal(pills.filter((pill) => pill.visible !== false).length, 4);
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
  const { ResumePopover } = loadClientModule("client/resume.tsx");
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  const baseProps = makePopoverProps(false);

  const cases = [
    { element: UsagePopover({ ...baseProps, section: "limits" }), expectedEmbedded: false },
    { element: CachePopover({ ...baseProps, cacheStore }), expectedEmbedded: false },
    { element: ContextPopover(baseProps), expectedEmbedded: false },
    { element: ResumePopover({ ...baseProps, context: "workspace" }), expectedEmbedded: undefined },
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

  assert.equal(UsagePopover({ ...baseProps, section: "tokens", embedded: true }).props.embedded, true);
  assert.equal(CachePopover({ ...baseProps, cacheStore, embedded: true }).props.embedded, true);
  assert.equal(ContextPopover({ ...baseProps, embedded: true }).props.embedded, true);
});

test("MobileUsagePopover pins tab header and embeds section popovers without double scroll or padding", () => {
  const cacheStore = { subscribe: () => () => {}, getSnapshot: () => ({ ratio: 50, updatedAtMs: Date.now() }) };
  for (const activeSection of ["Limits", "Speed", "Cache", "Context"]) {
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
