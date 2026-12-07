import type { Signed } from "./api/auth.ts";
import {
  type BoxEvent,
  type BoxRow,
  type Checkin,
  type FleetStore,
  type Health,
  changes,
  EVENTS_KEPT_DAYS,
  hourOf,
  lastDays,
  MOST_EVENTS,
  MOST_PENDING,
} from "./fleet-store.ts";

// The fleet in Aurora DSQL, over the Postgres protocol. How the connection
// gets its credentials is dsql-pool.ts's business; this file only needs
// something that runs queries, so the tests give it a fake.
type Row = Record<string, string | number | null>;
export type Db = { query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }> };
export type Pool = Db & { connect(): Promise<Db & { release(): void }> };

// DSQL never locks. Two transactions that touch the same row both run, and
// the one that commits second is told to try again: SQLSTATE 40001, with the
// words OC000 (data) or OC001 (schema) in the message.
const conflict = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  return code === "40001" || /\bOC00[01]\b/.test(message ?? "");
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Runs `work` again while it fails with a conflict, up to five times in all,
// with a little more time between each. `work` must be the whole transaction.
export async function retryConflicts<T>(work: () => Promise<T>, sleep = wait, tries = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (error) {
      if (!conflict(error) || attempt >= tries) throw error;
      await sleep(20 * 2 ** attempt * (0.5 + Math.random()));
    }
  }
}

