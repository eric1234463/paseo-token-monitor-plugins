const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const { mkdirSync, mkdtempSync, rmSync, writeFileSync, chmodSync, symlinkSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { ANALYTICS_SCHEMA_VERSION } = require("../.test-build/shared/analytics.js");

test("scheduled review reads only authorized, matching private reports across ISO year boundaries",
  { skip: process.platform === "win32" }, t => {
    const home = mkdtempSync(join(tmpdir(), "weekly-review-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const directory = join(home, ".local/share/paseo-token-monitor-plugins/reports");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const run = () => execFileSync(process.execPath, ["--input-type=module", "-e",
      'Date.now = () => Date.parse("2027-01-04T09:00:00+08:00"); await import("./scripts/weekly-review.mjs")'],
    { cwd: join(__dirname, ".."), env: { ...process.env, HOME: home }, encoding: "utf8" });
    const markdown = "# 2026-W53\n## Skills\nexample metric\n## 8. All-Session Breakdown\n| Session |\n| --- |\n| private-row |\n";
    const file = join(directory, "2026-W53.md");
    writeFileSync(file, markdown, { mode: 0o600 });
    const writeIndex = changes => writeFileSync(join(directory, "latest.json"), JSON.stringify({
      schemaVersion: ANALYTICS_SCHEMA_VERSION, consentGranted: true, weeklyEnabled: true, recordingState: "active",
      latestWeekId: "2026-W53", latestStatus: "partial", readyForAiReview: true,
      latestContentSha256: createHash("sha256").update(markdown).digest("hex"), ...changes,
    }), { mode: 0o600 });
    for (const controls of [{ schemaVersion: -1 }, { consentGranted: false }, { weeklyEnabled: false },
      { latestWeekId: "2026-W52" }, { latestContentSha256: "bad" }, { readyForAiReview: false }]) {
      writeIndex(controls);
      assert.match(run(), /^SKIP:/);
    }
    writeIndex({});
    const output = run();
    assert.match(output, /^REVIEW 2026-W53 \(partial\)/);
    assert.match(output, /example metric/);
    assert.match(output, /Session rows included in aggregates: 1/);
    assert.doesNotMatch(output, /private-row/);
    chmodSync(file, 0o644);
    assert.match(run(), /^SKIP:/);
    rmSync(file);
    symlinkSync("latest.json", file);
    assert.match(run(), /^SKIP:/);
  });

function runWeeklyReviewWithMarkdown(t, markdown) {
  const home = mkdtempSync(join(tmpdir(), "weekly-review-trunc-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const directory = join(home, ".local/share/paseo-token-monitor-plugins/reports");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "2026-W53.md"), markdown, { mode: 0o600 });
  writeFileSync(join(directory, "latest.json"), JSON.stringify({
    schemaVersion: ANALYTICS_SCHEMA_VERSION, consentGranted: true, weeklyEnabled: true, recordingState: "active",
    latestWeekId: "2026-W53", latestStatus: "ready", readyForAiReview: true,
    latestContentSha256: createHash("sha256").update(markdown).digest("hex"),
  }), { mode: 0o600 });
  return execFileSync(process.execPath, ["--input-type=module", "-e",
    'Date.now = () => Date.parse("2027-01-04T09:00:00+08:00"); await import("./scripts/weekly-review.mjs")'],
  { cwd: join(__dirname, ".."), env: { ...process.env, HOME: home }, encoding: "utf8" });
}

function extractSection(output, heading) {
  const body = output.replace(/^REVIEW [^\n]+\n/, "").replace(/\n$/, "");
  return body.split(/^(?=##+ )/m).find((s) => s.startsWith(heading)) ?? "";
}

test("weekly-review preserves exact paseo-audit rows on truncation within 12,000 chars and counts omitted rows",
  { skip: process.platform === "win32" }, t => {
    const pad = "x".repeat(120);
    const makeSkillRows = (count, prefix = "skill") =>
      Array.from({ length: count }, (_, i) => `| ${prefix}-${String(i).padStart(3, "0")} | ${i + 1} | ${pad} |`).join("\n");

    // 1. Under limit -> untouched, no [Table shortened]
    const underLimit = "## 7. Skill Summary\n| Skill | Turns | Note |\n| :--- | ---: | :--- |\n" + makeSkillRows(10) + "\n";
    const underOut = runWeeklyReviewWithMarkdown(t, underLimit);
    assert.doesNotMatch(underOut, /\[Table shortened/);
    assert.match(underOut, /skill-009/);

    // 2. Over limit with paseo-audit ABOVE cutoff -> not duplicated, <= 12,000
    const aboveMd =
      "## 7. Skill Summary\n| Skill | Turns | Note |\n| :--- | ---: | :--- |\n" +
      `| paseo-audit | 7 | ${pad} |\n` +
      makeSkillRows(120) + "\n";
    const aboveSec = extractSection(runWeeklyReviewWithMarkdown(t, aboveMd), "## 7. Skill Summary");
    assert.ok(aboveSec.length <= 12_000, `Expected <= 12000, got ${aboveSec.length}`);
    assert.equal((aboveSec.match(/\| paseo-audit \|/g) || []).length, 1);
    assert.match(aboveSec, /\[Table shortened — \d+ rows omitted\]/);

    // 3. Over limit with paseo-audit PAST cutoff (exact, trend dot, and cross-provider formats) -> all preserved, exact N
    const tailRows = [
      `| paseo-audit | 9 | ${pad} |`,
      `| paseo-audit · codex · gpt-5.4 · exact | 4 | ${pad} |`,
      `| codex | paseo-audit | exact | ${pad} |`,
    ];
    const pastMd =
      "### Skill performance by week\n| Skill | Turns | Note |\n| :--- | ---: | :--- |\n" +
      makeSkillRows(120) + "\n" +
      tailRows.join("\n") + "\n";
    const pastSec = extractSection(runWeeklyReviewWithMarkdown(t, pastMd), "### Skill performance by week");
    assert.ok(pastSec.length <= 12_000, `Expected <= 12000, got ${pastSec.length}`);
    for (const row of tailRows) {
      assert.ok(pastSec.includes(row), `Missing preserved row: ${row}`);
    }
    const matchPast = /\[Table shortened — (\d+) rows omitted\]/.exec(pastSec);
    assert.ok(matchPast, "Expected omitted row count");
    const keptNonAudit = (pastSec.match(/^\| skill-\d{3} \|/gm) || []).length;
    assert.equal(Number(matchPast[1]), 120 - keptNonAudit, "Omitted count must exclude preserved paseo-audit rows");

    // 4. Over limit with NO paseo-audit row + similar-looking names -> NOT preserved, exact N
    const noAuditMd =
      "### Cross-Provider Skill Execution Cost Estimates\n| Provider | Skill | Note |\n| :--- | :--- | :--- |\n" +
      makeSkillRows(120) + "\n" +
      `| my-paseo-audit | 2 | ${pad} |\n` +
      `| paseo-audit-v2 | 3 | ${pad} |\n` +
      `| codex | my-paseo-audit | ${pad} |\n`;
    const noAuditSec = extractSection(runWeeklyReviewWithMarkdown(t, noAuditMd), "### Cross-Provider Skill Execution Cost Estimates");
    assert.ok(noAuditSec.length <= 12_000, `Expected <= 12000, got ${noAuditSec.length}`);
    assert.doesNotMatch(noAuditSec, /my-paseo-audit|paseo-audit-v2/);
    const matchNoAudit = /\[Table shortened — (\d+) rows omitted\]/.exec(noAuditSec);
    assert.ok(matchNoAudit);
    const keptSkills = (noAuditSec.match(/^\| skill-\d{3} \|/gm) || []).length;
    assert.equal(Number(matchNoAudit[1]), 123 - keptSkills);

    // 5. Degenerate case with many paseo-audit rows exceeding 12,000 chars -> strictly <= 12,000 chars with header/separator preserved
    const floodMd =
      "## 7. Skill Summary\n| Skill | Turns | Note |\n| :--- | ---: | :--- |\n" +
      Array.from({ length: 180 }, (_, i) => `| paseo-audit | ${i} | ${pad} |`).join("\n") + "\n";
    const floodSec = extractSection(runWeeklyReviewWithMarkdown(t, floodMd), "## 7. Skill Summary");
    assert.ok(floodSec.length <= 12_000, `Expected <= 12000 on degenerate flood, got ${floodSec.length}`);
    assert.match(floodSec, /^## 7\. Skill Summary\n\| Skill \| Turns \| Note \|\n\| :--- \| ---: \| :--- \|\n\| paseo-audit \|/);
    assert.match(floodSec, /\[Table shortened — \d+ rows omitted\]/);

    // 5b. Prose preamble + preserved paseo-audit rows exceeding limit re-emits table header/separator
    const preamble = "Observed weekly summary notes.\n".repeat(25);
    const preambleMd =
      "### Skill performance by week\n" +
      preamble +
      "| Skill | Turns | Note |\n| :--- | ---: | :--- |\n" +
      Array.from({ length: 10 }, (_, i) => `| other-${i} | ${i} | ${pad} |`).join("\n") + "\n" +
      Array.from({ length: 90 }, (_, i) => `| paseo-audit | ${i} | ${pad} |`).join("\n") + "\n";
    const preambleSec = extractSection(runWeeklyReviewWithMarkdown(t, preambleMd), "### Skill performance by week");
    assert.ok(preambleSec.length <= 12_000, `Expected <= 12000 with preamble, got ${preambleSec.length}`);
    assert.match(preambleSec, /\| Skill \| Turns \| Note \|\n\| :--- \| ---: \| :--- \|\n\| paseo-audit \|/);
    assert.equal((preambleSec.match(/\| Skill \| Turns \| Note \|/g) || []).length, 1);
    assert.match(preambleSec, /\[Table shortened — \d+ rows omitted\]/);

    // 6. Non-table prose truncation keeps [Table shortened] fallback
    const proseMd = "## 1. Overview\n" + "prose line here\n".repeat(400);
    const proseSec = extractSection(runWeeklyReviewWithMarkdown(t, proseMd), "## 1. Overview");
    assert.ok(proseSec.length <= 3200, `Expected <= 3200, got ${proseSec.length}`);
    assert.match(proseSec, /\[Table shortened\]\n/);
    assert.doesNotMatch(proseSec, /rows omitted/);
  });
