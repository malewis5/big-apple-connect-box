import assert from "node:assert/strict";
import { test } from "node:test";
import { sqlFleet } from "../fixtures/sql-fleet.ts";
import { AUTH_SCHEMA, authSchemaFor } from "../lib/auth-schema.ts";
import { hourOf } from "./model.ts";
import {
  DsqlStore, DSQL_HOST_MISSING, dsqlConnection, dsqlHost, hasDatabase, localDatabaseUrl, retryConflicts, SCHEMA, SEED, SHIPPING_MIGRATIONS, type Db,
} from "./dsql.ts";

const T0 = new Date("2026-12-07T18:13:44Z");
const box = { version: "v1", uptime_s: 2, last_result: "ok", health: null };
const who = (n: number) => ({ key: n.toString(16).padStart(64, "0"), pubkey: "b".repeat(64) });
const conflict = () => Object.assign(new Error("conflict"), { code: "40001" });
const quick = async () => {};
const diag = { code: "db.busy", subsystem: "store", message: "locked", site: "", http_status: null, exit_code: null, count: 1, last_hour: "2026-12-07T18:00:00Z" } as const;

test("DSQL endpoint override and Vercel's PG settings", () => {
  assert.equal(dsqlHost({ DSQL_CLUSTER_ENDPOINT: "a", PGHOST: "b" }), "a");
  assert.equal(dsqlHost({ PGHOST: "" }), undefined);
  assert.throws(() => dsqlConnection({}), { message: DSQL_HOST_MISSING });
  assert.deepEqual(dsqlConnection({ PGHOST: "h" }), { host: "h", port: 5432, user: "admin", database: "postgres" });
  assert.deepEqual(dsqlConnection({ PGHOST: "h", PGUSER: "u", PGDATABASE: "d", PGPORT: "5433" }), { host: "h", port: 5433, user: "u", database: "d" });
});

const LOCAL = "postgres://localhost:5432/fleet_dev";

test("DATABASE_URL gives local work a PostgreSQL outside production", () => {
  for (const NODE_ENV of [undefined, "development", "test"]) {
    assert.equal(localDatabaseUrl({ NODE_ENV, DATABASE_URL: LOCAL }), LOCAL);
    assert.equal(hasDatabase({ NODE_ENV, DATABASE_URL: LOCAL }), true);
  }
  assert.equal(localDatabaseUrl({ NODE_ENV: "development", DATABASE_URL: "" }), undefined);
  assert.equal(hasDatabase({ NODE_ENV: "development" }), false);
  // A cluster that is set wins over it, so its pool is the cluster's.
  assert.equal(localDatabaseUrl({ NODE_ENV: "development", DATABASE_URL: LOCAL, PGHOST: "h" }), undefined);
  assert.equal(hasDatabase({ NODE_ENV: "development", DATABASE_URL: LOCAL, PGHOST: "h" }), true);
});

test("production never reads DATABASE_URL, and still needs the cluster", () => {
  const env = { NODE_ENV: "production", DATABASE_URL: LOCAL };
  assert.equal(localDatabaseUrl(env), undefined);
  assert.equal(hasDatabase(env), false);
  assert.throws(() => dsqlConnection(env), { message: DSQL_HOST_MISSING });
  assert.equal(hasDatabase({ ...env, DSQL_CLUSTER_ENDPOINT: "c" }), true);
  assert.equal(localDatabaseUrl({ ...env, DSQL_CLUSTER_ENDPOINT: "c" }), undefined);
});

test("the auth schema is DSQL's as written, and plain PostgreSQL's without ASYNC", () => {
  assert.equal(authSchemaFor("dsql"), AUTH_SCHEMA);
  const postgres = authSchemaFor("postgres");
  assert.equal(postgres.length, AUTH_SCHEMA.length);
  assert.ok(postgres.every((sql) => !/\bASYNC\b/.test(sql)));
  assert.deepEqual(postgres.filter((sql) => sql.startsWith("CREATE TABLE")), AUTH_SCHEMA.filter((sql) => sql.startsWith("CREATE TABLE")));
  assert.ok(postgres.some((sql) => sql === 'CREATE UNIQUE INDEX IF NOT EXISTS user_email_idx ON "user" (email)'));
});

test("only 40001/OC000/OC001 are retried, with bounded exponential jitter", async () => {
  for (const error of [conflict(), new Error("retry (OC000)"), new Error("retry (OC001)"), new Error("connection refused"), Object.assign(new Error("syntax"), { code: "42601" })]) {
    const sleeps: number[] = [];
    let tries = 0;
    await assert.rejects(retryConflicts(async () => { tries++; throw error; }, async (ms) => { sleeps.push(ms); }), error);
    assert.equal(tries, /conflict|retry/.test(error.message) ? 5 : 1);
    assert.equal(sleeps.length, tries - 1);
    sleeps.forEach((ms, i) => assert.ok(ms >= 20 * 2 ** i && ms <= 60 * 2 ** i, String(ms)));
  }
});

