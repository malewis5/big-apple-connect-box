-- 0001_initial_schema.sql
-- Fleet OTA control plane and device check-in schema (all 12 tables).

CREATE TABLE enrollment_windows (
  id TEXT PRIMARY KEY,
  opened_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  closed_at TIMESTAMPTZ,
  CONSTRAINT enrollment_windows_expires_after_created CHECK (expires_at > created_at),
  CONSTRAINT enrollment_windows_closed_after_created CHECK (closed_at IS NULL OR closed_at >= created_at)
);

CREATE INDEX idx_enrollment_windows_open
  ON enrollment_windows (expires_at DESC)
  WHERE closed_at IS NULL;

CREATE TABLE pending_enrollments (
  id TEXT PRIMARY KEY,
  window_id TEXT NOT NULL UNIQUE REFERENCES enrollment_windows (id) ON DELETE RESTRICT,
  device_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  board TEXT NOT NULL,
  initial_build INTEGER NOT NULL CHECK (initial_build > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT pending_enrollments_resolution_consistent CHECK (
    (status = 'pending' AND resolved_at IS NULL AND resolved_by IS NULL)
    OR (status <> 'pending' AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
  )
);

CREATE UNIQUE INDEX idx_pending_enrollments_pending_device
  ON pending_enrollments (device_id)
  WHERE status = 'pending';

CREATE UNIQUE INDEX idx_pending_enrollments_pending_public_key
  ON pending_enrollments (public_key)
  WHERE status = 'pending';

CREATE TABLE releases (
  id TEXT PRIMARY KEY,
  board TEXT NOT NULL,
  build INTEGER NOT NULL CHECK (build > 0),
  version TEXT NOT NULL,
  commit_sha TEXT NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  bundle_path TEXT NOT NULL,
  image_path TEXT,
  bundle_size_bytes BIGINT NOT NULL CHECK (bundle_size_bytes > 0),
  image_size_bytes BIGINT CHECK (image_size_bytes IS NULL OR image_size_bytes > 0),
  bundle_file_sha256 TEXT NOT NULL CHECK (bundle_file_sha256 ~ '^[0-9a-f]{64}$'),
  bundle_header_hash TEXT NOT NULL,
  signer TEXT NOT NULL,
  signer_expires_at TIMESTAMPTZ NOT NULL,
  attestation_url TEXT,
  floor INTEGER NOT NULL CHECK (floor >= 0 AND floor <= build),
  status TEXT NOT NULL DEFAULT 'built' CHECK (status IN ('built', 'good', 'bad')),
  promoted_to_stable_at TIMESTAMPTZ,
  bundle_deleted_at TIMESTAMPTZ,
  marked_bad_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT releases_board_build_unique UNIQUE (board, build)
);

CREATE INDEX idx_releases_board_status_build
  ON releases (board, status, build DESC);

CREATE INDEX idx_releases_signer_expires_at
  ON releases (signer_expires_at)
  WHERE bundle_deleted_at IS NULL;

CREATE TABLE channels (
  name TEXT PRIMARY KEY CHECK (name IN ('canary', 'stable')),
  current_release_id TEXT REFERENCES releases (id) ON DELETE RESTRICT,
  reboot_window_start_utc TEXT NOT NULL CHECK (reboot_window_start_utc ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  reboot_window_end_utc TEXT NOT NULL CHECK (reboot_window_end_utc ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO channels (name, reboot_window_start_utc, reboot_window_end_utc)
VALUES
  ('canary', '07:00', '10:00'),
  ('stable', '07:00', '10:00')
ON CONFLICT (name) DO NOTHING;

CREATE TABLE devices (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE,
  board TEXT NOT NULL,
  label TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  channel TEXT NOT NULL DEFAULT 'stable' REFERENCES channels (name) ON DELETE RESTRICT,
  pinned_build INTEGER CHECK (pinned_build IS NULL OR pinned_build > 0),
  on_hold BOOLEAN NOT NULL DEFAULT FALSE,
  approved_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  retired_at TIMESTAMPTZ,
  CONSTRAINT devices_board_pinned_build_fkey
    FOREIGN KEY (board, pinned_build) REFERENCES releases (board, build) ON DELETE RESTRICT
);

CREATE INDEX idx_devices_channel_status
  ON devices (channel, status);

CREATE TABLE rollouts (
  id TEXT PRIMARY KEY,
  release_id TEXT NOT NULL REFERENCES releases (id) ON DELETE RESTRICT,
  channel TEXT NOT NULL REFERENCES channels (name) ON DELETE RESTRICT,
  stages JSONB NOT NULL,
  current_stage INTEGER NOT NULL DEFAULT 0 CHECK (current_stage >= 0),
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('pending', 'running', 'paused', 'halted', 'completed', 'aborted')),
  halt_reason TEXT,
  workflow_run_id TEXT,
  created_by TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  stage_started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  halted_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX idx_rollouts_one_active_per_channel
  ON rollouts (channel)
  WHERE status IN ('pending', 'running', 'paused', 'halted');

CREATE INDEX idx_rollouts_release_id
  ON rollouts (release_id);

CREATE TABLE update_attempts (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  release_id TEXT NOT NULL REFERENCES releases (id) ON DELETE RESTRICT,
  rollout_id TEXT REFERENCES rollouts (id) ON DELETE SET NULL,
  state TEXT NOT NULL DEFAULT 'offered' CHECK (
    state IN (
      'offered',
      'downloading',
      'staged',
      'trial',
      'committed',
      'rolled_back',
      'inconclusive',
      'failed',
      'expired'
    )
  ),
  reason TEXT,
  retry_count INTEGER NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  offered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  downloading_at TIMESTAMPTZ,
  staged_at TIMESTAMPTZ,
  trial_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT update_attempts_id_device_unique UNIQUE (id, device_id)
);

CREATE INDEX idx_update_attempts_device_release_state
  ON update_attempts (device_id, release_id, state);

CREATE INDEX idx_update_attempts_rollout_state
  ON update_attempts (rollout_id, state)
  WHERE rollout_id IS NOT NULL;

CREATE INDEX idx_update_attempts_device_offered
  ON update_attempts (device_id, offered_at DESC);

CREATE TABLE device_runtime (
  device_id TEXT PRIMARY KEY REFERENCES devices (id) ON DELETE CASCADE,
  active_build INTEGER CHECK (active_build IS NULL OR active_build > 0),
  active_version TEXT,
  active_slot TEXT CHECK (active_slot IS NULL OR active_slot IN ('A', 'B')),
  committed_floor INTEGER NOT NULL DEFAULT 0 CHECK (committed_floor >= 0),
  update_state TEXT,
  current_attempt_id TEXT,
  health_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_checkin_ts_ms BIGINT NOT NULL DEFAULT 0 CHECK (last_checkin_ts_ms >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT device_runtime_current_attempt_device_fkey
    FOREIGN KEY (current_attempt_id, device_id)
    REFERENCES update_attempts (id, device_id)
    ON DELETE SET NULL (current_attempt_id)
);

CREATE INDEX idx_device_runtime_last_seen_at
  ON device_runtime (last_seen_at);

CREATE INDEX idx_device_runtime_active_build
  ON device_runtime (active_build);

CREATE TABLE device_events (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  client_event_id TEXT,
  attempt_id TEXT REFERENCES update_attempts (id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT device_events_device_client_event_unique UNIQUE (device_id, client_event_id)
);

CREATE INDEX idx_device_events_device_occurred
  ON device_events (device_id, occurred_at DESC, id DESC);

CREATE TABLE checkins (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  device_id TEXT NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  request_ts_ms BIGINT NOT NULL CHECK (request_ts_ms > 0),
  active_build INTEGER CHECK (active_build IS NULL OR active_build > 0),
  active_version TEXT,
  active_slot TEXT CHECK (active_slot IS NULL OR active_slot IN ('A', 'B')),
  committed_floor INTEGER CHECK (committed_floor IS NULL OR committed_floor >= 0),
  update_state TEXT,
  attempt_id TEXT REFERENCES update_attempts (id) ON DELETE SET NULL,
  health_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  directive_action TEXT,
  offered_release_id TEXT REFERENCES releases (id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_checkins_device_created
  ON checkins (device_id, created_at DESC);

CREATE INDEX idx_checkins_created_at
  ON checkins (created_at);

CREATE TABLE alerts (
  id TEXT PRIMARY KEY,
  alert_type TEXT NOT NULL CHECK (
    alert_type IN (
      'enrolled_never_seen',
      'device_offline',
      'dark_after_update',
      'rollout_halted',
      'low_disk',
      'under_voltage',
      'unit_failing',
      'signer_expiring',
      'stale_builds'
    )
  ),
  dedupe_key TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  device_id TEXT REFERENCES devices (id) ON DELETE CASCADE,
  rollout_id TEXT REFERENCES rollouts (id) ON DELETE SET NULL,
  release_id TEXT REFERENCES releases (id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notified_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX idx_alerts_open_dedupe
  ON alerts (alert_type, dedupe_key)
  WHERE status = 'open';

CREATE INDEX idx_alerts_status_opened
  ON alerts (status, opened_at DESC);

CREATE TABLE audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  before_state JSONB,
  after_state JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_log_created_at
  ON audit_log (created_at DESC, id DESC);

CREATE INDEX idx_audit_log_target
  ON audit_log (target_type, target_id, created_at DESC);
