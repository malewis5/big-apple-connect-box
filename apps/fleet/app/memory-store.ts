import type { Signed } from "./api/auth.ts";
import {
  type BoxEvent,
  type BoxRow,
  type Checkin,
  type FleetStore,
  type History,
  changes,
  EVENTS_KEPT_DAYS,
  hourOf,
  lastDays,
  MOST_EVENTS,
  MOST_PENDING,
} from "./fleet-store.ts";

// The fleet in memory. It follows the same rules as the Aurora DSQL store and
// forgets everything when the process ends, so it is for local work and for
// the tests.
export class MemoryStore implements FleetStore {
  private approved = new Map<string, BoxRow>();
  private waiting = new Map<string, BoxRow>();
  private events: (BoxEvent & { box: string })[] = []; // oldest first
  private days = new Map<string, Map<string, number>>();

  async checkin(who: Signed, box: Checkin, now: Date) {
    const at = hourOf(now);
    const known = this.approved.get(who.key);
    if (!known) {
      const waiting = this.waiting.get(who.key);
      if (waiting) this.waiting.set(who.key, { ...waiting, ...box, last_seen: at });
      else if (this.waiting.size < MOST_PENDING)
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

  // Drops a box's events past the last 100 and past 90 days.
  private trim(key: string, now: Date) {
    const oldest = hourOf(new Date(now.getTime() - EVENTS_KEPT_DAYS * 86_400_000));
    const mine = this.events.filter((event) => event.box === key && event.at >= oldest);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - MOST_EVENTS)));
    this.events = this.events.filter((event) => (event.box !== key || event.at >= oldest) && !drop.has(event));
  }

  async isApproved(key: string) {
    return this.approved.has(key);
  }

  async boxes() {
    return [...this.approved.values()];
  }

  async fleetEvents(most: number) {
    // Newest first; events from the same hour keep the order they came in.
    return [...this.events].reverse().sort((a, b) => b.at.localeCompare(a.at)).slice(0, most);
  }

  async history(key: string, now = new Date()): Promise<History | null> {
    if (!this.approved.has(key)) return null;
    const events = [...this.events].reverse().filter((event) => event.box === key).sort((a, b) => b.at.localeCompare(a.at));
    const counts = this.days.get(key);
    const days = lastDays(now).map((date) => ({ date, count: counts?.get(date) ?? 0 }));
    // Each event without the box it is of, which the caller already knows.
    const own = events.map((event) => Object.fromEntries(Object.entries(event).filter(([name]) => name !== "box")) as BoxEvent);
    return { events: own, days };
  }

  async pending() {
    return [...this.waiting.values()].sort((a, b) => a.first_seen.localeCompare(b.first_seen) || a.key.localeCompare(b.key));
  }

  async approve(key: string, now: Date) {
    const box = this.waiting.get(key);
    if (!box) return false;
    this.waiting.delete(key);
    this.approved.set(key, box);
    this.events.push({ at: hourOf(now), box: key, type: "first seen" });
    return true;
  }

  async dismiss(key: string) {
    this.waiting.delete(key);
  }
}
