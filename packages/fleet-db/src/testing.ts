import type { PGlite } from "@electric-sql/pglite";
import {
  drizzle as drizzlePglite,
  type PgliteDatabase,
} from "drizzle-orm/pglite";
import type { FleetSchema } from "./client.js";
import type { SqlExecutor } from "./migrations.js";
import { schema } from "./schema.js";

export type FleetPgliteDb = PgliteDatabase<FleetSchema>;

export interface PgliteLike {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Row[] }>;
  exec(sql: string): Promise<unknown>;
}

export function createPgliteDb(client: PGlite): FleetPgliteDb {
  return drizzlePglite(client, { schema });
}

export function createPgliteExecutor(client: PgliteLike): SqlExecutor {
  return {
    query: <Row = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) => client.query<Row>(sql, params ? [...params] : undefined),
    exec: (sql: string) => client.exec(sql),
  };
}
