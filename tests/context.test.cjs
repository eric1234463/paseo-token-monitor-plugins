const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  estimateTokens,
  estimateSkillContentTokens,
  contextPartOf,
  contextTextOf,
  contextToolSplit,
  contextBreakdownRpc,
  aggregateContext,
  aggregateSkills,
  contextPillLabel,
  hiddenOverheadTokens,
  isMcpToolCall,
  isReadToolName,
  isSkillUsed,
  extractSkillNameFromPath,
  extractSkillRead,
  MAX_SKILLS,
} = require("../.test-build/shared/context.js");
const { createContextReader } = require("../.test-build/server/context.js");

async function sessionBreakdown(items, commands = []) {
  const entries = items.map((item, i) => ({ seqStart: i, seqEnd: i, item }));
  const ref = {
    refresh: async () => {},
    current: () => null,
    commands: async () => ({ commands }),
    timeline: { refetch: async ({ direction }) => direction === "tail"
      ? { entries: entries.slice(1), hasOlder: true, startCursor: "before" }
      : { entries: entries.slice(0, 2), hasOlder: false } },
  };
  const read = createContextReader(new AbortController().signal);
  const result = await read({ agentId: "demo" }, { paseo: { agents: { ref: () => ref } } });
  return contextBreakdownRpc.output.parse(result);
}

test("Breakdown ranks all tools by calls before limiting and groups named and structured MCP calls by server", async () => {
  const call = (name, mcp, output = "") => ({ type: "tool_call", name, mcp, detail: { type: "unknown", output } });
  const items = [
    ...Array.from({ length: 12 }, (_, i) => call("expensive_" + i, undefined, "x".repeat(5000))),
    ...Array.from({ length: 6 }, () => call("read")),
    ...Array.from({ length: 4 }, () => call("lookup", { server: "wiki", tool: "lookup" })),
    call("mcp__wiki__lookup"), call("mcp__wiki__search"),
    call("lookup", { server: "db", tool: "lookup" }), call("mcp__db__lookup"),
    call("mcp__other__ping"),
  ];
  const data = await sessionBreakdown(items);
  assert.equal(data.itemCount, items.length);
  assert.equal(data.topTools.length, 10);
  assert.ok(data.topTools.every(row => row.name.startsWith("expensive_")));
  assert.equal(data.activity.topCalls.length, 5);
  assert.deepEqual(data.activity.topCalls.slice(0, 3).map(r => [r.name, r.calls]),
    [["read", 6], ["wiki / lookup", 5], ["db / lookup", 2]]);
  assert.deepEqual(data.activity.mcpServers.map(r => [r.name, r.calls]), [["wiki", 6], ["db", 2], ["other", 1]]);
  const mcp = data.parts.find(r => r.part === "mcp");
  assert.equal(mcp.items, 9);
  assert.equal(mcp.tokens, data.activity.mcpServers.reduce((n, r) => n + r.tokens, 0));
  assert.equal(data.estimatedTokens, data.parts.reduce((n, r) => n + r.tokens, 0));
});

