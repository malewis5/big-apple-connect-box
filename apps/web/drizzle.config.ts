import { defineConfig } from "drizzle-kit";

// Generation and CI checks need no database credentials. The deploy runner
// applies only reviewed migrations, never an inferred schema diff.
export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema/*.ts",
  out: "./db/migrations",
  migrations: { schema: "public", table: "__drizzle_migrations" },
});
