import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { awsCredentialsProvider } from "@vercel/oidc-aws-credentials-provider";
import pg from "pg";
import { generateSetupCode } from "./setup-code.ts";
import type { Signed } from "./api/signed.ts";
import {
  BOX_KEPT_DAYS, DIAG_KEPT_DAYS, EVENTS_KEPT_DAYS, MOST_DIAGNOSTICS, MOST_EVENTS, MOST_PENDING, PENDING_KEPT_DAYS, SWEEP_EVERY,
  changes, cutoff, groupDiagnostics, hourOf, lastDays, newestDiagnostic, seenAt,
  type BoxEvent, type BoxRow, type Checkin, type Clock, type DiagnosticInput, type DiagnosticRow, type FleetStore, type Health, type PendingBox,
} from "./model.ts";

const need = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};

// The host name of the cluster, if there is one: the setting of this app, or
// the one Vercel's integration makes. Without it the app is in local work.
type Env = Record<string, string | undefined>;
export const dsqlHost = (env: Env = process.env) => env.DSQL_CLUSTER_ENDPOINT || env.PGHOST || undefined;
export const DSQL_HOST_MISSING = "DSQL_CLUSTER_ENDPOINT (or PGHOST) is not set";

export function dsqlConnection(env: Env = process.env) {
  const host = dsqlHost(env);
  if (!host) throw new Error(DSQL_HOST_MISSING);
  return {
    host,
    port: Number(env.PGPORT) || 5432,
    user: env.PGUSER || "admin",
    database: env.PGDATABASE || "postgres",
  };
}

// A plain local PostgreSQL for development, from DATABASE_URL, like
// postgres://localhost:5432/fleet_dev. Never in production, and never over a
// DSQL cluster that is set: production reads only the cluster.
export const localDatabaseUrl = (env: Env = process.env) =>
  env.NODE_ENV !== "production" && !dsqlHost(env) ? env.DATABASE_URL || undefined : undefined;

// Whether there is a database to keep the fleet and the operators in: the
// cluster, or in development a local PostgreSQL. Without one, local work
// keeps them in memory.
export const hasDatabase = (env: Env = process.env) => Boolean(dsqlHost(env) || localDatabaseUrl(env));

function dsqlPool() {
  const local = localDatabaseUrl();
  if (local) return new pg.Pool({ connectionString: local, max: 5, idleTimeoutMillis: 10_000 });
  const connection = dsqlConnection();
  const region = need("AWS_REGION");
  const signer = new DsqlSigner({
    hostname: connection.host,
    region,
    credentials: awsCredentialsProvider({ roleArn: need("AWS_ROLE_ARN"), clientConfig: { region } }),
  });
  return new pg.Pool({
    ...connection,
    ssl: true,
    // A function the pool calls for each new connection, so no password lives
    // longer than the login token it is.
    password: () => (connection.user === "admin" ? signer.getDbConnectAdminAuthToken() : signer.getDbConnectAuthToken()),
    max: 5,
    // A connection is let go before a function instance is frozen with it.
    idleTimeoutMillis: 10_000,
  });
}

// The one pool of the process, for the fleet's store and for sign-in. A
// global lets it outlive a hot reload.
const kept = globalThis as { dsqlPool?: pg.Pool };
export const getDsqlPool = () => (kept.dsqlPool ??= dsqlPool());

type Row = Record<string, string | number | boolean | null>;
export type Db = { query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }> };
type Pool = Db & { connect(): Promise<Db & { release(): void }> };

// DSQL never locks. Two transactions that write the same row both run, and
// the one that commits second is told to try again: SQLSTATE 40001, with the
// words OC000 (data) or OC001 (schema) in the message. Two transactions that
// only read the same rows and write different ones do not conflict at all.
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
// transaction. There are no secondary fleet indexes: the tables are small, and the key of
// each is the way it is looked up. There are no foreign keys, which DSQL does
// not have. Times are text, "2026-12-07T05:00:00Z", which sorts as they do.
//   boxes         approved boxes, one row each
//   setup_codes   resident lookup and unique reservation by primary key
//   pending_boxes boxes that have signed a check-in and wait for approval
//   pending_slots one row, id 1: how many places of the 50 are taken. All admissions write this row.
//   events        what changed in a box's check-ins
//   checkin_days  how many check-ins arrived on each UTC day
//   diagnostics   a box's faults, counted per version, code and site
const COLUMNS = `box_key text PRIMARY KEY, pubkey text NOT NULL, first_seen text NOT NULL, last_seen text NOT NULL,
  version text NOT NULL, uptime_s integer NOT NULL, last_result text NOT NULL, health_json text`;