test("Breakdown separates verified slash commands and Skill tool triggers from read-only loads and mentions", async () => {
  const data = await sessionBreakdown([
    { type: "user_message", text: "/audit check" },
    { type: "user_message", text: "/audit again" },
    { type: "user_message", text: "discuss /unused" },
    { type: "user_message", text: "/unknown secret-text" },
    { type: "tool_call", name: "Skill", status: "completed", detail: { type: "unknown", input: { skill: "audit", args: "secret-text" } } },
    { type: "tool_call", name: "Skill", status: "failed", detail: { type: "unknown", input: { skill: "unused" } } },
    { type: "tool_call", name: "skill__review", status: "completed" },
    { type: "tool_call", name: "unused", mcp: { server: "audit", tool: "unused" } },
    { type: "tool_call", name: "read", status: "completed", detail: { type: "read", filePath: "/private/audit/SKILL.md", content: "abcdefgh" } },
    { type: "tool_call", name: "exec_command", status: "completed", detail: { type: "shell", command: "cat /private/load/SKILL.md", output: "abcdef" } },
    { type: "tool_call", name: "read", status: "completed", detail: { type: "read", filePath: "/private/load/SKILL.md" } },
  ], [{ kind: "skill", name: "audit" }, { kind: "skill", name: "unused" }]);
  assert.deepEqual(data.activity.skills, [
    { name: "audit", commands: 2, invocations: 1, reads: 1, loadTokens: 2 },
    { name: "review", commands: 0, invocations: 1, reads: 0, loadTokens: null },
    { name: "load", commands: 0, invocations: 0, reads: 2, loadTokens: null },
  ]);
  assert.doesNotMatch(JSON.stringify(data.activity), /secret-text|private|abcdefgh/);
  const empty = await sessionBreakdown([]);
  assert.deepEqual(empty.activity.topCalls, []);
  assert.deepEqual(empty.activity.mcpServers, []);
  assert.deepEqual(empty.activity.skills, []);
});

test("structured MCP server identities are preserved even when they contain delimiters", async () => {
  const data = await sessionBreakdown([
    { type: "tool_call", name: "list", mcp: { server: "prod__wiki", tool: "list" } },
    { type: "tool_call", name: "wiki__list", mcp: { server: "prod", tool: "wiki__list" } },
  ]);
  assert.deepEqual(data.activity.mcpServers.map(r => r.name).sort(), ["prod", "prod__wiki"]);
  assert.deepEqual(data.activity.topCalls.map(r => [r.name, r.calls]).sort(), [["prod / wiki__list", 1], ["prod__wiki / list", 1]]);
});

test("session skill names preserve plugin namespaces without accepting arbitrary input", async () => {
  const name = "context-mode:ctx-search";
  const invoke = skill => ({ type: "tool_call", name: "Skill", status: "completed", detail: { type: "unknown", input: JSON.stringify({ skill }) } });
  const data = await sessionBreakdown([
    { type: "user_message", text: "/" + name + " here" }, invoke(name), invoke("x:ghp_fake"), invoke("x:/private"), invoke("x::y"),
  ], [{ name, kind: "skill" }]);
  assert.deepEqual(data.activity.skills, [{ name, commands: 1, invocations: 1, reads: 0, loadTokens: null }]);
});

test("MCP identities cannot mark similarly named skills invoked in the legacy profiler", async () => {
  const data = await sessionBreakdown([
    { type: "tool_call", name: "lookup", mcp: { server: "audit", tool: "lookup" } },
    { type: "tool_call", name: "mcp__audit__lookup" },
  ], ["audit", "lookup"].map(name => ({ kind: "skill", name })));
  assert.equal(data.usedSkillsCount, 0);
  assert.equal(data.skills.some(s => s.signals.toolCall), false);
  assert.deepEqual(data.activity.skills, []);
});

test("reader marks partial scans at a missing cursor and at the five-page limit", async () => {
  for (const limit of [1, 5]) {
    let pages = 0;
    const ref = {
      refresh: async () => {}, current: () => null, commands: async () => ({ commands: [] }),
      timeline: { refetch: async () => ({
        entries: [{ seqStart: ++pages, item: { type: "tool_call", name: "read" } }],
        hasOlder: true, startCursor: limit === 1 ? null : String(pages),
      }) },
    };
    const result = await createContextReader(new AbortController().signal)(
      { agentId: "demo" }, { paseo: { agents: { ref: () => ref } } },
    );
    assert.equal(result.truncated, true);
    assert.equal(pages, limit);
    assert.equal(result.activity.topCalls[0].calls, limit);
  }
});

test("estimateTokens uses ~4 chars per token with a minimum of one", () => {
  assert.equal(estimateTokens(""), 1);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("x".repeat(400)), 100);
});

