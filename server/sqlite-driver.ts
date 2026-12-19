export interface SqliteStatement {
  run(...params: unknown[]): { changes: number };
  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined;
  all<T = Record<string, unknown>>(...params: unknown[]): T[];
}

export interface SqliteDatabase {
  readonly runtime: "node:sqlite" | "bun:sqlite";
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type RawStatement = {
  run(...params: unknown[]): { changes?: number | bigint } | undefined;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
};

type RawDatabase = {
  exec(sql: string): void;
  prepare(sql: string): RawStatement;
  close(): void;
};

function wrapDatabase(raw: RawDatabase, runtime: "node:sqlite" | "bun:sqlite"): SqliteDatabase {
  return {
    runtime,
    exec(sql: string) {
      raw.exec(sql);
    },
    prepare(sql: string): SqliteStatement {
      const stmt = raw.prepare(sql);
      return {
        run(...params: unknown[]) {
          const res = stmt.run(...params);
          const changes = res && typeof res.changes !== "undefined" ? Number(res.changes) : 0;
          return { changes: Number.isFinite(changes) ? changes : 0 };
        },
        get<T = Record<string, unknown>>(...params: unknown[]) {
          const row = stmt.get(...params);
          return (row === null || row === undefined ? undefined : (row as T));
        },
        all<T = Record<string, unknown>>(...params: unknown[]) {
          const rows = stmt.all(...params);
          return Array.isArray(rows) ? (rows as T[]) : [];
        },
      };
    },
    close() {
      raw.close();
    },
  };
}

/**
 * Open a local SQLite database using built-in Node (`node:sqlite`) or Bun (`bun:sqlite`) drivers.
 * Never crashes at module load time; throws a sanitized error only when opening fails.
 */
export async function openSqliteDatabase(dbPath: string): Promise<SqliteDatabase> {
  let nodeErr: unknown = null;
  try {
    const mod = (await import("node:sqlite")) as { DatabaseSync?: new (path: string) => RawDatabase };
    if (typeof mod.DatabaseSync === "function") {
      const db = new mod.DatabaseSync(dbPath);
      return wrapDatabase(db, "node:sqlite");
    }
  } catch (err) {
    nodeErr = err;
  }

  try {
    // Dynamic specifier prevents static bundlers/TS from requiring bun:sqlite on Node.
    const bunSpec = "bun:sqlite";
    const mod = (await import(bunSpec)) as { Database?: new (path: string) => RawDatabase };
    if (typeof mod.Database === "function") {
      const db = new mod.Database(dbPath);
      return wrapDatabase(db, "bun:sqlite");
    }
  } catch {
    // Fall through to report runtime unavailability cleanly.
  }

  const reason = nodeErr instanceof Error ? nodeErr.message : "SQLite runtime driver unavailable";
  throw new Error(`SQLite unavailable (${reason.slice(0, 120)})`);
}
