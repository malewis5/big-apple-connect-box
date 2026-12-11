import { readFile } from "node:fs/promises";
import { Pool, type PoolClient } from "pg";
import {
  deriveBoxStatus,
  summarizeReachability,
  type BoxMeasurements,
  type BoxMeta,
  type BoxRecord,
  type BoxViewData,
  type DnsLookupRecord,
  type IngestBatch,
  type IngestResult,
  type PingRecord,
  type PingTarget,
  type ProvisionBoxInput,
  type ScanRecord,
} from "./model.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toOptIso(value: Date | string | null): string | null {
  return value === null ? null : toIso(value);
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "23505"
  );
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
      if (isUniqueViolation(err)) {
        throw new ConflictError("box_id or token hash is already registered");
      }
      throw err;
    }
  }

  async ingestByTokenHash(
    ingestTokenHash: string,
    batch: IngestBatch,
    now: Date = new Date(),
  ): Promise<IngestResult | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const boxRes = await client.query<{ box_id: string }>(
        "SELECT box_id FROM boxes WHERE ingest_token_hash = $1",
        [ingestTokenHash],
      );
      if (boxRes.rows.length === 0) {
        await client.query("ROLLBACK");
        return null;
      }
      const boxId = boxRes.rows[0].box_id;

      const scansAccepted = await insertScans(client, boxId, batch.scans);
      const pingsAccepted = await insertPings(client, boxId, batch.pings);
      const dnsAccepted = await insertDnsLookups(
        client,
        boxId,
        batch.dns_lookups,
      );

      await client.query(
        `UPDATE boxes
            SET last_seen_at = $2,
                app_version = COALESCE($3, app_version)
          WHERE box_id = $1`,
        [boxId, now.toISOString(), batch.app_version],
      );

      await client.query("COMMIT");
      return {
        box_id: boxId,
        accepted: {
          scans: scansAccepted,
          pings: pingsAccepted,
          dns_lookups: dnsAccepted,
        },
      };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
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
    const cutoffIso = now
      ? new Date(now.getTime() - days * DAY_MS).toISOString()
      : null;

    const [scansRes, pingsRes, dnsRes] = await Promise.all([
      this.pool.query<{
        started_at: Date | string;
        completed_at: Date | string;
        version: string;
        passed: boolean;
        error: string | null;
        server_fqdn: string | null;
        server_ip: string | null;
        download_throughput: number | null;
        download_latency: number | null;
        download_retransmission: number | null;
        upload_throughput: number | null;
        upload_latency: number | null;
        interface: string | null;
        link_type: string | null;
        link_speed_mbps: number | null;
      }>(
        `SELECT started_at, completed_at, version, passed, error,
                server_fqdn, server_ip,
                download_throughput, download_latency, download_retransmission,
                upload_throughput, upload_latency,
                interface, link_type, link_speed_mbps
           FROM scans
          WHERE box_id = $1
            AND started_at >= COALESCE($2::timestamptz, now() - make_interval(days => $3))
          ORDER BY started_at DESC
          LIMIT 500`,
        [boxId, cutoffIso, days],
      ),
      this.pool.query<{
        at: Date | string;
        clock_synchronized: boolean;
        boot_id: string;
        uptime: number;
        version: string;
        target: PingTarget;
        received: boolean;
        rtt_ms: number | null;
        output: string | null;
      }>(
        `WITH window_start AS (
           SELECT COALESCE($2::timestamptz, now() - make_interval(days => $3)) AS cutoff
         )
         SELECT p.at, p.clock_synchronized, p.boot_id, p.uptime, p.version, p.target, p.received, p.rtt_ms, p.output
           FROM pings p, window_start w
          WHERE p.box_id = $1
            AND (
              p.at >= w.cutoff
              OR p.boot_id IN (
                SELECT DISTINCT boot_id FROM pings WHERE box_id = $1 AND at >= w.cutoff
              )
            )`,
        [boxId, cutoffIso, days],
      ),
      this.pool.query<{
        at: Date | string;
        clock_synchronized: boolean;
        boot_id: string;
        uptime: number;
        version: string;
        name: string;
        resolved: boolean;
        rtt_ms: number | null;
        error: string | null;
      }>(
        `WITH window_start AS (
           SELECT COALESCE($2::timestamptz, now() - make_interval(days => $3)) AS cutoff
         )
         SELECT d.at, d.clock_synchronized, d.boot_id, d.uptime, d.version, d.name, d.resolved, d.rtt_ms, d.error
           FROM dns_lookups d, window_start w
          WHERE d.box_id = $1
            AND (
              d.at >= w.cutoff
              OR d.boot_id IN (
                SELECT DISTINCT boot_id FROM pings WHERE box_id = $1 AND at >= w.cutoff
              )
            )`,
        [boxId, cutoffIso, days],
      ),
    ]);

    const scans: ScanRecord[] = scansRes.rows.map((r) => ({
      started_at: toIso(r.started_at),
      completed_at: toIso(r.completed_at),
      version: r.version,
      passed: r.passed,
      error: r.error,
      server_fqdn: r.server_fqdn,
      server_ip: r.server_ip,
      download_throughput: r.download_throughput,
      download_latency: r.download_latency,
      download_retransmission: r.download_retransmission,
      upload_throughput: r.upload_throughput,
      upload_latency: r.upload_latency,
      interface: r.interface,
      link_type: r.link_type,
      link_speed_mbps: r.link_speed_mbps,
    }));

    const pings: PingRecord[] = pingsRes.rows.map((r) => ({
      at: toIso(r.at),
      clock_synchronized: r.clock_synchronized,
      boot_id: r.boot_id,
      uptime: r.uptime,
      version: r.version,
      target: r.target,
      received: r.received,
      rtt_ms: r.rtt_ms,
      output: r.output,
    }));

    const dnsLookups: DnsLookupRecord[] = dnsRes.rows.map((r) => ({
      at: toIso(r.at),
      clock_synchronized: r.clock_synchronized,
      boot_id: r.boot_id,
      uptime: r.uptime,
      version: r.version,
      name: r.name,
      resolved: r.resolved,
      rtt_ms: r.rtt_ms,
      error: r.error,
    }));

    return {
      window_days: days,
      scans,
      reachability: summarizeReachability(pings, dnsLookups),
    };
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

