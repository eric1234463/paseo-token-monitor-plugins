// The scheduled Paseo agent needs only the public report, never the recording database.
import { createHash } from "node:crypto";
import { constants, lstatSync, openSync, closeSync, fstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const directory = join(homedir(), ".local", "share", "paseo-token-monitor-plugins", "reports");
const day = 86_400_000;
const now = new Date(Date.now() + 8 * 3_600_000);
// The Thursday in the previous ISO week determines its year, including at New Year.
now.setUTCHours(0, 0, 0, 0);
const thursday = new Date(now.getTime() - ((now.getUTCDay() || 7) + 3) * day);
const year = thursday.getUTCFullYear();
const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * day));
const expected = `${year}-W${String(week).padStart(2, "0")}`;

function privateEntry(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

function read(name, maxBytes) {
  const fd = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || !privateEntry(stat) || stat.size > maxBytes) throw new Error();
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

function weeklyInput() {
  for (const path of [join(directory, ".."), directory]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || !privateEntry(stat)) throw new Error();
  }
  const index = read("latest.json", 16_384);
  const state = JSON.parse(index.toString("utf8"));
  if (state.schemaVersion !== 3 || state.consentGranted !== true || state.weeklyEnabled !== true ||
      !["active", "paused"].includes(state.recordingState)) return "SKIP: Weekly review disabled or unavailable.";
  if (state.latestWeekId !== expected) return null;
  if (state.latestStatus === "empty") return "SKIP: No eligible activity.";
  if (!["partial", "ready"].includes(state.latestStatus) || state.readyForAiReview !== true) return null;
  const bytes = read(expected + ".md", 32 * 1024 * 1024);
  if (createHash("sha256").update(bytes).digest("hex") !== state.latestContentSha256) return null;
  if (!read("latest.json", 16_384).equals(index)) return null;

  // Weekly totals include every session. Keep the detailed pseudonymous ledger on disk.
  const sections = bytes.toString("utf8").split(/^(?=##+ )/m);
  const input = sections.map(section => {
    if (/^[^\n]*All-Session Breakdown/i.test(section)) {
      const rows = section.split("\n").filter(line => line.startsWith("| ")).length;
      return `## Session rows included in aggregates: ${Math.max(0, rows - 2)}\n`;
    }
    const limit = /skill|workflow/i.test(section.split("\n", 1)[0]) ? 12_000 : 3200;
    const text = section.length > limit ? section.slice(0, section.lastIndexOf("\n", limit) + 1) + "[Table shortened]\n" : section;
    return text;
  }).join("");
  return `REVIEW ${expected} (${state.latestStatus})\n${input}`;
}

// The plugin and schedule can wake up in either order at 09:00.
const deadline = Date.now() + (process.argv.includes("--wait") ? 150_000 : 0);
let result;
do {
  try {
    result = weeklyInput();
  } catch (error) {
    if (error.code !== "ENOENT") {
      result = "SKIP: Could not verify private weekly input.";
    }
  }
  if (result || Date.now() >= deadline) break;
  await delay(5000);
} while (true);
console.log(result ?? `SKIP: Verified weekly input for ${expected} unavailable.`);
