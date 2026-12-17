import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Pool } from "pg";
import { migrateDatabase } from "../../db/migrate.ts";
import journal from "../../db/migrations/meta/_journal.json" with { type: "json" };
import { temporaryPostgres } from "./test-postgres.ts";

const db = join(import.meta.dirname, "../../db");
const migrations = join(db, "migrations");
const bin = process.env.BAC_TEST_POSTGRES_BIN;

function deploy(env: Record<string, string>) {
  return spawnSync(process.execPath, [join(db, "run-migrations.ts"), "--vercel"], {
    encoding: "utf8",
    env: { VERCEL: "1", NODE_ENV: "production", ...env },
  });
}

it("skips preview builds even with a database URL and fails closed on misconfigured production", () => {
  const preview = deploy({ VERCEL_ENV: "preview", DATABASE_URL: "invalid" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Skipping/);
  for (const branch of ["main", "other"]) {
    const result = deploy({ VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: branch });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Deployment blocked/);
  }
});

// Use only private, short-lived clusters for tests that simulate schema damage.
if (bin) {
  it("adopts existing measurements and accounts in place, including installations before HTTPS", async (t) => {
    const url = temporaryPostgres(bin);
    const pool = new Pool({ connectionString: url });
    t.after(() => pool.end());
    await pool.query(readFileSync(join(migrations, "0000_baseline.sql"), "utf8"));
    await pool.query(`
      DROP TABLE https_checks, auth_rate_limit;
      INSERT INTO auth_user (name, email, "emailVerified") VALUES ('Test','proof@example.com',true);
      INSERT INTO boxes (box_id, ingest_token_hash, view_token_hash)
        VALUES ('test', repeat('a',64), repeat('b',64));
      INSERT INTO rounds (box_id, boot_id, uptime_us, at, clock_synchronized, version,
                          duration_us, probe_count, probe_interval_us, probe_timeout_us)
        VALUES ('test', gen_random_uuid(), 1, now(), true, 'dev', 2, 5, 3, 4);
    `);
    const before = await pool.query("SELECT id, boot_id FROM rounds");
    const env = { DATABASE_URL: url, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main" };
    const wrongBranch = deploy({ ...env, VERCEL_GIT_COMMIT_REF: "other" });
    assert.equal(wrongBranch.status, 1);
    const result = deploy(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await migrateDatabase(pool), 0);
    assert.deepEqual((await pool.query("SELECT id, boot_id FROM rounds")).rows, before.rows);
    assert.equal((await pool.query("SELECT email FROM auth_user")).rows[0].email, "proof@example.com");
    for (const table of ["https_checks", "auth_rate_limit"]) {
      assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount, 0);
    }
    await pool.query("UPDATE __drizzle_migrations SET hash = 'changed'");
    const mismatch = deploy(env);
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stderr, /Deployment blocked/);
    assert.ok(!mismatch.stderr.includes(url));
  });

  it("serializes simultaneous deploys, rolls back a failed upgrade and retries once", async (t) => {
    const pool = new Pool({ connectionString: temporaryPostgres(bin) });
    t.after(() => pool.end());
    const applied = await Promise.all([migrateDatabase(pool), migrateDatabase(pool)]);
    assert.deepEqual(applied.sort(), [0, journal.entries.length]);

    const folder = mkdtempSync("/tmp/bac-journal.");
    t.after(() => rmSync(folder, { recursive: true }));
    cpSync(migrations, folder, { recursive: true });
    const last = journal.entries.at(-1)!;
    const next = { ...last, idx: last.idx + 1, tag: "test_upgrade", when: last.when + 1 };
    writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({
      ...journal, entries: [...journal.entries, next],
    }));
    const file = join(folder, "test_upgrade.sql");
    const ddl = "CREATE TABLE migration_proof (id integer PRIMARY KEY);";
    writeFileSync(file, ddl + "\n--> statement-breakpoint\nSELECT 1 / 0;");
    await assert.rejects(migrateDatabase(pool, folder), { code: "22012" });
    assert.equal((await pool.query("SELECT to_regclass('migration_proof') AS name")).rows[0].name, null);
    assert.equal(await migrateDatabase(pool), 0);
    writeFileSync(file, ddl);
    assert.equal(await migrateDatabase(pool, folder), 1);
    assert.equal(await migrateDatabase(pool, folder), 0);
    await assert.rejects(migrateDatabase(pool), /history differs/);
  });

  it("does not mark an incompatible existing database migrated", async (t) => {
    const pool = new Pool({ connectionString: temporaryPostgres(bin) });
    t.after(() => pool.end());
    await pool.query("CREATE TABLE auth_rate_limit (old_id int); INSERT INTO auth_rate_limit VALUES (7)");
    await assert.rejects(migrateDatabase(pool), /Incompatible baseline column/);
    assert.deepEqual((await pool.query("SELECT * FROM auth_rate_limit")).rows, [{ old_id: 7 }]);
    assert.equal((await pool.query("SELECT to_regclass('__drizzle_migrations') AS name")).rows[0].name, null);
  });
}
