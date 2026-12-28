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

function isTableRow(line) {
  return /^\|.*\|\s*$/.test(line);
}

function isTableSeparator(line) {
  return /^\|\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|\s*$/.test(line);
}

function isPaseoAuditRow(line) {
  if (!line.startsWith("| ") || isTableSeparator(line)) return false;
  // Section 7 / Skill performance: "| paseo-audit |" or "| paseo-audit · ..."
  if (/^\|\s*paseo-audit(?:\s*\||\s*·\s)/.test(line)) return true;
  // Cross-Provider format: "| <provider> | paseo-audit |"
  if (/^\|\s*[^|\r\n]+\|\s*paseo-audit\s*\|/.test(line)) return true;
  return false;
}

function formatShortenedMarker(omittedRows) {
  return omittedRows > 0 ? `[Table shortened — ${omittedRows} rows omitted]\n` : "[Table shortened]\n";
}

function shortenSection(section, limit, preservePaseoAudit) {
  if (section.length <= limit) return section;

  const lines = section.split("\n");
  if (section.endsWith("\n")) lines.pop();

  const isDataRow = new Array(lines.length).fill(false);
  const tableHeaderOf = new Array(lines.length).fill(null);
  let inTableBody = false;
  let currentHeader = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (isTableSeparator(lines[i])) {
      inTableBody = true;
      currentHeader = {
        start: i > 0 && isTableRow(lines[i - 1]) ? i - 1 : i,
        end: i,
      };
    } else if (isTableRow(lines[i])) {
      isDataRow[i] = inTableBody;
      if (inTableBody) tableHeaderOf[i] = currentHeader;
    } else {
      inTableBody = false;
      currentHeader = null;
    }
  }

  const lineLen = new Array(lines.length);
  const prefixLen = new Array(lines.length + 1).fill(0);
  for (let i = 0; i < lines.length; i += 1) {
    lineLen[i] = lines[i].length + 1;
    prefixLen[i + 1] = prefixLen[i] + lineLen[i];
  }

  const totalDataRows = isDataRow.reduce((acc, v) => acc + (v ? 1 : 0), 0);
  const worstMarkerLen = formatShortenedMarker(totalDataRows).length;

  let cutIdx = 0;
  while (cutIdx < lines.length && prefixLen[cutIdx + 1] + worstMarkerLen <= limit) {
    cutIdx += 1;
  }

  const preservedSet = new Set();
  const buildResult = (cut, preservedIndices) => {
    let omitted = 0;
    for (let i = cut; i < lines.length; i += 1) {
      if (isDataRow[i] && !preservedSet.has(i)) omitted += 1;
    }
    const marker = formatShortenedMarker(omitted);
    const prefix = cut > 0 ? lines.slice(0, cut).join("\n") + "\n" : "";
    // Re-emit the owning table header/separator when pullback cut below it so rows stay labelled.
    const emittedHeaders = new Set();
    const preservedParts = [];
    for (const idx of preservedIndices) {
      const hdr = tableHeaderOf[idx];
      if (hdr && hdr.end >= cut && !emittedHeaders.has(hdr.start)) {
        emittedHeaders.add(hdr.start);
        for (let h = hdr.start; h <= hdr.end; h += 1) {
          if (h >= cut) preservedParts.push(lines[h]);
        }
      }
      preservedParts.push(lines[idx]);
    }
    const preserved = preservedParts.length > 0 ? preservedParts.join("\n") + "\n" : "";
    return { text: prefix + preserved + marker, omitted, marker };
  };

  if (preservePaseoAudit) {
    const minCutIdx = lines.length > 0 && /^#+ /.test(lines[0]) && lineLen[0] + worstMarkerLen <= limit ? 1 : 0;
    const auditIndices = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (isDataRow[i] && isPaseoAuditRow(lines[i])) auditIndices.push(i);
    }

    // Collect any paseo-audit rows past cutoff and pull cutIdx back (keeping the heading) so they fit.
    let changed = true;
    while (changed) {
      changed = false;
      for (const idx of auditIndices) {
        if (idx >= cutIdx && !preservedSet.has(idx)) {
          preservedSet.add(idx);
          changed = true;
        }
      }
      const preservedIndices = [...preservedSet].sort((a, b) => a - b);
      const preservedBytes = preservedIndices.reduce((acc, i) => acc + lineLen[i], 0);
      if (prefixLen[cutIdx] + preservedBytes + worstMarkerLen > limit && cutIdx > minCutIdx) {
        while (cutIdx > minCutIdx && prefixLen[cutIdx] + preservedBytes + worstMarkerLen > limit) {
          cutIdx -= 1;
        }
        changed = true;
      }
    }

    // Recompute exact fitting for the actual marker length (and cap degenerate audit floods).
    let preservedIndices = [...preservedSet].sort((a, b) => a - b);
    let candidate = buildResult(cutIdx, preservedIndices);
    while (candidate.text.length > limit && cutIdx > minCutIdx) {
      cutIdx -= 1;
      if (isDataRow[cutIdx] && isPaseoAuditRow(lines[cutIdx]) && !preservedSet.has(cutIdx)) {
        preservedSet.add(cutIdx);
        preservedIndices = [...preservedSet].sort((a, b) => a - b);
      }
      candidate = buildResult(cutIdx, preservedIndices);
    }
    while (candidate.text.length > limit && preservedIndices.length > 0) {
      const dropped = preservedIndices.pop();
      preservedSet.delete(dropped);
      candidate = buildResult(cutIdx, preservedIndices);
    }
    if (candidate.text.length <= limit) return candidate.text;
    return candidate.marker.slice(0, limit);
  }

  let candidate = buildResult(cutIdx, []);
  while (candidate.text.length > limit && cutIdx > 0) {
    cutIdx -= 1;
    candidate = buildResult(cutIdx, []);
  }
  if (candidate.text.length <= limit) return candidate.text;
  const fallback = formatShortenedMarker(0);
  if (limit >= fallback.length) return section.slice(0, limit - fallback.length) + fallback;
  return fallback.slice(0, limit);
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
    const isSkillOrWorkflow = /skill|workflow/i.test(section.split("\n", 1)[0]);
    const limit = isSkillOrWorkflow ? 12_000 : 3200;
    return shortenSection(section, limit, isSkillOrWorkflow);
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