async function insertScans(
  client: PoolClient,
  boxId: string,
  scans: ScanRecord[],
): Promise<number> {
  if (scans.length === 0) return 0;
  const res = await client.query(
    `INSERT INTO scans (
       box_id, started_at, completed_at, version, passed, error,
       server_fqdn, server_ip,
       download_throughput, download_latency, download_retransmission,
       upload_throughput, upload_latency,
       interface, link_type, link_speed_mbps
     )
     SELECT $1, *
       FROM UNNEST(
         $2::timestamptz[],
         $3::timestamptz[],
         $4::text[],
         $5::boolean[],
         $6::text[],
         $7::text[],
         $8::text[],
         $9::double precision[],
         $10::double precision[],
         $11::double precision[],
         $12::double precision[],
         $13::double precision[],
         $14::text[],
         $15::text[],
         $16::integer[]
       )
     ON CONFLICT (box_id, started_at) DO NOTHING`,
    [
      boxId,
      scans.map((s) => s.started_at),
      scans.map((s) => s.completed_at),
      scans.map((s) => s.version),
      scans.map((s) => s.passed),
      scans.map((s) => s.error),
      scans.map((s) => s.server_fqdn),
      scans.map((s) => s.server_ip),
      scans.map((s) => s.download_throughput),
      scans.map((s) => s.download_latency),
      scans.map((s) => s.download_retransmission),
      scans.map((s) => s.upload_throughput),
      scans.map((s) => s.upload_latency),
      scans.map((s) => s.interface),
      scans.map((s) => s.link_type),
      scans.map((s) => s.link_speed_mbps),
    ],
  );
  return res.rowCount ?? 0;
}

async function insertPings(
  client: PoolClient,
  boxId: string,
  pings: PingRecord[],
): Promise<number> {
  if (pings.length === 0) return 0;
  const res = await client.query(
    `INSERT INTO pings (
       box_id, at, clock_synchronized, boot_id, uptime, version,
       target, received, rtt_ms, output
     )
     SELECT $1, *
       FROM UNNEST(
         $2::timestamptz[],
         $3::boolean[],
         $4::text[],
         $5::double precision[],
         $6::text[],
         $7::text[],
         $8::boolean[],
         $9::double precision[],
         $10::text[]
       )
     ON CONFLICT (box_id, boot_id, uptime, target) DO NOTHING`,
    [
      boxId,
      pings.map((p) => p.at),
      pings.map((p) => p.clock_synchronized),
      pings.map((p) => p.boot_id),
      pings.map((p) => p.uptime),
      pings.map((p) => p.version),
      pings.map((p) => p.target),
      pings.map((p) => p.received),
      pings.map((p) => p.rtt_ms),
      pings.map((p) => p.output),
    ],
  );
  return res.rowCount ?? 0;
}

async function insertDnsLookups(
  client: PoolClient,
  boxId: string,
  lookups: DnsLookupRecord[],
): Promise<number> {
  if (lookups.length === 0) return 0;
  const res = await client.query(
    `INSERT INTO dns_lookups (
       box_id, at, clock_synchronized, boot_id, uptime, version,
       name, resolved, rtt_ms, error
     )
     SELECT $1, *
       FROM UNNEST(
         $2::timestamptz[],
         $3::boolean[],
         $4::text[],
         $5::double precision[],
         $6::text[],
         $7::text[],
         $8::boolean[],
         $9::double precision[],
         $10::text[]
       )
     ON CONFLICT (box_id, boot_id, uptime, name) DO NOTHING`,
    [
      boxId,
      lookups.map((d) => d.at),
      lookups.map((d) => d.clock_synchronized),
      lookups.map((d) => d.boot_id),
      lookups.map((d) => d.uptime),
      lookups.map((d) => d.version),
      lookups.map((d) => d.name),
      lookups.map((d) => d.resolved),
      lookups.map((d) => d.rtt_ms),
      lookups.map((d) => d.error),
    ],
  );
  return res.rowCount ?? 0;
}

const globalForDb = globalThis as unknown as {
  __bacMeasurementsPool?: Pool;
};

export function getMeasurementsStore(): MeasurementsStore | null {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) return null;
  if (!globalForDb.__bacMeasurementsPool) {
    globalForDb.__bacMeasurementsPool = new Pool({
      connectionString,
      max: 10,
    });
  }
  return new PostgresMeasurementsStore(globalForDb.__bacMeasurementsPool);
}
