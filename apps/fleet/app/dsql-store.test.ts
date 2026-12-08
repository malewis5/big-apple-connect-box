import assert from "node:assert/strict";
import { test } from "node:test";
import { type Db, DsqlStore, type Pool, retryConflicts, SCHEMA, SEED } from "./dsql-store.ts";
import { BOX_KEPT_DAYS, cutoff, EVENTS_KEPT_DAYS, lastDays, MOST_PENDING, PENDING_KEPT_DAYS, SWEEP_EVERY, type Checkin } from "./fleet-store.ts";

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
// The tables and the row of slots are made once, so tests that do not look at
// them let them through.
const isSchema = (sql: string) => sql.startsWith("CREATE TABLE") || sql.startsWith("INSERT INTO pending_slots");
// A clock that is never an hour past the start, so the store never looks for
// what has expired; the tests of expiry give it theirs.
const IDLE = () => new Date(0);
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
  const store = new DsqlStore(pool, quick, IDLE);
  await assert.rejects(store.isApproved("x"), /no route/);
  fail = false;
  await store.isApproved("x");
  await store.isApproved("y");
  assert.equal(log.filter(({ sql }) => isSchema(sql)).length, 1 + SCHEMA.length + 1);
  assert.deepEqual(SCHEMA.map((sql) => sql.split(" ")[5]), ["boxes", "pending_boxes", "pending_slots", "events", "checkin_days"]);
  assert.match(SEED, /^INSERT INTO pending_slots .* ON CONFLICT \(id\) DO NOTHING$/);
});

test("a schema conflict (OC001) while making the tables is tried again", async () => {
  let once = true;
  const { pool, log } = fake((sql) => {
    if (isSchema(sql) && once) {
      once = false;
      throw conflict("schema has been updated by another transaction, please retry: (OC001)");
    }
  });
  await new DsqlStore(pool, quick, IDLE).isApproved("x");
  assert.equal(log.filter(({ sql }) => isSchema(sql)).length, SCHEMA.length + 2);
});

test("runs the whole transaction again when the commit conflicts, and lets go of every connection", async () => {
  let commits = 0;
  const { pool, log, released } = fake((sql) => {
    if (sql === "COMMIT" && ++commits < 3) throw conflict();
    if (sql.startsWith("SELECT * FROM pending_boxes")) return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "t", last_seen: "t", version: "v0.1.6", uptime_s: 1, last_result: "", health_json: null }];
  });
  assert.equal(await new DsqlStore(pool, quick, IDLE).approve(who.key, T0), true);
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
  await assert.rejects(new DsqlStore(pool, quick, IDLE).dismiss(who.key), { code: "40001" });
  assert.equal(log.filter(({ sql }) => sql === "BEGIN").length, 5);
  assert.equal(released(), 5);
});

test("an error that is not a conflict rolls back and is not retried", async () => {
  const { pool, log, released } = fake((sql) => {
    if (sql.startsWith("DELETE")) throw new Error("disk");
  });
  await assert.rejects(new DsqlStore(pool, quick, IDLE).dismiss(who.key), /disk/);
  assert.equal(log.filter(({ sql }) => sql === "BEGIN").length, 1);
  assert.equal(log.filter(({ sql }) => sql === "ROLLBACK").length, 1);
  assert.equal(released(), 1);
});

test("a check-in from an approved box updates its row and writes an event for each change", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM boxes"))
      return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-07T17:00:00Z", version: "v0.1.5", uptime_s: 100, last_result: "up to date", health_json: null }];
  });
  const kept = await new DsqlStore(pool, quick, IDLE).checkin(who, { ...box, health: { pings_24h: 5, last_ping_age_s: null, last_scan_age_s: null, last_scan_passed: false, db_mb: 1, last_error: "none" } }, T0);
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
  await new DsqlStore(pool, quick, IDLE).checkin(who, box, T0);
  assert.ok(!log.some(({ sql }) => !isSchema(sql) && sql.includes("events")));
});

