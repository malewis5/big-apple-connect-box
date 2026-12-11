import { createHash, timingSafeEqual } from "node:crypto";

export type PingTarget = "router" | "1.1.1.1" | "8.8.8.8";
export type BoxStatus = "waiting" | "online" | "offline";
export type RoundState =
  | "online"
  | "dns_outage"
  | "isp_outage"
  | "router_unreachable"
  | "ping_error";

export interface BoxRecord {
  box_id: string;
  ingest_token_hash: string;
  view_token_hash: string;
  development: string | null;
  isp: string | null;
  app_version: string | null;
  created_at: string;
  last_seen_at: string | null;
}

export interface ProvisionBoxInput {
  box_id: string;
  ingest_token_hash: string;
  view_token_hash: string;
  development: string | null;
  isp: string | null;
}

export interface ScanRecord {
  started_at: string;
  completed_at: string;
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
}

export interface PingRecord {
  at: string;
  clock_synchronized: boolean;
  boot_id: string;
  uptime: number;
  version: string;
  target: PingTarget;
  received: boolean;
  rtt_ms: number | null;
  output: string | null;
}

export interface DnsLookupRecord {
  at: string;
  clock_synchronized: boolean;
  boot_id: string;
  uptime: number;
  version: string;
  name: string;
  resolved: boolean;
  rtt_ms: number | null;
  error: string | null;
}

export interface IngestBatch {
  app_version: string | null;
  scans: ScanRecord[];
  pings: PingRecord[];
  dns_lookups: DnsLookupRecord[];
}

export interface IngestResult {
  box_id: string;
  accepted: {
    scans: number;
    pings: number;
    dns_lookups: number;
  };
}

export interface ReachabilityStretch {
  state: RoundState;
  boot_id: string;
  started_at: string | null;
  ended_at: string | null;
  duration_seconds: number;
  rounds: number;
}

export interface ReachabilitySummary {
  total_rounds: number;
  online_rounds: number;
  isp_outage_rounds: number;
  router_unreachable_rounds: number;
  dns_outage_rounds: number;
  ping_error_rounds: number;
  uptime_pct: number | null;
  stretches: ReachabilityStretch[];
}

export interface BoxMeta {
  box_id: string;
  status: BoxStatus;
  development: string | null;
  isp: string | null;
  app_version: string | null;
  last_seen_at: string | null;
}

export interface BoxMeasurements {
  window_days: number;
  scans: ScanRecord[];
  reachability: ReachabilitySummary;
}

export interface BoxViewData extends BoxMeta, BoxMeasurements {}

/** A box that has not checked in within 15 minutes is considered offline. */
export const ONLINE_WINDOW_MS = 15 * 60 * 1000;

/** Rounds are 60s apart; a gap > 90s means rounds are missing. */
const MAX_CONSECUTIVE_ROUND_GAP_S = 90;

export function hashToken(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

export function extractBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  return match ? match[1] : null;
}

export function deriveBoxStatus(
  lastSeenAt: string | null,
  now: Date = new Date(),
): BoxStatus {
  if (!lastSeenAt) return "waiting";
  const lastMs = Date.parse(lastSeenAt);
  if (!Number.isFinite(lastMs)) return "waiting";
  return now.getTime() - lastMs <= ONLINE_WINDOW_MS ? "online" : "offline";
}

function pingRan(ping: PingRecord): boolean {
  if (ping.received || ping.output === null) return true;
  const out = ping.output.toLowerCase();
  return (
    out === "no reply" ||
    out.includes("unreachable") ||
    out.includes("packets transmitted")
  );
}

interface RoundAgg {
  boot_id: string;
  uptime: number;
  atMs: number;
  synced: boolean;
  routerAnswered: boolean;
  internetAnswered: boolean;
  ran: boolean;
  dnsTotal: number;
  dnsResolved: number;
}

/**
 * Classifies minute-by-minute ping and DNS rounds into outage stretches using
 * the same rules as apps/box/reason_test.go:
 *   - Groups observations by (boot_id, uptime).
 *   - Reconstructs true timestamps for unsynchronized rounds from the latest
 *     clock-synchronized round in the same boot session.
 *   - Separates online, DNS outage, ISP outage, router unreachable, and ping error.
 *   - Never merges stretches across different boot_ids or gaps > 90 seconds.
 */
