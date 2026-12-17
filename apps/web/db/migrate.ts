import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { Pool, PoolClient } from "pg";
import baseline from "./migrations/meta/0000_snapshot.json" with { type: "json" };

// Only errors made here can be printed by the deployment CLI. A database
// driver error can include SQL, row contents or connection details.
export class MigrationError extends Error {}

const migrationsFolder = join(import.meta.dirname, "migrations");

// CREATE TABLE IF NOT EXISTS alone would silently accept an incompatible
// pre-v1 database. Check the original snapshot before recording its adoption,
// not the latest schema (which will change as more migrations are added).
async function verifyBaseline(client: PoolClient) {
  const tables = Object.values(baseline.tables);
  const { rows } = await client.query<{
    name: string;
    columns: Record<string, { type: string; required: boolean; identity: string }>;
    constraints: string[];
  }>(
    `SELECT t.relname AS name,
            jsonb_object_agg(a.attname, jsonb_build_object(
              'type', format_type(a.atttypid, a.atttypmod),
              'required', a.attnotnull, 'identity', a.attidentity
            )) AS columns,
            ARRAY(SELECT conname::text FROM pg_constraint WHERE conrelid = t.oid AND convalidated) AS constraints
       FROM pg_class t JOIN pg_attribute a ON a.attrelid = t.oid
      WHERE t.relnamespace = 'public'::regnamespace AND t.relkind = 'r'
        AND t.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
      GROUP BY t.oid`,
    [tables.map((table) => table.name)],
  );
  for (const table of tables) {
    const found = rows.find((row) => row.name === table.name);
    for (const column of Object.values(table.columns)) {
      const actual = found?.columns[column.name];
      if (
        !actual || actual.type !== column.type || actual.required !== column.notNull ||
        actual.identity !== ("identity" in column ? "a" : "")
      ) {
        throw new MigrationError(`Incompatible baseline column: ${table.name}.${column.name}`);
      }
    }
    const constraints = [
      ...Object.keys(table.foreignKeys),
      ...Object.keys(table.uniqueConstraints),
      ...Object.keys(table.checkConstraints),
      ...Object.keys(table.compositePrimaryKeys),
    ];
    if (Object.values(table.columns).some((column) => column.primaryKey)) {
      constraints.push(`${table.name}_pkey`);
    }
    for (const name of constraints) {
      if (!found?.constraints.includes(name)) throw new MigrationError(`Missing baseline constraint: ${name}`);
    }
  }
}

// Drizzle's default PostgreSQL runner reads the latest timestamp *before*
// starting its transaction. Use its files, checksums and journal format, but
// take a transaction-scoped lock before reading history, even on a pooler.
export async function migrateDatabase(pool: Pool, folder = migrationsFolder) {
  const migrations = readMigrationFiles({ migrationsFolder: folder });
  if (migrations.length === 0 || migrations.some((m, i) =>
    !Number.isSafeInteger(m.folderMillis) ||
    (i > 0 && m.folderMillis <= migrations[i - 1].folderMillis)
  )) {
    throw new MigrationError("Invalid Drizzle migration order");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = public");
    await client.query("SET LOCAL lock_timeout = '15s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('bac.web.migrations'))");
    await client.query(`CREATE TABLE IF NOT EXISTS public.__drizzle_migrations (
      id serial PRIMARY KEY, hash text NOT NULL, created_at bigint NOT NULL UNIQUE
    )`);
    const { rows } = await client.query<{ hash: string; created_at: string }>(
      "SELECT hash, created_at FROM public.__drizzle_migrations ORDER BY id",
    );
    for (const [i, row] of rows.entries()) {
      const migration = migrations[i];
      if (!migration || row.hash !== migration.hash || Number(row.created_at) !== migration.folderMillis) {
        throw new MigrationError(`Migration history differs at entry ${i}; refusing to continue`);
      }
    }
    for (let i = rows.length; i < migrations.length; i++) {
      const migration = migrations[i];
      for (const statement of migration.sql) await client.query(statement);
      if (i === 0) await verifyBaseline(client);
      await client.query("INSERT INTO public.__drizzle_migrations (hash, created_at) VALUES ($1, $2)", [
        migration.hash, migration.folderMillis,
      ]);
    }
    await client.query("COMMIT");
    return migrations.length - rows.length;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
