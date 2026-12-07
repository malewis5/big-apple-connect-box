import { connection } from "next/server";
import type { FleetStore } from "./fleet-store.ts";
import { getStore } from "./get-store.ts";

export type { BoxEvent, BoxRow, Health } from "./fleet-store.ts";

// What the pages read from the fleet's store (get-store.ts has the store
// itself, and the endpoints are what write to it).

// Asks the store, once a request has come: nothing is read while the site is
// built.
async function read<T>(ask: (store: FleetStore) => Promise<T>) {
  await connection();
  return ask(getStore());
}

// Every approved box, most recently seen first, with the whole hours since
// then. Boxes seen in the same hour go by hash, so the order holds still.
export async function readBoxes() {
  const kept = await read((store) => store.boxes());
  const now = Date.now();
  return kept
    .map((box) => ({ ...box, age: Math.floor((now - Date.parse(box.last_seen)) / 3_600_000) }))
    .sort((a, b) => a.age - b.age || a.key.localeCompare(b.key));
}

// The fleet's newest events, newest first.
export const readFleetEvents = (most: number) => read((store) => store.fleetEvents(most));

// The boxes waiting to be approved, oldest first.
export const readPending = () => read((store) => store.pending());

// What a box's hash looks like. Nothing else is ever put into a query.
export const isHash = (text: string) => /^[0-9a-f]{64}$/.test(text);

// Whether a box is approved under this hash.
export const hasBox = (key: string) => (isHash(key) ? read((store) => store.isApproved(key)) : Promise.resolve(false));

// A box's events, newest first, and how many check-ins arrived on each of the
// last 30 UTC days, today last; or null for anything that isn't an approved
// box's hash.
export const readHistory = (key: string) => (isHash(key) ? read((store) => store.history(key)) : Promise.resolve(null));
