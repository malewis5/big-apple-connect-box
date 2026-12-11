import { Pool } from "pg";
import {
  hashToken,
  type DnsLookupRecord,
  type IngestBatch,
  type PingRecord,
  type ScanRecord,
} from "../lib/measurements/model.ts";
import {
  applySchema,
  PostgresMeasurementsStore,
} from "../lib/measurements/postgres-store.ts";

const DEFAULT_DB_URL = "postgres://localhost:5432/big_apple_connect_dev";

interface DemoBoxSpec {
  box_id: string;
  ingest_token: string;
  view_token: string;
  development: string;
  isp: string;
}

const DEMO_BOXES: DemoBoxSpec[] = [
  {
    box_id: "bac_demo_online",
    ingest_token: "demo_online_ingest_token_01",
    view_token: "demo_online_view_token_01",
    development: "Queensbridge Houses",
    isp: "optimum",
  },
  {
    box_id: "bac_demo_offline",
    ingest_token: "demo_offline_ingest_token_01",
    view_token: "demo_offline_view_token_01",
    development: "Red Hook Houses",
    isp: "spectrum",
  },
  {
    box_id: "bac_demo_waiting",
    ingest_token: "demo_waiting_ingest_token_01",
    view_token: "demo_waiting_view_token_01",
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
}): { pings: PingRecord[]; dns: DnsLookupRecord[] } {
  const at = new Date(opts.bootStartMs + opts.uptime * 1000).toISOString();
  const pings: PingRecord[] = [
    {
      at,
      clock_synchronized: true,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      target: "router",
      received: opts.router === "ok",
      rtt_ms: opts.router === "ok" ? 0.45 : null,
      output: opts.router === "ok" ? null : "no reply",
    },
    {
      at,
      clock_synchronized: true,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      target: "1.1.1.1",
      received: opts.internet === "ok",
      rtt_ms: opts.internet === "ok" ? 9.4 : null,
      output: opts.internet === "ok" ? null : "no reply",
    },
    {
      at,
      clock_synchronized: true,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      target: "8.8.8.8",
      received: opts.internet === "ok",
      rtt_ms: opts.internet === "ok" ? 10.8 : null,
      output: opts.internet === "ok" ? null : "no reply",
    },
  ];

  const dns: DnsLookupRecord[] = ["cloudflare.com", "google.com"].map(
    (name, idx) => ({
      at,
      clock_synchronized: true,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      name,
      resolved: opts.internet === "ok" && opts.dnsOk,
      rtt_ms: opts.internet === "ok" && opts.dnsOk ? 13.5 + idx * 1.4 : null,
      error: opts.internet === "ok" && opts.dnsOk ? null : "i/o timeout",
    }),
  );

  return { pings, dns };
}

function buildOnlineBatch(now: Date): IngestBatch {
  const scans: ScanRecord[] = [];
  // 24 scans (~every 6 hours over 6 days), with an evening congestion dip and 1 failed test
  for (let i = 23; i >= 0; i -= 1) {
    const startedMs = now.getTime() - (i * 6 + 0.5) * 3600 * 1000;
    const completedMs = startedMs + 22_400;
    const isFailed = i === 11;
    const isCongested = i === 3 || i === 7 || i === 15;
    const dl = isFailed ? null : isCongested ? 48.2 + (i % 7) : 272.5 + (i % 5) * 8.4;
    const ul = isFailed ? null : isCongested ? 11.4 : 33.8 + (i % 4) * 1.2;

    scans.push({
      started_at: new Date(startedMs).toISOString(),
      completed_at: new Date(completedMs).toISOString(),
      version: "0.2.2",
      passed: !isFailed,
      error: isFailed ? "download: context deadline exceeded" : null,
      server_fqdn: "ndt-mlab1-lga0t.mlab-oti.measurement-lab.org",
      server_ip: "203.0.113.10",
      download_throughput: dl,
      download_latency: isFailed ? null : isCongested ? 41.2 : 12.1 + (i % 3),
      download_retransmission: isFailed ? null : isCongested ? 3.8 : 0.25,
      upload_throughput: ul,
      upload_latency: isFailed ? null : isCongested ? 54.0 : 17.5,
      interface: "eth0",
      link_type: "ethernet",
      link_speed_mbps: 1000,
    });
  }

  const pings: PingRecord[] = [];
  const dns_lookups: DnsLookupRecord[] = [];
  const bootId = "demo-boot-online-01";
  // 120 minute-by-minute rounds ending 2 minutes ago
  const bootStartMs = now.getTime() - 122 * 60 * 1000;

  for (let m = 0; m < 120; m += 1) {
    const uptime = (m + 1) * 60;
    // Rounds 30..43: 14-min ISP outage
    // Rounds 70..72: 3-min DNS outage
    // Rounds 90..91: 2-min router unreachable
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
    pings.push(...r.pings);
    dns_lookups.push(...r.dns);
  }

  return { app_version: "0.2.2", scans, pings, dns_lookups };
}