test("schema resets on failure, retries OC001 and executes each statement only once after success", async () => {
  const failures = [new Error("no route"), new Error("retry (OC001)")];
  const { store, log } = sqlFleet(undefined, (sql) => { if (sql === SCHEMA[0] && failures.length) throw failures.shift(); });
  await assert.rejects(store.isApproved("a"), /no route/);
  await store.isApproved("a");
  await store.isApproved("b");
  assert.deepEqual(log.map((e) => e.sql).filter((sql) => /^(CREATE|ALTER)/.test(sql) || sql === SEED), [SCHEMA[0], SCHEMA[0], ...SCHEMA, ...SHIPPING_MIGRATIONS, SEED]);
  assert.deepEqual(SCHEMA.map((sql) => sql.split(" ")[5]), ["boxes", "setup_codes", "pending_boxes", "pending_slots", "events", "checkin_days", "diagnostics"]);
  assert.match(SEED, /SELECT 1, count\(\*\)::int FROM pending_boxes ON CONFLICT \(id\) DO NOTHING$/);
});

test("legacy approved rows survive the shipping migration and get stable codes", async () => {
  const { store, sqlite, log } = sqlFleet(() => T0);
  sqlite.exec(`CREATE TABLE boxes (box_key text PRIMARY KEY, pubkey text NOT NULL, first_seen text NOT NULL,
    last_seen text NOT NULL, version text NOT NULL, uptime_s integer NOT NULL, last_result text NOT NULL, health_json text)`);
  const at = hourOf(T0);
  sqlite.prepare("INSERT INTO boxes VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(who(1).key, who(1).pubkey, at, at, "v1", 2, "ok", null);
  assert.equal(await store.boxBySetupCode("2345-ABCD"), null);
  assert.ok(!log.some(({ sql }) => sql.startsWith("DELETE") || sql.startsWith("INSERT INTO setup_codes")));
  const [legacy] = await store.boxes();
  assert.equal(legacy.key, who(1).key);
  assert.equal(legacy.last_seen, at);
  assert.equal(legacy.shipped_at, null);
  assert.equal(legacy.post_ship_seen, false);
  assert.match(legacy.setup_code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.deepEqual(await store.boxBySetupCode(legacy.setup_code), legacy);
  assert.deepEqual(await store.boxes(), [legacy]);
});

test("backfill preserves a setup code assigned after selection and releases the unused reservation", async () => {
  const { key, pubkey } = who(1);
  const code = "2345-ABCD";
  const { store, sqlite } = sqlFleet(() => T0, (sql) => {
    if (!sql.startsWith("UPDATE boxes SET setup_code")) return;
    sqlite.prepare("UPDATE boxes SET setup_code = ? WHERE box_key = ?").run(code, key);
    sqlite.prepare("INSERT INTO setup_codes (setup_code, box_key) VALUES (?, ?)").run(code, key);
  });
  await store.boxes();
  const at = hourOf(T0);
  sqlite.prepare("INSERT INTO boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(key, pubkey, at, at, "v1", 2, "ok");
  const [saved] = await store.boxes();
  assert.equal(saved.setup_code, code);
  assert.deepEqual(await store.boxBySetupCode(code), saved);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM setup_codes").get()!.n, 1);
});

test("a failed commit rolls back the whole admission and always releases the connection", async () => {
  for (const [failures, error, attempts] of [[2, conflict(), 3], [5, conflict(), 5], [1, new Error("disk"), 1]] as const) {
    let commits = 0;
    const { store, log, sqlite, stats } = sqlFleet(undefined, (sql) => { if (sql === "COMMIT" && ++commits <= failures) throw error; });
    const incoming = store.checkin(who(1), box, T0);
    const success = attempts > failures;
    if (success) assert.equal(await incoming, "pending");
    else await assert.rejects(incoming, error);
    assert.equal(stats.released, attempts);
    assert.equal(log.filter(({ sql }) => sql === "ROLLBACK").length, failures);
    assert.equal(log.filter(({ sql }) => sql === "BEGIN").length, attempts);
    assert.equal(log.filter(({ sql }) => sql.startsWith("INSERT INTO pending_boxes")).length, attempts);
    assert.equal(sqlite.prepare("SELECT count FROM pending_slots").get()!.count, Number(success));
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM pending_boxes").get()!.n, Number(success));
  }
});

test("approval clears orphaned history, while an unchanged check-in doesn't write events", async () => {
  const { store, log, sqlite } = sqlFleet();
  const { key } = who(0);
  await store.checkin(who(0), box, T0);
  assert.ok(!log.some(({ sql }) => /^(UPDATE|INSERT INTO) (boxes|events|checkin_days)/.test(sql)));
  sqlite.prepare("INSERT INTO events (box_key, at, type) VALUES (?, ?, 'old')").run(key, T0.toISOString());
  sqlite.prepare("INSERT INTO checkin_days VALUES (?, '2026-12-07', 9)").run(key);
  sqlite.prepare("INSERT INTO diagnostics VALUES (?, 'v1', 'db.busy', '', 'store', 'old', NULL, NULL, 9, ?, ?)").run(key, hourOf(T0), hourOf(T0));
  assert.equal(await store.approve(key, T0), true);
  const h = (await store.history(key, T0))!;
  assert.deepEqual(h.events.map((e) => e.type), ["first seen"]);
  assert.ok(h.days.every((d) => !d.count));
  assert.deepEqual(await store.boxDiagnostics(key), []);
  log.length = 0;
  await store.checkin(who(0), box, T0);
  assert.ok(!log.some(({ sql }) => /events|pending_boxes/.test(sql)));
});

test("fleet events exclude orphans even if the event is recent and no sweep is due", async () => {
  const { store, sqlite } = sqlFleet(() => T0);
  await store.fleetEvents(5); // first read sweeps
  sqlite.prepare("INSERT INTO events (box_key, at, type) VALUES (?, ?, 'old life')").run(who(0).key, T0.toISOString());
  assert.deepEqual(await store.fleetEvents(5), []);
});

test("diagnostics of a box not approved are never written, and orphans are never read", async () => {
  const { store, log, sqlite } = sqlFleet(() => T0);
  await store.recordDiagnostics(who(0).key, "v1", [diag], T0);
  assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO diagnostics")));
  sqlite.prepare("INSERT INTO diagnostics VALUES (?, 'v1', 'db.busy', '', 'store', 'old life', NULL, NULL, 9, ?, ?)").run(who(0).key, hourOf(T0), hourOf(T0));
  assert.deepEqual(await store.fleetDiagnostics(), []);
  assert.deepEqual(await store.boxDiagnostics(who(0).key), []);
});

// Unlike SQLite, DSQL permits writes to different rows without conflict. Track
// the keys changed by each transaction separately from the version of the shared
// slot counter: without that counter, two snapshots could both take the last place.
function contention() {
  const keys = new Set<string>();
  let slots = 0, version = 0, conflicts = 0;
  function connect() {
    let seen = -1, count = 0, pending = new Set<string>();
    const writes: (() => void)[] = [];
    let counterWritten = false;
    const query: Db["query"] = async (sql, [arg] = []) => {
      const key = String(arg);
      if (sql === "BEGIN") {
        seen = version;
        count = slots;
        pending = new Set(keys);
      } else if (sql === "COMMIT") {
        if (counterWritten && seen !== version) {
          conflicts++;
          throw conflict();
        }
        if (counterWritten) {
          slots = count;
          version++;
        }
        writes.forEach((write) => write());
      } else if (/^SELECT .* FROM pending_boxes WHERE box_key/.test(sql)) {
        return { rows: pending.has(key) ? [{ box_key: key, first_seen: "t", last_seen: "t" }] : [] };
      } else if (sql.startsWith("UPDATE pending_slots SET count = count + 1")) {
        if (count >= Number(arg)) return { rows: [] };
        counterWritten = true;
        return { rows: [{ count: ++count }] };
      } else if (sql.startsWith("UPDATE pending_slots SET count = count - 1")) {
        counterWritten = true;
        count--;
      } else if (sql.startsWith("INSERT INTO pending_boxes")) writes.push(() => keys.add(key));
      else if (sql.startsWith("DELETE FROM pending_boxes")) {
        writes.push(() => keys.delete(key));
        return { rows: sql.includes("RETURNING") && pending.has(key) ? [{ box_key: key }] : [] };
      } else if (!/^(ROLLBACK|SELECT \* FROM boxes|INSERT INTO (boxes|events)|DELETE FROM (events|checkin_days|diagnostics)|UPDATE pending_boxes)/.test(sql)) {
        throw new Error(`unexpected transaction statement: ${sql}`);
      }
      return { rows: [] };
    };
    return { query, release() {} };
  }
  const pool = { query: async () => ({ rows: [] }), connect: async () => connect() };
  const store = new DsqlStore(pool, quick, () => new Date(0));
  const size = () => {
    assert.equal(slots, keys.size);
    assert.ok(slots >= 0 && slots <= 50);
    return slots;
  };
  return { store, size, conflicts: () => conflicts, check: (n: number) => store.checkin(who(n), box, T0) };
}

test("competing admissions, approvals and duplicate dismissals cannot drift from the atomic 50-slot cap", async () => {
  const { store, check, size, conflicts } = contention();
  for (let n = 0; n < 48; n++) await check(n);
  const batch = (start: number, count: number) => Array.from({ length: count }, (_, i) => check(start + i));
  assert.deepEqual(await Promise.all(batch(48, 10)), Array(10).fill("pending"));
  assert.ok(conflicts() > 0);
  assert.equal(size(), 50);
  await check(3);
  assert.equal(size(), 50);
  await Promise.allSettled([store.approve(who(0).key, T0), store.dismiss(who(1).key), store.dismiss(who(1).key), ...batch(100, 6)]);
  size();
  for (let n = 200; n < 210; n++) await check(n);
  assert.equal(size(), 50);
});

test("a flood may exhaust retries but never overfills the list", async () => {
  const { check, size } = contention();
  const results = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => check(i)));
  for (const result of results) if (result.status === "rejected") assert.equal(result.reason.code, "40001");
  assert.ok(size() > 0);
});

// Populate actual rows, then measure changes per committed transaction (not just LIMIT clauses).
async function backlog(rows: { boxes?: number; events?: number; checkin_days?: number; diagnostics?: number; pending_boxes?: number }, before?: (sql: string) => void) {
  let hour = 0;
  const db = sqlFleet(() => new Date(hour * 3_600_000), before);
  await db.store.isApproved("a"); // make the schema without a sweep
  for (const [table, n] of Object.entries(rows)) {
    const values = {
      events: "(box_key, at, type) SELECT n, '0', 'old'",
      checkin_days: "SELECT n, '0', 1",
      diagnostics: "SELECT n, 'v1', 'db.busy', '', 'store', '', NULL, NULL, 1, '0', '0'",
    }[table] ?? "(box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json) SELECT n, '', '0', '0', '', 1, '', NULL";
    db.sqlite.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < ${n}) INSERT INTO ${table} ${values} FROM seq`);
  }
  db.sqlite.exec("UPDATE pending_slots SET count = (SELECT count(*) FROM pending_boxes)");
  db.log.length = 0;
  hour = +T0 / 3_600_000;
  return { ...db, advance: (h: number) => { hour += h; }, count: (table: string) => db.sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n };
}

test("sweeps all expired rows in batches <=500, including the slot row in every pending deletion", async () => {
  const rows = { boxes: 700, events: 1300, checkin_days: 1800, diagnostics: 1200, pending_boxes: 1100 };
  const { store, sqlite, log, count, advance } = await backlog(rows);
  await store.checkin(who(0), box, T0); // Hitting the full pending list must still trigger expiry.
  for (const table of Object.keys(rows)) assert.equal(count(table), 0);
  assert.equal(sqlite.prepare("SELECT count FROM pending_slots").get()!.count, 0);
  let changed = 0, pending = 0;
  const batches: number[] = [];
  for (const entry of log) {
    if (entry.sql === "BEGIN") { changed = 0; pending = 0; }
    if (entry.sql.startsWith("DELETE FROM")) {
      const waiting = entry.sql.startsWith("DELETE FROM pending_boxes");
      assert.match(entry.sql, waiting ? /LIMIT 499\) RETURNING/ : /LIMIT 500\) RETURNING/);
      if (waiting) pending = entry.changed;
    }
    if (entry.sql.startsWith("UPDATE pending_slots SET count = CASE")) {
      assert.deepEqual(entry.params, [pending]);
      batches.push(pending);
      pending = 0;
    }
    changed += entry.changed;
    if (entry.sql === "COMMIT") {
      assert.ok(changed <= 500);
      assert.equal(pending, 0);
    }
  }
  assert.deepEqual(batches, [499, 499, 102]);
  log.length = 0;
  advance(0.5);
  await store.boxes();
  assert.ok(!log.some(({ sql }) => sql.startsWith("DELETE")));
  advance(0.5);
  await store.pending();
  assert.ok(log.some(({ sql }) => sql.startsWith("DELETE")));
});

test("20 batches per table per hour; a failed batch leaves earlier commits intact and retries next use", async () => {
  let batches = 0;
  const { store, count, advance } = await backlog({ events: 30_000 }, (sql) => {
    if (sql.startsWith("DELETE FROM events") && ++batches === 2) throw new Error("disk");
  });
  assert.equal(await store.isApproved("a"), false);
  assert.equal(count("events"), 29_500);
  assert.equal(await store.isApproved("a"), false);
  assert.equal(count("events"), 19_500);
  advance(1);
  await store.isApproved("a");
  assert.equal(count("events"), 9_500);
});
