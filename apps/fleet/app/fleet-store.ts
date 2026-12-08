import type { Signed } from "./api/auth.ts";

// What the fleet keeps, and the one interface the pages and the endpoints
// use to keep it. Aurora DSQL keeps it for real (dsql-store.ts); a store in
// memory (memory-store.ts) stands in for local work and for the tests.

// A box's own account of how it is doing, from health.json on the box. Every
// part is a number, a yes or no, or one of five words, so none can hold a name
// or an address.
export const ERRORS = ["none", "db", "network", "dns", "scan"] as const;
export type Health = {
  pings_24h: number;
  last_ping_age_s: number | null;
  last_scan_age_s: number | null;
  last_scan_passed: boolean;
  db_mb: number;
  last_error: (typeof ERRORS)[number];
};

// A check-in: what the box says about itself, once an hour.
export type Checkin = { version: string; uptime_s: number; last_result: string; health: Health | null };

// A box as the store has it. Times are an hour, "2026-12-07T05:00:00Z": the
// host keeps its own list of requests with each sender's address, and an exact
// time would point at one line of it.
export type BoxRow = Checkin & { key: string; pubkey: string; first_seen: string; last_seen: string };

// A change seen in a check-in, with the hour it arrived. In the fleet's list
// each one also says which box.
export type BoxEvent = { at: string; box?: string; type: string; from?: string; to?: string };
export type History = { events: BoxEvent[]; days: { date: string; count: number }[] };

export interface FleetStore {
  // Keeps a check-in from a box whose signature was good, and says whether
  // the box is approved. One that is not goes to the pending list instead.
  checkin(who: Signed, checkin: Checkin, now: Date): Promise<"approved" | "pending">;
  isApproved(key: string): Promise<boolean>;
  // Every approved box, in no order. A box that has not checked in for 90
  // days is not approved any more, and has to be approved again.
  boxes(): Promise<BoxRow[]>;
  // The fleet's newest events, newest first.
  fleetEvents(most: number): Promise<BoxEvent[]>;
  // A box's events, newest first, and the check-ins on each of the last 30
  // UTC days, today last; null for a box that is not approved.
  history(key: string, now?: Date): Promise<History | null>;
  // The boxes waiting to be approved, oldest first.
  pending(): Promise<BoxRow[]>;
  // Moves a box from pending to approved. False if it was not pending.
  approve(key: string, now: Date): Promise<boolean>;
  dismiss(key: string): Promise<void>;
}

// A pending list this long takes no more boxes. Any key can sign a request,
// so without a limit anyone could fill the store.
export const MOST_PENDING = 50;
// What is kept of a box's history.
export const MOST_EVENTS = 100;
export const DAYS_KEPT = 30;
// What is forgotten, with nothing heard from the box: an approved box, and
// all of its events, after 90 days; a pending box after 30; a day's count of
// check-ins after 30. The privacy page promises the first.
export const EVENTS_KEPT_DAYS = 90;
export const BOX_KEPT_DAYS = 90;
export const PENDING_KEPT_DAYS = 30;
// The stores look for what has expired when they are used, and at most this
// often (an hour, in milliseconds), so a box that never calls again is
// forgotten all the same.
export const SWEEP_EVERY = 3_600_000;

// The time that expiry counts from. A store is given one so the tests can
// move it.
export type Clock = () => Date;

// The hour that was `days` days before `now`. A time that is earlier than this
// has expired.
export const cutoff = (now: Date, days: number) => hourOf(new Date(now.getTime() - days * 86_400_000));

// A time as its hour: "2026-12-07T05:13:44.100Z" is "2026-12-07T05:00:00Z".
export const hourOf = (at: Date) => at.toISOString().slice(0, 13) + ":00:00Z";

// What this check-in changed, given the box's last one.
export function changes(last: Checkin, box: Checkin): Omit<BoxEvent, "at">[] {
  const events: Omit<BoxEvent, "at">[] = [];
  if (last.version !== box.version) events.push({ type: "version", from: last.version, to: box.version });
  if (last.last_result !== box.last_result) events.push({ type: "result", from: last.last_result, to: box.last_result });
  if (box.uptime_s < last.uptime_s) events.push({ type: "restarted" });
  return events;
}

// The UTC dates of the last 30 days, today last.
export const lastDays = (now: Date) =>
  Array.from({ length: DAYS_KEPT }, (_, back) => new Date(now.getTime() - (DAYS_KEPT - 1 - back) * 86_400_000).toISOString().slice(0, 10));
