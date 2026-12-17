import { createHash, timingSafeEqual } from "node:crypto";
import type { parseIngestBatch } from "./validate.ts";

export type LinkType = "ethernet" | "wifi" | "other";
export type BoxStatus = "waiting" | "online" | "offline";
export type RoundState =
  | "online"
  | "dns_outage"
  | "isp_outage"
  | "router_unreachable"
  | "link_down"
  | "no_route"
  | "send_unreachable"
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
  download_throughput: number | null;
  download_latency: number | null;
  download_retransmission: number | null;
  upload_throughput: number | null;
  upload_latency: number | null;
  link_type: LinkType | null;
  link_speed_mbps: number | null;
}

export type IngestBatch = ReturnType<typeof parseIngestBatch>;
export type RoundRecord = IngestBatch["rounds"][number];
export type ScanUpload = IngestBatch["scans"][number];

export interface IngestResult {
  schema: 1;
  box_id: string;
  accepted: { rounds: number; scans: number };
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
  measured_rounds: number;
  link_down_rounds: number;
  no_route_rounds: number;
  send_unreachable_rounds: number;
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

/**
 * Compares two secrets in constant time without leaking their lengths by
 * hashing both values with SHA-256 first.
 */
export function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

export function extractBearerToken(
  authorization: string | null,
): string | null {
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

// The dashboard consumes one projection per round, not the individual packets.
export interface RoundAgg {
  boot_id: string;
  uptime: number; // seconds, only for stretch calculations
  atMs: number;
  synced: boolean;
  linkDown: boolean;
  noRoute: boolean;
  sendsUnreachable: boolean;
  routerAnswered: boolean;
  routerTimedOut: boolean;
  internetAnswered: boolean;
  internetTimedOut: boolean;
  dnsFailed: boolean;
}

export function aggregateRound(r: RoundRecord): RoundAgg {
  const external = r.probes.filter((p) => p.target !== "router");
  return {
    boot_id: r.boot_id,
    uptime: r.uptime_us / 1e6,
    atMs: Date.parse(r.at),
    synced: r.clock_synchronized,
    linkDown:
      r.network?.link_status === "ok" &&
      r.network.carrier === false &&
      !(r.network.route_status === "ok" && r.network.route_on_wired === false),
    noRoute: r.network?.route_status === "absent",
    sendsUnreachable:
      external.length > 0 &&
      external.every(
        (p) =>
          p.outcome === "send_error" &&
          (p.error === "network_unreachable" || p.error === "host_unreachable"),
      ),
    routerAnswered: r.probes.some(
      (p) => p.target === "router" && p.outcome === "reply",
    ),
    routerTimedOut: r.probes.some(
      (p) => p.target === "router" && p.outcome === "timeout",
    ),
    internetAnswered: external.some((p) => p.outcome === "reply"),
    internetTimedOut: external.some((p) => p.outcome === "timeout"),
    dnsFailed:
      r.lookups.length > 0 &&
      r.lookups.every(
        (l) => l.outcome !== "resolved" && l.outcome !== "unknown",
      ),
  };
}

export function summarizeReachability(
  observations: RoundAgg[],
  cutoffMs?: number,
  untilMs = Infinity,
): ReachabilitySummary {
  // Reconstruct each boot session's start time (epoch seconds) from its latest
  // clock-synchronized round.
  const bootStartedSec = new Map<
    string,
    { uptime: number; startedSec: number }
  >();
  for (const r of observations) {
    if (!r.synced || !Number.isFinite(r.atMs)) continue;
    const startedSec = r.atMs / 1000 - r.uptime;
    const prev = bootStartedSec.get(r.boot_id);
    if (!prev || r.uptime > prev.uptime) {
      bootStartedSec.set(r.boot_id, { uptime: r.uptime, startedSec });
    }
  }

  // Group rounds by boot_id, filtering out rounds before cutoffMs once true
  // timestamps are reconstructed.
  const byBoot = new Map<string, RoundAgg[]>();
  let includedRounds = 0;
  for (const r of observations) {
    const bootAnchor = bootStartedSec.get(r.boot_id)?.startedSec ?? null;
    const trueMs =
      bootAnchor === null ? r.atMs : (bootAnchor + r.uptime) * 1000;
    if ((cutoffMs !== undefined && trueMs < cutoffMs) || trueMs > untilMs)
      continue;
    includedRounds += 1;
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
    link_down: 0,
    no_route: 0,
    send_unreachable: 0,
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
        if (r.dnsFailed) return "dns_outage";
        return "online";
      }
      // A local failure is evidence of box connectivity, not provider fault.
      if (r.linkDown) return "link_down";
      if (r.noRoute) return "no_route";
      if (r.sendsUnreachable) return "send_unreachable";
      if (!r.internetTimedOut) return "ping_error";
      if (r.routerAnswered) return "isp_outage";
      return r.routerTimedOut ? "router_unreachable" : "ping_error";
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

  // Only inconclusive checks are excluded; observed local failures count.
  const measuredRounds = includedRounds - counts.ping_error;
  const uptimePct =
    measuredRounds === 0
      ? null
      : Math.round((counts.online / measuredRounds) * 10000) / 100;

  return {
    total_rounds: includedRounds,
    measured_rounds: measuredRounds,
    link_down_rounds: counts.link_down,
    no_route_rounds: counts.no_route,
    send_unreachable_rounds: counts.send_unreachable,
    online_rounds: counts.online,
    isp_outage_rounds: counts.isp_outage,
    router_unreachable_rounds: counts.router_unreachable,
    dns_outage_rounds: counts.dns_outage,
    ping_error_rounds: counts.ping_error,
    uptime_pct: uptimePct,
    stretches,
  };
}
