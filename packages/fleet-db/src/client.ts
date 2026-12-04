import type { PGlite } from "@electric-sql/pglite";
import { neon, Pool } from "@neondatabase/serverless";
import { drizzle as drizzleNeonHttp } from "drizzle-orm/neon-http";
import { drizzle as drizzleNeonServerless } from "drizzle-orm/neon-serverless";
import {
  drizzle as drizzlePglite,
  type PgliteDatabase,
} from "drizzle-orm/pglite";
import type { NeonHttpDatabase } from "drizzle-orm/neon-http";
import type { NeonDatabase } from "drizzle-orm/neon-serverless";
import { schema } from "./schema.js";

export type FleetSchema = typeof schema;
export type FleetNeonHttpDb = NeonHttpDatabase<FleetSchema>;
export type FleetNeonPoolDb = NeonDatabase<FleetSchema>;
export type FleetPgliteDb = PgliteDatabase<FleetSchema>;
export type FleetTransactionalDb = FleetNeonPoolDb | FleetPgliteDb;
export type FleetDb = FleetNeonHttpDb | FleetNeonPoolDb | FleetPgliteDb;

export function createNeonHttpDb(connectionString: string): FleetNeonHttpDb {
  const sqlClient = neon(connectionString);
  return drizzleNeonHttp(sqlClient, { schema });
}

export function createNeonPoolDb(connectionString: string): {
  db: FleetNeonPoolDb;
  pool: Pool;
} {
  const pool = new Pool({ connectionString });
  const db = drizzleNeonServerless(pool, { schema });
  return { db, pool };
}

export function createPgliteDb(client: PGlite): FleetPgliteDb {
  return drizzlePglite(client, { schema });
}
