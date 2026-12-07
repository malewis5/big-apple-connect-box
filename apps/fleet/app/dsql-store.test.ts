import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, DsqlStore, type Pool, retryConflicts, SCHEMA } from "./dsql-store.ts";
import { MOST_PENDING, type Checkin } from "./fleet-store.ts";

const T0 = new Date("2026-12-07T18:13:44Z");
const box: Checkin = { version: "v0.1.6", uptime_s: 7200, last_result: "up to date", health: null };
const who = { key: "a".repeat(64), pubkey: "b".repeat(64) };

// What DSQL says when two transactions touched the same row.
const conflict = (words = "change conflicts with another transaction, please retry: (OC000)") =>
  Object.assign(new Error(words), { code: "40001" });

type Rows = Record<string, string | number | null>[];
type Step = (sql: string, params: unknown[]) => Rows | void;

// A pool that writes down every statement and lets `step` answer or fail it.
function fake(step: Step) {
  const log: { sql: string; params: unknown[] }[] = [];
  let released = 0;
  const db: Db = {
    async query(sql, params = []) {
      log.push({ sql, params });
      return { rows: step(sql, params) ?? [] };
    },
  };
  const pool: Pool = { ...db, connect: async () => ({ ...db, release: () => void released++ }) };
  return { pool, log, released: () => released };
}

const sleeps: number[] = [];
const quick = async (ms: number) => void sleeps.push(ms);
// A schema is made once, so tests that do not look at it let it through.
const isSchema = (sql: string) => sql.startsWith("CREATE TABLE");
const statements = (log: { sql: string }[]) => log.map(({ sql }) => sql.split(" ").slice(0, 3).join(" "));

test("retries a conflict, whether it says 40001 or only OC000 or OC001", async () => {
  for (const error of [conflict(), conflict("schema has been updated by another transaction, please retry: (OC001)"), Object.assign(new Error("x (OC000)"), { code: "XX000" })]) {
    let tries = 0;
    const out = await retryConflicts(async () => (++tries < 3 ? Promise.reject(error) : "done"), quick);
    assert.equal(out, "done");
    assert.equal(tries, 3);
  }
});

test("waits longer after each conflict, and gives up after five tries with the conflict", async () => {
  sleeps.length = 0;
  let tries = 0;
  await assert.rejects(retryConflicts(async () => Promise.reject(Object.assign(conflict(), { n: ++tries })), quick), { code: "40001", n: 5 });
  assert.equal(tries, 5);
  assert.equal(sleeps.length, 4);
  // 40, 80, 160, 320 ms, each between half and one and a half times.
  sleeps.forEach((ms, i) => assert.ok(ms >= 20 * 2 ** (i + 1) * 0.5 && ms <= 20 * 2 ** (i + 1) * 1.5, `${ms}`));
});

test("does not retry any other error", async () => {
  let tries = 0;
  await assert.rejects(retryConflicts(async () => Promise.reject(Object.assign(new Error("syntax error"), { code: "42601" })), quick), /syntax/);
  await assert.rejects(retryConflicts(async () => (tries++, Promise.reject(new Error("connection refused"))), quick), /refused/);
  assert.equal(tries, 1);
});

test("makes the tables once, one statement each, and makes them again if that failed", async () => {
  let fail = true;
  const { pool, log } = fake((sql) => {
    if (isSchema(sql) && fail) throw new Error("no route");
  });
  const store = new DsqlStore(pool, quick);
  await assert.rejects(store.isApproved("x"), /no route/);
  fail = false;
  await store.isApproved("x");
  await store.isApproved("y");
  assert.equal(log.filter(({ sql }) => isSchema(sql)).length, 1 + SCHEMA.length);
  assert.deepEqual(SCHEMA.map((sql) => sql.split(" ")[5]), ["boxes", "pending_boxes", "events", "checkin_days"]);
});

test("a schema conflict (OC001) while making the tables is tried again", async () => {
  let once = true;
  const { pool, log } = fake((sql) => {
    if (isSchema(sql) && once) {
      once = false;
      throw conflict("schema has been updated by another transaction, please retry: (OC001)");
    }
  });
  await new DsqlStore(pool, quick).isApproved("x");
  assert.equal(log.filter(({ sql }) => isSchema(sql)).length, SCHEMA.length + 1);
});

test("runs the whole transaction again when the commit conflicts, and lets go of every connection", async () => {
  let commits = 0;
  const { pool, log, released } = fake((sql) => {
    if (sql === "COMMIT" && ++commits < 3) throw conflict();
    if (sql.startsWith("SELECT * FROM pending_boxes")) return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "t", last_seen: "t", version: "v0.1.6", uptime_s: 1, last_result: "", health_json: null }];
  });
  assert.equal(await new DsqlStore(pool, quick).approve(who.key, T0), true);
  const tx = log.filter(({ sql }) => !isSchema(sql)).map(({ sql }) => sql.split(" ").slice(0, 2).join(" "));
  // BEGIN, work, COMMIT (fails), ROLLBACK; and again; and a third time that commits.
  assert.equal(tx.filter((sql) => sql === "BEGIN").length, 3);
  assert.equal(tx.filter((sql) => sql === "ROLLBACK").length, 2);
  assert.equal(tx.filter((sql) => sql === "COMMIT").length, 3);
  assert.equal(tx.filter((sql) => sql === "INSERT INTO").length, 6); // box and event, three times
  assert.equal(released(), 3);
});