test("a check-in from a box not approved goes to pending, and never touches the fleet", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("UPDATE pending_slots SET count = count + 1")) return [{ count: 4 }];
  });
  assert.equal(await new DsqlStore(pool, quick, IDLE).checkin(who, box, T0), "pending");
  const work = log.filter(({ sql }) => !isSchema(sql));
  const insert = work.find(({ sql }) => sql.startsWith("INSERT INTO pending_boxes"))!;
  assert.deepEqual(insert.params.slice(0, 3), [who.key, who.pubkey, "2026-12-07T18:00:00Z"]);
  assert.ok(!work.some(({ sql }) => /^(UPDATE|INSERT INTO) (boxes|events|checkin_days)/.test(sql)));
});

test("a full pending list takes no new box, and still answers pending", async () => {
  // The place is not given: the update that takes it finds the count at 50.
  const { pool, log } = fake(() => []);
  assert.equal(await new DsqlStore(pool, quick, IDLE).checkin(who, box, T0), "pending");
  const take = log.find(({ sql }) => sql.startsWith("UPDATE pending_slots SET count = count + 1"))!;
  assert.deepEqual(take.params, [MOST_PENDING]);
  assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO pending_boxes")));
  assert.ok(log.some(({ sql }) => sql === "COMMIT"));
});

test("a box already pending is updated even when the list is full", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT first_seen, last_seen FROM pending_boxes")) return [{ first_seen: "2026-12-01T00:00:00Z", last_seen: "2026-12-07T17:00:00Z" }];
  });
  assert.equal(await new DsqlStore(pool, quick, IDLE).checkin(who, box, T0), "pending");
  assert.ok(log.some(({ sql }) => sql.startsWith("UPDATE pending_boxes")));
  assert.ok(!log.some(({ sql }) => sql.includes("pending_slots") && !isSchema(sql)));
});

test("approving a box that is not pending changes nothing", async () => {
  const { pool, log } = fake(() => []);
  assert.equal(await new DsqlStore(pool, quick, IDLE).approve(who.key, T0), false);
  assert.ok(!log.some(({ sql }) => !isSchema(sql) && (sql.startsWith("INSERT") || sql.startsWith("DELETE") || sql.includes("pending_slots"))));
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
  const store = new DsqlStore(pool, quick, IDLE);
  const [one] = await store.boxes();
  assert.deepEqual(one, { key: who.key, pubkey: who.pubkey, first_seen: "a", last_seen: "b", version: "v0.1.6", uptime_s: 9, last_result: "", health: { db_mb: 2 } });
  assert.deepEqual(await store.fleetEvents(5), [
    { at: "t", box: who.key, type: "version", from: "v1", to: "v2" },
    { at: "t", box: who.key, type: "restarted" },
  ]);
});

// ---- The 50 places ----

const pendingRow = { box_key: who.key, pubkey: who.pubkey, first_seen: "t", last_seen: "t", version: "v0.1.6", uptime_s: 1, last_result: "", health_json: null };

test("approving gives the place back in the same transaction, and dismissing does only if there was a box", async () => {
  const approving = fake((sql) => {
    if (sql.startsWith("SELECT * FROM pending_boxes")) return [pendingRow];
  });
  assert.equal(await new DsqlStore(approving.pool, quick, IDLE).approve(who.key, T0), true);
  const tx = approving.log.filter(({ sql }) => !isSchema(sql)).map(({ sql }) => sql);
  const [commit, give, remove] = [tx.indexOf("COMMIT"), tx.findIndex((sql) => sql.startsWith("UPDATE pending_slots SET count = count - 1")), tx.findIndex((sql) => sql.startsWith("DELETE FROM pending_boxes"))];
  assert.ok(remove > 0 && give > remove && commit > give, tx.join(" | "));

  const dismissing = fake((sql) => {
    if (sql.startsWith("DELETE FROM pending_boxes")) return [{ box_key: who.key }];
  });
  await new DsqlStore(dismissing.pool, quick, IDLE).dismiss(who.key);
  assert.ok(dismissing.log.some(({ sql }) => sql.startsWith("UPDATE pending_slots SET count = count - 1")));

  const nothing = fake(() => []);
  await new DsqlStore(nothing.pool, quick, IDLE).dismiss(who.key);
  assert.ok(!nothing.log.some(({ sql }) => sql.includes("pending_slots") && !isSchema(sql)));
});

