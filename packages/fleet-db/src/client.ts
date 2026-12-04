import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { channels, schema } from "./schema.js";

export type FleetDb = ReturnType<typeof createNeonDb>;
export type AnyFleetDb = PgDatabase<PgQueryResultHKT, typeof schema>;

export function createNeonDb(databaseUrl: string) {
  const pool = new Pool({ connectionString: databaseUrl });
  return drizzle({ client: pool, schema });
}

export function resolveDrizzleMigrationsDir(): string {
  for (const rel of ["../../drizzle", "../drizzle"]) {
    const dir = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(dir)) return dir;
  }
  throw new Error("Could not locate @bac/fleet-db drizzle migrations directory");
}

export function resolveRolesSqlPath(): string {
  for (const rel of ["../../sql/roles.sql", "../sql/roles.sql"]) {
    const file = fileURLToPath(new URL(rel, import.meta.url));
    if (existsSync(file)) return file;
  }
  throw new Error("Could not locate @bac/fleet-db sql/roles.sql");
}

export async function seedDefaultChannels(db: AnyFleetDb): Promise<void> {
  await db
    .insert(channels)
    .values([
      { name: "canary", rebootWindowUtc: null },
      { name: "stable", rebootWindowUtc: { start: "07:00", end: "10:00" } },
    ])
    .onConflictDoNothing();
}