test("timeline types map to context parts", () => {
  assert.equal(contextPartOf({ type: "user_message" }), "user");
  assert.equal(contextPartOf({ type: "assistant_message" }), "assistant");
  assert.equal(contextPartOf({ type: "reasoning" }), "reasoning");
  assert.equal(contextPartOf({ type: "tool_call" }), "tools");
  assert.equal(contextPartOf({ type: "tool_call", name: "read" }), "tools");
  assert.equal(contextPartOf({ type: "todo" }), "tasks");
  assert.equal(contextPartOf({ type: "compaction" }), "other");
  assert.equal(contextPartOf({ type: "plugin" }), "other");
});

test("mcp__ tool calls split out of built-in tool calls", () => {
  assert.equal(contextPartOf({ type: "tool_call", name: "mcp__github__search" }), "mcp");
  assert.equal(contextPartOf({ type: "tool_call", name: "MCP__server__tool" }), "mcp");
  assert.equal(contextPartOf({ type: "tool_call", name: "mcp-tool" }), "mcp");
  assert.equal(isMcpToolCall(undefined), false);
  assert.equal(isMcpToolCall("shell"), false);
  const { parts } = aggregateContext([
    { type: "tool_call", name: "read", text: "x".repeat(400) },
    { type: "tool_call", name: "mcp__github__search", text: "y".repeat(400) },
  ]);
  const byPart = Object.fromEntries(parts.map((row) => [row.part, row]));
  assert.equal(byPart.tools.items, 1);
  assert.equal(byPart.mcp.items, 1);
});

test("aggregateContext ranks per-tool totals and hidden overhead is a clamped residual", () => {
  const { topTools } = aggregateContext([
    { type: "tool_call", name: "read", text: "x".repeat(400) },
    { type: "tool_call", name: "read", text: "x".repeat(400) },
    { type: "tool_call", name: "mcp__github__search", text: "y".repeat(1200) },
    { type: "user_message", text: "hi" },
  ]);
  assert.equal(topTools[0].name, "mcp__github__search");
  assert.equal(topTools[0].calls, 1);
  assert.equal(topTools[1].name, "read");
  assert.equal(topTools[1].calls, 2);
  assert.equal(hiddenOverheadTokens(1000, 400), 600);
  assert.equal(hiddenOverheadTokens(100, 400), 0);
  assert.equal(hiddenOverheadTokens(null, 400), null);
});

test("contextTextOf extracts visible text per item kind", () => {
  assert.equal(contextTextOf({ type: "user_message", text: "hello" }), "hello");
  assert.equal(contextTextOf({ type: "reasoning", text: "thinking" }), "thinking");
  assert.equal(contextTextOf({ type: "todo", items: [{ text: "a" }, { text: "b" }] }), "a\nb");
  assert.match(contextTextOf({ type: "tool_call", name: "read", detail: { type: "read", filePath: "x" } }), /read/);
});

test("aggregateContext shares sum to ~100 and empty input yields null shares", () => {
  const { parts, estimatedTokens, itemCount } = aggregateContext([
    { type: "user_message", text: "x".repeat(400) },
    { type: "tool_call", text: "y".repeat(400) },
    { type: "tool_call", text: "z".repeat(400) },
  ]);
  assert.equal(itemCount, 3);
  assert.equal(estimatedTokens, 300);
  const byPart = Object.fromEntries(parts.map((row) => [row.part, row]));
  assert.equal(byPart.user.sharePct, 33.3);
  assert.equal(byPart.tools.sharePct, 66.7);
  assert.equal(byPart.tools.items, 2);
  const total = parts.reduce((sum, row) => sum + (row.sharePct ?? 0), 0);
  assert.ok(Math.abs(total - 100) < 0.2, `shares sum to ${total}`);
  const empty = aggregateContext([]);
  assert.equal(empty.estimatedTokens, 0);
  assert.ok(empty.parts.every((row) => row.sharePct === null));
});