// A database that behaves the way DSQL does for what the pending list uses:
// each transaction sees the rows as they were when it began, its changes are
// kept until it commits, and it fails to commit (40001) if another has changed
// a row of pending_slots since. It has no locks, and does not notice two
// transactions that each add a different row of pending_boxes. That is the
// whole of what the cap depends on.
function dsql() {
  const state = { slots: 0, version: 0, pending: new Map<string, Record<string, string | number | null>>(), seeded: false };
  let commits = 0;
  const connection = () => {
    let seen: { slots: number; version: number; pending: Set<string> } | null = null;
    let changes: (() => void)[] = [];
    let wroteSlots = false;
    const run = (sql: string, params: unknown[]): Rows => {
      const now = () => seen ?? { slots: state.slots, version: state.version, pending: new Set(state.pending.keys()) };
      const apply = (change: () => void) => (seen ? changes.push(change) : change());
      if (sql.startsWith("CREATE TABLE")) return [];
      if (sql.startsWith("INSERT INTO pending_slots")) {
        // The row is made once, as full as the list is.
        if (!state.seeded) state.slots = state.pending.size;
        state.seeded = true;
        return [];
      }
      if (sql === "BEGIN") {
        seen = now();
        changes = [];
        wroteSlots = false;
        return [];
      }
      if (sql === "ROLLBACK") {
        seen = null;
        changes = [];
        return [];
      }
      if (sql === "COMMIT") {
        if (wroteSlots && state.version !== seen!.version) throw conflict();
        changes.forEach((change) => change());
        if (wroteSlots) state.version++;
        commits++;
        seen = null;
        return [];
      }
      if (sql.startsWith("SELECT * FROM boxes")) return [];
      if (sql.startsWith("SELECT first_seen, last_seen FROM pending_boxes")) return seen!.pending.has(String(params[0])) ? [state.pending.get(String(params[0]))!] : [];
      if (sql.startsWith("UPDATE pending_slots SET count = count + 1")) {
        if (seen!.slots >= Number(params[0])) return [];
        seen!.slots++;
        wroteSlots = true;
        apply(() => state.slots++);
        return [{ count: seen!.slots }];
      }
      if (sql.startsWith("UPDATE pending_slots SET count = count - 1")) {
        if (seen!.slots <= 0) return [];
        seen!.slots--;
        wroteSlots = true;
        apply(() => state.slots--);
        return [];
      }
      if (sql.startsWith("INSERT INTO pending_boxes")) {
        const [box_key, pubkey, first_seen] = params as string[];
        apply(() => state.pending.set(box_key, { box_key, pubkey, first_seen, last_seen: first_seen, version: "v0.1.6", uptime_s: 1, last_result: "", health_json: null }));
        return [];
      }
      if (sql.startsWith("SELECT * FROM pending_boxes WHERE box_key")) return seen!.pending.has(String(params[0])) ? [state.pending.get(String(params[0]))!] : [];
      if (sql.startsWith("DELETE FROM pending_boxes WHERE box_key")) {
        const here = seen!.pending.has(String(params[0]));
        apply(() => state.pending.delete(String(params[0])));
        return sql.includes("RETURNING") && here ? [{ box_key: String(params[0]) }] : [];
      }
      if (/^(INSERT INTO (boxes|events)|UPDATE pending_boxes|DELETE FROM (events|checkin_days) WHERE box_key)/.test(sql)) return [];
      throw new Error(`the fake does not know: ${sql}`);
    };
    const db: Db = { query: async (sql, params = []) => ({ rows: run(sql, params) }) };
    return { ...db, release() {} };
  };
  const pool: Pool = { ...connection(), connect: async () => connection() };
  return { pool, state, commits: () => commits };
}

