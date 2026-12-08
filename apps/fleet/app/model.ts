import type { Signed } from "./api/signed.ts";

export const ERRORS = ["none", "db", "network", "dns", "scan"] as const;
export type Health = {
  pings_24h: number;
  last_ping_age_s: number | null;
  last_scan_age_s: number | null;
  last_scan_passed: boolean;
  db_mb: number;
  last_error: (typeof ERRORS)[number];
};

export type Checkin = { version: string; uptime_s: number; last_result: string; health: Health | null };

// Persist only the hour: exact times could identify senders in request logs.
export type PendingBox = Checkin & { key: string; pubkey: string; first_seen: string; last_seen: string };
export type BoxRow = PendingBox & { setup_code: string; shipped_at: string | null; post_ship_seen: boolean };

// A box checks in about once an hour, and only the hour is kept. A day
// without a check-in, plus two hours of slack, and it is stale: 26 h or more.
export const STALE_HOURS = 26;

// Whether a box's own health report says something is wrong: an error, or a
// scan that ran and did not pass. A box with no report yet has no issue.
export const hasHealthIssue = (box: Pick<BoxRow, "health">) =>
  box.health !== null &&
  (box.health.last_error !== "none" || (box.health.last_scan_age_s !== null && !box.health.last_scan_passed));

export type BoxEvent = { at: string; box?: string; type: string; from?: string; to?: string };
type History = { events: BoxEvent[]; days: { date: string; count: number }[] };

// A box's faults, from POST /api/diagnostics. Zeros and an empty site are what
// the box left out; they are kept as "" and null.
export const DIAG_SUBSYSTEMS = ["ping", "scan", "store", "outbox", "upload", "update", "runtime"] as const;
export type DiagnosticInput = {
  code: string;
  subsystem: (typeof DIAG_SUBSYSTEMS)[number];
  message: string;
  site: string;
  http_status: number | null;
  exit_code: number | null;
  count: number;
  last_hour: string;
};
// One per (box, version, code, site). Times are hours.
export type DiagnosticRow = Omit<DiagnosticInput, "last_hour"> & { box: string; version: string; first_seen: string; last_seen: string };
// One per (code, version) across the fleet, with the newest row's words.
export type DiagnosticGroup = Pick<DiagnosticRow, "code" | "version" | "subsystem" | "message" | "site" | "count" | "last_seen"> & { boxes: string[] };

export interface FleetStore {
  checkin(who: Signed, checkin: Checkin, now: Date): Promise<"approved" | "pending">;
  isApproved(key: string): Promise<boolean>;
  boxes(): Promise<BoxRow[]>;
  fleetEvents(most: number): Promise<BoxEvent[]>;
  history(key: string, now?: Date): Promise<History | null>;
  pending(): Promise<PendingBox[]>;
  boxBySetupCode(code: string): Promise<BoxRow | null>;
  markShipped(key: string, now: Date): Promise<boolean>;
  approve(key: string, now: Date): Promise<boolean>;
  dismiss(key: string): Promise<void>;
  // Adds the entries to an approved box's counts; anyone else's are dropped.
  recordDiagnostics(key: string, version: string, entries: DiagnosticInput[], now: Date): Promise<void>;
  fleetDiagnostics(): Promise<DiagnosticGroup[]>;
  boxDiagnostics(key: string): Promise<DiagnosticRow[]>;
}

// Admission must be bounded even after signature verification: anyone can generate a key.
export const MOST_PENDING = 50;
export const MOST_EVENTS = 100;
const DAYS_KEPT = 30;
export const EVENTS_KEPT_DAYS = 90;
export const BOX_KEPT_DAYS = 90;
export const PENDING_KEPT_DAYS = 30;
export const SWEEP_EVERY = 3_600_000;
export const MOST_DIAG_UPLOAD = 16;
// A box keeps its newest 100 rows, so no box can fill the table.
export const MOST_DIAGNOSTICS = 100;
export const DIAG_KEPT_DAYS = 90;

export type Clock = () => Date;

export const cutoff = (now: Date, days: number) => hourOf(new Date(now.getTime() - days * 86_400_000));

export const hourOf = (at: Date) => at.toISOString().slice(0, 13) + ":00:00Z";

export function changes(last: Checkin, box: Checkin): Omit<BoxEvent, "at">[] {
  const events: Omit<BoxEvent, "at">[] = [];
  if (last.version !== box.version) events.push({ type: "version", from: last.version, to: box.version });
  if (last.last_result !== box.last_result) events.push({ type: "result", from: last.last_result, to: box.last_result });
  if (box.uptime_s < last.uptime_s) events.push({ type: "restarted" });
  return events;
}

// An entry is counted at its own hour, but never later than now.
export const seenAt = (hour: string, now: Date) => (hour < hourOf(now) ? hour : hourOf(now));

export const newestDiagnostic = (a: DiagnosticRow, b: DiagnosticRow) =>
  b.last_seen.localeCompare(a.last_seen) || b.count - a.count || a.code.localeCompare(b.code) ||
  a.version.localeCompare(b.version) || a.site.localeCompare(b.site) || a.box.localeCompare(b.box);

// Rows by (code, version), most recently seen first, each box once.
export function groupDiagnostics(rows: DiagnosticRow[]): DiagnosticGroup[] {
  const groups = new Map<string, DiagnosticGroup>();
  for (const { code, version, subsystem, message, site, count, last_seen, box } of [...rows].sort(newestDiagnostic)) {
    const group = groups.get(`${code} ${version}`);
    if (!group) groups.set(`${code} ${version}`, { code, version, subsystem, message, site, count, last_seen, boxes: [box] });
    else {
      group.count += count;
      if (!group.boxes.includes(box)) group.boxes.push(box);
    }
  }
  return [...groups.values()]
    .map((group) => ({ ...group, boxes: group.boxes.sort() }))
    .sort((a, b) => b.last_seen.localeCompare(a.last_seen) || b.count - a.count || a.code.localeCompare(b.code) || a.version.localeCompare(b.version));
}

export const lastDays = (now: Date) =>
  Array.from({ length: DAYS_KEPT }, (_, back) => new Date(now.getTime() - (DAYS_KEPT - 1 - back) * 86_400_000).toISOString().slice(0, 10));
