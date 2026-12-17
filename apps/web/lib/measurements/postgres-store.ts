import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type BoxRecord,
  type BoxViewData,
  type RoundAgg,
  type RoundRecord,
  type ScanUpload,
  type IngestBatch,
  type IngestResult,
  type LinkType,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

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

export async function applySchema(pool: Pool): Promise<void> {
  const schemaUrl = new URL("../../db/schema.sql", import.meta.url);
  const sql = await readFile(schemaUrl, "utf8");
  await pool.query(sql);
}

export class PostgresMeasurementsStore implements MeasurementsStore {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  async provisionBox(
    input: ProvisionBoxInput,
    now: Date = new Date(),
  ): Promise<BoxRecord> {
    try {
      const res = await this.pool.query<{
        box_id: string;
        ingest_token_hash: string;
        view_token_hash: string;
        development: string | null;
        isp: string | null;
        app_version: string | null;
        created_at: Date | string;
        last_seen_at: Date | string | null;
      }>(
        `INSERT INTO boxes (
           box_id, ingest_token_hash, view_token_hash, development, isp, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING box_id, ingest_token_hash, view_token_hash, development, isp, app_version, created_at, last_seen_at`,
        [
          input.box_id,
          input.ingest_token_hash,
          input.view_token_hash,
          input.development,
          input.isp,
          now.toISOString(),
        ],
      );
      const row = res.rows[0];
      return {
        box_id: row.box_id,
        ingest_token_hash: row.ingest_token_hash,
        view_token_hash: row.view_token_hash,
        development: row.development,
        isp: row.isp,
        app_version: row.app_version,
        created_at: toIso(row.created_at),
        last_seen_at: toOptIso(row.last_seen_at),
      };
    } catch (err) {
      if (pgErrorCode(err) === "23505") {
        throw new ConflictError("box_id or token hash is already registered");
      }
      throw err;
    }
  }

  async hasIngestTokenHash(ingestTokenHash: string): Promise<boolean> {
    const res = await this.pool.query<{ ok: number }>(
      "SELECT 1 AS ok FROM boxes WHERE ingest_token_hash = $1",
      [ingestTokenHash],
    );
    return res.rows.length > 0;
  }