const person = (n: number) => ({ key: n.toString(16).padStart(64, "0"), pubkey: "c".repeat(64) });
const slotsMatchRows = (state: ReturnType<typeof dsql>["state"]) => assert.equal(state.slots, state.pending.size);

test("50 boxes are admitted and the 51st is not, one after the other", async () => {
  const { pool, state } = dsql();
  const store = new DsqlStore(pool, quick, IDLE);
  for (let n = 0; n < MOST_PENDING + 5; n++) assert.equal(await store.checkin(person(n), box, T0), "pending");
  assert.equal(state.pending.size, MOST_PENDING);
  slotsMatchRows(state);
});

test("boxes that arrive together cannot take more than 50 places: the one that commits second runs again and finds it full", async () => {
  const { pool, state } = dsql();
  const store = new DsqlStore(pool, quick, IDLE);
  for (let n = 0; n < MOST_PENDING - 2; n++) await store.checkin(person(n), box, T0);
  // Ten at once for the last two places. Each of them counted 48 when it began.
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => store.checkin(person(1000 + i), box, T0)));
  assert.deepEqual(new Set(results), new Set(["pending"]));
  assert.equal(state.pending.size, MOST_PENDING);
  slotsMatchRows(state);
});

test("a flood of new boxes at once never goes over 50, whatever it fails", async () => {
  const { pool, state } = dsql();
  const store = new DsqlStore(pool, quick, IDLE);
  const results = await Promise.allSettled(Array.from({ length: 200 }, (_, i) => store.checkin(person(i), box, T0)));
  // Some are turned away with the conflict, once their five tries are used up. None is let in over the cap.
  for (const result of results) assert.ok(result.status === "fulfilled" || (result.reason as { code?: string }).code === "40001");
  assert.ok(state.pending.size >= 1 && state.pending.size <= MOST_PENDING, String(state.pending.size));
  slotsMatchRows(state);
});

test("places freed while boxes arrive are given to them, and the count always matches the rows", async () => {
  const { pool, state } = dsql();
  const store = new DsqlStore(pool, quick, IDLE);
  for (let n = 0; n < MOST_PENDING; n++) await store.checkin(person(n), box, T0);
  await Promise.allSettled([
    store.approve(person(0).key, T0),
    store.dismiss(person(1).key),
    store.dismiss(person(1).key),
    ...Array.from({ length: 6 }, (_, i) => store.checkin(person(500 + i), box, T0)),
  ]);
  assert.ok(state.pending.size <= MOST_PENDING);
  slotsMatchRows(state);
  // Whatever got in, a second look finds the list full or short by what is free, never over.
  for (let n = 0; n < 10; n++) await store.checkin(person(900 + n), box, T0);
  assert.equal(state.pending.size, MOST_PENDING);
  slotsMatchRows(state);
});

test("a box that is already pending takes no place, so it can check in again with the list full", async () => {
  const { pool, state } = dsql();
  const store = new DsqlStore(pool, quick, IDLE);
  for (let n = 0; n < MOST_PENDING; n++) await store.checkin(person(n), box, T0);
  await store.checkin(person(3), box, T0);
  assert.equal(state.pending.size, MOST_PENDING);
  slotsMatchRows(state);
});

// ---- Expiry ----

// A clock that the test moves, in whole hours after T0.
function later() {
  let now = T0;
  return { clock: () => now, hours: (n: number) => void (now = new Date(T0.getTime() + n * 3_600_000)) };
}
const sweeping = (log: { sql: string }[]) => log.filter(({ sql }) => sql.startsWith("DELETE FROM boxes WHERE box_key IN"));

