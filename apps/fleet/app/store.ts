import { connection } from "next/server";
import { DSQL_HOST_MISSING, DsqlStore, getDsqlPool, hasDatabase } from "./dsql.ts";
import { MemoryStore } from "./memory-store.ts";
import type { DiagnosticRow, FleetStore } from "./model.ts";

// Keep one store across hot reloads, but refresh the wrapper if HMR reloads
// the class definition (the underlying pg.Pool stays cached in dsql.ts). A
// missing production cluster must never fall back to memory. In development,
// DATABASE_URL points it at a local PostgreSQL instead (app/dsql.ts).
const kept = globalThis as { fleetStore?: FleetStore };

export function getStore(): FleetStore {
  if (hasDatabase()) {
    if (kept.fleetStore instanceof DsqlStore) return kept.fleetStore;
    return (kept.fleetStore = new DsqlStore(getDsqlPool()));
  }
  if (process.env.NODE_ENV === "production") throw new Error(DSQL_HOST_MISSING);
  if (kept.fleetStore instanceof MemoryStore) return kept.fleetStore;
  return (kept.fleetStore = new MemoryStore());
}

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

// A box's events, newest first, and how many check-ins arrived on each of the
// last 30 UTC days, today last; or null for anything that isn't an approved
// box's hash.
export const readHistory = (key: string) => (isHash(key) ? read((store) => store.history(key)) : Promise.resolve(null));

// The fleet's faults of the last 90 days by code and version, most recently
// seen first, with the boxes that had each.
export const readFleetDiagnostics = () => read((store) => store.fleetDiagnostics());

// A box's faults, most recently seen first; none for anything that isn't an
// approved box's hash.
export const readBoxDiagnostics = (key: string) =>
  isHash(key) ? read((store) => store.boxDiagnostics(key)) : Promise.resolve<DiagnosticRow[]>([]);
