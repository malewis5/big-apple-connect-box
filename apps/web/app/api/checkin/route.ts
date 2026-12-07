import { createClient } from "redis";
import { checkin, type Box } from "./checkin.ts";

// One record per box, in a Redis hash named for where the site runs, so a
// preview deployment never writes into production's boxes.
const BOXES = `boxes:${process.env.VERCEL_ENV ?? "development"}`;

// Answers whether the box was saved. The Redis store connected to the Vercel
// project sets REDIS_URL. Each check-in opens a connection and closes it, with
// no retry: that would hold the request open long after the box has given up.
async function save(key: string, box: Box) {
  // The hour only. The host has its own list of requests, with each sender's
  // address, and an exact time would point at one line of it. An hour points
  // at every request made in it: many in a big fleet, but in a small one a
  // new box's first hour may hold a single new address.
  const last_seen = new Date().toISOString().slice(0, 13) + ":00:00Z";
  const client = await createClient({ url: process.env.REDIS_URL, socket: { reconnectStrategy: false } })
    // An error event nobody listens for would end the process.
    .on("error", () => {})
    .connect();
  try {
    // Any 32 hex characters pass as a new box, so past 10,000 only a box already
    // there is written (FXX). Redis drops a box 90 days after its last check-in.
    const mode = (await client.hLen(BOXES)) >= 10_000 ? "FXX" : undefined;
    const fields = { [key]: JSON.stringify({ ...box, last_seen }) };
    return (await client.hSetEx(BOXES, fields, { expiration: { type: "EX", value: 90 * 86_400 }, mode })) === 1;
  } finally {
    client.destroy();
  }
}

// POST is the only method here; Next.js answers the others with 405.
export const POST = (request: Request) => checkin(request, save);
