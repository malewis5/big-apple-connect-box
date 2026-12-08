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
export type BoxRow = Checkin & { key: string; pubkey: string; first_seen: string; last_seen: string };

export type BoxEvent = { at: string; box?: string; type: string; from?: string; to?: string };
type History = { events: BoxEvent[]; days: { date: string; count: number }[] };

export interface FleetStore {
  checkin(who: Signed, checkin: Checkin, now: Date): Promise<"approved" | "pending">;
  isApproved(key: string): Promise<boolean>;
  boxes(): Promise<BoxRow[]>;
  fleetEvents(most: number): Promise<BoxEvent[]>;
  history(key: string, now?: Date): Promise<History | null>;
  pending(): Promise<BoxRow[]>;
  approve(key: string, now: Date): Promise<boolean>;
  dismiss(key: string): Promise<void>;
}

// Admission must be bounded even after signature verification: anyone can generate a key.
export const MOST_PENDING = 50;
export const MOST_EVENTS = 100;
const DAYS_KEPT = 30;
export const EVENTS_KEPT_DAYS = 90;
export const BOX_KEPT_DAYS = 90;
export const PENDING_KEPT_DAYS = 30;
export const SWEEP_EVERY = 3_600_000;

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

export const lastDays = (now: Date) =>
  Array.from({ length: DAYS_KEPT }, (_, back) => new Date(now.getTime() - (DAYS_KEPT - 1 - back) * 86_400_000).toISOString().slice(0, 10));