function buildOfflineBatch(now: Date): IngestBatch {
  const lastSeenMs = now.getTime() - 4 * 3600 * 1000;
  const scans: ScanRecord[] = [];
  for (let i = 5; i >= 0; i -= 1) {
    const startedMs = lastSeenMs - (i * 6 + 0.5) * 3600 * 1000;
    scans.push({
      started_at: new Date(startedMs).toISOString(),
      completed_at: new Date(startedMs + 21_800).toISOString(),
      version: "0.2.1",
      passed: true,
      error: null,
      server_fqdn: "ndt-mlab2-lga0t.mlab-oti.measurement-lab.org",
      server_ip: "203.0.113.11",
      download_throughput: 192.4 + (i % 4) * 9.1,
      download_latency: 15.2,
      download_retransmission: 0.4,
      upload_throughput: 11.2,
      upload_latency: 24.1,
      interface: "eth0",
      link_type: "ethernet",
      link_speed_mbps: 1000,
    });
  }

  const pings: PingRecord[] = [];
  const dns_lookups: DnsLookupRecord[] = [];
  const bootId = "demo-boot-offline-01";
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
    pings.push(...r.pings);
    dns_lookups.push(...r.dns);
  }

  return { app_version: "0.2.1", scans, pings, dns_lookups };
}

async function main() {
  const connectionString = process.env.DATABASE_URL ?? DEFAULT_DB_URL;
  const pool = new Pool({ connectionString });
  try {
    await applySchema(pool);
    const store = new PostgresMeasurementsStore(pool);

    // Clear prior demo boxes for a clean idempotent re-seed
    await pool.query("DELETE FROM boxes WHERE box_id = ANY($1::text[])", [
      DEMO_BOXES.map((b) => b.box_id),
    ]);

    const now = new Date();
    for (const spec of DEMO_BOXES) {
      await store.provisionBox(
        {
          box_id: spec.box_id,
          ingest_token_hash: hashToken(spec.ingest_token),
          view_token_hash: hashToken(spec.view_token),
          development: spec.development,
          isp: spec.isp,
        },
        new Date(now.getTime() - 7 * 24 * 3600 * 1000),
      );
    }

    const onlineRes = await store.ingestByTokenHash(
      hashToken(DEMO_BOXES[0].ingest_token),
      buildOnlineBatch(now),
      new Date(now.getTime() - 2 * 60 * 1000),
    );
    const offlineRes = await store.ingestByTokenHash(
      hashToken(DEMO_BOXES[1].ingest_token),
      buildOfflineBatch(now),
      new Date(now.getTime() - 4 * 3600 * 1000),
    );

    console.log(`Seeded ${connectionString}`);
    console.log("  bac_demo_online :", onlineRes?.accepted);
    console.log("  bac_demo_offline:", offlineRes?.accepted);
    console.log("  bac_demo_waiting: waiting (0 rows)");
    console.log("");
    console.log("Local API URLs (with pnpm dev running):");
    for (const spec of DEMO_BOXES) {
      console.log(
        `  ${spec.box_id.padEnd(17)} -> http://localhost:3000/api/v1/boxes/${spec.view_token}`,
      );
    }
  } finally {
    await pool.end();
  }
}

await main();