test("forgets what has expired when the store is used, once an hour at most", async () => {
  const time = later();
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("DELETE FROM pending_boxes WHERE box_key IN")) return [{ box_key: "x" }, { box_key: "y" }];
  });
  const store = new DsqlStore(pool, quick, time.clock);
  await store.isApproved("a");
  assert.equal(sweeping(log).length, 1);
  const sweep = log.filter(({ sql }) => !isSchema(sql) && sql !== "BEGIN" && sql !== "COMMIT").map(({ sql }) => sql.split(" ").slice(0, 4).join(" "));
  assert.deepEqual(sweep.slice(0, 5), [
    "DELETE FROM boxes WHERE",
    "DELETE FROM events WHERE",
    "DELETE FROM checkin_days WHERE",
    "DELETE FROM pending_boxes WHERE",
    "UPDATE pending_slots SET count",
  ]);
  // Each drops what is older than its time, and the two places taken by the two pending boxes are given back.
  const params = log.filter(({ sql }) => sql.startsWith("DELETE FROM") && sql.includes("<")).map(({ params }) => params[0]);
  assert.deepEqual(params, [cutoff(T0, BOX_KEPT_DAYS), cutoff(T0, EVENTS_KEPT_DAYS), lastDays(T0)[0], cutoff(T0, PENDING_KEPT_DAYS)]);
  assert.deepEqual(log.find(({ sql }) => sql.startsWith("UPDATE pending_slots SET count = CASE"))!.params, [2]);
  // Within the hour, nothing more is done; after it, it is done again.
  time.hours(0.5);
  await store.boxes();
  assert.equal(sweeping(log).length, 1);
  time.hours(1.01);
  await store.pending();
  assert.equal(sweeping(log).length, 2);
  assert.equal(SWEEP_EVERY, 3_600_000);
});

test("a check-in is a use too, so boxes expire even when only boxes call", async () => {
  const { pool, log } = fake(() => []);
  await new DsqlStore(pool, quick, later().clock).checkin(who, box, T0);
  assert.equal(sweeping(log).length, 1);
});

test("a sweep that fails is not the caller's failure, and is tried again at the next use", async () => {
  let fail = true;
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("DELETE FROM boxes WHERE box_key IN") && fail) throw new Error("disk");
  });
  const store = new DsqlStore(pool, quick, later().clock);
  assert.equal(await store.isApproved("a"), false);
  fail = false;
  assert.equal(await store.isApproved("a"), false);
  assert.equal(sweeping(log).length, 2);
});

test("reads leave out what has expired, even before a sweep has dropped it", async () => {
  const time = later();
  const { pool, log } = fake(() => []);
  const store = new DsqlStore(pool, quick, time.clock);
  await store.isApproved("a");
  await store.boxes();
  await store.pending();
  await store.fleetEvents(5);
  const reads = log.filter(({ sql }) => sql.startsWith("SELECT") && !isSchema(sql));
  const [one, many, waiting, events] = reads;
  assert.deepEqual(one.params, ["a", cutoff(T0, BOX_KEPT_DAYS)]);
  assert.match(many.sql, /WHERE last_seen >= \$1/);
  assert.deepEqual(many.params, [cutoff(T0, BOX_KEPT_DAYS)]);
  assert.match(waiting.sql, /FROM pending_boxes WHERE last_seen >= \$1/);
  assert.deepEqual(waiting.params, [cutoff(T0, PENDING_KEPT_DAYS)]);
  assert.match(events.sql, /at >= \$2 AND box_key IN \(SELECT box_key FROM boxes WHERE last_seen >= \$3\)/);
  assert.deepEqual(events.params, [5, cutoff(T0, EVENTS_KEPT_DAYS), cutoff(T0, BOX_KEPT_DAYS)]);
});

test("a box silent for 90 days that checks in is forgotten first, and goes to pending", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM boxes"))
      return [{ box_key: who.key, pubkey: who.pubkey, first_seen: "2026-01-01T00:00:00Z", last_seen: "2026-01-01T00:00:00Z", version: "v0.1.5", uptime_s: 1, last_result: "", health_json: null }];
    if (sql.startsWith("UPDATE pending_slots SET count = count + 1")) return [{ count: 1 }];
  });
  assert.equal(await new DsqlStore(pool, quick, later().clock).checkin(who, box, T0), "pending");
  const tx = log.map(({ sql }) => sql.split(" ").slice(0, 3).join(" "));
  assert.deepEqual(tx.filter((sql) => sql.startsWith("DELETE")).slice(0, 3), ["DELETE FROM events", "DELETE FROM checkin_days", "DELETE FROM boxes"]);
  assert.ok(log.some(({ sql }) => sql.startsWith("INSERT INTO pending_boxes")));
  assert.ok(!log.some(({ sql }) => sql.startsWith("UPDATE boxes")));
});

