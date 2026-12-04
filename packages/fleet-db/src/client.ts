import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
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

function moduleDir(): string {
  return dirname(fileURLToPath(import.meta.url));
}

export function resolveDrizzleMigrationsDir(): string {
  const base = moduleDir();
  for (const rel of ["../../drizzle", "../drizzle"]) {
    const dir = resolve(base, rel);
    if (existsSync(/*turbopackIgnore: true*/ dir)) return dir;
  }
  throw new Error("Could not locate @bac/fleet-db drizzle migrations directory");
}

export function resolveRolesSqlPath(): string {
  const base = moduleDir();
  for (const rel of ["../../sql/roles.sql", "../sql/roles.sql"]) {
    const file = resolve(base, rel);
    if (existsSync(/*turbopackIgnore: true*/ file)) return file;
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