test("contextToolSplit separates arguments from results per detail kind", () => {
  const shell = contextToolSplit({ type: "tool_call", name: "shell", detail: { type: "shell", command: "ls", output: "x".repeat(400) } });
  assert.match(shell.input, /ls/);
  assert.equal(shell.output.length, 400);
  const read = contextToolSplit({ type: "tool_call", name: "read", detail: { type: "read", filePath: "f", content: "y".repeat(400) } });
  assert.match(read.input, /f/);
  assert.ok(!read.input.includes("y"));
  const unknown = contextToolSplit({ type: "tool_call", name: "mcp__s__t", detail: { type: "unknown", input: { q: 1 }, output: "z".repeat(400) } });
  assert.match(unknown.input, /mcp__s__t/);
  assert.equal(unknown.output.length, 400);
  const write = contextToolSplit({ type: "tool_call", name: "write", detail: { type: "write", filePath: "f", content: "w".repeat(100) } });
  assert.equal(write.output, "");
});

test("tool parts and top tools carry input/output shares", () => {
  const read = { type: "tool_call", name: "read", text: "both", input: "f", output: "y".repeat(400) };
  const mcp = { type: "tool_call", name: "mcp__s__t", text: "z".repeat(800), input: "mcp__s__t", output: "z".repeat(800) };
  const { parts, topTools } = aggregateContext([read, mcp, { type: "user_message", text: "hi" }]);
  const byPart = Object.fromEntries(parts.map((row) => [row.part, row]));
  assert.equal(byPart.tools.inputTokens, 1);
  assert.equal(byPart.tools.outputTokens, 100);
  assert.equal(byPart.mcp.outputTokens, 200);
  assert.equal(byPart.user.inputTokens, null);
  assert.equal(topTools[0].name, "mcp__s__t");
  assert.equal(topTools[0].outputTokens, 200);
});

test("aggregateSkills estimates loaded metadata and skips unnamed or duplicate entries", () => {
  const {
    skills,
    usedSkillsCount,
    loadedSkillsCount,
    skillReads,
    skillContentTokens,
    skillMetadataTokens,
    usedSkillMetadataTokens,
    skillsAvailable,
  } = aggregateSkills([
    { name: "commit", description: "Create commits", argumentHint: "" },
    { name: "Commit", description: "Duplicate casing should not double count" },
    { name: "", description: "no name" },
    { description: "missing name" },
  ]);
  assert.equal(skillsAvailable, true);
  assert.equal(skills.length, 1);
  assert.equal(skills[0].name, "commit");
  assert.equal(skills[0].used, false);
  assert.equal(skills[0].reads, 0);
  assert.equal(skills[0].contentTokens, 0);
  assert.ok(skills[0].metadataTokens >= 1);
  assert.equal(loadedSkillsCount, 1);
  assert.equal(usedSkillsCount, 0);
  assert.equal(skillReads, 0);
  assert.equal(skillContentTokens, 0);
  assert.equal(skillMetadataTokens, skills[0].metadataTokens);
  assert.equal(usedSkillMetadataTokens, 0);

  const empty = aggregateSkills([]);
  assert.equal(empty.skills.length, 0);
  assert.equal(empty.loadedSkillsCount, 0);
  assert.equal(empty.skillMetadataTokens, 0);
  assert.equal(empty.skillContentTokens, 0);
});

test("isSkillUsed preserves tool call and /mention invocation signals without path false positives", () => {
  assert.equal(isSkillUsed("commit", ["commit"], []), true);
  assert.equal(isSkillUsed("Commit", ["COMMIT"], []), true);
  assert.equal(isSkillUsed("commit", ["skill__commit"], []), true);
  assert.equal(isSkillUsed("commit", ["other"], ["please run /commit now"]), true);
  assert.equal(isSkillUsed("commit", ["other"], ["/commit: fix"]), true);
  assert.equal(isSkillUsed("commit", ["other"], ["/Users/eric/commit/file"]), false);
  assert.equal(isSkillUsed("commit", ["other"], ["/commit-lint"]), false);
  assert.equal(isSkillUsed("commit", ["shell"], ["hello"]), false);
  assert.equal(isSkillUsed("", ["commit"], []), false);
});