export function summarizeReachability(
  pings: PingRecord[],
  dnsLookups: DnsLookupRecord[],
): ReachabilitySummary {
  const roundMap = new Map<string, RoundAgg>();
  const keyOf = (bootId: string, uptime: number) => `${bootId}\0${uptime}`;

  for (const p of pings) {
    const key = keyOf(p.boot_id, p.uptime);
    const atMs = Date.parse(p.at);
    let agg = roundMap.get(key);
    if (!agg) {
      agg = {
        boot_id: p.boot_id,
        uptime: p.uptime,
        atMs,
        synced: p.clock_synchronized,
        routerAnswered: false,
        internetAnswered: false,
        ran: false,
        dnsTotal: 0,
        dnsResolved: 0,
      };
      roundMap.set(key, agg);
    } else {
      if (atMs > agg.atMs) agg.atMs = atMs;
      if (p.clock_synchronized) agg.synced = true;
    }

    if (p.target === "router") {
      if (p.received) agg.routerAnswered = true;
    } else if (p.received) {
      agg.internetAnswered = true;
    }
    if (pingRan(p)) agg.ran = true;
  }

  for (const d of dnsLookups) {
    const agg = roundMap.get(keyOf(d.boot_id, d.uptime));
    if (!agg) continue;
    agg.dnsTotal += 1;
    if (d.resolved) agg.dnsResolved += 1;
  }

  // Reconstruct each boot session's start time (epoch seconds) from its latest
  // clock-synchronized round.
  const bootStartedSec = new Map<string, { uptime: number; startedSec: number }>();
  for (const r of roundMap.values()) {
    if (!r.synced || !Number.isFinite(r.atMs)) continue;
    const startedSec = r.atMs / 1000 - r.uptime;
    const prev = bootStartedSec.get(r.boot_id);
    if (!prev || r.uptime > prev.uptime) {
      bootStartedSec.set(r.boot_id, { uptime: r.uptime, startedSec });
    }
  }

  // Group rounds by boot_id and sort chronologically within each boot.
  const byBoot = new Map<string, RoundAgg[]>();
  for (const r of roundMap.values()) {
    let list = byBoot.get(r.boot_id);
    if (!list) {
      list = [];
      byBoot.set(r.boot_id, list);
    }
    list.push(r);
  }

  const counts = {
    online: 0,
    dns_outage: 0,
    isp_outage: 0,
    router_unreachable: 0,
    ping_error: 0,
  };

  const stretches: ReachabilityStretch[] = [];

  for (const [bootId, rounds] of byBoot) {
    rounds.sort((a, b) => a.uptime - b.uptime);
    const bootAnchor = bootStartedSec.get(bootId)?.startedSec ?? null;

    const toIso = (uptime: number): string | null =>
      bootAnchor === null
        ? null
        : new Date(Math.round((bootAnchor + uptime) * 1000)).toISOString();

    const classify = (r: RoundAgg): RoundState => {
      if (r.internetAnswered) {
        if (r.dnsTotal > 0 && r.dnsResolved === 0) return "dns_outage";
        return "online";
      }
      if (!r.ran) return "ping_error";
      if (r.routerAnswered) return "isp_outage";
      return "router_unreachable";
    };

    let current: {
      state: RoundState;
      startUptime: number;
      lastUptime: number;
      endUptime: number;
      rounds: number;
    } | null = null;

    for (let i = 0; i < rounds.length; i += 1) {
      const r = rounds[i];
      const state = classify(r);
      counts[state] += 1;

      const next = rounds[i + 1];
      const nextUptime =
        next && next.uptime - r.uptime <= MAX_CONSECUTIVE_ROUND_GAP_S
          ? next.uptime
          : r.uptime;

      if (
        current &&
        current.state === state &&
        r.uptime - current.lastUptime <= MAX_CONSECUTIVE_ROUND_GAP_S
      ) {
        current.lastUptime = r.uptime;
        current.endUptime = nextUptime;
        current.rounds += 1;
      } else {
        if (current) {
          stretches.push({
            state: current.state,
            boot_id: bootId,
            started_at: toIso(current.startUptime),
            ended_at: toIso(current.endUptime),
            duration_seconds: Math.round(
              Math.max(0, current.endUptime - current.startUptime),
            ),
            rounds: current.rounds,
          });
        }
        current = {
          state,
          startUptime: r.uptime,
          lastUptime: r.uptime,
          endUptime: nextUptime,
          rounds: 1,
        };
      }
    }

    if (current) {
      stretches.push({
        state: current.state,
        boot_id: bootId,
        started_at: toIso(current.startUptime),
        ended_at: toIso(current.endUptime),
        duration_seconds: Math.round(
          Math.max(0, current.endUptime - current.startUptime),
        ),
        rounds: current.rounds,
      });
    }
  }

  // Sort stretches chronologically (newest first; unsynchronized boots at the end).
  stretches.sort((a, b) => {
    if (a.started_at && b.started_at) {
      return b.started_at.localeCompare(a.started_at);
    }
    if (a.started_at) return -1;
    if (b.started_at) return 1;
    return a.boot_id.localeCompare(b.boot_id);
  });

  const totalRounds = roundMap.size;
  const uptimePct =
    totalRounds === 0
      ? null
      : Math.round((counts.online / totalRounds) * 10000) / 100;

  return {
    total_rounds: totalRounds,
    online_rounds: counts.online,
    isp_outage_rounds: counts.isp_outage,
    router_unreachable_rounds: counts.router_unreachable,
    dns_outage_rounds: counts.dns_outage,
    ping_error_rounds: counts.ping_error,
    uptime_pct: uptimePct,
    stretches,
  };
}
