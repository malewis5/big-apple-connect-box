import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Pool } from "pg";
import { migrateDatabase } from "../../db/migrate.ts";
import vercel from "../../vercel.json" with { type: "json" };
import { temporaryPostgres } from "./test-postgres.ts";

const web = join(import.meta.dirname, "../..");
const bin = process.env.BAC_TEST_POSTGRES_BIN;

it("only starts migrations after a successful production build of main", () => {
  // Trace the actual deployment command without building Next or contacting a database.
  function build(env: Record<string, string>) {
    return spawnSync("sh", ["-c", `pnpm() { echo "$*"; test "$2" != "$FAIL"; }\n${vercel.buildCommand}`], {
      encoding: "utf8",
      env: { NODE_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", VERCEL_ENV: "production", ...env },
    });
  }
  const preview = build({ VERCEL_ENV: "preview" });
  assert.equal(preview.status, 0);
  assert.equal(preview.stdout, "run build\n");
  const failed = build({ FAIL: "build" });
  assert.notEqual(failed.status, 0);
  assert.equal(failed.stdout, "run build\n");
  const production = build({});
  assert.equal(production.status, 0);
  assert.equal(production.stdout, "run build\nrun db:migrate\n");
  assert.notEqual(build({ VERCEL_GIT_COMMIT_REF: "other" }).status, 0);
  assert.notEqual(build({ FAIL: "db:migrate" }).status, 0);
});

// Only point the CLI at a private, short-lived cluster, never an existing URL.
if (bin) {
  it("Drizzle Kit adopts pre-HTTPS data and shares its journal with the ORM", async (t) => {
    const url = temporaryPostgres(bin);
    const pool = new Pool({ connectionString: url });
    t.after(() => pool.end());
    await pool.query(readFileSync(join(web, "db/migrations/0000_baseline.sql"), "utf8"));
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
    const result = runKit(url);
    assert.equal(result.status, 0, result.stderr);
    const history = await pool.query("SELECT * FROM public.__drizzle_migrations");
    assert.ok(history.rows.length > 0);
    await migrateDatabase(pool);
    assert.deepEqual((await pool.query("SELECT * FROM public.__drizzle_migrations")).rows, history.rows);
    assert.deepEqual((await pool.query("SELECT id, boot_id FROM rounds")).rows, before.rows);
    assert.equal((await pool.query("SELECT email FROM auth_user")).rows[0].email, "proof@example.com");
    for (const table of ["https_checks", "auth_rate_limit"]) {
      assert.equal((await pool.query(`SELECT * FROM ${table}`)).rowCount, 0);
    }
  });

  it("Drizzle Kit rolls back a failed baseline and can retry", async (t) => {
    const url = temporaryPostgres(bin);
    const pool = new Pool({ connectionString: url });
    t.after(() => pool.end());
    await pool.query("CREATE TABLE auth_rate_limit (old_id int); INSERT INTO auth_rate_limit VALUES (7)");
    assert.notEqual(runKit(url).status, 0);
    assert.deepEqual((await pool.query("SELECT * FROM auth_rate_limit")).rows, [{ old_id: 7 }]);
    assert.equal((await pool.query("SELECT to_regclass('rounds') AS name")).rows[0].name, null);
    assert.equal((await pool.query("SELECT * FROM public.__drizzle_migrations")).rowCount, 0);
    await pool.query("ALTER TABLE auth_rate_limit RENAME TO legacy_limits");
    const retry = runKit(url);
    assert.equal(retry.status, 0, retry.stderr);
  });
}

function runKit(url: string) {
  return spawnSync("drizzle-kit", ["migrate"], {
    cwd: web,
    encoding: "utf8",
    env: { NODE_ENV: "test", PATH: `${web}/node_modules/.bin:${process.env.PATH}`, DATABASE_URL: url },
  });
}
