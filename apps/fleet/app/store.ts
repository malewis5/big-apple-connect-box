import { createClient } from "redis";

// The only module that knows how the check-in endpoint keeps the boxes
// (apps/web/app/api/checkin/store.ts). It reads and never writes. The keys
// are named for where the site runs, as the endpoint names them.
const ENV = process.env.VERCEL_ENV ?? "development";

// What the endpoint keeps for each box, under sha256 of the box's id.
type Kept = { version: string; uptime_s: number; last_result: string; last_seen: string };

// Every box, most recently seen first, with the whole hours since then. One
// connection per request, with no retry: if the store is down the page fails
// at once instead of waiting.
export async function readBoxes() {
  const client = await createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
    // An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();
  try {
    const now = Date.now();
    return Object.entries(await client.hGetAll(`boxes:${ENV}`))
      .map(([key, value]) => ({ key, ...(JSON.parse(value) as Kept) }))
      .map((box) => ({ ...box, age: Math.floor((now - Date.parse(box.last_seen)) / 3_600_000) }))
      .sort((a, b) => a.age - b.age);
  } finally {
    client.destroy();
  }
}