test("extractSkillNameFromPath and isReadToolName detect canonical SKILL.md paths", () => {
  assert.equal(extractSkillNameFromPath("/Users/eric/.agents/skills/paseo-plugin/SKILL.md"), "paseo-plugin");
  assert.equal(extractSkillNameFromPath("C:\\Users\\dev\\.agents\\skills\\ui-ux-pro-max\\SKILL.md"), "ui-ux-pro-max");
  assert.equal(extractSkillNameFromPath("my-skill/skill.md"), "my-skill");
  assert.equal(extractSkillNameFromPath("SKILL.md"), null);
  assert.equal(extractSkillNameFromPath("./SKILL.md"), null);
  assert.equal(extractSkillNameFromPath("../SKILL.md"), null);
  assert.equal(extractSkillNameFromPath("/skills/paseo-plugin/references/api.md"), null);
  assert.equal(extractSkillNameFromPath("/skills/paseo-plugin/SKILL.md.bak"), null);

  assert.equal(isReadToolName("read"), true);
  assert.equal(isReadToolName("Read"), true);
  assert.equal(isReadToolName("read_file"), true);
  assert.equal(isReadToolName("default_api:read_file"), true);
  assert.equal(isReadToolName("mcp__fs__read_file"), true);
  assert.equal(isReadToolName("thread_read"), false);
  assert.equal(isReadToolName("write_file"), false);
});

test("extractSkillRead handles canonical read/read_file, repeats, partials, empty output, and ignores errors", () => {
  const canonical = extractSkillRead({
    type: "tool_call",
    name: "read",
    status: "completed",
    error: null,
    detail: { type: "read", filePath: "/nonexistent/skills/paseo-plugin/SKILL.md", offset: 1, limit: 100, content: "a".repeat(800) },
  });
  assert.deepEqual(canonical, { skillName: "paseo-plugin", content: "a".repeat(800) });

  const unknownReadFile = extractSkillRead({
    type: "tool_call",
    name: "default_api:read_file",
    status: "completed",
    error: null,
    detail: {
      type: "unknown",
      input: { Path: "/nonexistent/.agents/skills/vercel-react-best-practices/SKILL.md", StartLine: 1, EndLine: 50 },
      output: { output: "b".repeat(400) },
    },
  });
  assert.deepEqual(unknownReadFile, { skillName: "vercel-react-best-practices", content: "b".repeat(400) });

  const jsonInputRead = extractSkillRead({
    type: "tool_call",
    name: "read_file",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: JSON.stringify({ file_path: "skills/debugging/SKILL.md" }), output: "c".repeat(200) },
  });
  assert.deepEqual(jsonInputRead, { skillName: "debugging", content: "c".repeat(200) });

  const emptyCompleted = extractSkillRead({
    type: "tool_call",
    name: "read",
    status: "completed",
    error: null,
    detail: { type: "read", filePath: "skills/empty-skill/SKILL.md", content: "" },
  });
  assert.deepEqual(emptyCompleted, { skillName: "empty-skill", content: "" });
  assert.equal(estimateSkillContentTokens(""), 0);

  const omittedReadContent = extractSkillRead({
    type: "tool_call",
    name: "read_file",
    status: "completed",
    error: null,
    detail: { type: "read", filePath: "/Users/eric/.agents/skills/antigravity-skill/SKILL.md" },
  });
  assert.deepEqual(omittedReadContent, { skillName: "antigravity-skill", content: null });

  const omittedUnknownContent = extractSkillRead({
    type: "tool_call",
    name: "read_file",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { Path: "skills/unknown-no-output/SKILL.md" }, output: null },
  });
  assert.deepEqual(omittedUnknownContent, { skillName: "unknown-no-output", content: null });

  assert.equal(extractSkillRead({
    type: "tool_call",
    name: "read",
    status: "failed",
    error: "ENOENT",
    detail: { type: "read", filePath: "skills/paseo-plugin/SKILL.md", content: "error text" },
  }), null);
  assert.equal(extractSkillRead({
    type: "tool_call",
    name: "read",
    status: "running",
    error: null,
    detail: { type: "read", filePath: "skills/paseo-plugin/SKILL.md", content: "partial" },
  }), null);
  assert.equal(extractSkillRead({
    type: "tool_call",
    name: "read",
    status: "completed",
    error: "permission denied",
    detail: { type: "read", filePath: "skills/paseo-plugin/SKILL.md", content: "denied" },
  }), null);
  assert.equal(extractSkillRead({
    type: "tool_call",
    name: "read_file",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { path: "skills/paseo-plugin/SKILL.md" }, output: { error: "not found" } },
  }), null);
});

