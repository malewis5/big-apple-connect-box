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
  view_token_hash: string | null;
  claim_key_hash?: string | null;
  development: string | null;
  isp: string | null;
  app_version: string | null;
  created_at: string;
  last_seen_at: string | null;
}

export interface ProvisionBoxInput {
  box_id: string;
  ingest_token_hash: string;
  view_token_hash: string | null;
  claim_key_hash?: string | null;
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

export interface OwnedBox extends BoxMeta {
  has_measurements: boolean;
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
const MAX_CONSECUTIVE_ROUND_GAP_US = 90e6;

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

// Only distinct outcomes matter. A full in-memory round and the compact
// PostgreSQL projection both satisfy this shape.
export interface RoundEvidence {
  boot_id: string;
  uptime_us: number;
  at: string | Date;
  clock_synchronized: boolean;
  network: Pick<
    NonNullable<RoundRecord["network"]>,
    "link_status" | "carrier" | "route_status" | "route_on_wired"
  > | null;
  probes: Pick<RoundRecord["probes"][number], "target" | "outcome" | "error">[];
  lookups: Pick<RoundRecord["lookups"][number], "outcome">[];
}

function classify({ network, probes, lookups }: RoundEvidence): RoundState {
  const external = probes.filter((p) => p.target !== "router");
  if (external.some((p) => p.outcome === "reply")) {
    return lookups.length &&
      lookups.every((l) => l.outcome !== "resolved" && l.outcome !== "unknown")
      ? "dns_outage"
      : "online";
  }
  // An observed local failure is not evidence of provider fault.
  if (
    network?.link_status === "ok" &&
    network.carrier === false &&
    !(network.route_status === "ok" && network.route_on_wired === false)
  )
    return "link_down";
  if (network?.route_status === "absent") return "no_route";
  if (
    external.length &&
    external.every(
      (p) =>
        p.outcome === "send_error" &&
        (p.error === "network_unreachable" || p.error === "host_unreachable"),
    )
  )
    return "send_unreachable";
  if (!external.some((p) => p.outcome === "timeout")) return "ping_error";
  const router = probes.filter((p) => p.target === "router");
  if (router.some((p) => p.outcome === "reply")) return "isp_outage";
  return router.some((p) => p.outcome === "timeout")
    ? "router_unreachable"
    : "ping_error";
}

export function summarizeReachability(
  observations: Iterable<RoundEvidence>,
  cutoffMs = -Infinity,
  untilMs = Infinity,
): ReachabilitySummary {
  const byBoot = Map.groupBy(observations, (r) => r.boot_id);
  let includedRounds = 0;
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

  for (const [bootId, boot] of byBoot) {
    // Pick the anchor before clipping. A fast or slow pre-sync clock can put
    // the anchor and the observation on opposite sides of the cutoff.
    boot.sort((a, b) => a.uptime_us - b.uptime_us);
    const anchor = boot.findLast((r) => r.clock_synchronized);
    const bootUs = anchor
      ? new Date(anchor.at).getTime() * 1000 - anchor.uptime_us
      : null;
    const rounds = boot.filter((r) => {
      const atUs =
        bootUs === null ? new Date(r.at).getTime() * 1000 : bootUs + r.uptime_us;
      return atUs >= cutoffMs * 1000 && atUs <= untilMs * 1000;
    });
    includedRounds += rounds.length;
    const toIso = (uptimeUs: number) =>
      bootUs === null
        ? null
        : new Date(Math.round((bootUs + uptimeUs) / 1000)).toISOString();

    // A stretch ends at the next check, but never crosses a gap or reboot.
    let start = 0;
    const states = rounds.map(classify);
    for (const [i, r] of rounds.entries()) {
      const state = states[i];
      counts[state] += 1;
      const next = rounds[i + 1];
      const adjacent =
        next && next.uptime_us - r.uptime_us <= MAX_CONSECUTIVE_ROUND_GAP_US;
      if (adjacent && states[i + 1] === state) continue;
      const startUs = rounds[start].uptime_us;
      const endUs = adjacent ? next.uptime_us : r.uptime_us;
      stretches.push({
        state,
        boot_id: bootId,
        started_at: toIso(startUs),
        ended_at: toIso(endUs),
        duration_seconds: Math.round((endUs - startUs) / 1e6),
        rounds: i - start + 1,
      });
      start = i + 1;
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
