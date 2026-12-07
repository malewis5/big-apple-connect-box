import { connection } from "next/server";
import { createClient } from "redis";

// The only module that knows how the check-in endpoint keeps the boxes
// (apps/web/app/api/checkin/store.ts). It reads and never writes. The keys
// are named for where the site runs, as the endpoint names them.
const ENV = process.env.VERCEL_ENV ?? "development";

// No retry: if the store is down the page fails at once instead of waiting.
// A store that connects and then says nothing is given up on after 5 seconds.
const connect = () =>
  createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false, socketTimeout: 5_000 } })
    // An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();

// Asks the store one thing, on a connection of its own.
async function read<T>(ask: (client: Awaited<ReturnType<typeof connect>>) => Promise<T>) {
  // Waits for a request, so nothing is read while the site is built.
  await connection();
  const client = await connect();
  try {
    return await ask(client);
  } finally {
    client.destroy();
  }
}

// What the endpoint keeps for each box, under sha256 of the box's id.
type Kept = { version: string; uptime_s: number; last_result: string; last_seen: string };

// Every box, most recently seen first, with the whole hours since then.
// Boxes seen in the same hour go by hash, so the order holds still.
export async function readBoxes() {
  const kept = await read((client) => client.hGetAll(`boxes:${ENV}`));
  const now = Date.now();
  return Object.entries(kept)
    .map(([key, value]) => ({ key, ...(JSON.parse(value) as Kept) }))
    .map((box) => ({ ...box, age: Math.floor((now - Date.parse(box.last_seen)) / 3_600_000) }))
    .sort((a, b) => a.age - b.age || a.key.localeCompare(b.key));
}

// A change the endpoint saw in a check-in, with the hour it arrived. In the
// fleet's list each one also says which box.
export type BoxEvent = { at: string; box?: string; type: string; from?: string; to?: string };

// The fleet's newest events, newest first.
export async function readFleetEvents(most: number) {
  const kept = await read((client) => client.zRange(`events:${ENV}`, 0, most - 1, { REV: true }));
  return kept.map((value) => JSON.parse(value) as BoxEvent);
}

// What a box's hash looks like. Nothing else is ever put into a key.
export const isHash = (text: string) => /^[0-9a-f]{64}$/.test(text);

// Whether a box has checked in under this hash.
export const hasBox = async (key: string) =>
  isHash(key) && Boolean(await read((client) => client.hExists(`boxes:${ENV}`, key)));

// A box's events, newest first, and how many check-ins arrived on each of
// the last 30 UTC days, today last; or null for anything that isn't a hash.
export async function readHistory(key: string) {
  if (!isHash(key)) return null;
  const [events, kept] = await read((client) =>
    Promise.all([client.lRange(`events:${ENV}:${key}`, 0, -1), client.hGetAll(`days:${ENV}:${key}`)]),
  );
  const now = Date.now();
  const days = Array.from({ length: 30 }, (_, back) => {
    const date = new Date(now - (29 - back) * 86_400_000).toISOString().slice(0, 10);
    return { date, count: Number(kept[date] ?? 0) };
  });
  return { events: events.map((value) => JSON.parse(value) as BoxEvent), days };
}