test("aggregateSkills works without commands(), combines reads with invocation signals, and separates metadata from content", () => {
  const noCommands = aggregateSkills([], {
    toolNames: ["read_file"],
    userTexts: ["use paseo-plugin"],
    skillReads: [
      { skillName: "paseo-plugin", content: "x".repeat(400) },
      { skillName: "paseo-plugin", content: "y".repeat(800) },
    ],
    metadataAvailable: false,
  });
  assert.equal(noCommands.skillsAvailable, false);
  assert.equal(noCommands.loadedSkillsCount, null);
  assert.equal(noCommands.skillMetadataTokens, null);
  assert.equal(noCommands.usedSkillMetadataTokens, null);
  assert.equal(noCommands.usedSkillsCount, 1);
  assert.equal(noCommands.skillReads, 2);
  assert.equal(noCommands.skillContentTokens, 300);
  assert.equal(noCommands.skills.length, 1);
  assert.deepEqual(noCommands.skills[0], {
    name: "paseo-plugin",
    used: true,
    reads: 2,
    unmeasuredReads: 0,
    contentTokens: 300,
    metadataTokens: null,
    signals: { read: true, toolCall: false, slashMention: false },
  });

  const unmeasuredOnly = aggregateSkills([], {
    skillReads: [
      { skillName: "agy-one", content: null },
      { skillName: "agy-one", content: null },
    ],
    metadataAvailable: false,
  });
  assert.equal(unmeasuredOnly.skillReads, 2);
  assert.equal(unmeasuredOnly.unmeasuredSkillReads, 2);
  assert.equal(unmeasuredOnly.skillContentTokens, null);
  assert.equal(unmeasuredOnly.skills[0].reads, 2);
  assert.equal(unmeasuredOnly.skills[0].unmeasuredReads, 2);
  assert.equal(unmeasuredOnly.skills[0].contentTokens, null);

  const mixed = aggregateSkills([], {
    skillReads: [
      { skillName: "mixed-skill", content: null },
      { skillName: "mixed-skill", content: "z".repeat(400) },
      { skillName: "empty-skill", content: "" },
    ],
    metadataAvailable: false,
  });
  assert.equal(mixed.skillReads, 3);
  assert.equal(mixed.unmeasuredSkillReads, 1);
  assert.equal(mixed.skillContentTokens, 100);
  const mixedByName = Object.fromEntries(mixed.skills.map((row) => [row.name, row]));
  assert.equal(mixedByName["mixed-skill"].reads, 2);
  assert.equal(mixedByName["mixed-skill"].unmeasuredReads, 1);
  assert.equal(mixedByName["mixed-skill"].contentTokens, 100);
  assert.equal(mixedByName["empty-skill"].reads, 1);
  assert.equal(mixedByName["empty-skill"].unmeasuredReads, 0);
  assert.equal(mixedByName["empty-skill"].contentTokens, 0);

  const entries = [
    { name: "commit", description: "Create commits" },
    { name: "antigravity-guide", description: "Guide for Antigravity" },
    { name: "unused", description: "Never invoked" },
  ];
  const combined = aggregateSkills(entries, {
    toolNames: ["commit"],
    userTexts: ["please /commit"],
    skillReads: [
      { skillName: "antigravity_guide", content: "a".repeat(1200) },
      { skillName: "local-only", content: "b".repeat(400) },
    ],
    metadataAvailable: true,
  });
  assert.equal(combined.skillsAvailable, true);
  assert.equal(combined.loadedSkillsCount, 3);
  assert.equal(combined.usedSkillsCount, 3);
  assert.equal(combined.skillReads, 2);
  assert.equal(combined.skillContentTokens, 400);
  const byName = Object.fromEntries(combined.skills.map((row) => [row.name, row]));
  assert.equal(byName.commit.used, true);
  assert.equal(byName.commit.reads, 0);
  assert.equal(byName.commit.contentTokens, 0);
  assert.deepEqual(byName.commit.signals, { read: false, toolCall: true, slashMention: true });
  assert.equal(byName["antigravity-guide"].reads, 1);
  assert.equal(byName["antigravity-guide"].contentTokens, 300);
  assert.ok(byName["antigravity-guide"].metadataTokens > 0);
  assert.equal(byName["local-only"].metadataTokens, null);
  assert.equal(byName.unused.used, false);
  assert.equal(combined.skillMetadataTokens, byName.commit.metadataTokens + byName["antigravity-guide"].metadataTokens + byName.unused.metadataTokens);
  assert.equal(combined.usedSkillMetadataTokens, byName.commit.metadataTokens + byName["antigravity-guide"].metadataTokens);
});

