import { createClient } from "redis";
import { checkin, type Box } from "./checkin.ts";

// The Redis store connected to the Vercel project sets REDIS_URL. Each
// check-in opens a connection and closes it. Without a retry, a store that
// is down fails the check-in at once, where a retrying client would hold the
// request open long after the box has given up.
//
// One record per box in the hash `boxes`. The time of the first check-in is
// kept apart in `first_seen`, where HSETNX never overwrites it.
async function save(key: string, box: Box) {
  const now = new Date().toISOString();
  const client = await createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
    // A failure also reaches the caller as a thrown error, which Next.js
    // logs. An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();
  try {
    await client
      .multi()
      .hSetNX("first_seen", key, now)
      .hSet("boxes", key, JSON.stringify({ ...box, last_seen: now }))
      .exec();
  } finally {
    client.destroy();
  }
}

// POST is the only method here; Next.js answers the others with 405.
export const POST = (request: Request) => checkin(request, save);
