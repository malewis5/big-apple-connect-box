import { Pool } from "pg";
import { normalizeClaimKey } from "../lib/claims/key.ts";
import {
  hashToken,
  type IngestBatch,
  type RoundRecord,
  type ScanUpload,
} from "../lib/measurements/model.ts";
import { PostgresMeasurementsStore } from "../lib/measurements/postgres-store.ts";
import { seedReport } from "./report-fixtures.ts";
import { migrateDatabase } from "./migrate.ts";

const DEFAULT_DB_URL = "postgres://localhost:5432/big_apple_connect_dev";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

interface DemoBoxSpec {
  box_id: string;
  ingest_token: string;
  claim_key: string;
  development: string;
  isp: string;
}

const DEMO_BOXES: DemoBoxSpec[] = [
  {
    box_id: "bac_demo_online",
    ingest_token: "demo_online_ingest_token_01",
    claim_key: "2345-6789-ABCD",
    development: "Queensbridge Houses",
    isp: "optimum",
  },
  {
    box_id: "bac_demo_offline",
    ingest_token: "demo_offline_ingest_token_01",
    claim_key: "EFGH-JKMN-PQRS",
    development: "Red Hook Houses",
    isp: "spectrum",
  },
  {
    box_id: "bac_demo_waiting",
    ingest_token: "demo_waiting_ingest_token_01",
    claim_key: "TUVW-XYZ2-3456",
    development: "Marcy Houses",
    isp: "optimum",
  },
];

function makeRound(opts: {
  bootId: string;
  bootStartMs: number;
  uptime: number;
  router: "ok" | "fail";
  internet: "ok" | "fail";
  dnsOk: boolean;
}): RoundRecord {
  const resolved = opts.internet === "ok" && opts.dnsOk;
  const probes: RoundRecord["probes"] = [];
  for (const target of ["router", "1.1.1.1", "8.8.8.8"] as const) {
    const reply = (target === "router" ? opts.router : opts.internet) === "ok";
    for (let seq = 1; seq <= 5; ++seq)
      probes.push({
        target,
        seq,
        offset_us: (seq - 1) * 500000,
        outcome: reply ? "reply" : "timeout",
        error: null,
        rtt_us: reply ? 9000 : null,
      });
  }
  return {
    at: new Date(opts.bootStartMs + opts.uptime * 1000).toISOString(),
    clock_synchronized: true,
    boot_id: opts.bootId,
    uptime_us: opts.uptime * 1e6,
    version: "0.2.3",
    duration_us: 4000000,
    probe_count: 5,
    probe_interval_us: 500000,
    probe_timeout_us: 2000000,
    network: null,
    probes,
    https_checks: [],
    lookups: (["cloudflare.com", "google.com"] as const).map((name) => ({
      name,
      offset_us: 0,
      duration_us: 13500,
      outcome: resolved ? "resolved" : "timeout",
      address_count: resolved ? 2 : null,
    })),
  };
}

function buildOnlineBatch(now: Date): IngestBatch {
  const scans: ScanUpload[] = [];
  for (let i = 23; i >= 0; i -= 1) {
    const startedMs = now.getTime() - (i * 6 + 0.5) * 3600 * 1000;
    const completedMs = startedMs + 22_400;
    const isFailed = i === 11;
    const isCongested = i === 3 || i === 7 || i === 15;
    const dl = isFailed
      ? null
      : isCongested
        ? 48.2 + (i % 7)
        : 272.5 + (i % 5) * 8.4;
    const ul = isFailed ? null : isCongested ? 11.4 : 33.8 + (i % 4) * 1.2;

    scans.push({
      boot_id: "00000000-0000-4000-8000-000000000003",
      uptime_us: (24 - i) * 6 * 3600 * 1e6,
      clock_synchronized: true,
      duration_us: 22400000,
      network: null,
      phases: [],
      latency: [],
      started_at: new Date(startedMs).toISOString(),
      completed_at: new Date(completedMs).toISOString(),
      version: "0.2.3",
      passed: !isFailed,
      download_throughput: dl,
      download_latency: isFailed ? null : isCongested ? 41.2 : 12.1 + (i % 3),
      download_retransmission: isFailed ? null : isCongested ? 3.8 : 0.25,
      upload_throughput: ul,
      upload_latency: isFailed ? null : isCongested ? 54.0 : 17.5,
      link_type: "ethernet",
      link_speed_mbps: 1000,
    });
  }

  const rounds: RoundRecord[] = [];
  const bootId = "00000000-0000-4000-8000-000000000001";
  const bootStartMs = now.getTime() - 122 * 60 * 1000;

  for (let m = 0; m < 120; m += 1) {
    const uptime = (m + 1) * 60;
    const isIspOutage = m >= 30 && m < 44;
    const isDnsOutage = m >= 70 && m < 73;
    const isRouterDown = m >= 90 && m < 92;

    const r = makeRound({
      bootId,
      bootStartMs,
      uptime,
      router: isRouterDown ? "fail" : "ok",
      internet: isIspOutage || isRouterDown ? "fail" : "ok",
      dnsOk: !isDnsOutage,
    });
    rounds.push(r);
  }

  return { app_version: "0.2.3", schema: 1, scans, rounds };
}