test("a conflict that never ends is an error, after five transactions", async () => {
  const { pool, log, released } = fake((sql) => {
    if (sql === "COMMIT") throw conflict();
  });
  await assert.rejects(new DsqlStore(pool, quick).dismiss(who.key), { code: "40001" });
  assert.equal(log.filter(({ sql }) => sql === "BEGIN").length, 5);
  assert.equal(released(), 5);
});

test("an error that is not a conflict rolls back and is not retried", async () => {
  const { pool, log, released } = fake((sql) => {
    if (sql.startsWith("DELETE")) throw new Error("disk");
  });
  await assert.rejects(new DsqlStore(pool, quick).dismiss(who.key), /disk/);
  assert.equal(log.filter(({ sql }) => sql === "BEGIN").length, 1);
  assert.equal(log.filter(({ sql }) => sql === "ROLLBACK").length, 1);
  assert.equal(released(), 1);
});

test("a check-in from an approved box updates its row and writes an event for each change", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM boxes"))
      return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-07T17:00:00Z", version: "v0.1.5", uptime_s: 100, last_result: "up to date", health_json: null }];
  });
  const kept = await new DsqlStore(pool, quick).checkin(who, { ...box, health: { pings_24h: 5, last_ping_age_s: null, last_scan_age_s: null, last_scan_passed: null, db_mb: 1, last_error: "none" } }, T0);
  assert.equal(kept, "approved");
  const work = log.filter(({ sql }) => !isSchema(sql));
  const update = work.find(({ sql }) => sql.startsWith("UPDATE boxes"))!;
  assert.deepEqual(update.params.slice(0, 5), [who.key, "2026-12-07T18:00:00Z", "v0.1.6", 7200, "up to date"]);
  assert.equal(JSON.parse(String(update.params[5])).pings_24h, 5);
  const events = work.filter(({ sql }) => sql.startsWith("INSERT INTO events"));
  assert.deepEqual(events.map(({ params }) => params.slice(1)), [["2026-12-07T18:00:00Z", "version", "v0.1.5", "v0.1.6"]]);
  assert.ok(work.some(({ sql }) => sql.startsWith("INSERT INTO checkin_days")));
  assert.ok(!work.some(({ sql }) => sql.includes("pending_boxes")));
  assert.deepEqual(statements(work).slice(0, 2), ["BEGIN", "SELECT * FROM"]);
});

test("a check-in with no change writes no event", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM boxes"))
      return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "t", last_seen: "t", version: "v0.1.6", uptime_s: 100, last_result: "up to date", health_json: null }];
  });
  await new DsqlStore(pool, quick).checkin(who, box, T0);
  assert.ok(!log.some(({ sql }) => !isSchema(sql) && sql.includes("events")));
});

test("a check-in from a box not approved goes to pending, and never touches the fleet", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT count")) return [{ n: 3 }];
  });
  assert.equal(await new DsqlStore(pool, quick).checkin(who, box, T0), "pending");
  const work = log.filter(({ sql }) => !isSchema(sql));
  const insert = work.find(({ sql }) => sql.startsWith("INSERT INTO pending_boxes"))!;
  assert.deepEqual(insert.params.slice(0, 3), [who.key, who.pubkey, "2026-12-07T18:00:00Z"]);
  assert.ok(!work.some(({ sql }) => /^(UPDATE|INSERT INTO) (boxes|events|checkin_days)/.test(sql)));
});

test("a full pending list takes no new box, and still answers pending", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT count")) return [{ n: MOST_PENDING }];
  });
  assert.equal(await new DsqlStore(pool, quick).checkin(who, box, T0), "pending");
  assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO pending_boxes")));
  assert.ok(log.some(({ sql }) => sql === "COMMIT"));
});

test("a box already pending is updated even when the list is full", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT box_key FROM pending_boxes")) return [{ box_key: who.key }];
    if (sql.startsWith("SELECT count")) return [{ n: MOST_PENDING }];
  });
  assert.equal(await new DsqlStore(pool, quick).checkin(who, box, T0), "pending");
  assert.ok(log.some(({ sql }) => sql.startsWith("UPDATE pending_boxes")));
  assert.ok(!log.some(({ sql }) => sql.startsWith("SELECT count")));
});

test("approving a box that is not pending changes nothing", async () => {
  const { pool, log } = fake(() => []);
  assert.equal(await new DsqlStore(pool, quick).approve(who.key, T0), false);
  assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT") || sql.startsWith("DELETE")));
});

test("reads boxes and events into the shapes the pages use", async () => {
  const { pool } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM boxes"))
      return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "a", last_seen: "b", version: "v0.1.6", uptime_s: 9, last_result: "", health_json: '{"db_mb":2}' }];
    if (sql.startsWith("SELECT * FROM events"))
      return [
        { box_key: who.key, at: "t", type: "version", from_value: "v1", to_value: "v2" },
        { box_key: who.key, at: "t", type: "restarted", from_value: null, to_value: null },
      ];
  });
  const store = new DsqlStore(pool, quick);
  const [one] = await store.boxes();
  assert.deepEqual(one, { key: who.key, pubkey: who.pubkey, first_seen: "a", last_seen: "b", version: "v0.1.6", uptime_s: 9, last_result: "", health: { db_mb: 2 } });
  assert.deepEqual(await store.fleetEvents(5), [
    { at: "t", box: who.key, type: "version", from: "v1", to: "v2" },
    { at: "t", box: who.key, type: "restarted" },
  ]);
});
