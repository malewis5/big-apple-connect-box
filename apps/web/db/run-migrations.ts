import { Pool } from "pg";
import { migrateDatabase, MigrationError } from "./migrate.ts";

// Only the deployment build calls --vercel. Never infer a deployment from
// NODE_ENV: Next sets it to production even for a local or preview build.
async function run() {
  const env = process.env;
  if (process.argv.includes("--vercel") || env.VERCEL || env.VERCEL_ENV) {
    if (env.VERCEL_ENV === "preview" || env.VERCEL_ENV === "development") {
      console.log("Skipping database migrations outside production.");
      return;
    }
    if (
      env.VERCEL !== "1" || env.VERCEL_ENV !== "production" ||
      env.VERCEL_GIT_COMMIT_REF !== "main"
    ) {
      throw new MigrationError("Expected a production Vercel build of main");
    }
  }
  if (!env.DATABASE_URL) throw new MigrationError("Missing DATABASE_URL");
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 10_000,
    statement_timeout: 60_000,
  });
  try {
    const applied = await migrateDatabase(pool);
    console.log(`Applied ${applied} PostgreSQL migration(s).`);
  } finally {
    await pool.end();
  }
}

run().catch((error: unknown) => {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  const reason = error instanceof MigrationError ? error.message : code;
  console.error("PostgreSQL migration failed. Deployment blocked.", reason);
  process.exitCode = 1;
});
