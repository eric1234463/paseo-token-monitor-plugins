import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { SupportedProvider } from "../shared/providers";

/** Reader implementations in server/history.ts; null = no readable local history. */
export type ReaderKind = "claude" | "codex" | "grok" | "devin" | "antigravity" | "pi";

export interface ServerProvider {
  /** Root directory of session logs, or the database file itself for single-file providers. */
  root: string;
  /** Extra root scanned for history only (e.g. Codex archived sessions). */
  archiveRoot?: string;
  kind: ReaderKind | null;
  /** True when root is one file holding every session (readers filter rows by sessionId). */
  singleFile?: boolean;
  /** Fixed relative file under <root>/<sessionId>/ (avoids deep recursive scans). */
  sessionSubpath?: string;
  /** Which files under root carry usage; defaults to *.jsonl. */
  fileMatch?(name: string): boolean;
  /** Whether a log file belongs to a session; unused for single-file providers. */
  sessionMatch?(path: string, sessionId: string): boolean;
}

// Adding a provider with readable logs is one entry here plus one in shared/providers.ts.
export const serverProviders: Record<SupportedProvider, ServerProvider> = {
  codex: {
    root: join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "sessions"),
    archiveRoot: join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "archived_sessions"),
    kind: "codex",
    sessionMatch: (path, sessionId) => basename(path).endsWith(`-${sessionId}.jsonl`),
  },
  claude: {
    root: join(process.env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_HOME ?? join(homedir(), ".claude"), "projects"),
    kind: "claude",
    sessionMatch: (path, sessionId) => basename(path) === `${sessionId}.jsonl`,
  },
  grok: {
    root: join(process.env.GROK_HOME ?? join(homedir(), ".grok"), "sessions"),
    kind: "grok",
    fileMatch: (name) => name === "usage.json",
    sessionMatch: (path, sessionId) => basename(dirname(path)) === sessionId,
  },
  devin: {
    root: join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "devin", "cli", "sessions.db"),
    kind: "devin",
    singleFile: true,
  },
  antigravity: {
    root: join(process.env.ANTIGRAVITY_HOME ?? join(homedir(), ".gemini", "antigravity-cli"), "brain"),
    kind: "antigravity",
    sessionSubpath: join(".system_generated", "logs", "transcript.jsonl"),
  },
  pi: {
    root: join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "sessions"),
    kind: "pi",
    sessionMatch: (path, sessionId) => basename(path).endsWith(`_${sessionId}.jsonl`),
  },
};

export const defaultRoots = Object.fromEntries(
  (Object.entries(serverProviders) as Array<[SupportedProvider, ServerProvider]>).flatMap(([id, spec]) =>
    spec.archiveRoot ? [[id, spec.root], [`${id}Archive`, spec.archiveRoot]] : [[id, spec.root]],
  ),
) as Record<SupportedProvider, string> & { codexArchive?: string };
