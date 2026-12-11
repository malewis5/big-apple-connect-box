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
  app_version       TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at      TIMESTAMPTZ,
  CONSTRAINT boxes_box_id_format CHECK (box_id ~ '^[A-Za-z0-9_-]{4,64}$'),
  CONSTRAINT boxes_ingest_hash_hex CHECK (ingest_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT boxes_view_hash_hex CHECK (view_token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT boxes_development_len CHECK (development IS NULL OR (length(development) > 0 AND length(development) <= 120)),
  CONSTRAINT boxes_isp_format CHECK (isp IS NULL OR isp ~ '^[a-z0-9_-]{1,32}$')
);

CREATE TABLE IF NOT EXISTS scans (
  box_id                  TEXT             NOT NULL REFERENCES boxes(box_id) ON DELETE CASCADE,
  started_at              TIMESTAMPTZ      NOT NULL,
  completed_at            TIMESTAMPTZ      NOT NULL,
  version                 TEXT             NOT NULL,
  passed                  BOOLEAN          NOT NULL,
  download_throughput     DOUBLE PRECISION,
  download_latency        DOUBLE PRECISION,
  download_retransmission DOUBLE PRECISION,
  upload_throughput       DOUBLE PRECISION,
  upload_latency          DOUBLE PRECISION,
  link_type               TEXT             CHECK (link_type IS NULL OR link_type IN ('ethernet', 'wifi', 'other')),
  link_speed_mbps         INTEGER          CHECK (link_speed_mbps IS NULL OR (link_speed_mbps >= 0 AND link_speed_mbps <= 1000000)),
  PRIMARY KEY (box_id, started_at)
);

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
  ran                BOOLEAN          NOT NULL,
  PRIMARY KEY (box_id, boot_id, uptime, target)
);

CREATE INDEX IF NOT EXISTS pings_box_at_idx
  ON pings (box_id, at DESC);

CREATE INDEX IF NOT EXISTS pings_box_unsynced_boot_idx
  ON pings (box_id, boot_id)
  WHERE NOT clock_synchronized;

CREATE TABLE IF NOT EXISTS dns_lookups (
  box_id             TEXT             NOT NULL REFERENCES boxes(box_id) ON DELETE CASCADE,
  at                 TIMESTAMPTZ      NOT NULL,
  clock_synchronized BOOLEAN          NOT NULL,
  boot_id            TEXT             NOT NULL,
  uptime             DOUBLE PRECISION NOT NULL,
  version            TEXT             NOT NULL,
  name               TEXT             NOT NULL CHECK (name IN ('cloudflare.com', 'google.com')),
  resolved           BOOLEAN          NOT NULL,
  rtt_ms             DOUBLE PRECISION,
  PRIMARY KEY (box_id, boot_id, uptime, name)
);

CREATE INDEX IF NOT EXISTS dns_lookups_box_at_idx
  ON dns_lookups (box_id, at DESC);

CREATE INDEX IF NOT EXISTS dns_lookups_box_unsynced_boot_idx
  ON dns_lookups (box_id, boot_id)
  WHERE NOT clock_synchronized;
