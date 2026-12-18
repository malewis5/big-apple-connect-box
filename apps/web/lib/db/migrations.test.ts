import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";
import { Pool } from "pg";
import { migrateDatabase } from "../../db/migrate.ts";
import vercel from "../../vercel.json" with { type: "json" };
import { temporaryPostgres } from "./test-postgres.ts";

const web = join(import.meta.dirname, "../..");
const bin = process.env.BAC_TEST_POSTGRES_BIN;

it("builds before migrating main or setting up a disposable preview", () => {
  // Trace the actual deployment command without building Next or contacting a database.
  function build(env: Record<string, string>) {
    return spawnSync("sh", ["-c", `pnpm() { echo "$*"; test "$2" != "$FAIL"; }\n${vercel.buildCommand}`], {
      encoding: "utf8",
      env: { NODE_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", VERCEL_ENV: "production", ...env },
    });
  }
  const preview = build({ VERCEL_ENV: "preview" });
  assert.equal(preview.status, 0);
  assert.equal(preview.stdout, "run build\nrun db:seed --preview\n");
  assert.notEqual(build({ VERCEL_ENV: "preview", FAIL: "db:seed" }).status, 0);
  assert.equal(build({ VERCEL_ENV: "preview", FAIL: "build" }).stdout, "run build\n");
  assert.equal(build({ VERCEL_ENV: "development" }).stdout, "run build\n");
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
  it("only seeds the pinned preview project, even on concurrent builds", async (t) => {
    const url = temporaryPostgres(bin);
    const pool = new Pool({ connectionString: url });
    t.after(() => pool.end());
    const seed = (overrides = {}, args = ["--preview"]) =>
      promisify(execFile)(process.execPath, ["db/seed.ts", ...args], {
        cwd: web,
        env: {
          NODE_ENV: "production",
          VERCEL_ENV: "preview",
          PREVIEW_NEON_PROJECT_ID: "demo",
          NEON_PROJECT_ID: "demo",
          PGHOST_UNPOOLED: "localhost",
          DATABASE_URL_UNPOOLED: url,
          DATABASE_URL: "postgres://localhost:1/never-use-runtime-for-preview-seeding",
          ...overrides,
        },
      });
    for (const bad of [
      { VERCEL_ENV: "production" }, { NEON_PROJECT_ID: "other" },
      { PREVIEW_NEON_PROJECT_ID: "" }, { PGHOST_UNPOOLED: "other" },
      { DATABASE_URL_UNPOOLED: "", DATABASE_URL: url },
    ]) await assert.rejects(seed(bad));
    await assert.rejects(seed({ DATABASE_URL: url }, ["--force"]));
    assert.equal((await pool.query("SELECT to_regclass('boxes') AS name")).rows[0].name, null);

    const results = await Promise.all([seed(), seed()]);
    for (const { stdout } of results) assert.doesNotMatch(stdout, /localhost|token|postgres:/);
    assert.equal((await pool.query("SELECT * FROM boxes")).rowCount, 3);
    assert.equal((await pool.query("SELECT * FROM rounds")).rowCount, 150);
    assert.equal((await pool.query("SELECT * FROM scans")).rowCount, 30);
    const before = await pool.query("SELECT id FROM rounds ORDER BY id");
    const journal = await pool.query("SELECT * FROM public.__drizzle_migrations");
    assert.ok(journal.rowCount);
    await pool.query(`INSERT INTO boxes (box_id, ingest_token_hash, claim_key_hash)
                      VALUES ('other', repeat('a',64), repeat('b',64))`);
    await pool.query(`UPDATE rounds SET at = at - interval '2 months';
                      UPDATE scans SET started_at = started_at - interval '2 months',
                                       completed_at = completed_at - interval '2 months'`);
    await seed();
    assert.equal((await pool.query("SELECT * FROM boxes WHERE box_id='other'")).rowCount, 1);
    assert.equal((await pool.query("SELECT id FROM rounds WHERE at > now() - interval '1 day'")).rowCount, 150);
    assert.equal((await pool.query("SELECT id FROM scans WHERE started_at > now() - interval '7 days'")).rowCount, 30);
    assert.deepEqual((await pool.query("SELECT id FROM rounds ORDER BY id")).rows, before.rows);
    assert.deepEqual((await pool.query("SELECT * FROM public.__drizzle_migrations")).rows, journal.rows);

    // Claiming a demo box must not break later preview builds.
    const { rows: [owner] } = await pool.query(
      `INSERT INTO auth_user (name, email, "emailVerified")
       VALUES ('Demo', 'demo@example.com', true) RETURNING id`,
    );
    await pool.query(
      `UPDATE boxes SET owner_id = $1, claimed_at = now(), upload_since = now()
        WHERE box_id = 'bac_demo_online'`,
      [owner.id],
    );
    await seed();
    assert.equal(
      (await pool.query("SELECT owner_id FROM boxes WHERE box_id = 'bac_demo_online'")).rows[0].owner_id,
      owner.id,
    );
  });

  it("Drizzle Kit adopts pre-HTTPS data, removes legacy boxes and shares its journal with the ORM", async (t) => {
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
    const result = runKit(url);
    assert.equal(result.status, 0, result.stderr);
    const history = await pool.query("SELECT * FROM public.__drizzle_migrations");
    assert.ok(history.rows.length > 0);
    await migrateDatabase(pool);
    assert.deepEqual((await pool.query("SELECT * FROM public.__drizzle_migrations")).rows, history.rows);
    assert.equal((await pool.query("SELECT * FROM boxes")).rowCount, 0);
    assert.equal((await pool.query("SELECT * FROM rounds")).rowCount, 0);
    assert.equal((await pool.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name = 'boxes' AND column_name = 'view_token_hash'`
    )).rowCount, 0);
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
