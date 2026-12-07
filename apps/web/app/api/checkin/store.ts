import { createClient } from "redis";
import type { Box } from "./checkin.ts";

// The Redis store connected to the Vercel project sets REDIS_URL. No retry:
// that would hold a request open long after the box has given up.
export const connect = () =>
  createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
    // An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();

// What is kept about a box, under sha256 of its id (here: <box>). Each key is
// named for where the site runs (<env>), so a preview deployment never writes
// into production's boxes.
//   boxes:<env>         hash: each box's last check-in, as JSON
//   events:<env>:<box>  list: the box's last 100 changes, newest first
//   events:<env>        sorted set: the fleet's last 100 changes, with the box
//   days:<env>:<box>    hash: how many check-ins arrived on each UTC day
// Redis drops a day after 30 days and the rest 90 days after the box's last
// check-in. The fleet's changes are sorted by hour so that old ones can be
// dropped while the list itself lives on.
const DAY = 86_400;
const KEPT = 90 * DAY;

// A box with a full history takes about 11 KB, and the free store holds 30 MB
// for production and preview together.
const MOST_BOXES = 1_000;

// Redis runs this as one step, so new boxes that arrive together cannot all
// take the last place. It saves a box's record, unless the box is new and the
// store is full, and answers the record that was there before. Any 32 hex
// characters pass as a new box, so a full store takes only the boxes it has.
const PUT = `local last = redis.call('HGET', KEYS[1], ARGV[1])
if not last and redis.call('HLEN', KEYS[1]) >= ${MOST_BOXES} then return 'full' end
redis.call('HSETEX', KEYS[1], 'EX', ${KEPT}, 'FIELDS', 1, ARGV[1], ARGV[2])
return last`;

type Event = { type: "first seen" | "version" | "result" | "restarted"; from?: string; to?: string };

// What this check-in changed, given the box's last one (null: a new box).
export function changes(last: Box | null, box: Box): Event[] {
  if (!last) return [{ type: "first seen" }];
  const events: Event[] = [];
  if (last.version !== box.version) events.push({ type: "version", from: last.version, to: box.version });
  if (last.last_result !== box.last_result) events.push({ type: "result", from: last.last_result, to: box.last_result });
  if (box.uptime_s < last.uptime_s) events.push({ type: "restarted" });
  return events;
}

// Saves a check-in and answers whether it was taken. The record first, by
// PUT, then one write for the rest that Redis does as a whole or not at all.
export async function save(client: Awaited<ReturnType<typeof connect>>, env: string, key: string, box: Box, now: Date) {
  // The hour only. The host has its own list of requests, with each sender's
  // address, and an exact time would point at one line of it. An hour points
  // at every request made in it: many in a big fleet, but in a small one a
  // new box's first hour may hold a single new address.
  const at = now.toISOString().slice(0, 13) + ":00:00Z";
  const hour = Date.parse(at) / 1000;
  const [boxes, fleet, own, days] = [`boxes:${env}`, `events:${env}`, `events:${env}:${key}`, `days:${env}:${key}`];

  const [last, [newest]] = await Promise.all([
    client.eval(PUT, { keys: [boxes], arguments: [key, JSON.stringify({ ...box, last_seen: at })] }) as Promise<string | null>,
    client.zRangeWithScores(fleet, -1, -1),
  ]);
  if (last === "full") return false;

  // Each event sorts one above the fleet's newest, so events inside one hour
  // stay in the order they arrived.
  let score = Math.max(hour, newest?.score ?? 0);
  const write = client.multi().hIncrBy(days, at.slice(0, 10), 1).hExpire(days, at.slice(0, 10), 30 * DAY);
  for (const event of changes(last ? JSON.parse(last) : null, box)) {
    write
      .lPush(own, JSON.stringify({ at, ...event }))
      .lTrim(own, 0, 99)
      .zAdd(fleet, { score: ++score, value: JSON.stringify({ at, box: key, ...event }) })
      .zRemRangeByRank(fleet, 0, -101)
      .expire(fleet, KEPT);
  }
  await write.expire(own, KEPT).zRemRangeByScore(fleet, 0, hour - KEPT).exec();
  return true;
}
