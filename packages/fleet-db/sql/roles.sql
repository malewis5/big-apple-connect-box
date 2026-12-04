-- Least-privilege role for apps/checkin (S6).
-- Apply as the Neon database owner during bootstrap and re-run idempotently after migrations.
-- For production login, set a password separately:
--   ALTER ROLE bac_checkin WITH LOGIN PASSWORD '...';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bac_checkin') THEN
    CREATE ROLE bac_checkin NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

REVOKE ALL ON SCHEMA public FROM bac_checkin;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM bac_checkin;

GRANT USAGE ON SCHEMA public TO bac_checkin;

-- Read-only access to fleet state needed during enroll/checkin.
GRANT SELECT ON TABLE
  public.devices,
  public.releases,
  public.channels,
  public.rollouts,
  public.update_attempts
TO bac_checkin;

-- Atomic single-box enrollment window claim.
GRANT UPDATE (enrollment_open_until) ON TABLE public.channels TO bac_checkin;

-- Enroll inserts only pending devices (omitting status forces DEFAULT 'pending';
-- label, pinned_build, and hold remain admin-only).
GRANT INSERT (id, public_key, channel, active_build) ON TABLE public.devices TO bac_checkin;

-- Check-in updates only device runtime fields (never status, public_key, channel, pinned_build, hold).
GRANT UPDATE (
  active_build,
  active_slot,
  committed_floor,
  health,
  last_seen_at,
  last_checkin_ts_ms
) ON TABLE public.devices TO bac_checkin;

-- Attempt lifecycle tracking (no DELETE).
GRANT INSERT, UPDATE ON TABLE public.update_attempts TO bac_checkin;