test("approving leaves out a pending box that has expired", async () => {
  const { pool, log } = fake(() => []);
  await new DsqlStore(pool, quick, IDLE).approve(who.key, T0);
  const select = log.find(({ sql }) => sql.startsWith("SELECT * FROM pending_boxes"))!;
  assert.match(select.sql, /last_seen >= \$2/);
  assert.equal(select.params[1], cutoff(new Date(0), PENDING_KEPT_DAYS));
});

// ---- Dropping a backlog ----

// DSQL ends a transaction that changes more than 3,000 rows, and undoes all of
// it. This fake does the same, over backlogs it is given, and writes down how
// many rows each transaction changed. A statement that drops rows answers with
// that many rows, as RETURNING does.
function backlog(rows: { boxes?: number; events?: number; days?: number; pending?: number }) {
  const left = { boxes: rows.boxes ?? 0, events: rows.events ?? 0, days: rows.days ?? 0, pending: rows.pending ?? 0 };
  const dropped = { ...left, given: 0 };
  const perTransaction: number[] = [];
  let changed = 0;
  const take = (table: keyof typeof left, limit: number): Rows => {
    const n = Math.min(left[table], limit);
    left[table] -= n;
    dropped[table] += n;
    changed += n;
    return Array.from({ length: n }, () => ({ box_key: "k" }));
  };
  const step: Step = (sql, params) => {
    if (sql === "BEGIN") changed = 0;
    if (sql === "COMMIT") {
      if (changed > 3000) throw Object.assign(new Error("transaction row limit exceeded"), { code: "54000" });
      perTransaction.push(changed);
    }
    // Each statement names how many rows it takes, as LIMIT 500.
    const limit = Number(sql.match(/LIMIT (\d+)/)?.[1] ?? Infinity);
    if (sql.startsWith("DELETE FROM boxes WHERE box_key IN")) return take("boxes", limit);
    if (sql.startsWith("DELETE FROM events WHERE id IN")) return take("events", limit);
    if (sql.startsWith("DELETE FROM checkin_days WHERE (box_key, day) IN")) return take("days", limit);
    if (sql.startsWith("DELETE FROM pending_boxes WHERE box_key IN")) return take("pending", limit);
    if (sql.startsWith("UPDATE pending_slots SET count = CASE")) {
      dropped.given += Number(params[0]);
      changed += 1;
    }
  };
  return { step, left, dropped, perTransaction };
}

test("drops a backlog far over DSQL's limit in transactions of at most 500 rows, and all of it", async () => {
  const work = backlog({ boxes: 700, events: 1300, days: 1800, pending: 1300 });
  const { pool, log } = fake(work.step);
  await new DsqlStore(pool, quick, later().clock).isApproved("a");
  assert.deepEqual(work.left, { boxes: 0, events: 0, days: 0, pending: 0 });
  // Never more than 500 rows to a transaction, the counter's row included.
  assert.ok(Math.max(...work.perTransaction) <= 500, String(Math.max(...work.perTransaction)));
  // The places of every pending box dropped were given back, and no more.
  assert.equal(work.dropped.given, 1300);
  // Every statement that drops rows says how many it may: 500, and for the pending boxes 499, because the counter is a row too.
  for (const { sql } of log.filter(({ sql }) => sql.startsWith("DELETE FROM") && sql.includes("RETURNING")))
    assert.match(sql, sql.startsWith("DELETE FROM pending_boxes") ? /LIMIT 499\)/ : /LIMIT 500\)/);
  assert.equal(log.filter(({ sql }) => sql === "COMMIT").length, work.perTransaction.length);
});

