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
//   events:<env>:<box>  sorted set: the box's last 100 changes, by hour
//   events:<env>        sorted set: the fleet's last 100 changes, with the box
//   days:<env>:<box>    hash: how many check-ins arrived on each UTC day
// Redis drops a day after 30 days and the rest 90 days after the box's last
// check-in.
const DAY = 86_400;
const KEPT = 90 * DAY;

// A box with a full history takes about 21 KB, and the free store holds 30 MB
// for production and preview together.
const MOST_BOXES = 500;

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

// Saves a check-in and answers whether it was taken. One read, then one write
// that Redis does as a whole or not at all.
export async function save(client: Awaited<ReturnType<typeof connect>>, env: string, key: string, box: Box, now: Date) {
  // The hour only, so nothing kept can be matched by its time to the host's
  // own list of requests, which has each sender's address.
  const at = now.toISOString().slice(0, 13) + ":00:00Z";
  const hour = Date.parse(at) / 1000;
  const [boxes, fleet, own, days] = [`boxes:${env}`, `events:${env}`, `events:${env}:${key}`, `days:${env}:${key}`];

  const [count, last] = await Promise.all([client.hLen(boxes), client.hGet(boxes, key)]);
  // Any 32 hex characters pass as a new box, so a full store takes only the
  // boxes it already has.
  if (!last && count >= MOST_BOXES) return false;

  const write = client
    .multi()
    .hSetEx(boxes, { [key]: JSON.stringify({ ...box, last_seen: at }) }, { expiration: { type: "EX", value: KEPT } })
    .hIncrBy(days, at.slice(0, 10), 1)
    .hExpire(days, at.slice(0, 10), 30 * DAY);
  for (const event of changes(last ? JSON.parse(last) : null, box)) {
    write
      .zAdd(own, { score: hour, value: JSON.stringify({ at, ...event }) })
      .zRemRangeByRank(own, 0, -101)
      .zAdd(fleet, { score: hour, value: JSON.stringify({ at, box: key, ...event }) })
      .zRemRangeByRank(fleet, 0, -101)
      .expire(fleet, KEPT);
  }
  // The fleet's list outlives any one box, so its old events are dropped here.
  await write.expire(own, KEPT).zRemRangeByScore(fleet, 0, hour - KEPT).exec();
  return true;
}