  async ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now: Date = new Date(),
  ): Promise<IngestResult | null> {
    const hasRows = batch.scans.length > 0 || batch.rounds.length > 0;

    // Fast path for heartbeat-only requests: single UPDATE, no transaction needed.
    if (!hasRows) {
      const res = await this.pool.query<{ box_id: string }>(
        `UPDATE boxes
            SET last_seen_at = GREATEST(COALESCE(last_seen_at, $2::timestamptz), $2::timestamptz),
                app_version = $3
          WHERE ingest_token_hash = $1
          RETURNING box_id`,
        [ingestTokenHash, now.toISOString(), batch.app_version],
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

      // FOR UPDATE locks the box row against concurrent DELETE while
      // serializing ingests for this box.
      const boxRes = await client.query<{ box_id: string }>(
        "SELECT box_id FROM boxes WHERE ingest_token_hash = $1 FOR UPDATE",
        [ingestTokenHash],
      );
      if (boxRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      const boxId = boxRes.rows[0].box_id;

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
    const boxRes = await this.pool.query<{
      box_id: string;
      development: string | null;
      isp: string | null;
      app_version: string | null;
      last_seen_at: Date | string | null;
      server_now: Date | string;
    }>(
      `SELECT box_id, development, isp, app_version, last_seen_at, now() AS server_now
         FROM boxes
        WHERE view_token_hash = $1`,
      [viewTokenHash],
    );
    if (boxRes.rows.length === 0) return null;

    const box = boxRes.rows[0];
    const lastSeenAt = toOptIso(box.last_seen_at);
    const effectiveNow =
      now ??
      (box.server_now instanceof Date
        ? box.server_now
        : new Date(box.server_now));

    return {
      box_id: box.box_id,
      status: deriveBoxStatus(lastSeenAt, effectiveNow),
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
  ): Promise<BoxMeasurements> {
    // Use one connection for all three reads to avoid consuming multiple pool
    // slots per request, and take one consistent database timestamp when `now`
    // is omitted.
    const client = await this.pool.connect();
    try {
      let cutoffIso: string;
      let cutoffMs: number;
      if (now) {
        cutoffMs = now.getTime() - days * DAY_MS;
        cutoffIso = new Date(cutoffMs).toISOString();
      } else {
        const tsRes = await client.query<{ cutoff: Date | string }>(
          "SELECT (now() - $1::int * interval '24 hours') AS cutoff",
          [days],
        );
        const cutoffDate =
          tsRes.rows[0].cutoff instanceof Date
            ? tsRes.rows[0].cutoff
            : new Date(tsRes.rows[0].cutoff);
        cutoffMs = cutoffDate.getTime();
        cutoffIso = cutoffDate.toISOString();
      }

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
          WHERE box_id = $1 AND started_at BETWEEN $2::timestamptz AND $3::timestamptz
          ORDER BY started_at DESC`,
        [boxId, cutoffIso, new Date(cutoffMs + days * DAY_MS).toISOString()],
      );

      // Aggregate packets and lookups independently to avoid a cross product.
      // Bring pre-sync observations along for boots in the requested window;
      // the monotonic reconstruction below clips them to the same window.
      const untilMs = cutoffMs + days * DAY_MS;
      const rounds = await client.query<RoundAgg>(
        `WITH recent AS (
           SELECT id, boot_id, uptime_us, at, clock_synchronized FROM rounds
           WHERE box_id = $1 AND at BETWEEN $2::timestamptz AND $3::timestamptz
         ), selected AS (
           SELECT * FROM recent
           UNION ALL
           SELECT id, boot_id, uptime_us, at, clock_synchronized FROM rounds
           WHERE box_id = $1 AND NOT clock_synchronized
             AND at NOT BETWEEN $2::timestamptz AND $3::timestamptz
             AND boot_id IN (SELECT boot_id FROM recent)
         )
         SELECT r.boot_id, r.uptime_us::float8 / 1000000 AS uptime,
           (extract(epoch FROM r.at) * 1000)::float8 AS "atMs", r.clock_synchronized AS synced,
           (n.link_status = 'ok' AND n.carrier IS FALSE
             AND NOT (n.route_status = 'ok' AND n.route_on_wired IS FALSE)) AS "linkDown",
           coalesce(n.route_status = 'absent', false) AS "noRoute",
           coalesce(p.sends_unreachable, false) AS "sendsUnreachable",
           coalesce(p.router_reply, false) AS "routerAnswered",
           coalesce(p.router_timeout, false) AS "routerTimedOut",
           coalesce(p.internet_reply, false) AS "internetAnswered",
           coalesce(p.internet_timeout, false) AS "internetTimedOut",
           coalesce(d.failed, false) AS "dnsFailed"
         FROM selected r
         LEFT JOIN network_readings n ON n.round_id = r.id
         CROSS JOIN LATERAL (
           SELECT bool_and(outcome = 'send_error' AND coalesce(error IN ('network_unreachable','host_unreachable'), false))
                    FILTER (WHERE target <> 'router') AS sends_unreachable,
                  bool_or(target = 'router' AND outcome = 'reply') AS router_reply,
                  bool_or(target = 'router' AND outcome = 'timeout') AS router_timeout,
                  bool_or(target <> 'router' AND outcome = 'reply') AS internet_reply,
                  bool_or(target <> 'router' AND outcome = 'timeout') AS internet_timeout
           FROM probes WHERE round_id = r.id
         ) p
         CROSS JOIN LATERAL (
           SELECT bool_and(outcome NOT IN ('resolved','unknown')) AS failed
           FROM lookups WHERE round_id = r.id
         ) d`,
        [boxId, cutoffIso, new Date(untilMs).toISOString()],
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
        reachability: summarizeReachability(rounds.rows, cutoffMs, untilMs),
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
    const res = await this.pool.query(
      "DELETE FROM boxes WHERE view_token_hash = $1",
      [viewTokenHash],
    );
    return (res.rowCount ?? 0) > 0;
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
    phases = [],
    network = [];
  for (const { id, boot_id, uptime_us } of inserted.rows) {
    const row = unique.get(`${boot_id}:${uptime_us}`)!;
    if ("probes" in row) {
      if (row.network) network.push({ ...row.network, round_id: id });
      for (const p of row.probes) probes.push({ ...p, round_id: id });
      for (const [i, l] of row.lookups.entries())
        lookups.push({ ...l, ordinal: i + 1, round_id: id });
    } else {
      if (row.network) network.push({ ...row.network, scan_id: id });
      for (const p of row.latency) probes.push({ ...p, scan_id: id });
      for (const p of row.phases) phases.push({ ...p, scan_id: id });
    }
  }
  for (const [child, values] of Object.entries({
    probes,
    lookups,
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

export function getMeasurementsStore(): MeasurementsStore | null {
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
  return new PostgresMeasurementsStore(globalForDb.__bacMeasurementsPool);
}