test("gives back the places of the pending boxes it drops in the same transaction as it drops them", async () => {
  const work = backlog({ pending: 1100 });
  const { pool, log } = fake(work.step);
  await new DsqlStore(pool, quick, later().clock).pending();
  const tx = log.map(({ sql }) => (sql.startsWith("DELETE FROM pending_boxes") ? "drop" : sql.startsWith("UPDATE pending_slots") ? "give" : sql === "COMMIT" ? "commit" : sql === "BEGIN" ? "begin" : ""));
  const joined = tx.filter(Boolean).join(" ");
  // Three batches, 499 and 499 and 102: each is begin, drop, give, commit.
  assert.equal([...joined.matchAll(/begin drop give commit/g)].length, 3);
  assert.deepEqual(log.filter(({ sql }) => sql.startsWith("UPDATE pending_slots")).map(({ params }) => params[0]), [499, 499, 102]);
});

test("a sweep stops a table at 20 batches, and the next one goes on", async () => {
  const work = backlog({ events: 30_000 });
  const { pool } = fake(work.step);
  const time = later();
  const store = new DsqlStore(pool, quick, time.clock);
  await store.isApproved("a");
  assert.equal(work.left.events, 20_000);
  time.hours(1.01);
  await store.isApproved("a");
  assert.equal(work.left.events, 10_000);
});

test("a batch that fails is not the caller's failure, and what was dropped stays dropped", async () => {
  const work = backlog({ events: 1200 });
  let batches = 0;
  const { pool } = fake((sql, params) => {
    if (sql.startsWith("DELETE FROM events") && ++batches === 2) throw new Error("disk");
    return work.step(sql, params);
  });
  const store = new DsqlStore(pool, quick, later().clock);
  assert.equal(await store.isApproved("a"), false);
  // One batch went through before the failure, in its own transaction.
  assert.equal(work.left.events, 700);
});

test("approving starts a box with no events or counts left from an earlier life of the same key", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT * FROM pending_boxes")) return [pendingRow];
  });
  await new DsqlStore(pool, quick, IDLE).approve(who.key, T0);
  const sql = log.map((entry) => entry.sql);
  const [events, days, first] = [sql.indexOf("DELETE FROM events WHERE box_key = $1"), sql.indexOf("DELETE FROM checkin_days WHERE box_key = $1"), sql.findIndex((text) => text.startsWith("INSERT INTO events"))];
  assert.ok(events > 0 && days > 0 && first > events && first > days, sql.join(" | "));
});

// ---- A pending box that comes back after 30 days ----

const waitingRow = (last_seen: string) => ({ first_seen: "2026-01-01T00:00:00Z", last_seen });

test("a pending box that returns after 30 days starts over as new, in the place it holds", async () => {
  const time = later();
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT first_seen, last_seen FROM pending_boxes")) return [waitingRow(cutoff(new Date(T0.getTime() - 86_400_000), PENDING_KEPT_DAYS))];
  });
  assert.equal(await new DsqlStore(pool, quick, time.clock).checkin(who, box, T0), "pending");
  const update = log.find(({ sql }) => sql.startsWith("UPDATE pending_boxes"))!;
  // first_seen is now, not the old one, and the count of places was not touched.
  assert.equal(update.params[6], "2026-12-07T18:00:00Z");
  assert.ok(!log.some(({ sql }) => sql.includes("pending_slots") && !isSchema(sql)));
  assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO pending_boxes")));
});

test("a pending box that returns within 30 days keeps its first_seen", async () => {
  const { pool, log } = fake((sql) => {
    if (sql.startsWith("SELECT first_seen, last_seen FROM pending_boxes")) return [waitingRow("2026-12-06T00:00:00Z")];
  });
  await new DsqlStore(pool, quick, later().clock).checkin(who, box, T0);
  assert.equal(log.find(({ sql }) => sql.startsWith("UPDATE pending_boxes"))!.params[6], "2026-01-01T00:00:00Z");
});