test("aggregateSkills bounds rows to MAX_SKILLS while preserving used priority and exact totals", () => {
  const entries = Array.from({ length: MAX_SKILLS + 8 }, (_, idx) => ({
    name: `loaded-${String(idx).padStart(2, "0")}`,
    description: "x".repeat(400),
  }));
  const reads = Array.from({ length: MAX_SKILLS + 5 }, (_, idx) => ({
    skillName: `read-${String(idx).padStart(2, "0")}`,
    content: "y".repeat(40 * (idx + 1)),
  }));
  const summary = aggregateSkills(entries, { skillReads: reads, metadataAvailable: true });
  assert.equal(summary.skills.length, MAX_SKILLS);
  assert.ok(summary.skills.every((row) => row.used));
  assert.equal(summary.usedSkillsCount, MAX_SKILLS + 5);
  assert.equal(summary.loadedSkillsCount, MAX_SKILLS + 8);
  assert.equal(summary.skillReads, MAX_SKILLS + 5);
  const expectedContent = reads.reduce((sum, r) => sum + estimateSkillContentTokens(r.content), 0);
  assert.equal(summary.skillContentTokens, expectedContent);
  assert.ok(summary.skillContentTokens > summary.skills.reduce((sum, row) => sum + row.contentTokens, 0));
});

