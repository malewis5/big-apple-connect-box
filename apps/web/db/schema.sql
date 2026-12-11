-- Big Apple Connect Box — zero-PII measurements schema (PostgreSQL 14+)
--
-- Design goals:
--   1. No resident PII: boxes are keyed only by a random opaque box_id.
--      No resident names, emails, apartment numbers, MAC addresses, client IPs,
--      or M-Lab NDT7 test UUIDs (which map to client IPs in M-Lab's public dataset).
--   2. Idempotent uploads: natural primary keys match apps/box/store.go so boxes
--      can safely retry batches after offline periods without duplicating rows.
--   3. Clean deletion: ON DELETE CASCADE removes all measurements when a box
--      opts out or is decommissioned.

CREATE TABLE IF NOT EXISTS boxes (
  box_id            TEXT        PRIMARY KEY,
  ingest_token_hash TEXT        NOT NULL UNIQUE,
  view_token_hash   TEXT        NOT NULL UNIQUE,
  development       TEXT,
  isp               TEXT,
  app_version       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,
  CONSTRAINT boxes_box_id_format CHECK (box_id ~ '^[A-Za-z0-9_-]{4,64}$'),
  CONSTRAINT boxes_ingest_hash_hex CHECK (ingest_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT boxes_view_hash_hex CHECK (view_token_hash ~ '^[0-9a-f]{64}$')
);

CREATE TABLE IF NOT EXISTS scans (
  box_id                  TEXT             NOT NULL REFERENCES boxes(box_id) ON DELETE CASCADE,
  started_at              TIMESTAMPTZ      NOT NULL,
  completed_at            TIMESTAMPTZ      NOT NULL,
  version                 TEXT             NOT NULL,
  passed                  BOOLEAN          NOT NULL,
  error                   TEXT,
  server_fqdn             TEXT,
  server_ip               TEXT,
  download_throughput     DOUBLE PRECISION,
  download_latency        DOUBLE PRECISION,
  download_retransmission DOUBLE PRECISION,
  upload_throughput       DOUBLE PRECISION,
  upload_latency          DOUBLE PRECISION,
  interface               TEXT,
  link_type               TEXT,
  link_speed_mbps         INTEGER,
  PRIMARY KEY (box_id, started_at)
);

CREATE INDEX IF NOT EXISTS scans_box_started_idx
  ON scans (box_id, started_at DESC);

CREATE TABLE IF NOT EXISTS pings (
  box_id             TEXT             NOT NULL REFERENCES boxes(box_id) ON DELETE CASCADE,
  at                 TIMESTAMPTZ      NOT NULL,
  clock_synchronized BOOLEAN          NOT NULL,
  boot_id            TEXT             NOT NULL,
  uptime             DOUBLE PRECISION NOT NULL,
  version            TEXT             NOT NULL,
  target             TEXT             NOT NULL CHECK (target IN ('router', '1.1.1.1', '8.8.8.8')),
  received           BOOLEAN          NOT NULL,
  rtt_ms             DOUBLE PRECISION,
  output             TEXT,
  PRIMARY KEY (box_id, boot_id, uptime, target)
);

CREATE INDEX IF NOT EXISTS pings_box_at_idx
  ON pings (box_id, at DESC);

CREATE TABLE IF NOT EXISTS dns_lookups (
  box_id             TEXT             NOT NULL REFERENCES boxes(box_id) ON DELETE CASCADE,
  at                 TIMESTAMPTZ      NOT NULL,
  clock_synchronized BOOLEAN          NOT NULL,
  boot_id            TEXT             NOT NULL,
  uptime             DOUBLE PRECISION NOT NULL,
  version            TEXT             NOT NULL,
  name               TEXT             NOT NULL CHECK (length(name) > 0 AND length(name) <= 253),
  resolved           BOOLEAN          NOT NULL,
  rtt_ms             DOUBLE PRECISION,
  error              TEXT,
  PRIMARY KEY (box_id, boot_id, uptime, name)
);

CREATE INDEX IF NOT EXISTS dns_lookups_box_at_idx
  ON dns_lookups (box_id, at DESC);
