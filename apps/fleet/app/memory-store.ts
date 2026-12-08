import type { Signed } from "./api/signed.ts";
import {
  BOX_KEPT_DAYS, EVENTS_KEPT_DAYS, MOST_EVENTS, MOST_PENDING, PENDING_KEPT_DAYS, SWEEP_EVERY,
  changes, cutoff, hourOf, lastDays, type BoxEvent, type BoxRow, type Checkin, type Clock, type FleetStore,
} from "./model.ts";

type Stamped = { event: BoxEvent; seq: number };
type Entry = { row: BoxRow; events: Stamped[]; days: Map<string, number> };
const newest = (a: Stamped, b: Stamped) => b.event.at.localeCompare(a.event.at) || b.seq - a.seq;

// A local-only store. Keep history with its approved row so forgetting a box forgets all of it.
export class MemoryStore implements FleetStore {
  private approved = new Map<string, Entry>();
  private waiting = new Map<string, BoxRow>();
  private seq = 0;
  private swept = 0;
  private clock: Clock;

  constructor(clock: Clock = () => new Date()) {
    this.clock = clock;
  }

  private sweep() {
    const now = this.clock();
    if (now.getTime() - this.swept < SWEEP_EVERY) return;
    this.swept = now.getTime();
    const alive = cutoff(now, BOX_KEPT_DAYS), pending = cutoff(now, PENDING_KEPT_DAYS);
    const oldest = cutoff(now, EVENTS_KEPT_DAYS), day = lastDays(now)[0];
    for (const [key, record] of this.approved) {
      if (record.row.last_seen < alive) this.approved.delete(key);
      else {
        record.events = record.events.filter((e) => e.event.at >= oldest);
        for (const date of record.days.keys()) if (date < day) record.days.delete(date);
      }
    }
    for (const [key, row] of this.waiting) if (row.last_seen < pending) this.waiting.delete(key);
  }

  private live(key: string) {
    const record = this.approved.get(key);
    return record && record.row.last_seen >= cutoff(this.clock(), BOX_KEPT_DAYS) ? record : undefined;
  }

  async checkin({ key, pubkey }: Signed, box: Checkin, now: Date): Promise<"approved" | "pending"> {
    const record = this.live(key), at = hourOf(now);
    if (record) {
      for (const event of changes(record.row, box)) record.events.push({ event: { ...event, at }, seq: ++this.seq });
      const oldest = cutoff(now, EVENTS_KEPT_DAYS);
      record.events = record.events.filter((e) => e.event.at >= oldest).slice(-MOST_EVENTS);
      record.row = { ...record.row, ...box, last_seen: at };
      const day = at.slice(0, 10);
      record.days.set(day, (record.days.get(day) ?? 0) + 1);
    } else {
      this.approved.delete(key);
      const waiting = this.waiting.get(key);
      if (waiting || this.waiting.size < MOST_PENDING) {
        const first_seen = waiting && waiting.last_seen >= cutoff(this.clock(), PENDING_KEPT_DAYS) ? waiting.first_seen : at;
        this.waiting.set(key, { ...box, key, pubkey, first_seen, last_seen: at });
      }
    }
    this.sweep();
    return record ? "approved" : "pending";
  }

  async isApproved(key: string) {
    this.sweep();
    return !!this.live(key);
  }

  async boxes() {
    this.sweep();
    const oldest = cutoff(this.clock(), BOX_KEPT_DAYS);
    return [...this.approved.values()].map(({ row }) => row).filter((row) => row.last_seen >= oldest);
  }

  async fleetEvents(most: number) {
    this.sweep();
    const oldest = cutoff(this.clock(), EVENTS_KEPT_DAYS);
    return [...this.approved].flatMap(([box, r]) =>
      this.live(box) ? r.events.filter((e) => e.event.at >= oldest).map((e) => ({ ...e, box })) : [],
    ).sort(newest).slice(0, most).map(({ box, event }) => ({ ...event, box }));
  }

  async history(key: string, now = new Date()) {
    this.sweep();
    const record = this.live(key);
    if (!record) return null;
    const oldest = cutoff(this.clock(), EVENTS_KEPT_DAYS);
    return {
      events: record.events.filter((e) => e.event.at >= oldest).sort(newest).map(({ event }) => event),
      days: lastDays(now).map((date) => ({ date, count: record.days.get(date) ?? 0 })),
    };
  }

  async pending() {
    this.sweep();
    const oldest = cutoff(this.clock(), PENDING_KEPT_DAYS);
    return [...this.waiting.values()].filter((row) => row.last_seen >= oldest)
      .sort((a, b) => a.first_seen.localeCompare(b.first_seen) || a.key.localeCompare(b.key));
  }

  async approve(key: string, now: Date) {
    this.sweep();
    const row = this.waiting.get(key);
    if (!row || row.last_seen < cutoff(this.clock(), PENDING_KEPT_DAYS)) return false;
    this.waiting.delete(key);
    this.approved.set(key, { row, events: [{ event: { at: hourOf(now), type: "first seen" }, seq: ++this.seq }], days: new Map() });
    return true;
  }

  async dismiss(key: string) {
    this.waiting.delete(key);
  }
}