test("createContextReader reads SKILL.md without commands() and does not double count context parts or overhead", async () => {
  const readContent = "s".repeat(1600);
  const timelineEntries = [
    {
      provider: "pi",
      item: {
        type: "tool_call",
        callId: "c1",
        name: "read",
        status: "completed",
        error: null,
        detail: { type: "read", filePath: "/Users/eric/.agents/skills/paseo-plugin/SKILL.md", content: readContent },
      },
    },
    {
      provider: "pi",
      item: {
        type: "tool_call",
        callId: "c2",
        name: "read",
        status: "failed",
        error: "ENOENT",
        detail: { type: "read", filePath: "/Users/eric/.agents/skills/paseo-plugin/SKILL.md", content: "missing" },
      },
    },
    {
      provider: "pi",
      item: { type: "user_message", text: "u".repeat(400) },
    },
  ];
  const controller = new AbortController();
  const reader = createContextReader(controller.signal);
  const result = await reader({ agentId: "agent-1" }, {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({}),
          current: () => ({ lastUsage: { contextWindowUsedTokens: 2000, contextWindowMaxTokens: 10000 } }),
          timeline: {
            refetch: async () => ({ entries: timelineEntries, hasOlder: false, startCursor: null }),
          },
          commands: async () => ({ error: "unsupported", commands: [], requestId: "r1", agentId: "agent-1" }),
        }),
      },
    },
  });

  assert.equal(result.skillsAvailable, false);
  assert.equal(result.loadedSkillsCount, null);
  assert.equal(result.skillMetadataTokens, null);
  assert.equal(result.usedSkillsCount, 1);
  assert.equal(result.skillReads, 1);
  assert.equal(result.skillContentTokens, 400);
  assert.equal(result.skills[0].name, "paseo-plugin");
  const partsSum = result.parts.reduce((sum, part) => sum + part.tokens, 0);
  assert.equal(result.estimatedTokens, partsSum);
  assert.equal(result.overheadTokens, Math.max(0, 2000 - result.estimatedTokens));
});

test("skill content estimates full observed text without MAX_ITEM_CHARS cap while keeping context parts capped", async () => {
  const hugeContent = "x".repeat(40_000);
  assert.equal(estimateSkillContentTokens(hugeContent), 10_000);

  const agg = aggregateSkills([], {
    skillReads: [{ skillName: "big-skill", content: hugeContent }],
    metadataAvailable: false,
  });
  assert.equal(agg.skillContentTokens, 10_000);
  assert.equal(agg.skills[0].contentTokens, 10_000);

  const reader = createContextReader(new AbortController().signal);
  const result = await reader({ agentId: "agent-1" }, {
    paseo: {
      agents: {
        ref: () => ({
          refresh: async () => ({}),
          current: () => ({ lastUsage: { contextWindowUsedTokens: 30_000, contextWindowMaxTokens: 100_000 } }),
          timeline: {
            refetch: async () => ({
              entries: [
                {
                  provider: "pi",
                  item: {
                    type: "tool_call",
                    callId: "c1",
                    name: "read",
                    status: "completed",
                    error: null,
                    detail: { type: "read", filePath: "/skills/big-tool-skill/SKILL.md", content: hugeContent },
                  },
                },
                {
                  provider: "pi",
                  item: {
                    type: "tool_call",
                    callId: "c2",
                    name: "mcp__fs__read_file",
                    status: "completed",
                    error: null,
                    detail: { type: "unknown", input: { path: "/skills/big-mcp-skill/SKILL.md" }, output: hugeContent },
                  },
                },
              ],
              hasOlder: false,
              startCursor: null,
            }),
          },
          commands: async () => ({ error: "unsupported", commands: [], requestId: "r1", agentId: "agent-1" }),
        }),
      },
    },
  });

  const byPart = Object.fromEntries(result.parts.map((part) => [part.part, part]));
  // Overall context parts stay capped at MAX_ITEM_CHARS (5,000 tokens per item), while skill attribution is uncapped (10,000 each).
  assert.equal(byPart.tools.tokens, 5_000);
  assert.equal(byPart.mcp.tokens, 5_000);
  assert.equal(result.estimatedTokens, 10_000);
  assert.equal(result.skillContentTokens, 20_000);
  assert.ok(result.skillContentTokens > result.estimatedTokens);
});

test("contextPillLabel prefers authoritative percent, then estimate", () => {
  assert.equal(contextPillLabel(50000, 200000, 40000), "Ctx 25%");
  assert.equal(contextPillLabel(null, null, 12345), "Ctx ~12.3K");
  assert.equal(contextPillLabel(null, null, null), "Context…");
});
