import { join } from "node:path";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { Pool } from "pg";

// Tests and the demo seed already have a pool. Use the same migrations and
// journal as `drizzle-kit migrate` without opening another connection pool.
export function migrateDatabase(pool: Pool) {
  return migrate(drizzle(pool), {
    migrationsFolder: join(import.meta.dirname, "migrations"),
    migrationsSchema: "public",
  });
}