function buildOfflineBatch(now: Date): IngestBatch {
  const lastSeenMs = now.getTime() - 4 * 3600 * 1000;
  const scans: ScanUpload[] = [];
  for (let i = 5; i >= 0; i -= 1) {
    const startedMs = lastSeenMs - (i * 6 + 0.5) * 3600 * 1000;
    scans.push({
      boot_id: "00000000-0000-4000-8000-000000000003",
      uptime_us: (24 - i) * 6 * 3600 * 1e6,
      clock_synchronized: true,
      duration_us: 21800000,
      network: null,
      phases: [],
      latency: [],
      started_at: new Date(startedMs).toISOString(),
      completed_at: new Date(startedMs + 21_800).toISOString(),
      version: "0.2.3",
      passed: true,
      download_throughput: 192.4 + (i % 4) * 9.1,
      download_latency: 15.2,
      download_retransmission: 0.4,
      upload_throughput: 11.2,
      upload_latency: 24.1,
      link_type: "ethernet",
      link_speed_mbps: 1000,
    });
  }

  const rounds: RoundRecord[] = [];
  const bootId = "00000000-0000-4000-8000-000000000002";
  const bootStartMs = lastSeenMs - 31 * 60 * 1000;

  for (let m = 0; m < 30; m += 1) {
    const isIspOutage = m >= 20;
    const r = makeRound({
      bootId,
      bootStartMs,
      uptime: (m + 1) * 60,
      router: "ok",
      internet: isIspOutage ? "fail" : "ok",
      dnsOk: true,
    });
    rounds.push(r);
  }

  return { app_version: "0.2.3", schema: 1, scans, rounds };
}

