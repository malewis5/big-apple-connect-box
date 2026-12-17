-- Adopt existing v1 and Better Auth tables in place. All names, constraints
-- and defaults are the original DDL; never drop, recreate or copy user data.
-- Big Apple Connect Box — zero-PII measurements schema (PostgreSQL 14+)
--
-- Design goals:
--   1. Structurally zero-PII, zero free-text measurements: boxes are keyed only
--      by a random opaque box_id. Measurement tables accept only timestamps,
--      numbers, booleans, build version, ephemeral kernel boot_id, and closed
--      enums. No resident PII, IP addresses, M-Lab UUIDs, server identifiers,
--      interface/MAC names, DNS nameservers, or free-text error strings enter
--      the cloud database.
--   2. Idempotent uploads: natural primary keys allow boxes to safely retry
--      batches after offline periods without duplicating rows.
--   3. Clean deletion: ON DELETE CASCADE removes all measurements when a box
--      opts out or is decommissioned.

CREATE TABLE IF NOT EXISTS boxes (
  box_id            TEXT        PRIMARY KEY,
  ingest_token_hash TEXT        NOT NULL UNIQUE,
  view_token_hash   TEXT        NOT NULL UNIQUE,
  development       TEXT,
  isp               TEXT,
  app_version       TEXT CHECK (app_version ~ '^(dev|[0-9a-f]{12}([+]dirty)?|v?[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6})$'),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,
  CONSTRAINT boxes_box_id_format CHECK (box_id ~ '^[A-Za-z0-9_-]{4,64}$'),
  CONSTRAINT boxes_ingest_hash_hex CHECK (ingest_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT boxes_view_hash_hex CHECK (view_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT boxes_development_len CHECK (development IS NULL OR (length(development) > 0 AND length(development) <= 120)),
  CONSTRAINT boxes_isp_format CHECK (isp IS NULL OR isp ~ '^[a-z0-9_-]{1,32}$')
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS rounds (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  box_id text NOT NULL REFERENCES boxes ON DELETE CASCADE,
  boot_id uuid NOT NULL,
  uptime_us bigint NOT NULL CHECK (uptime_us >= 0),
  at timestamptz NOT NULL,
  clock_synchronized boolean NOT NULL,
  version text NOT NULL CHECK (version ~ '^(dev|[0-9a-f]{12}([+]dirty)?|v?[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6})$'),
  duration_us bigint NOT NULL CHECK (duration_us >= 0),
  probe_count integer NOT NULL CHECK (probe_count BETWEEN 1 AND 32),
  probe_interval_us bigint NOT NULL CHECK (probe_interval_us >= 0),
  probe_timeout_us bigint NOT NULL CHECK (probe_timeout_us >= 0),
  UNIQUE (box_id, boot_id, uptime_us)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS rounds_box_at_idx ON rounds (box_id, at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS rounds_unsynced_idx ON rounds (box_id, boot_id) WHERE NOT clock_synchronized;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS scans (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  box_id text NOT NULL REFERENCES boxes ON DELETE CASCADE,
  boot_id uuid NOT NULL,
  uptime_us bigint NOT NULL CHECK (uptime_us >= 0),
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  clock_synchronized boolean NOT NULL,
  version text NOT NULL CHECK (version ~ '^(dev|[0-9a-f]{12}([+]dirty)?|v?[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6})$'),
  duration_us bigint NOT NULL CHECK (duration_us >= 0),
  passed boolean NOT NULL,
  download_throughput double precision,
  download_latency double precision,
  download_retransmission double precision,
  upload_throughput double precision,
  upload_latency double precision,
  link_type text CHECK (link_type IN ('ethernet','wifi','other')),
  link_speed_mbps integer CHECK (link_speed_mbps BETWEEN 0 AND 1000000),
  UNIQUE (box_id, boot_id, uptime_us)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS scans_box_at_idx ON scans (box_id, started_at);
--> statement-breakpoint

-- A packet belongs to exactly one parent. Scan packets never vote in a round.
CREATE TABLE IF NOT EXISTS probes (
  round_id bigint REFERENCES rounds ON DELETE CASCADE,
  scan_id bigint REFERENCES scans ON DELETE CASCADE,
  phase text CHECK (phase IN ('before','download','between','upload','after')),
  target text NOT NULL CHECK (target IN ('router','1.1.1.1','8.8.8.8')),
  seq integer NOT NULL CHECK (seq BETWEEN 1 AND 600),
  offset_us bigint NOT NULL CHECK (offset_us >= 0),
  outcome text NOT NULL CHECK (outcome IN ('reply','timeout','send_error','socket_error','unknown')),
  error text CHECK (error IN ('network_unreachable','host_unreachable','permission','other')),
  rtt_us bigint CHECK (rtt_us IS NULL OR (rtt_us >= 0 AND outcome = 'reply')),
  CHECK (num_nonnulls(round_id, scan_id) = 1),
  CHECK ((scan_id IS NULL) = (phase IS NULL)),
  UNIQUE (round_id, target, seq),
  UNIQUE (scan_id, target, seq)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS lookups (
  round_id bigint NOT NULL REFERENCES rounds ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 8),
  name text NOT NULL CHECK (name IN ('cloudflare.com','google.com')),
  offset_us bigint NOT NULL CHECK (offset_us >= 0),
  duration_us bigint NOT NULL CHECK (duration_us >= 0),
  outcome text NOT NULL CHECK (outcome IN ('resolved','no_addresses','not_found','timeout','temporary','error','unknown')),
  address_count bigint CHECK (address_count >= 0),
  PRIMARY KEY (round_id, ordinal)
);
--> statement-breakpoint

-- Optional round evidence. Only the two fixed endpoints and typed outcomes;
--> statement-breakpoint
-- no URL, IP address, headers, certificate, body or error text.
CREATE TABLE IF NOT EXISTS https_checks (
  round_id bigint NOT NULL REFERENCES rounds ON DELETE CASCADE,
  target text NOT NULL CHECK (target IN ('cloudflare','google')),
  offset_us bigint NOT NULL CHECK (offset_us >= 0),
  duration_us bigint NOT NULL CHECK (duration_us >= 0),
  dns_us bigint CHECK (dns_us BETWEEN 0 AND duration_us),
  tcp_us bigint CHECK (tcp_us BETWEEN 0 AND duration_us),
  tls_us bigint CHECK (tls_us BETWEEN 0 AND duration_us),
  ttfb_us bigint CHECK (ttfb_us BETWEEN 0 AND duration_us),
  status integer CHECK (status BETWEEN 100 AND 599),
  failure_stage text CHECK (failure_stage IN ('dns','tcp','tls','http','status')),
  timed_out boolean NOT NULL,
  PRIMARY KEY (round_id, target)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS scan_phases (
  scan_id bigint NOT NULL REFERENCES scans ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('download','upload')),
  outcome text NOT NULL CHECK (outcome IN ('complete','short','start_error','not_started','unknown')),
  start_offset_us bigint NOT NULL CHECK (start_offset_us >= 0),
  setup_end_offset_us bigint CHECK (setup_end_offset_us >= start_offset_us),
  end_offset_us bigint CHECK (end_offset_us >= coalesce(setup_end_offset_us, start_offset_us)),
  elapsed_us bigint CHECK (elapsed_us >= 0),
  sample_count bigint NOT NULL CHECK (sample_count >= 0),
  truncated boolean NOT NULL,
  PRIMARY KEY (scan_id, direction)
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS network_readings (
  round_id bigint UNIQUE REFERENCES rounds ON DELETE CASCADE,
  scan_id bigint UNIQUE REFERENCES scans ON DELETE CASCADE,
  CHECK (num_nonnulls(round_id, scan_id) = 1),
  offset_us bigint NOT NULL CHECK (offset_us >= 0),
  interface_status text NOT NULL CHECK (interface_status IN ('ok','absent','unavailable','read_error','ambiguous')),
  link_status text NOT NULL CHECK (link_status IN ('ok','absent','unavailable','read_error','ambiguous')),
  carrier boolean,
  oper_state text CHECK (oper_state IN ('up','down','dormant','lowerlayerdown','notpresent','testing','unknown')),
  speed_mbps integer CHECK (speed_mbps BETWEEN 0 AND 1000000),
  duplex text CHECK (duplex IN ('full','half','unknown')),
  carrier_changes bigint,
  mtu bigint,
  counters_status text NOT NULL CHECK (counters_status IN ('ok','absent','unavailable','read_error','ambiguous')),
  rx_errors bigint,
  tx_errors bigint,
  rx_dropped bigint,
  tx_dropped bigint,
  rx_crc_errors bigint,
  address_status text NOT NULL CHECK (address_status IN ('ok','absent','unavailable','read_error','ambiguous')),
  route_status text NOT NULL CHECK (route_status IN ('ok','absent','unavailable','read_error','ambiguous')),
  route_on_wired boolean,
  has_gateway boolean
);
--> statement-breakpoint

-- Better Auth 1.7.30, including installations predating auth_rate_limit.
CREATE TABLE IF NOT EXISTS "auth_user" (
  "id" uuid default pg_catalog.gen_random_uuid() not null primary key,
  "name" text not null,
  "email" text not null unique,
  "emailVerified" boolean not null,
  "image" text,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "auth_session" (
  "id" uuid default pg_catalog.gen_random_uuid() not null primary key,
  "expiresAt" timestamptz not null,
  "token" text not null unique,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz not null,
  "ipAddress" text,
  "userAgent" text,
  "userId" uuid not null references "auth_user" ("id") on delete cascade
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "auth_account" (
  "id" uuid default pg_catalog.gen_random_uuid() not null primary key,
  "accountId" text not null,
  "providerId" text not null,
  "userId" uuid not null references "auth_user" ("id") on delete cascade,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz not null
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "auth_verification" (
  "id" uuid default pg_catalog.gen_random_uuid() not null primary key,
  "identifier" text not null,
  "value" text not null,
  "expiresAt" timestamptz not null,
  "createdAt" timestamptz default CURRENT_TIMESTAMP not null,
  "updatedAt" timestamptz default CURRENT_TIMESTAMP not null
);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "auth_rate_limit" (
  "id" uuid default pg_catalog.gen_random_uuid() not null primary key,
  "key" text not null unique,
  "count" integer not null,
  "lastRequest" bigint not null
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "auth_session_userId_idx" on "auth_session" ("userId");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "auth_account_userId_idx" on "auth_account" ("userId");
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "auth_verification_identifier_idx" on "auth_verification" ("identifier");
--> statement-breakpoint

-- IF NOT EXISTS can also match older, incompatible tables. Resolve the v1
-- and Better Auth columns used by the app without reading any rows.
SELECT id, box_id, boot_id, uptime_us, clock_synchronized FROM scans LIMIT 0;
--> statement-breakpoint
SELECT id, box_id, boot_id, uptime_us, clock_synchronized FROM rounds LIMIT 0;
--> statement-breakpoint
SELECT id, identifier, value, "expiresAt" FROM auth_verification LIMIT 0;
--> statement-breakpoint
SELECT id, key, count, "lastRequest" FROM auth_rate_limit LIMIT 0;
