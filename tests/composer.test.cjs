const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { runInNewContext } = require("node:vm");
const ts = require("typescript");

test("compact usage label preserves STOP and does not warn from stale quota data", () => {
  let usedPct = 20;
  let isError = false;
  let label;
  let compact;
  const output = ts.transpileModule(readFileSync(resolve(__dirname, "../client/usage.tsx"), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exports = {};
  runInNewContext(output, {
    exports,
    require(id) {
      if (id === "react") return { useEffect: (effect) => effect() };
      if (id === "react-native") return { Text: "Text", View: "View" };
      if (id === "@getpaseo/plugin/client/react-native") return {};
      if (id === "@getpaseo/plugin/client") return { useAgent: () => "codex", usePaseo: () => ({}), useRpc: () => () => {} };
      if (id === "@tanstack/react-query") return { useQuery: () => ({ isError, data: { providers: [{ providerId: "codex", status: "available", windows: [{ id: "session", usedPct }] }] } }) };
      if (id.startsWith("../shared/")) return require(`../.test-build/shared/${id.split("/").at(-1)}.js`);
      return require(id);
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