// One statement each, because DSQL takes one change to the schema to a
// transaction. There are no indexes: the tables are small, and the key of
// each is the way it is looked up. There are no foreign keys, which DSQL does
// not have. Times are text, "2026-12-07T05:00:00Z", which sorts as they do.
//   boxes         approved boxes, one row each
//   pending_boxes boxes that have signed a check-in and wait for approval
//   events        what changed in a box's check-ins
//   checkin_days  how many check-ins arrived on each UTC day
const COLUMNS = `box_key text PRIMARY KEY, pubkey text NOT NULL, first_seen text NOT NULL, last_seen text NOT NULL,
  version text NOT NULL, uptime_s integer NOT NULL, last_result text NOT NULL, health_json text`;
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS boxes (${COLUMNS})`,
  `CREATE TABLE IF NOT EXISTS pending_boxes (${COLUMNS})`,
  `CREATE TABLE IF NOT EXISTS events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), box_key text NOT NULL,
    at text NOT NULL, type text NOT NULL, from_value text, to_value text)`,
  `CREATE TABLE IF NOT EXISTS checkin_days (box_key text NOT NULL, day text NOT NULL, n integer NOT NULL, PRIMARY KEY (box_key, day))`,
];

const toBox = (row: Row): BoxRow => ({
  key: String(row.box_key),
  pubkey: String(row.pubkey),
  first_seen: String(row.first_seen),
  last_seen: String(row.last_seen),
  version: String(row.version),
  uptime_s: Number(row.uptime_s),
  last_result: String(row.last_result),
  health: row.health_json ? (JSON.parse(String(row.health_json)) as Health) : null,
});

// An event without its empty parts, so it reads the way the endpoint made it.
const toEvent = (row: Row, withBox: boolean): BoxEvent => ({
  at: String(row.at),
  ...(withBox && { box: String(row.box_key) }),
  type: String(row.type),
  ...(row.from_value !== null && { from: String(row.from_value) }),
  ...(row.to_value !== null && { to: String(row.to_value) }),
});

const INSERT_EVENT = "INSERT INTO events (box_key, at, type, from_value, to_value) VALUES ($1, $2, $3, $4, $5)";

export class DsqlStore implements FleetStore {
  private schema: Promise<void> | null = null;
  private pool: Pool;
  private sleep: (ms: number) => Promise<void>;

  // `sleep` is what waits between tries; the tests give it one that does not.
  constructor(pool: Pool, sleep = wait) {
    this.pool = pool;
    this.sleep = sleep;
  }

  // Makes the tables on first use, once for each process. If that fails the
  // next request tries again.
  private ready() {
    this.schema ??= (async () => {
      for (const statement of SCHEMA) await retryConflicts(() => this.pool.query(statement), this.sleep);
    })().catch((error) => {
      this.schema = null;
      throw error;
    });
    return this.schema;
  }

  // One transaction, run again if DSQL finds a conflict when it commits.
  private async transaction<T>(work: (db: Db) => Promise<T>) {
    await this.ready();
    return retryConflicts(async () => {
      const db = await this.pool.connect();
      try {
        await db.query("BEGIN");
        const done = await work(db);
        await db.query("COMMIT");
        return done;
      } catch (error) {
        await db.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        db.release();
      }
    }, this.sleep);
  }

  private async rows(sql: string, params: unknown[] = []) {
    await this.ready();
    return (await this.pool.query(sql, params)).rows;
  }

  checkin(who: Signed, box: Checkin, now: Date) {
    const at = hourOf(now);
    const health = box.health && JSON.stringify(box.health);
    return this.transaction(async (db) => {
      const [known] = (await db.query("SELECT * FROM boxes WHERE box_key = $1", [who.key])).rows;
      if (known) {
        await db.query(
          "UPDATE boxes SET last_seen = $2, version = $3, uptime_s = $4, last_result = $5, health_json = $6 WHERE box_key = $1",
          [who.key, at, box.version, box.uptime_s, box.last_result, health],
        );
        const events = changes(toBox(known), box);
        for (const { type, from, to } of events) await db.query(INSERT_EVENT, [who.key, at, type, from ?? null, to ?? null]);
        if (events.length) {
          const oldest = hourOf(new Date(now.getTime() - EVENTS_KEPT_DAYS * 86_400_000));
          await db.query("DELETE FROM events WHERE box_key = $1 AND at < $2", [who.key, oldest]);
          await db.query(
            "DELETE FROM events WHERE id IN (SELECT id FROM events WHERE box_key = $1 ORDER BY at DESC, id DESC OFFSET $2)",
            [who.key, MOST_EVENTS],
          );
        }
        await db.query(
          "INSERT INTO checkin_days (box_key, day, n) VALUES ($1, $2, 1) ON CONFLICT (box_key, day) DO UPDATE SET n = checkin_days.n + 1",
          [who.key, at.slice(0, 10)],
        );
        await db.query("DELETE FROM checkin_days WHERE box_key = $1 AND day < $2", [who.key, lastDays(now)[0]]);
        return "approved" as const;
      }

      // Not approved. A box already waiting is updated; a new one is added
      // unless the list is full, and then it is dropped without a word, so the
      // answer does not tell a stranger whether the list has room. (Two new
      // boxes that arrive together can each take the last place: DSQL only
      // sees a conflict on a row both write. That is one over, no more than
      // the boxes that arrive in the same moment.)
      const [waiting] = (await db.query("SELECT box_key FROM pending_boxes WHERE box_key = $1", [who.key])).rows;
      if (waiting) {
        await db.query(
          "UPDATE pending_boxes SET last_seen = $2, version = $3, uptime_s = $4, last_result = $5, health_json = $6 WHERE box_key = $1",
          [who.key, at, box.version, box.uptime_s, box.last_result, health],
        );
      } else {
        const [{ n }] = (await db.query("SELECT count(*)::int AS n FROM pending_boxes")).rows;
        if (Number(n) < MOST_PENDING)
          await db.query(
            "INSERT INTO pending_boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json) VALUES ($1, $2, $3, $3, $4, $5, $6, $7)",
            [who.key, who.pubkey, at, box.version, box.uptime_s, box.last_result, health],
          );
      }
      return "pending" as const;
    });
  }

  async isApproved(key: string) {
    return (await this.rows("SELECT box_key FROM boxes WHERE box_key = $1", [key])).length > 0;
  }

  async boxes() {
    return (await this.rows("SELECT * FROM boxes")).map(toBox);
  }

  async fleetEvents(most: number) {
    return (await this.rows("SELECT * FROM events ORDER BY at DESC, id DESC LIMIT $1", [most])).map((row) => toEvent(row, true));
  }

  async history(key: string, now = new Date()) {
    if (!(await this.isApproved(key))) return null;
    const [events, days] = await Promise.all([
      this.rows("SELECT * FROM events WHERE box_key = $1 ORDER BY at DESC, id DESC", [key]),
      this.rows("SELECT day, n FROM checkin_days WHERE box_key = $1", [key]),
    ]);
    const counts = new Map(days.map((row) => [String(row.day), Number(row.n)]));
    return {
      events: events.map((row) => toEvent(row, false)),
      days: lastDays(now).map((date) => ({ date, count: counts.get(date) ?? 0 })),
    };
  }

  async pending() {
    return (await this.rows("SELECT * FROM pending_boxes ORDER BY first_seen, box_key")).map(toBox);
  }

  approve(key: string, now: Date) {
    return this.transaction(async (db) => {
      const [box] = (await db.query("SELECT * FROM pending_boxes WHERE box_key = $1", [key])).rows;
      if (!box) return false;
      await db.query(
        "INSERT INTO boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (box_key) DO NOTHING",
        [box.box_key, box.pubkey, box.first_seen, box.last_seen, box.version, box.uptime_s, box.last_result, box.health_json],
      );
      await db.query("DELETE FROM pending_boxes WHERE box_key = $1", [key]);
      await db.query(INSERT_EVENT, [key, hourOf(now), "first seen", null, null]);
      return true;
    });
  }

  async dismiss(key: string) {
    await this.transaction((db) => db.query("DELETE FROM pending_boxes WHERE box_key = $1", [key]));
  }
}
