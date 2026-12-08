import type { Signed } from "./api/auth.ts";
import {
  type BoxEvent,
  type BoxRow,
  type Checkin,
  type Clock,
  type FleetStore,
  type History,
  BOX_KEPT_DAYS,
  changes,
  cutoff,
  EVENTS_KEPT_DAYS,
  hourOf,
  lastDays,
  MOST_EVENTS,
  MOST_PENDING,
  PENDING_KEPT_DAYS,
  SWEEP_EVERY,
} from "./fleet-store.ts";

// The fleet in memory. It follows the same rules as the Aurora DSQL store,
// expiry included, and forgets everything when the process ends, so it is for
// local work and for the tests.
export class MemoryStore implements FleetStore {
  private approved = new Map<string, BoxRow>();
  private waiting = new Map<string, BoxRow>();
  private events: (BoxEvent & { box: string })[] = []; // oldest first
  private days = new Map<string, Map<string, number>>();
  private swept = 0;
  private clock: Clock;

  constructor(clock: Clock = () => new Date()) {
    this.clock = clock;
  }

  // Drops what has expired, when it has been an hour since it last did.
  private sweep() {
    const now = this.clock();
    if (now.getTime() - this.swept < SWEEP_EVERY) return;
    this.swept = now.getTime();
    const [box, pending, day] = [cutoff(now, BOX_KEPT_DAYS), cutoff(now, PENDING_KEPT_DAYS), lastDays(now)[0]];
    for (const [key, row] of this.approved) if (row.last_seen < box) this.approved.delete(key);
    for (const [key, row] of this.waiting) if (row.last_seen < pending) this.waiting.delete(key);
    const oldest = cutoff(now, EVENTS_KEPT_DAYS);
    this.events = this.events.filter((event) => event.at >= oldest && this.approved.has(event.box));
    for (const [key, counts] of this.days) {
      if (!this.approved.has(key)) this.days.delete(key);
      else for (const date of counts.keys()) if (date < day) counts.delete(date);
    }
  }

  // A box as it is, unless it has not checked in for 90 days.
  private live(key: string) {
    const box = this.approved.get(key);
    return box && box.last_seen >= cutoff(this.clock(), BOX_KEPT_DAYS) ? box : undefined;
  }

  async checkin(who: Signed, box: Checkin, now: Date) {
    const kept = this.keep(who, box, now);
    this.sweep();
    return kept;
  }

  private keep(who: Signed, box: Checkin, now: Date) {
    const at = hourOf(now);
    // A box that has gone quiet for 90 days is forgotten, and starts again.
    const known = this.live(who.key);
    if (!known) {
      this.forget(who.key);
      const waiting = this.waiting.get(who.key);
      // A pending box silent for 30 days starts over, as new, in the place it holds.
      if (waiting) {
        const expired = waiting.last_seen < cutoff(this.clock(), PENDING_KEPT_DAYS);
        this.waiting.set(who.key, { ...waiting, ...box, last_seen: at, first_seen: expired ? at : waiting.first_seen });
      } else if (this.waiting.size < MOST_PENDING)
        this.waiting.set(who.key, { ...box, key: who.key, pubkey: who.pubkey, first_seen: at, last_seen: at });
      return "pending" as const;
    }
    this.approved.set(who.key, { ...known, ...box, last_seen: at });
    for (const event of changes(known, box)) this.events.push({ at, box: who.key, ...event });
    this.trim(who.key, now);
    const counts = this.days.get(who.key) ?? new Map<string, number>();
    counts.set(at.slice(0, 10), (counts.get(at.slice(0, 10)) ?? 0) + 1);
    this.days.set(who.key, counts);
    return "approved" as const;
  }

  private forget(key: string) {
    this.approved.delete(key);
    this.events = this.events.filter((event) => event.box !== key);
    this.days.delete(key);
  }

  // Drops a box's events past the last 100 and past 90 days.
  private trim(key: string, now: Date) {
    const oldest = cutoff(now, EVENTS_KEPT_DAYS);
    const mine = this.events.filter((event) => event.box === key && event.at >= oldest);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - MOST_EVENTS)));
    this.events = this.events.filter((event) => (event.box !== key || event.at >= oldest) && !drop.has(event));
  }

  async isApproved(key: string) {
    this.sweep();
    return this.live(key) !== undefined;
  }

  async boxes() {
    this.sweep();
    const oldest = cutoff(this.clock(), BOX_KEPT_DAYS);
    return [...this.approved.values()].filter((box) => box.last_seen >= oldest);
  }

  async fleetEvents(most: number) {
    this.sweep();
    const oldest = cutoff(this.clock(), EVENTS_KEPT_DAYS);
    // Newest first; events from the same hour keep the order they came in.
    return [...this.events]
      .reverse()
      .filter((event) => event.at >= oldest && this.live(event.box))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, most);
  }

  async history(key: string, now = new Date()): Promise<History | null> {
    this.sweep();
    if (!this.live(key)) return null;
    const oldest = cutoff(this.clock(), EVENTS_KEPT_DAYS);
    const events = [...this.events]
      .reverse()
      .filter((event) => event.box === key && event.at >= oldest)
      .sort((a, b) => b.at.localeCompare(a.at));
    const counts = this.days.get(key);
    const days = lastDays(now).map((date) => ({ date, count: counts?.get(date) ?? 0 }));
    // Each event without the box it is of, which the caller already knows.
    const own = events.map((event) => Object.fromEntries(Object.entries(event).filter(([name]) => name !== "box")) as BoxEvent);
    return { events: own, days };
  }

  async pending() {
    this.sweep();
    const oldest = cutoff(this.clock(), PENDING_KEPT_DAYS);
    return [...this.waiting.values()]
      .filter((box) => box.last_seen >= oldest)
      .sort((a, b) => a.first_seen.localeCompare(b.first_seen) || a.key.localeCompare(b.key));
  }

  async approve(key: string, now: Date) {
    this.sweep();
    const box = this.waiting.get(key);
    if (!box || box.last_seen < cutoff(this.clock(), PENDING_KEPT_DAYS)) return false;
    this.waiting.delete(key);
    this.forget(key);
    this.approved.set(key, box);
    this.events.push({ at: hourOf(now), box: key, type: "first seen" });
    return true;
  }

  async dismiss(key: string) {
    this.waiting.delete(key);
  }
}