export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS boxes (${COLUMNS}, setup_code text, shipped_at text, post_ship_seen boolean)`,
  `CREATE TABLE IF NOT EXISTS setup_codes (setup_code text PRIMARY KEY, box_key text NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS pending_boxes (${COLUMNS})`,
  `CREATE TABLE IF NOT EXISTS pending_slots (id integer PRIMARY KEY, count integer NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS events (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), box_key text NOT NULL,
    at text NOT NULL, type text NOT NULL, from_value text, to_value text)`,
  `CREATE TABLE IF NOT EXISTS checkin_days (box_key text NOT NULL, day text NOT NULL, n integer NOT NULL, PRIMARY KEY (box_key, day))`,
  `CREATE TABLE IF NOT EXISTS diagnostics (box_key text NOT NULL, version text NOT NULL, code text NOT NULL, site text NOT NULL,
    subsystem text NOT NULL, message text NOT NULL, http_status integer, exit_code integer, count integer NOT NULL,
    first_seen text NOT NULL, last_seen text NOT NULL, PRIMARY KEY (box_key, version, code, site))`,
];
export const SHIPPING_MIGRATIONS = [
  "ALTER TABLE boxes ADD COLUMN IF NOT EXISTS setup_code text",
  "ALTER TABLE boxes ADD COLUMN IF NOT EXISTS shipped_at text",
  "ALTER TABLE boxes ADD COLUMN IF NOT EXISTS post_ship_seen boolean",
];

// A primary key arbitrates concurrent allocations without waiting on an asynchronous index build.
export async function reserveSetupCode(db: Db, key: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = generateSetupCode();
    const { rows } = await db.query(
      "INSERT INTO setup_codes (setup_code, box_key) VALUES ($1, $2) ON CONFLICT (setup_code) DO NOTHING RETURNING setup_code",
      [code, key],
    );
    if (rows.length) return code;
  }
  throw new Error("Could not assign a unique setup code");
}

// The one row of pending_slots, made once, as full as the list already is.
export const SEED = "INSERT INTO pending_slots (id, count) SELECT 1, count(*)::int FROM pending_boxes ON CONFLICT (id) DO NOTHING";

const toPending = (row: Row): PendingBox => ({
  key: String(row.box_key),
  pubkey: String(row.pubkey),
  first_seen: String(row.first_seen),
  last_seen: String(row.last_seen),
  version: String(row.version),
  uptime_s: Number(row.uptime_s),
  last_result: String(row.last_result),
  health: row.health_json ? (JSON.parse(String(row.health_json)) as Health) : null,
});

const toBox = (row: Row): BoxRow | null => {
  if (typeof row.setup_code !== "string") return null;
  return {
    ...toPending(row),
    setup_code: row.setup_code,
    shipped_at: row.shipped_at == null ? null : String(row.shipped_at),
    post_ship_seen: row.post_ship_seen === true || row.post_ship_seen === 1,
  };
};

// An event without its empty parts, so it reads the way the endpoint made it.
const toEvent = (row: Row, withBox: boolean): BoxEvent => ({
  at: String(row.at),
  ...(withBox && { box: String(row.box_key) }),
  type: String(row.type),
  ...(row.from_value !== null && { from: String(row.from_value) }),
  ...(row.to_value !== null && { to: String(row.to_value) }),
});

const toDiagnostic = (row: Row): DiagnosticRow => ({
  box: String(row.box_key),
  version: String(row.version),
  code: String(row.code),
  subsystem: String(row.subsystem) as DiagnosticRow["subsystem"],
  message: String(row.message),
  site: String(row.site),
  http_status: row.http_status === null ? null : Number(row.http_status),
  exit_code: row.exit_code === null ? null : Number(row.exit_code),
  count: Number(row.count),
  first_seen: String(row.first_seen),
  last_seen: String(row.last_seen),
});

// A transaction changes at most this many rows when it is dropping what has
// expired, a sixth of what DSQL allows. A batch of pending boxes is one fewer,
// because the same transaction changes the row that counts their places.
const BATCH = 500;
const PENDING_BATCH = BATCH - 1;
const MOST_BATCHES = 20;

// A fault seen again adds to its count and takes the newer words.
const UPSERT_DIAGNOSTIC = `INSERT INTO diagnostics (box_key, version, code, site, subsystem, message, http_status, exit_code, count, first_seen, last_seen)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) ON CONFLICT (box_key, version, code, site) DO UPDATE SET
  subsystem = excluded.subsystem, message = excluded.message, http_status = excluded.http_status, exit_code = excluded.exit_code,
  count = diagnostics.count + excluded.count,
  last_seen = CASE WHEN excluded.last_seen > diagnostics.last_seen THEN excluded.last_seen ELSE diagnostics.last_seen END`;
const DIAG_KEY = "box_key, version, code, site";

const INSERT_EVENT = "INSERT INTO events (box_key, at, type, from_value, to_value) VALUES ($1, $2, $3, $4, $5)";

// Takes a place of the 50, or says there is none. This is the only thing that
// keeps the list to 50. Counting the rows and then adding one would not: DSQL
// lets two transactions that count the same 49 each add a different row, and
// neither is told. Every admission writes this one row instead, so of any
// two that run together, the one that commits second conflicts, runs again,
// and sees the place gone. The row is changed in the transaction that adds
// or removes the box, so it cannot drift from the rows it counts.
const TAKE = "UPDATE pending_slots SET count = count + 1 WHERE id = 1 AND count < $1 RETURNING count";
const GIVE = "UPDATE pending_slots SET count = count - 1 WHERE id = 1 AND count > 0";
const GIVE_MANY = "UPDATE pending_slots SET count = CASE WHEN count > $1::int THEN count - $1::int ELSE 0 END WHERE id = 1";

export class DsqlStore implements FleetStore {
  private schema: Promise<void> | null = null;
  private pool: Pool;
  private sleep: (ms: number) => Promise<void>;
  private clock: Clock;
  private swept = 0;

  // `sleep` is what waits between tries; `clock` says what time expiry counts
  // from. The tests give them ones that do not wait and ones they move.
  constructor(pool: Pool, sleep = wait, clock: Clock = () => new Date()) {
    this.pool = pool;
    this.sleep = sleep;
    this.clock = clock;
  }

  // Makes the tables on first use, once for each process. If that fails the
  // next request tries again.
  private ready() {
    this.schema ??= (async () => {
      for (const statement of [...SCHEMA, ...SHIPPING_MIGRATIONS, SEED]) await retryConflicts(() => this.pool.query(statement), this.sleep);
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
    await this.sweepIfDue();
    return (await this.pool.query(sql, params)).rows;
  }

  // Forgets what has expired, if it has been an hour since this process last
  // looked. Whatever calls the store pays for it, so a box that never calls
  // again is forgotten all the same, and a failure is not the caller's: the
  // next call tries again. Several instances may each look once an hour;
  // doing it twice does no harm.
  private async sweepIfDue() {
    const now = this.clock();
    const before = this.swept;
    if (now.getTime() - before < SWEEP_EVERY) return;
    this.swept = now.getTime();
    try {
      await this.sweep(now);
    } catch {
      this.swept = before;
    }
  }

  // Drops what has expired, in batches. DSQL ends a transaction that changes
  // more than 3,000 rows, and then every row it had done is undone, so a
  // backlog dropped in one go would never get dropped at all. Each batch is a
  // transaction of its own, of at most 500 rows, and a table is done when a
  // batch comes back short. A sweep stops a table after 20 batches (10,000
  // rows); the rest goes the next hour.
  private async sweep(now: Date) {
    const [box, pending, oldest, day, diag] = [
      cutoff(now, BOX_KEPT_DAYS), cutoff(now, PENDING_KEPT_DAYS), cutoff(now, EVENTS_KEPT_DAYS), lastDays(now)[0], cutoff(now, DIAG_KEPT_DAYS),
    ];
    const gone = "box_key NOT IN (SELECT box_key FROM boxes)";
    const drain = async (work: (db: Db) => Promise<number>, full = BATCH) => {
      for (let batch = 0; batch < MOST_BATCHES; batch++) if ((await this.transaction(work)) < full) return;
    };
    // The boxes first, so that what they leave behind goes in the same sweep.
    await drain(async (db) => (await db.query(`DELETE FROM boxes WHERE box_key IN (SELECT box_key FROM boxes WHERE last_seen < $1 LIMIT ${BATCH}) RETURNING box_key`, [box])).rows.length);
    await drain(async (db) => (await db.query(`DELETE FROM setup_codes WHERE setup_code IN (SELECT setup_code FROM setup_codes WHERE ${gone} LIMIT ${BATCH}) RETURNING setup_code`)).rows.length);
    await drain(async (db) => (await db.query(`DELETE FROM events WHERE id IN (SELECT id FROM events WHERE at < $1 OR ${gone} LIMIT ${BATCH}) RETURNING id`, [oldest])).rows.length);
    await drain(async (db) =>
      (await db.query(`DELETE FROM checkin_days WHERE (box_key, day) IN (SELECT box_key, day FROM checkin_days WHERE day < $1 OR ${gone} LIMIT ${BATCH}) RETURNING day`, [day])).rows.length,
    );
    await drain(async (db) =>
      (await db.query(`DELETE FROM diagnostics WHERE (${DIAG_KEY}) IN (SELECT ${DIAG_KEY} FROM diagnostics WHERE last_seen < $1 OR ${gone} LIMIT ${BATCH}) RETURNING code`, [diag])).rows.length,
    );
    // The places of the pending boxes dropped go back in the same transaction.
    await drain(async (db) => {
      const dropped = (await db.query(`DELETE FROM pending_boxes WHERE box_key IN (SELECT box_key FROM pending_boxes WHERE last_seen < $1 LIMIT ${PENDING_BATCH}) RETURNING box_key`, [pending])).rows.length;
      if (dropped) await db.query(GIVE_MANY, [dropped]);
      return dropped;
    }, PENDING_BATCH);
  }

  // A box that has gone 90 days without a check-in is not approved any more,
  // and nothing of it is kept.
  private async forget(db: Db, key: string) {
    await db.query("DELETE FROM events WHERE box_key = $1", [key]);
    await db.query("DELETE FROM checkin_days WHERE box_key = $1", [key]);
    await db.query("DELETE FROM diagnostics WHERE box_key = $1", [key]);
    await db.query("DELETE FROM setup_codes WHERE setup_code = (SELECT setup_code FROM boxes WHERE box_key = $1)", [key]);
    await db.query("DELETE FROM boxes WHERE box_key = $1", [key]);
  }

  async checkin(who: Signed, box: Checkin, now: Date) {
    const at = hourOf(now);
    const health = box.health && JSON.stringify(box.health);
    const [alive, oldest] = [cutoff(this.clock(), BOX_KEPT_DAYS), cutoff(this.clock(), EVENTS_KEPT_DAYS)];
    const kept = await this.transaction(async (db) => {
      const [row] = (await db.query("SELECT * FROM boxes WHERE box_key = $1", [who.key])).rows;
      const known = row && String(row.last_seen) >= alive ? row : undefined;
      if (row && !known) await this.forget(db, who.key);
      if (known) {
        await db.query(
          "UPDATE boxes SET last_seen = $2, version = $3, uptime_s = $4, last_result = $5, health_json = $6, post_ship_seen = true WHERE box_key = $1",
          [who.key, at, box.version, box.uptime_s, box.last_result, health],
        );
        const events = changes(toPending(known), box);
        for (const { type, from, to } of events) await db.query(INSERT_EVENT, [who.key, at, type, from ?? null, to ?? null]);
        if (events.length) {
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
        await db.query("DELETE FROM checkin_days WHERE box_key = $1 AND day < $2", [who.key, lastDays(this.clock())[0]]);
        return "approved" as const;
      }

      // Not approved. A box already waiting is updated, and keeps the place it
      // holds. If it has been silent for 30 days the update starts it over, as
      // new, before any sweep has dropped it: the row and its place stay as they
      // are, so the count does not move. A new box takes one of the 50 places,
      // and if there is none it is dropped without a word, so the answer does
      // not tell a stranger whether the list has room.
      const [waiting] = (await db.query("SELECT first_seen, last_seen FROM pending_boxes WHERE box_key = $1", [who.key])).rows;
      if (waiting) {
        const expired = String(waiting.last_seen) < cutoff(this.clock(), PENDING_KEPT_DAYS);
        await db.query(
          "UPDATE pending_boxes SET last_seen = $2, version = $3, uptime_s = $4, last_result = $5, health_json = $6, first_seen = $7 WHERE box_key = $1",
          [who.key, at, box.version, box.uptime_s, box.last_result, health, expired ? at : waiting.first_seen],
        );
      } else if ((await db.query(TAKE, [MOST_PENDING])).rows.length) {
        await db.query(
          "INSERT INTO pending_boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json) VALUES ($1, $2, $3, $3, $4, $5, $6, $7)",
          [who.key, who.pubkey, at, box.version, box.uptime_s, box.last_result, health],
        );
      }
      return "pending" as const;
    });
    await this.sweepIfDue();
    return kept;
  }

  async isApproved(key: string) {
    const alive = cutoff(this.clock(), BOX_KEPT_DAYS);
    return (await this.rows("SELECT box_key FROM boxes WHERE box_key = $1 AND last_seen >= $2", [key, alive])).length > 0;
  }

  private async backfillSetupCodes() {
    const alive = cutoff(this.clock(), BOX_KEPT_DAYS);
    // Only the operator listing assigns codes to boxes approved before this feature.
    for (;;) {
      const count = await this.transaction(async (db) => {
        const { rows } = await db.query(
          "SELECT box_key FROM boxes WHERE setup_code IS NULL AND last_seen >= $1 ORDER BY box_key LIMIT 100",
          [alive],
        );
        for (const { box_key } of rows) {
          const code = await reserveSetupCode(db, String(box_key));
          const updated = await db.query(
            "UPDATE boxes SET setup_code = $2 WHERE box_key = $1 AND setup_code IS NULL RETURNING box_key",
            [box_key, code],
          );
          if (!updated.rows.length) await db.query("DELETE FROM setup_codes WHERE setup_code = $1", [code]);
        }
        return rows.length;
      });
      if (count < 100) return;
    }
  }

  async boxes() {
    const active = () => this.rows("SELECT * FROM boxes WHERE last_seen >= $1", [cutoff(this.clock(), BOX_KEPT_DAYS)]);
    const boxes = (await active()).map(toBox);
    if (boxes.every((box) => box !== null)) return boxes;
    await this.backfillSetupCodes();
    return (await active()).map(toBox).filter((box) => box !== null);
  }

  async boxBySetupCode(code: string) {
    await this.ready();
    const { rows: [row] } = await this.pool.query(
      "SELECT * FROM boxes WHERE box_key = (SELECT box_key FROM setup_codes WHERE setup_code = $1) AND setup_code = $1 AND last_seen >= $2",
      [code, cutoff(this.clock(), BOX_KEPT_DAYS)],
    );
    return row ? toBox(row) : null;
  }

  async markShipped(key: string, now: Date) {
    const alive = cutoff(this.clock(), BOX_KEPT_DAYS);
    return this.transaction(async (db) => (await db.query(
      "UPDATE boxes SET shipped_at = $2, post_ship_seen = false WHERE box_key = $1 AND last_seen >= $3 RETURNING box_key",
      [key, now.toISOString(), alive],
    )).rows.length > 0);
  }

  async fleetEvents(most: number) {
    const now = this.clock();
    const rows = await this.rows(
      "SELECT * FROM events WHERE at >= $2 AND box_key IN (SELECT box_key FROM boxes WHERE last_seen >= $3) ORDER BY at DESC, id DESC LIMIT $1",
      [most, cutoff(now, EVENTS_KEPT_DAYS), cutoff(now, BOX_KEPT_DAYS)],
    );
    return rows.map((row) => toEvent(row, true));
  }

  async history(key: string, now = new Date()) {
    if (!(await this.isApproved(key))) return null;
    const [events, days] = await Promise.all([
      this.rows("SELECT * FROM events WHERE box_key = $1 AND at >= $2 ORDER BY at DESC, id DESC", [key, cutoff(this.clock(), EVENTS_KEPT_DAYS)]),
      this.rows("SELECT day, n FROM checkin_days WHERE box_key = $1", [key]),
    ]);
    const counts = new Map(days.map((row) => [String(row.day), Number(row.n)]));
    return {
      events: events.map((row) => toEvent(row, false)),
      days: lastDays(now).map((date) => ({ date, count: counts.get(date) ?? 0 })),
    };
  }

  async pending() {
    const rows = await this.rows("SELECT * FROM pending_boxes WHERE last_seen >= $1 ORDER BY first_seen, box_key", [cutoff(this.clock(), PENDING_KEPT_DAYS)]);
    return rows.map(toPending);
  }

  approve(key: string, now: Date) {
    const alive = cutoff(this.clock(), PENDING_KEPT_DAYS);
    return this.transaction(async (db) => {
      const [box] = (await db.query("SELECT * FROM pending_boxes WHERE box_key = $1 AND last_seen >= $2", [key, alive])).rows;
      if (!box) return false;
      const inserted = await db.query(
        "INSERT INTO boxes (box_key, pubkey, first_seen, last_seen, version, uptime_s, last_result, health_json, post_ship_seen) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false) ON CONFLICT (box_key) DO NOTHING RETURNING box_key",
        [box.box_key, box.pubkey, box.first_seen, box.last_seen, box.version, box.uptime_s, box.last_result, box.health_json],
      );
      if (inserted.rows.length) {
        const code = await reserveSetupCode(db, key);
        await db.query("UPDATE boxes SET setup_code = $2 WHERE box_key = $1", [key, code]);
      }
      await db.query("DELETE FROM pending_boxes WHERE box_key = $1", [key]);
      await db.query(GIVE);
      // A box starts with no history: what an earlier life of this key left
      // behind, if a sweep has not dropped it yet, is not its.
      await db.query("DELETE FROM events WHERE box_key = $1", [key]);
      await db.query("DELETE FROM checkin_days WHERE box_key = $1", [key]);
      await db.query("DELETE FROM diagnostics WHERE box_key = $1", [key]);
      await db.query(INSERT_EVENT, [key, hourOf(now), "first seen", null, null]);
      return true;
    });
  }

  async dismiss(key: string) {
    await this.transaction(async (db) => {
      // Gives the place back only if there was a box to give it.
      const gone = (await db.query("DELETE FROM pending_boxes WHERE box_key = $1 RETURNING box_key", [key])).rows;
      if (gone.length) await db.query(GIVE);
    });
  }

  async recordDiagnostics(key: string, version: string, entries: DiagnosticInput[], now: Date) {
    const alive = cutoff(this.clock(), BOX_KEPT_DAYS);
    await this.transaction(async (db) => {
      if (!(await db.query("SELECT box_key FROM boxes WHERE box_key = $1 AND last_seen >= $2", [key, alive])).rows.length) return;
      for (const e of entries)
        await db.query(UPSERT_DIAGNOSTIC, [key, version, e.code, e.site, e.subsystem, e.message, e.http_status, e.exit_code, e.count, seenAt(e.last_hour, now)]);
      await db.query(
        `DELETE FROM diagnostics WHERE (${DIAG_KEY}) IN (SELECT ${DIAG_KEY} FROM diagnostics WHERE box_key = $1 ORDER BY last_seen DESC, count DESC OFFSET $2)`,
        [key, MOST_DIAGNOSTICS],
      );
    });
    await this.sweepIfDue();
  }

  async fleetDiagnostics() {
    const now = this.clock();
    const rows = await this.rows(
      "SELECT * FROM diagnostics WHERE last_seen >= $1 AND box_key IN (SELECT box_key FROM boxes WHERE last_seen >= $2)",
      [cutoff(now, DIAG_KEPT_DAYS), cutoff(now, BOX_KEPT_DAYS)],
    );
    return groupDiagnostics(rows.map(toDiagnostic));
  }

  async boxDiagnostics(key: string) {
    if (!(await this.isApproved(key))) return [];
    const rows = await this.rows("SELECT * FROM diagnostics WHERE box_key = $1 AND last_seen >= $2", [key, cutoff(this.clock(), DIAG_KEPT_DAYS)]);
    return rows.map(toDiagnostic).sort(newestDiagnostic);
  }
}
