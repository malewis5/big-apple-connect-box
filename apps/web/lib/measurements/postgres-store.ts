import { eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { boxes } from "../../db/schema/measurements.ts";
import { Pool, type PoolClient } from "pg";
import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type OwnedBox,
  type BoxRecord,
  type BoxViewData,
  type RoundEvidence,
  type RoundRecord,
  type ScanUpload,
  type IngestBatch,
  type IngestResult,
  type LinkType,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore, type UploadPermission } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// $2 is only true for legacy report fixtures, never the device API.
const CAN_UPLOAD = `((owner_id IS NOT NULL AND upload_since IS NOT NULL)
  OR ($2 AND view_token_hash IS NOT NULL))`;
// Wire times are in milliseconds. Round the PostgreSQL boundary up, never
// down into the last fraction of a millisecond before consent.
const UPLOAD_MS = `ceil(extract(epoch FROM upload_since) * 1000)::float8`;

function toIso(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toOptIso(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function pgErrorCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : null;
  }
  return null;
}

export class PostgresMeasurementsStore implements MeasurementsStore {
  private readonly pool: Pool;
  private readonly db: NodePgDatabase;

  // The demo seed and legacy report tests alone may populate unowned QR fixtures.
  private readonly allowLegacyFixtures: boolean;
  constructor(pool: Pool, options: { allowLegacyFixtures?: boolean } = {}) {
    this.allowLegacyFixtures = options.allowLegacyFixtures === true;
    this.pool = pool;
    this.db = drizzle(pool);
  }

  async provisionBox(
    input: ProvisionBoxInput,
    now: Date = new Date(),
  ): Promise<BoxRecord> {
    let [row] = await this.db
      .insert(boxes)
      .values({ ...input, created_at: now })
      .onConflictDoNothing()
      .returning();
    // An operator can retry after losing the registration response, never
    // replace another box or reactivate an already consumed key.
    if (!row && input.claim_key_hash) {
      [row] = await this.db.select().from(boxes).where(eq(boxes.box_id, input.box_id));
      if (!row || row.claim_key_hash !== input.claim_key_hash || row.ingest_token_hash !== input.ingest_token_hash ||
          row.development !== input.development || row.isp !== input.isp) throw new ConflictError("Registration conflict");
    }
    if (!row) throw new ConflictError("Registration conflict");
    return {
      ...row,
      created_at: toIso(row.created_at),
      last_seen_at: toOptIso(row.last_seen_at),
    };
  }

  async uploadPermission(ingestTokenHash: string): Promise<UploadPermission | null> {
    const { rows: [box] } = await this.pool.query<{ active: boolean; since: number | null }>(
      `SELECT ${CAN_UPLOAD} AS active, ${UPLOAD_MS} AS since
         FROM boxes WHERE ingest_token_hash = $1`, [ingestTokenHash, this.allowLegacyFixtures],
    );
    if (!box) return null;
    if (!box.active) return { active: false };
    return { active: true, upload_since: new Date(box.since ?? 0).toISOString() };
  }

