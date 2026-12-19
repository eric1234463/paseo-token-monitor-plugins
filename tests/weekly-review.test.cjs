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
