# `@bac/fleet-db`

6-table Drizzle schema (`src/schema.ts`), `drizzle-kit` migrations (`drizzle/`), and least-privilege SQL role setup (`sql/roles.sql`) for the fleet Neon Postgres database.

## Schema & Migration Runbook

1. **Generate a migration after editing `src/schema.ts`:**
   ```sh
   pnpm --filter @bac/fleet-db db:generate
   ```
2. **Apply migrations against Neon (always use the unpooled owner URL):**
   ```sh
   DATABASE_URL="$DATABASE_URL_UNPOOLED" pnpm --filter @bac/fleet-db db:migrate
   ```
3. **Bootstrap / re-apply least-privilege role grants (idempotent; run after any migration that adds tables or columns used by `apps/checkin`):**
   ```sh
   psql "$DATABASE_URL_UNPOOLED" -f packages/fleet-db/sql/roles.sql
   ```
   For initial provisioning, also seed default `canary`/`stable` channels (`seedDefaultChannels(db)`) and set `bac_checkin`'s login password (`ALTER ROLE bac_checkin WITH LOGIN PASSWORD '...'`), storing only `bac_checkin`'s pooled `DATABASE_URL` as a Sensitive env var on `big-apple-connect-checkin`.
