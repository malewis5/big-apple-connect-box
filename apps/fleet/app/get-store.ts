import { getDsqlPool } from "./dsql-pool.ts";
import { DsqlStore } from "./dsql-store.ts";
import type { FleetStore } from "./fleet-store.ts";
import { MemoryStore } from "./memory-store.ts";

// The fleet's store. On Vercel it is Aurora DSQL, and a missing setting is an
// error, never a quiet fall back to memory that would forget every box. In
// local work with no cluster, `next dev` uses one in memory. Either way there
// is one for the process; the global lets it outlive a hot reload.
const kept = globalThis as { fleetStore?: FleetStore };

export function getStore(): FleetStore {
  if (kept.fleetStore) return kept.fleetStore;
  if (process.env.DSQL_CLUSTER_ENDPOINT) return (kept.fleetStore = new DsqlStore(getDsqlPool()));
  if (process.env.NODE_ENV === "production") throw new Error("DSQL_CLUSTER_ENDPOINT is not set");
  return (kept.fleetStore = new MemoryStore());
}