  // For the future owner control. Duplicate requests never advance the window.
  async setUploadsEnabled(userId: string, boxId: string, enabled: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE boxes SET upload_since = CASE WHEN $3 THEN COALESCE(upload_since, clock_timestamp()) END
        WHERE owner_id = $1 AND box_id = $2`, [userId, boxId, enabled],
    );
    return rowCount === 1;
  }

  async listOwnedBoxes(userId: string, boxId?: string): Promise<OwnedBox[]> {
    const { rows } = await this.pool.query<{
      box_id: string; development: string | null; isp: string | null; app_version: string | null;
      last_seen_at: Date | null; server_now: Date; has_measurements: boolean;
    }>(`SELECT b.box_id, b.development, b.isp, b.app_version, b.last_seen_at, now() AS server_now,
               (EXISTS (SELECT 1 FROM rounds r WHERE r.box_id=b.box_id) OR
                EXISTS (SELECT 1 FROM scans s WHERE s.box_id=b.box_id)) AS has_measurements
        FROM boxes b WHERE owner_id=$1 AND ($2::text IS NULL OR box_id=$2)
        ORDER BY claimed_at DESC, box_id`, [userId, boxId ?? null]);
    return rows.map(({ server_now, last_seen_at, ...fields }) => ({
      ...fields, last_seen_at: toOptIso(last_seen_at), status: deriveBoxStatus(toOptIso(last_seen_at), server_now),
    }));
  }

  async getOwnedBoxReport(userId: string, boxId: string, days: number): Promise<BoxViewData | null> {
    const [meta] = await this.listOwnedBoxes(userId, boxId);
    if (!meta) return null;
    const measurements = await this.getBoxMeasurements(boxId, days, undefined, userId);
    return { ...meta, ...measurements };
  }

  async ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now: Date = new Date(),
  ): Promise<IngestResult | null> {
    const permission = [ingestTokenHash, this.allowLegacyFixtures];
    const hasRows = batch.scans.length > 0 || batch.rounds.length > 0;

    // Fast path for heartbeat-only requests: single UPDATE, no transaction needed.
    if (!hasRows) {
      const res = await this.pool.query<{ box_id: string }>(
        `UPDATE boxes
            SET last_seen_at = GREATEST(last_seen_at, $3::timestamptz), app_version = $4
          WHERE ingest_token_hash = $1 AND ${CAN_UPLOAD}
          RETURNING box_id`,
        [...permission, now.toISOString(), batch.app_version],
      );
      if (res.rows.length === 0) return null;
      return {
        box_id: res.rows[0].box_id,
        schema: 1,
        accepted: { scans: 0, rounds: 0 },
      };
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      // Recheck under the row lock: a pause or even a full pause/resume can
      // commit while the HTTP handler is parsing a batch.
      const { rows: [box] } = await client.query<{ box_id: string; since: number | null }>(
        `SELECT box_id, ${UPLOAD_MS} AS since FROM boxes WHERE ingest_token_hash = $1
          AND ${CAN_UPLOAD} FOR UPDATE`,
        permission,
      );
      // Reject a mixed batch atomically. A test spanning the boundary is local
      // only, as is any reading whose start time cannot be trusted.
      const since = box?.since;
      if (!box || (since !== null && (
        batch.rounds.some(r => !r.clock_synchronized || Date.parse(r.at) < since) ||
        batch.scans.some(s => !s.clock_synchronized || Date.parse(s.started_at) < since)
      ))) {
        await client.query("ROLLBACK");
        return null;
      }
      const boxId = box.box_id;

      const rounds = await insertParents(client, boxId, "rounds", batch.rounds);
      const scans = await insertParents(client, boxId, "scans", batch.scans);

      await client.query(
        `UPDATE boxes
            SET last_seen_at = GREATEST(COALESCE(last_seen_at, $2::timestamptz), $2::timestamptz),
                app_version = $3
          WHERE box_id = $1`,
        [boxId, now.toISOString(), batch.app_version],
      );

      await client.query("COMMIT");
      return {
        box_id: boxId,
        schema: 1,
        accepted: { rounds, scans },
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      // If a concurrent DELETE raced right before the lock, treat as unauthorized.
      if (pgErrorCode(err) === "23503") {
        return null;
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async getBoxMetaByTokenHash(
    viewTokenHash: string,
    now?: Date,
  ): Promise<BoxMeta | null> {
    const [box] = await this.db
      .select({
        box_id: boxes.box_id,
        development: boxes.development,
        isp: boxes.isp,
        app_version: boxes.app_version,
        last_seen_at: boxes.last_seen_at,
        server_now: sql`now()`.mapWith(boxes.created_at),
      })
      .from(boxes)
      .where(eq(boxes.view_token_hash, viewTokenHash));
    if (!box) return null;
    const lastSeenAt = toOptIso(box.last_seen_at);
    return {
      box_id: box.box_id,
      status: deriveBoxStatus(lastSeenAt, now ?? box.server_now),
      development: box.development,
      isp: box.isp,
      app_version: box.app_version,
      last_seen_at: lastSeenAt,
    };
  }

  async getBoxMeasurements(
    boxId: string,
    days: number,
    now?: Date,
    ownerId?: string,
  ): Promise<BoxMeasurements> {
    // Use one connection for all three reads to avoid consuming multiple pool
    // slots per request, and take one consistent database timestamp when `now`
    // is omitted.
    const client = await this.pool.connect();
    try {
      const until =
        now ?? (await client.query<{ now: Date }>("SELECT now() AS now")).rows[0].now;
      const cutoffMs = until.getTime() - days * DAY_MS;
      const window = [boxId, new Date(cutoffMs).toISOString(), until.toISOString(), ownerId ?? null];
      // Recheck ownership inside each read, even if an ID was re-provisioned
      // after its metadata was authorized. Null is for old QR reports only.
      const visible = `EXISTS (SELECT 1 FROM boxes b WHERE b.box_id=$1
                                AND b.owner_id IS NOT DISTINCT FROM $4::uuid)`;

      const scansRes = await client.query<{
        started_at: Date | string;
        completed_at: Date | string;
        version: string;
        passed: boolean;
        download_throughput: number | null;
        download_latency: number | null;
        download_retransmission: number | null;
        upload_throughput: number | null;
        upload_latency: number | null;
        link_type: LinkType | null;
        link_speed_mbps: number | null;
      }>(
        `SELECT started_at, completed_at, version, passed,
                download_throughput, download_latency, download_retransmission,
                upload_throughput, upload_latency,
                link_type, link_speed_mbps
           FROM scans
          WHERE box_id = $1 AND ${visible} AND started_at BETWEEN $2::timestamptz AND $3::timestamptz
          ORDER BY started_at DESC`,
        window,
      );

      // Even if no raw timestamp is in the window, a later sync can place a
      // round inside it. For each candidate boot keep its latest sync and
      // enough uptime history to reach the cutoff. With no sync, use wall time.
      // Only collapse identical outcomes here; model.ts clips and classifies.
      const rounds = await client.query<RoundEvidence>(
        `WITH boots AS (
           SELECT DISTINCT boot_id FROM rounds WHERE box_id = $1 AND ${visible} AND at >= $2
         )
         SELECT r.boot_id, r.uptime_us::float8, r.at, r.clock_synchronized,
           CASE WHEN n.round_id IS NOT NULL THEN json_build_object(
             'link_status', n.link_status, 'carrier', n.carrier,
             'route_status', n.route_status, 'route_on_wired', n.route_on_wired
           ) END AS network,
           ARRAY(SELECT row_to_json(p) FROM (
             SELECT DISTINCT target, outcome, error FROM probes WHERE round_id = r.id
           ) p) AS probes,
           ARRAY(SELECT row_to_json(l) FROM (
             SELECT DISTINCT outcome FROM lookups WHERE round_id = r.id
           ) l) AS lookups
         FROM boots b
         LEFT JOIN LATERAL (
           SELECT uptime_us, at FROM rounds
           WHERE box_id = $1 AND boot_id = b.boot_id AND clock_synchronized
           ORDER BY uptime_us DESC LIMIT 1
         ) anchor ON true
         JOIN rounds r ON r.box_id = $1 AND r.boot_id = b.boot_id
         LEFT JOIN network_readings n ON n.round_id = r.id
         WHERE (anchor.at IS NULL AND r.at BETWEEN $2 AND $3)
            OR r.uptime_us = anchor.uptime_us
            OR r.uptime_us >= anchor.uptime_us + (extract(epoch FROM $2::timestamptz - anchor.at) * 1000000)::bigint`,
        window,
      );

      const scans: ScanRecord[] = scansRes.rows.map((r) => ({
        started_at: toIso(r.started_at),
        completed_at: toIso(r.completed_at),
        version: r.version,
        passed: r.passed,
        download_throughput: r.download_throughput,
        download_latency: r.download_latency,
        download_retransmission: r.download_retransmission,
        upload_throughput: r.upload_throughput,
        upload_latency: r.upload_latency,
        link_type: r.link_type,
        link_speed_mbps: r.link_speed_mbps,
      }));

      return {
        window_days: days,
        scans,
        reachability: summarizeReachability(
          rounds.rows,
          cutoffMs,
          until.getTime(),
        ),
      };
    } finally {
      client.release();
    }
  }

  async getBoxViewByTokenHash(
    viewTokenHash: string,
    days: number,
    now?: Date,
  ): Promise<BoxViewData | null> {
    const meta = await this.getBoxMetaByTokenHash(viewTokenHash, now);
    if (!meta) return null;
    const measurements = await this.getBoxMeasurements(meta.box_id, days, now);
    return { ...meta, ...measurements };
  }

  async deleteBoxByViewTokenHash(viewTokenHash: string): Promise<boolean> {
    const rows = await this.db
      .delete(boxes)
      .where(eq(boxes.view_token_hash, viewTokenHash))
      .returning({ id: boxes.box_id });
    return rows.length > 0;
  }
}

const parentColumns = {
  rounds: `boot_id, uptime_us, at, clock_synchronized, version, duration_us,
           probe_count, probe_interval_us, probe_timeout_us`,
  scans: `boot_id, uptime_us, started_at, completed_at, clock_synchronized, version,
          duration_us, passed, download_throughput, download_latency, download_retransmission,
          upload_throughput, upload_latency, link_type, link_speed_mbps`,
};

// Populate only typed SQL columns, never a JSON payload column. The caller's
// transaction covers all tables. Only RETURNING rows can contribute children.
async function insertParents(
  client: PoolClient,
  boxId: string,
  table: keyof typeof parentColumns,
  rows: RoundRecord[] | ScanUpload[],
): Promise<number> {
  if (!rows.length) return 0;
  const unique = new Map<string, RoundRecord | ScanUpload>();
  for (const row of rows) {
    const key = `${row.boot_id}:${row.uptime_us}`;
    if (!unique.has(key)) unique.set(key, row);
  }
  const columns = parentColumns[table];
  const inserted = await client.query<{
    id: string;
    boot_id: string;
    uptime_us: string;
  }>(
    `INSERT INTO ${table} (box_id, ${columns})
     SELECT $1, ${columns} FROM jsonb_populate_recordset(NULL::${table}, $2::jsonb)
     ON CONFLICT (box_id, boot_id, uptime_us) DO NOTHING
     RETURNING id, boot_id, uptime_us`,
    [boxId, JSON.stringify([...unique.values()])],
  );
  const probes = [],
    lookups = [],
    httpsChecks = [],
    phases = [],
    network = [];
  for (const { id, boot_id, uptime_us } of inserted.rows) {
    const row = unique.get(`${boot_id}:${uptime_us}`)!;
    if ("probes" in row) {
      if (row.network) network.push({ ...row.network, round_id: id });
      for (const p of row.probes) probes.push({ ...p, round_id: id });
      for (const [i, l] of row.lookups.entries())
        lookups.push({ ...l, ordinal: i + 1, round_id: id });
      for (const c of row.https_checks) httpsChecks.push({ ...c, round_id: id });
    } else {
      if (row.network) network.push({ ...row.network, scan_id: id });
      for (const p of row.latency) probes.push({ ...p, scan_id: id });
      for (const p of row.phases) phases.push({ ...p, scan_id: id });
    }
  }
  for (const [child, values] of Object.entries({
    probes,
    lookups,
    https_checks: httpsChecks,
    scan_phases: phases,
    network_readings: network,
  })) {
    if (values.length)
      await client.query(
        `INSERT INTO ${child} SELECT * FROM jsonb_populate_recordset(NULL::${child}, $1::jsonb)`,
        [JSON.stringify(values)],
      );
  }
  return inserted.rows.length;
}

const globalForDb = globalThis as unknown as {
  __bacMeasurementsPool?: Pool;
};

export function getDatabasePool(): Pool | null {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return null;
  if (!globalForDb.__bacMeasurementsPool) {
    const pool = new Pool({
      connectionString,
      max: 10,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
    });
    // Prevent unhandled error events on idle clients from crashing the process.
    pool.on("error", (err) => {
      console.error("Postgres pool idle client error:", err.message);
    });
    globalForDb.__bacMeasurementsPool = pool;
  }
  return globalForDb.__bacMeasurementsPool;
}

export function getMeasurementsStore(): PostgresMeasurementsStore | null {
  const pool = getDatabasePool();
  return pool ? new PostgresMeasurementsStore(pool) : null;
}