function describeDatabaseTarget(connectionString: string): {
  host: string;
  label: string;
} {
  const parsed = new URL(connectionString);
  const host = parsed.hostname || "localhost";
  const dbName = parsed.pathname.replace(/^\//, "") || "postgres";
  return { host, label: `${host}:${parsed.port || "5432"}/${dbName}` };
}

// Pin the expected project separately so reconnecting production to Preview
// fails before any SQL. Never fall back to the application's pooled URL.
function previewConnection() {
  const {
    VERCEL_ENV, PREVIEW_NEON_PROJECT_ID, NEON_PROJECT_ID,
    DATABASE_URL_UNPOOLED, PGHOST_UNPOOLED,
  } = process.env;
  if (
    VERCEL_ENV !== "preview" ||
    !PREVIEW_NEON_PROJECT_ID || NEON_PROJECT_ID !== PREVIEW_NEON_PROJECT_ID ||
    !DATABASE_URL_UNPOOLED || !PGHOST_UNPOOLED ||
    new URL(DATABASE_URL_UNPOOLED).hostname !== PGHOST_UNPOOLED
  ) {
    throw new Error("Missing or mismatched preview database configuration");
  }
  return DATABASE_URL_UNPOOLED;
}

async function main() {
  const preview = process.argv.includes("--preview");
  if (!preview && process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "development") {
    throw new Error("Manual demo resets are disabled on Vercel");
  }
  const connectionString = preview ? previewConnection() : process.env.DATABASE_URL ?? DEFAULT_DB_URL;
  const { host, label } = describeDatabaseTarget(connectionString);
  if (!preview && !LOCAL_HOSTS.has(host) && !process.argv.includes("--force")) {
    throw new Error(
      `Refusing to seed non-local database (${label}). Pass --force to override.`,
    );
  }

  const pool = new Pool({ connectionString, max: 1, idleTimeoutMillis: 0 });
  try {
    // Vercel queues builds per branch, not per shared preview database. This
    // single direct session holds the lock until pool.end(), including on error.
    if (preview) await pool.query("SELECT pg_advisory_lock(hashtext('bac-preview-seed'))");
    await migrateDatabase(pool);
    const store = new PostgresMeasurementsStore(pool);

    if (!preview) {
      await pool.query("DELETE FROM boxes WHERE box_id = ANY($1::text[])", [
        DEMO_BOXES.map((b) => b.box_id),
      ]);
    }

    const now = new Date();
    for (const spec of DEMO_BOXES) {
      const claimKey = normalizeClaimKey(spec.claim_key);
      if (!claimKey) throw new Error(`Invalid demo Claim Key for ${spec.box_id}`);
      const claimKeyHash = hashToken(claimKey);
      // Leave unrelated rows alone. A mismatched ID or token must still fail
      // provisioning, not redirect our synthetic uploads to a different box.
      if (preview) {
        const existing = await pool.query(
          `SELECT 1 FROM boxes WHERE box_id = $1 AND ingest_token_hash = $2 AND claim_key_hash = $3`,
          [spec.box_id, hashToken(spec.ingest_token), claimKeyHash],
        );
        if (existing.rowCount) continue;
      }
      await store.provisionBox(
        {
          box_id: spec.box_id,
          ingest_token_hash: hashToken(spec.ingest_token),
          claim_key_hash: claimKeyHash,
          development: spec.development,
          isp: spec.isp,
        },
        new Date(now.getTime() - 7 * 24 * 3600 * 1000),
      );
    }

    async function upload(spec: DemoBoxSpec, batch: IngestBatch, lastSeen: Date) {
      const result = await seedReport(pool, spec.box_id, batch, lastSeen);
      if (result?.box_id !== spec.box_id) throw new Error("Demo ingest failed");
      // Ingest deduplicates by boot and uptime. Keep those exact samples inside
      // the dashboard window on later builds, without deleting or accumulating rows.
      if (preview && result.accepted.rounds < batch.rounds.length) {
        await pool.query(
          `UPDATE rounds r SET at = demo.at
             FROM jsonb_populate_recordset(NULL::rounds, $2) demo
            WHERE r.box_id = $1 AND r.boot_id = demo.boot_id AND r.uptime_us = demo.uptime_us`,
          [spec.box_id, JSON.stringify(batch.rounds)],
        );
      }
      if (preview && result.accepted.scans < batch.scans.length) {
        await pool.query(
          `UPDATE scans s SET started_at = demo.started_at, completed_at = demo.completed_at
             FROM jsonb_populate_recordset(NULL::scans, $2) demo
            WHERE s.box_id = $1 AND s.boot_id = demo.boot_id AND s.uptime_us = demo.uptime_us`,
          [spec.box_id, JSON.stringify(batch.scans)],
        );
      }
      return result.accepted;
    }

    const online = await upload(DEMO_BOXES[0], buildOnlineBatch(now), new Date(now.getTime() - 2 * 60 * 1000));
    const offline = await upload(DEMO_BOXES[1], buildOfflineBatch(now), new Date(now.getTime() - 4 * 3600 * 1000));
    if (preview) {
      console.log("Preview migrations and three synthetic boxes ready.");
      return;
    }
    console.log(`Seeded ${label}`);
    console.log("  bac_demo_online :", online);
    console.log("  bac_demo_offline:", offline);
    console.log("  bac_demo_waiting: waiting (0 rows)");
    console.log("");
    console.log("Local demo Claim Keys (sign in and claim at /claim):");
    for (const spec of DEMO_BOXES) {
      console.log(`  ${spec.box_id.padEnd(17)} -> ${spec.claim_key}`);
    }
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  // Database errors may include connection details or query parameters.
  if (process.env.VERCEL_ENV !== "preview") throw error;
  console.error("Preview setup failed. Check the Neon project, connection and migrations.");
  process.exitCode = 1;
}
