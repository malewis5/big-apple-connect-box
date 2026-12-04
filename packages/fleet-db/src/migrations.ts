import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface SqlQueryResult<Row = Record<string, unknown>> {
  rows: Row[];
}

export interface SqlExecutor {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<Row>>;
  exec?(sql: string): Promise<unknown>;
  withTransaction?<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T>;
}

export interface MigrationFile {
  id: string;
  sql: string;
  checksum: string;
}

export interface MigrationRunResult {
  applied: string[];
  skipped: string[];
}

export const MIGRATIONS_TABLE = "_fleet_db_migrations";

// Stable int4 pair for pg_advisory_xact_lock serializing fleet-db migrations ("bacf" / "migr").
export const MIGRATIONS_LOCK_KEY_1 = 0x62616366;
export const MIGRATIONS_LOCK_KEY_2 = 0x6d696772;

export function resolveMigrationsDir(customDir?: string): string {
  if (customDir) {
    return customDir;
  }

  const candidates = [
    fileURLToPath(new URL("../../migrations", import.meta.url)),
    fileURLToPath(new URL("../migrations", import.meta.url)),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    `Could not locate fleet-db migrations directory (checked: ${candidates.join(", ")})`,
  );
}

export function loadMigrations(customDir?: string): MigrationFile[] {
  const dir = resolveMigrationsDir(customDir);
  const files = readdirSync(dir)
    .filter((entry) => entry.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b));

  return files.map((id) => {
    const sql = readFileSync(join(dir, id), "utf8");
    const checksum = createHash("sha256").update(sql, "utf8").digest("hex");
    return { id, sql, checksum };
  });
}

/**
 * Splits a PostgreSQL script into individual executable statements while
 * respecting single-quoted strings, double-quoted identifiers, line/block
 * comments, and dollar-quoted blocks (`$$ ... $$` or `$tag$ ... $tag$`).
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let i = 0;
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inLineComment = false;
  let blockCommentDepth = 0;
  let dollarTag: string | null = null;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      }
      i += 1;
      continue;
    }

    if (blockCommentDepth > 0) {
      if (ch === "/" && next === "*") {
        blockCommentDepth += 1;
        i += 2;
      } else if (ch === "*" && next === "/") {
        blockCommentDepth -= 1;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (dollarTag !== null) {
      if (sql.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = null;
      } else {
        i += 1;
      }
      continue;
    }

    if (inSingleQuote) {
      if (ch === "'" && next === "'") {
        i += 2;
      } else if (ch === "'") {
        inSingleQuote = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (inDoubleQuote) {
      if (ch === '"' && next === '"') {
        i += 2;
      } else if (ch === '"') {
        inDoubleQuote = false;
        i += 1;
      } else {
        i += 1;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      i += 2;
      continue;
    }

    if (ch === "/" && next === "*") {
      blockCommentDepth = 1;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingleQuote = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDoubleQuote = true;
      i += 1;
      continue;
    }

    if (ch === "$") {
      const rest = sql.slice(i);
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
      if (match) {
        dollarTag = match[0];
        i += dollarTag.length;
        continue;
      }
    }

    if (ch === ";") {
      const stmt = sql.slice(start, i).trim();
      if (stmt.length > 0 && !isCommentOnly(stmt)) {
        statements.push(stmt);
      }
      start = i + 1;
    }

    i += 1;
  }

  const trailing = sql.slice(start).trim();
  if (trailing.length > 0 && !isCommentOnly(trailing)) {
    statements.push(trailing);
  }

  return statements;
}

function isCommentOnly(stmt: string): boolean {
  const withoutComments = stmt
    .replace(/--[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
  return withoutComments.length === 0;
}

export async function executeSqlScript(
  executor: SqlExecutor,
  sql: string,
): Promise<void> {
  if (executor.exec) {
    await executor.exec(sql);
    return;
  }

  for (const statement of splitSqlStatements(sql)) {
    await executor.query(statement);
  }
}

/**
 * Executes `fn` inside a single PostgreSQL transaction. Requires a
 * transactional or single-session executor (`withTransaction` or `exec`);
 * stateless HTTP query executors are rejected because they cannot safely run
 * multi-statement transactional DDL.
 */
export async function runInTransaction<T>(
  executor: SqlExecutor,
  fn: (tx: SqlExecutor) => Promise<T>,
): Promise<T> {
  if (executor.withTransaction) {
    return executor.withTransaction(fn);
  }

  if (!executor.exec) {
    throw new Error(
      "A transactional or single-session SqlExecutor (implementing withTransaction or exec) is required; stateless HTTP executors cannot run transactional DDL.",
    );
  }

  await executor.query("BEGIN");
  try {
    const result = await fn(executor);
    await executor.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await executor.query("ROLLBACK");
    } catch {
      // Preserve the original error if rollback also fails.
    }
    throw error;
  }
}

export async function runMigrations(
  executor: SqlExecutor,
  options?: { migrationsDir?: string },
): Promise<MigrationRunResult> {
  const migrations = loadMigrations(options?.migrationsDir);

  return runInTransaction(executor, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock($1, $2)", [
      MIGRATIONS_LOCK_KEY_1,
      MIGRATIONS_LOCK_KEY_2,
    ]);

    await tx.query(`
      CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
        id TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const existing = await tx.query<{ id: string; checksum: string }>(
      `SELECT id, checksum FROM ${MIGRATIONS_TABLE} ORDER BY id ASC`,
    );
    const existingMap = new Map(existing.rows.map((r) => [r.id, r.checksum]));

    const applied: string[] = [];
    const skipped: string[] = [];

    for (const migration of migrations) {
      const recordedChecksum = existingMap.get(migration.id);
      if (recordedChecksum !== undefined) {
        if (recordedChecksum !== migration.checksum) {
          throw new Error(
            `Migration checksum mismatch for ${migration.id}: database has ${recordedChecksum}, file has ${migration.checksum}`,
          );
        }
        skipped.push(migration.id);
        continue;
      }

      await executeSqlScript(tx, migration.sql);
      await tx.query(
        `INSERT INTO ${MIGRATIONS_TABLE} (id, checksum) VALUES ($1, $2)`,
        [migration.id, migration.checksum],
      );
      applied.push(migration.id);
    }

    return { applied, skipped };
  });
}

export interface PgClientLike {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
  release?(): void;
}

export interface PgPoolLike {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
  connect(): Promise<PgClientLike>;
}

export function createPoolExecutor(pool: PgPoolLike): SqlExecutor {
  return {
    query: <Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) => pool.query<Row>(sql, params ? [...params] : undefined),
    withTransaction: async <T>(fn: (tx: SqlExecutor) => Promise<T>) => {
      const client = await pool.connect();
      const txExecutor: SqlExecutor = {
        query: <Row = Record<string, unknown>>(
          sql: string,
          params?: readonly unknown[],
        ) => client.query<Row>(sql, params ? [...params] : undefined),
      };
      try {
        await client.query("BEGIN");
        const result = await fn(txExecutor);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve original error.
        }
        throw error;
      } finally {
        client.release?.();
      }
    },
  };
}
