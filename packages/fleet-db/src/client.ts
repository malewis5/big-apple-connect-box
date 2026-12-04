import { neon, Pool } from "@neondatabase/serverless";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import {
  drizzle as drizzleNeonHttp,
  type NeonHttpDatabase,
} from "drizzle-orm/neon-http";
import {
  drizzle as drizzleNeonServerless,
  type NeonDatabase,
} from "drizzle-orm/neon-serverless";
import type {
  PgDatabase,
  PgQueryResultHKT,
  PgTransaction,
} from "drizzle-orm/pg-core";
import { schema } from "./schema.js";

export type FleetSchema = typeof schema;
export type FleetSchemaRelations = ExtractTablesWithRelations<FleetSchema>;
export type FleetNeonHttpDb = NeonHttpDatabase<FleetSchema>;
export type FleetNeonPoolDb = NeonDatabase<FleetSchema>;

/**
 * Any PostgreSQL Drizzle database or active transaction over the fleet schema
 * (Neon HTTP, Neon Pool, PGlite from `@bac/fleet-db/testing`, or a `PgTransaction`).
 */
export type FleetDb<
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
> = PgDatabase<TQueryResult, FleetSchema, FleetSchemaRelations>;

/**
 * Active Drizzle transaction over the fleet schema.
 */
export type FleetTransaction<
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
> = PgTransaction<TQueryResult, FleetSchema, FleetSchemaRelations>;

/**
 * Transactional Drizzle database or active transaction over the fleet schema.
 * Statically excludes stateless `NeonHttpDatabase` (which exposes `batch()` and
 * does not support interactive multi-statement transactions).
 */
export type FleetTransactionalDb<
  TQueryResult extends PgQueryResultHKT = PgQueryResultHKT,
> = PgDatabase<TQueryResult, FleetSchema, FleetSchemaRelations> & {
  batch?: never;
};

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
