# OTA updates and fleet control plane (lean plan)

Status: `F1` (#52), `B1` (#53), `C1` (#54), `C2` (#55), `C3` (#57), `C4` (#58), hygiene (#59), `apps/ci` split + smoke (#61, #62), and CI gating (#63) merged on `main`. All three cloud apps are live (`https://checkin.bigappleconnect.com`, `https://fleet.bigappleconnect.com`, `https://ci.bigappleconnect.com`) with `S5`, `S6`, `S7`, and `S8` verified live (`S1` private Blob `206`/`If-Match` and first real DB release registration still open). Next without Pi 4 hardware: `P1` (Vercel Schedules private function, #64), laptop-runnable half of `C5` (also verifies `S1`), offline `F3` CA ceremony, and `P2`; once Pi 4 is on the bench: `B2`–`B4` and Pi-specific `C5`/`P1` verification.

Boxes we hand out sit in people's homes with nobody to maintain them. We need
two things, kept as small and standard as possible for one maintainer and tens
to a few hundred boxes:

1. **Safe OTA updates** that install themselves, prove the new system works,
   and roll back automatically when it doesn't.
2. **A thin control plane** on Vercel + Neon to see boxes, promote releases in
   stages, and halt a bad rollout.

The guiding rule: **lean on open source everywhere it fits** — Rugix for A/B
updates and bundle verification, `drizzle-kit` for Postgres migrations,
OpenAPI 3.0.3 + `oapi-codegen` for typed wire contracts, `jose` / `go-jose` for
standard EdDSA JWS signing, and `step` CLI for X.509 certificates.

## Goals

- A box never needs a visit because of software; a bad update reverts itself.
- Updates never spoil a measurement; the updater works around measurements.
- Only images built and signed by this repo's CI from `main` can install, even
  if Vercel, Postgres, or Blob is compromised.
- The fleet service never receives measurements, and `fleet-agent` cannot read
  `scans.db`.
- No long-lived Vercel tokens in GitHub; use OIDC wherever the platform supports
  it.
- Small codebase: a few hundred lines per package, not thousands.

## Decisions

| # | Decision | Choice | Why |
|---|---|---|---|
| D1 | Board | Raspberry Pi 4 Model B, Ethernet | Matches the enclosure (`design/box/build_box.py`); supports Pi `tryboot`. |
| D2 | Unit of update | Whole system image, one version | One artifact, one tested combination. |
| D3 | Update engine | [Rugix](https://rugix.org) (Bakery + Ctrl) | Open-source A/B slots, `tryboot`, streaming Merkle-verified installs, dynamic delta downloads, CMS signatures. |
| D4 | Image trust | Only CI on `main` signs bundles against offline roots baked into the image | The control plane chooses *which* signed release to offer; it cannot forge one. |
| D5 | Cloud shape | Three tiny Vercel Next.js apps: `apps/checkin` (public device API), `apps/fleet` (human-only admin dashboard + P1 private Schedule), and `apps/ci` (machine-only CI publish API) | Vercel Trusted Sources is project-wide and strips `x-vercel-trusted-oidc-idp-token` at the edge; splitting `apps/ci` keeps `apps/fleet` behind Vercel Authentication with zero Trusted Sources and zero custom auth code. |
| D6 | Admin auth | Vercel Deployment Protection ("All Deployments") on `apps/fleet` with **zero** Trusted Sources | Zero custom auth for a single maintainer; CI literally cannot bypass protection on `fleet.bigappleconnect.com`. Add Sign in with Vercel if a second admin joins. |
| D7 | Device protocol | OpenAPI 3.0.3 (`oapi-codegen` for Go, Zod for TS) + compact EdDSA JWS (`jose` / `go-jose`) | Plain HTTP JSON over Next.js Route Handlers with standard JWS framing — no custom signing spec or hand-written Go JSON parser. |
| D8 | Database | Neon Postgres, 6 small Drizzle tables, `drizzle-kit` migrations, static `roles.sql` | Single source of truth for schema and migrations; zero custom SQL runner. |
| D9 | Rollouts | Deterministic stage hashing + one 15-minute Vercel Schedule (`schedule/v1beta` private function target) | Staged rollouts, alerting, and retention in ~300–400 lines of TypeScript; private function target has no public URL and requires no `CRON_SECRET`. |
| D10 | Self-installers | Unchanged: no agent, nothing sent | `apps/box/deploy/` and GitHub Releases stay untouched for self-installers. |

Why not a hosted fleet manager (Nexigon, Mender Cloud, Memfault, balena) or a
self-hosted one (Mender OSS, Eclipse hawkBit)? Hosted SaaS puts a third party in
the path to boxes in people's homes; self-hosted Mender/hawkBit requires
running and patching a separate VPS/Docker/MongoDB/Java stack (and Mender OSS
lacks Rugix's dynamic deltas and phased rollouts). A tiny Vercel + Neon control
plane stays on the stack we already operate — as long as we keep it tiny.

## Architecture

```
          GitHub Actions (main)                     Admin (browser)
       build image, sign, attest                           |
                 | GitHub OIDC                             | Vercel Authentication
                 | (Trusted Sources)                       | (All Deployments,
                 v                                         v  NO Trusted Sources)
      +--------------------------------+       +----------------------------------+
      | apps/ci  ci.bigappleconnect.com|       | apps/fleet fleet.bigappleconnect |
      |   /v1/blob/upload, /v1/releases|       |   3-page UI, actions, 15m cron   |
      +--------------------------------+       +----------------------------------+
                 \                                        /
                  v                                      v
      Vercel Blob (private)   Neon Postgres (6 tables)  Vercel Flags
      bundles & images        packages/fleet-db         ota-paused, interval
             ^                    ^                         ^
             | signed GET URLs    | column-scoped SQL role  |
      +----------------------------------------------------------------+
      | apps/checkin   checkin.bigappleconnect.com   (public, 2 routes)|
      |   POST /v1/enroll, POST /v1/checkin   (Vercel Firewall)        |
      +----------------------------------------------------------------+
                 ^                                   |
                 | EdDSA JWS over HTTPS              | directive + signed URL
                 |                                   v
      +----------------------------------------------------------------+
      | The box (Raspberry Pi 4, Rugix A/B image)                      |
      |   big-apple-connect-box   own user, owns scans.db              |
      |   fleet-agent             own user, no scans.db access         |
      |   rugix-ctrl-daemon       root; installs signed bundles only   |
      +----------------------------------------------------------------+
```

Repository layout:

```
apps/web/                 public site (privacy copy updates only)
apps/box/                 measuring program (PR #53 / B1)
apps/fleet-agent/         small Go daemon (own Go module, zero SQLite deps)
apps/checkin/             public Next.js device API (2 route handlers)
apps/ci/                  private Next.js CI publish API (2 route handlers, Trusted Sources, #62)
apps/fleet/               protected Next.js admin dashboard + 15m rollout Schedule (zero Trusted Sources)
os/box/                   Rugix Bakery image definition
packages/fleet-db/        6-table Drizzle schema, drizzle-kit migrations, static roles.sql
packages/fleet-protocol/  openapi.yaml, generated Go/TS types, thin jose/go-jose JWS helpers
```

## Trust model

| Compromised component | Can do | Cannot do |
|---|---|---|
| Vercel account, `apps/fleet`, Postgres, or Blob | Offer any CI-signed release; pause/stall updates; read box health | Install unsigned/untrusted code; read `scans.db` |
| `apps/ci` | Upload private Blob artifacts, register releases, auto-start `canary` rollout (until scoped to a least-privilege `bac_ci` role) | Reach `apps/fleet` dashboard/Server Actions (isolated Vercel project); forge offline roots; read `scans.db` |
| `apps/checkin` | Update runtime fields/attempts for enrolled boxes; forge `update_attempts` (free `INSERT`/`UPDATE`) to steer `P1` auto-bad, stage advance, and rollout completion — i.e. indirectly set `channels.current_build` to a human-started, CI-signed release (`good` stays manual-only); see box IPs in transit | Self-approve boxes, swap keys, write channels/pins/holds directly, install code, read `scans.db` |
| GitHub Actions (`main` / `fleet-signing`) | Build, sign, and publish an image | Hide a build from the public repo/attestation log; forge offline roots |
| One box's key | Send false health for that box; halt an active rollout | Spoof another box; install code anywhere |
| Online signer key (`OTA_SIGNER_KEY_PEM`) | Sign an arbitrary build (requires backup root failover — see `docs/ota-signing-policy.md`) | Deliver without also compromising the control plane |
| Network between box and Vercel | Block updates | Tamper with bundles (block-level Merkle + CMS verification) |

Key enforcements:

- **Signed bundles (`docs/ota-signing-policy.md`):** Primary and cold backup
  offline ECDSA P-256 roots (`root.crt`, `root-backup.crt`, `pathlen:0`,
  dedicated solely to `codeSigning` leaves) are baked into `/etc/rugix/` and
  configured in `/etc/rugix/ctrl.toml` (`algorithms = ["ecdsa-p256"]`,
  requires Rugix Ctrl >= 1.5.1). CI signs only `box-pi4` in a separate
  non-privileged `fleet-signing` job on `main`. `box-image.yml` **never**
  builds, signs, or attests `box-pi4-bench` (the local SSH bench image).
- **Unprivileged agent:** `fleet-agent` runs as `bac-fleet`
  (`SupplementaryGroups=rugix-daemon video`), has `InaccessiblePaths=/var/lib/big-apple-connect-box`,
  and has no SQLite dependency (verified in CI). `core/rugix-ctrl-daemon`
  enables only `system_commit` and `system_reboot` and refuses `--bundle-hash`,
  `--root-cert`, `--insecure-skip-bundle-verification`, and
  `--skip-compatibility-check` from unprivileged callers (S3).
- **Downgrade floor:** Every image carries `build` and `floor` in
  `/etc/bac-release`, baked `/etc/rugix/components/bac-floor-baseline.toml`, and
  signed `components/bac-os.toml` (`id = "bac.os"`, `version = "<build>"`) in
  the bundle header. On every committed boot (and in `post-commit`), a root
  unit advances `/var/lib/bac-ota/floor` to `max(stored, image.floor)` and
  writes `/run/rugix/components/bac-floor.toml`. `rugix-ctrl-daemon.service` is
  ordered `After=` + `Requires=` that unit, with
  `[compatibility] require-bundle-components = true` so Rugix rejects below-floor
  bundles **before** writing to the spare slot (S10). Root `pre-commit` keeps a
  defense-in-depth floor check, and the agent checks spare-slot build against
  the floor before `rugix-ctrl system reboot --spare`. Because a committed floor
  cannot be lowered remotely, both CI and `apps/ci` release registration
  enforce monotonic `build`, `floor <= build`, and that `floor` references a
  release already marked `good` (or `0` / initial home baseline).

## The box

### Rugix image (`os/box/`)

Raspberry Pi OS Lite (64-bit), `rpi-tryboot` target, read-only A/B root slots,
no SSH server or password logins in `box-pi4` (`box-pi4-bench` adds SSH for
local bench debugging only and is never built or signed by CI). Persistent data
partition holds only:

- `/var/lib/big-apple-connect-box` (`scans.db`, `StateDirectoryMode=0700`)
- `/var/lib/bac-fleet` (Ed25519 key + small JSON state file, `0700`)
- `/var/lib/bac-ota` (root-owned `floor` file, world-readable)
- `/var/lib/systemd/timesync`

Required image settings from spikes:

- **Watchdog (S4):** `config.txt` `kernel_watchdog_timeout=120`; `cmdline.txt`
  `panic=10 bcm2835_wdt.nowayout=1`; systemd `RuntimeWatchdogSec=14s`,
  `RebootWatchdogSec=30s`. `core/rpi-include-firmware` enables `tryboot`.
- **Delta updates (S2):** `[install] auto-index = true` in `/etc/rugix/ctrl.toml`
  so the first OTA on a factory-flashed SD card uses delta blocks.
- **Measuring units (D10):** Install `apps/box/deploy/` unchanged; layer
  `StateDirectoryMode=0700` and `--save-ok` via systemd drop-ins in `os/box/`;
  enable `systemd-time-wait-sync.service` and both timers directly.
- **Compliance (S9):** `ca-certificates`, Bakery `core/sbom` (SPDX/CycloneDX),
  `packages.tsv`, `NOTICES` (including `LICENCE.broadcom`), and archived
  matching GPL/LGPL source packages for >=3 years + printed source offer.

### Measuring program contract (`apps/box`, merged in #53)

- `big-apple-connect-box version` prints build version.
- `big-apple-connect-box self-check` opens `scans.db`, runs additive migrations
  in `BEGIN IMMEDIATE`, proves writability, reads each table, exits 0. Runs as
  a boot oneshot unit (`RemainAfterExit=yes`) so `fleet-agent` and `pre-commit`
  just check `systemctl show ActiveState=active` with no `sudo`.
- `--save-ok` exits 0 when a speed test fails but saves cleanly (prevents
  leaking ISP failures through systemd unit status).
- Flag files under `/run/bac` (created via `tmpfiles.d`):
  - `/run/bac/trial` — set at boot by root unit on uncommitted boots; removed
    first in `post-commit` (and cleaned up by the 45-min root timer if committed).
  - `/run/bac/download/updating` — set by `fleet-agent` during download
    (ignored if mtime > 3 hours).
  - Speed tests skip cleanly (exit 0) while either flag is active; pings and
    `dns_lookups` still run with `update_in_progress = 1`.
- **SQLite rule:** Migrations are strictly additive (`schema_test.go` verifies
  old binaries still run against newer schemas after a rollback).

### Update lifecycle

1. **Offer:** Check-in returns a directive (`none`, `update`, or `rollback`)
   with an `attempt_id`, release metadata, `2h15m` signed Blob `GET` URL, and
   `reboot_window_utc`. Agent ignores offers below `/var/lib/bac-ota/floor`.
2. **Download:** Agent writes `/run/bac/download/updating` *before* waiting for
   any active speed test to finish, **clears any locally recorded spare-slot
   build** (so a failed/partial download can never leave a stale slot record),
   then runs
   `rugix-ctrl update install --reboot no --http-stall-timeout 60 --http-max-retries 5 <url>`
   (2-hour client timeout). On timeout or agent restart, wait for
   `/run/rugix/update-lock` release (`flock`, bounded by URL expiry / 3h flag
   expiry) before removing `/run/bac/download/updating` (S3).
3. **Reboot:** Inside `reboot_window_utc`, right after a ping round and away
   from the next speed test. Before rebooting, run a fresh check-in and confirm
   the server still offers the same `attempt_id` (if `none` — e.g. `ota-paused`,
   hold, or halted rollout — drop the staged attempt instead of rebooting into
   it). If the offered build matches the locally recorded verified spare-slot
   build and satisfies `/var/lib/bac-ota/floor`, skip download and run
   `rugix-ctrl system reboot --spare`. Decided: `reboot_window_utc` stays fixed
   UTC, so the local NYC window shifts by an hour across DST; pick a UTC window
   that stays overnight in both EST and EDT (no local window or timezone).
4. **Trial & verify:** Boot root unit writes `/run/bac/trial` and arms a 45-min
   fallback reboot timer. `fleet-agent` starts at boot (gating only outbound
   HTTPS on `/run/systemd/timesync/synchronized`) and polls a shared local-gate
   check script (dry-run mode) that distinguishes **"still waiting"** (first
   ping round not completed yet, or ping currently mid-run resetting
   `ExecMainExitTimestampMonotonic` — keep retrying within the 30-minute trial
   window) from **hard failure** (`self-check` failed, build below floor,
   timers inactive, or data partition not mounted). Once local gates pass and
   one signed check-in succeeds within 30 minutes, `fleet-agent` commits.
5. **Commit or revert:** `fleet-agent` calls `rugix-ctrl system commit`. Root
   `pre-commit` re-runs the same gate check (read-only; agent retries on
   transient "waiting" refusals); `post-commit` removes `/run/bac/trial` first,
   then advances `/var/lib/bac-ota/floor` and refreshes
   `/run/rugix/components/bac-floor.toml`. Only after `commit` succeeds does
   the agent record the previous build as verified in the spare slot and report
   `committed`.
   - **Hard local gate failure:** reboot immediately; old slot reports
     `rolled_back` (`local_check_failed`) and never retries that release.
   - **Check-in unreachable for 30 min:** reboot. If old slot checks in ->
     `rolled_back` (`checkin_failed_on_new`); if old slot also cannot reach the
     internet -> `inconclusive`, retry up to 3 times with backoff, then report
     `rolled_back` (`checkin_unreachable_max_retries` — halts rollout for human
     review without auto-marking the release `bad`).
   - **Agent crash / boot hang / power cut:** 45-min root timer or hardware
     watchdog reverts to old slot -> `inconclusive` up to 3 tries, then
     `rolled_back` (`trial_aborted_max_retries`).

## Device protocol (`packages/fleet-protocol`)

Keep this minimal: **one OpenAPI 3.0.3 spec (`openapi.yaml`) + standard
compact EdDSA JWS**.

- **Wire contract (`openapi.yaml`, OpenAPI 3.0.3):** defines two routes:
  - `POST /v1/enroll` — body: `{ public_key, board, build, version? }`;
    response: `{ device_id, fingerprint, status, retry_after_s? }`.
  - `POST /v1/checkin` — body: `{ board, build, version, active_slot, slot_committed, committed_floor, update_state, attempt_id?, spare_build?, health, units, attempt_event? }`;
    response: `{ checkin_interval_s, directive }`.
- **Codegen, not hand-rolled parsers:**
  - Go agent generates structs/types from `openapi.yaml` via pinned
    [`oapi-codegen`](https://github.com/oapi-codegen/oapi-codegen) (`v2.4.x`,
    standard `encoding/json`, ignores unknown response fields). A small Go
    wrapper maps any unknown `directive.action` to `none` for forward
    compatibility. Go does **not** implement server-side request validation.
  - TypeScript server (`apps/checkin`) validates decoded request payloads with
    Zod (`openapi-zod-client` or a compact Zod schema checked against
    `openapi.yaml`), rejecting unknown keys and enforcing privacy constraints
    (no `exit_status`, short code-only `reason` matching `^[a-z0-9_]{1,64}$`,
    body cap 16 KiB).
- **Auth via standard JWS (RFC 7515):**
  - Requests send `Content-Type: application/jose` with a compact EdDSA
    (Ed25519) JWS whose protected header contains
    `{ alg: "EdDSA", kid: "<device_id>", iat_ms: <unix_ms>, path: "/v1/..." }`
    and whose payload is the UTF-8 JSON body. Both Go and TS pin
    `algorithms: ["EdDSA"]`.
  - TypeScript verifies with [`jose`](https://github.com/panva/jose) (`compactVerify`);
    Go signs with [`go-jose`](https://github.com/go-jose/go-jose).
  - `device_id` is lowercase hex SHA-256 of the raw 32-byte Ed25519 public key;
    `fingerprint` is the first 16 uppercase hex chars formatted `XXXX-XXXX-XXXX-XXXX`.
  - On `POST /v1/enroll`, server decodes the payload's `public_key`, verifies
    `kid === sha256_hex(public_key)`, then verifies the JWS signature against
    that key.
  - On `POST /v1/checkin`, server requires `devices.status = 'active'` (pending
    boxes get `403` `pending` and back off; rejected/unknown boxes get `403`
    `rejected` and may re-enroll in a new window; retired boxes get `403`
    `retired` and keep polling without re-enrolling so Reactivate can revive
    them), verifies signature against `devices.public_key`, checks
    `path === "/v1/checkin"`, `|now_ms - iat_ms| <= 300_000`, and atomically
    enforces `iat_ms > devices.last_checkin_ts_ms` in Postgres.
  - `fleet-agent` serializes all outbound requests, generates a fresh `iat_ms`
    on retries, sets `User-Agent: bac-fleet-agent/<version>` (S7), and both
    sides clamp `checkin_interval_s` to `60`–`3600`s.
  - Keep **one small shared golden fixture** (`vectors/golden.json`: seed ->
    `device_id`, `fingerprint`, signed JWS) verified by both Go and TS tests so
    header names and encodings cannot drift.
- **Health fields sent:** `uptime_s`, `data_free_bytes`, `mem_available_bytes`,
  `cpu_temp_millic` (`/sys/class/thermal/thermal_zone0/temp`),
  `throttled_flags` (`vcgencmd get_throttled` / `/dev/vcio`, S11), and per-unit
  `active_state`, `last_ran_at_ms`, `program_failed`. Never `scans.db`, serials,
  MACs, or home-network info.

## Control plane (`packages/fleet-db`, `apps/checkin`, `apps/fleet`)

### 6-table data model (`packages/fleet-db`)

Defined once in Drizzle (`src/schema.ts`); migrations generated and applied by
`drizzle-kit` (`drizzle-orm/pglite/migrator` in tests). No custom migration
runner, no duplicate hand-written SQL schema, no TypeScript DDL generator.

| Table | Purpose |
|---|---|
| `devices` | `id` (PK), `public_key` (unique), `label`, `status` (`pending` \| `active` \| `retired`, default `'pending'`), `channel`, `pinned_build`, `hold`, `active_build`, `active_slot`, `committed_floor`, `health` (jsonb), `last_seen_at`, `last_checkin_ts_ms`, `created_at` |
| `releases` | `build` (PK), `board`, `version`, `commit_sha`, `bundle_path`, `image_path`, `size_bytes`, `bundle_file_sha256`, `bundle_header_hash`, `signer_subject`, `signer_expires_at`, `attestation_url`, `floor`, `status` (`built` \| `good` \| `bad`), `created_at` |
| `channels` | `name` (PK: `canary` \| `stable`), `current_build`, `reboot_window_utc`, `enrollment_open_until` |
| `rollouts` | `id` (PK), `channel`, `release_build`, `allow_downgrade` (bool, default `false`), `stages` (jsonb array of `{ device_id }` or `{ pct }`), `current_stage`, `stage_started_at`, `soak_hours`, `status` (`active` \| `paused` \| `halted` \| `completed` \| `aborted`), `halt_reason`, `created_at`, `updated_at` |
| `update_attempts` | `id` (PK), `device_id`, `release_build`, `rollout_id`, `state`, `reason`, `created_at`, `updated_at` |
| `alert_state` | `key` (PK), `active` (bool), `last_notified_at` (deduplicates 15-min cron emails and sends recovery notifications) |

Key DB constraints:
- Partial unique index on `rollouts(channel) WHERE status IN ('active', 'paused', 'halted')` (at most one live rollout per channel).
- Partial unique index on `update_attempts(device_id) WHERE state IN ('offered', 'downloading', 'staged', 'trial')` (at most one open attempt per device).

**Atomic single-box enrollment:** Admin clicks "Open 10-min enrollment" (sets
`channels.enrollment_open_until = now() + 10m` on `canary`). `POST /v1/enroll`
atomically claims the window in one transaction
(`UPDATE channels SET enrollment_open_until = NULL WHERE name = 'canary' AND enrollment_open_until > now() RETURNING name`)
and inserts the device with default `status = 'pending'` (idempotent on retries
for an already-pending `device_id`). Admin approves (`status = 'active'` +
opaque label like `BX-014`) or deletes the pending row (rejected box retries
enrollment in a future window).

**Least-privilege DB role (S6):** One ~30-line static `packages/fleet-db/sql/roles.sql`
(applied at DB bootstrap and re-run idempotently after migrations by the Neon
owner) creates `bac_checkin` with column-scoped privileges:
- `SELECT` on `devices`, `releases`, `channels`, `rollouts`, `update_attempts`
- `UPDATE (enrollment_open_until)` on `channels`
- `INSERT (id, public_key, channel, active_build)` on `devices` (omits `status`, `label`, `pinned_build`, `hold` so Postgres forces `status = 'pending'`)
- `UPDATE (active_build, active_slot, committed_floor, health, last_seen_at, last_checkin_ts_ms)` on `devices`
- `INSERT`, `UPDATE` on `update_attempts`
- No access to `alert_state`, no `DELETE`, no DDL. Verified by a PGlite test
  confirming `bac_checkin` cannot update `devices.status` or `public_key`.

### Offer logic (`apps/checkin`)

On each `POST /v1/checkin` (after verifying `devices.status = 'active'`):
1. If Vercel Flag `ota-paused` is `true` or `device.hold` is `true` -> `none`.
2. Determine candidate target and whether downgrades are allowed:
   - `device.pinned_build` set -> target = `pinned_build`, `allow_downgrade = true`.
   - Else active rollout on `device.channel` (`status = 'active'`) and device is
     in cumulative stages `0..current_stage` (matches `{ device_id }` or falls
     within the top `ceil(N * pct / 100)` eligible active devices in the
     channel ranked by `hash(device.id, rollout.id)`) ->
     target = `rollout.release_build`, `allow_downgrade = rollout.allow_downgrade`.
   - Else -> target = `channel.current_build`, `allow_downgrade = false`.
3. Skip (`none`) if:
   - `target == null` or `target.build === device.active_build`,
   - `!allow_downgrade && target.build < device.active_build` (prevents a
     paused/halted rollout from downgrading already-updated boxes back to
     `channel.current_build`),
   - `target.status === 'bad'`, `target.signer_expires_at <= now() + 24h`,
     device previously `rolled_back` from `target.build`, or
     `target.build < device.committed_floor`.
   - Decided (implemented in `offer.ts` `blocksReoffer`): a `rolled_back` for
     any reason other than network-only (`checkin_failed_on_new`,
     `checkin_unreachable_max_retries`) blocks that build forever. A network-only
     rollback blocks it only within the same rollout (or pin), so starting a new
     rollout of the build retries the box without looping it through repeated
     30-minute trials (which would skip speed tests).
4. Set `directive.action = target.build < device.active_build ? 'rollback' : 'update'`,
   create/reuse open `update_attempts` row, and return directive + `2h15m`
   signed Blob `GET` URL.

### Staged rollouts, alerts, and cleanup (one 15-min Vercel Schedule)

One idempotent private function on `apps/fleet` runs every 15 minutes:

- **Rollouts:** For each `active` rollout (using conditional updates
  `WHERE id = $1 AND status = 'active' AND current_stage = $2`):
  - Halt immediately if any attempt in the rollout is `rolled_back`, any device
    in `downloading`/`staged`/`trial` has gone silent past the soak window, or
    `failed`/`expired` rate exceeds threshold.
  - If **two distinct devices** report a non-network rollback
    (`local_check_failed` or `trial_aborted_max_retries`), mark `releases.status = 'bad'`.
    Network-only rollbacks (`checkin_failed_on_new`, `checkin_unreachable_max_retries`)
    halt the rollout for review without auto-marking `bad`.
  - Advance `current_stage` (or complete rollout, setting `channels.current_build`
    and marking `releases.status = 'good'` on `stable` completion) when the
    stage soak window has elapsed and all offered devices in the stage are
    healthy/committed, requiring at least one committed device in the stage
    whenever the stage selects new eligible devices (if a percentage stage
    adds no new eligible devices beyond those already committed on the release,
    advance immediately without stalling).
  - Decided: `good` is security-relevant (CI accepts `floor` only if it
    references a `good` release) and must not be derivable from
    `update_attempts` that `apps/checkin` can forge. `P1` advances stages,
    completes the rollout, and sets `channels.current_build`; `good` stays a
    manual Releases-page action (as it is today in `apps/fleet`).
  - Open item: percentage-stage membership is recomputed per check-in from the
    current active, unheld, unpinned boxes, so hold/pin/retire/channel moves
    shift the cohort and can orphan `offered` attempts. Recommended (lean):
    judge each stage by its `update_attempts` rows for the rollout, and expire
    `offered` attempts whose box has left the cohort; snapshot eligible boxes at
    stage start only if churn proves a problem.
  - `canary` auto-starts a single `[{ "pct": 100 }]` rollout when CI registers
    a release (superseding an active `canary` rollout, while leaving a `paused`
    or `halted` canary rollout intact for human review); `stable` is started
    manually after `canary` soaks (default:
    `[{ "device_id": "<canary-box>" }, { "pct": 10 }, { "pct": 50 }, { "pct": 100 }]`).
- **Alerts (Resend + `alert_state`):** Email once on transition to active (and
  once on recovery) for: box offline >24h, low disk, under-voltage, halted
  rollout, signer expiring within 60 days (latest + kept `stable` releases), or
  no build in 14 days.
- **Blob retention:** Keep the last 3 `stable` releases plus the last 10 other
  builds; delete older Blob bundles. Never prune either channel's
  `current_build`, any `pinned_build`, or a live rollout's `release_build`.
  Needs a new `releases.bundle_pruned_at` column (not in `schema.ts` yet) that
  the offer logic treats as unofferable.

### Dashboard (`apps/fleet`, 3 pages)

Server Components + Server Actions behind Vercel Deployment Protection ("All
Deployments"). Every admin mutation writes a structured JSON log line (Vercel
Runtime Logs serve as the v1 audit trail; note plan retention window in Vercel
settings, and add Sign in with Vercel if a second admin is ever added):

| Page | Shows & Actions |
|---|---|
| Fleet | Online/stale/offline counts, `ota-paused` banner, "Open 10-min enrollment", pending boxes (approve/reject with fingerprint), box table with health + recent attempts (channel, pin, hold, relabel, retire) |
| Releases | Builds with commit, floor, size, signer expiry, attestation link; mark `good`/`bad`, start `stable` or rollback rollout, download flashable image |
| Rollouts | Active & recent rollouts, stage progress, per-box attempt table; pause, resume, abort |

## Release pipeline (`.github/workflows/box-image.yml`)

Triggered on pushes to `main` touching `apps/box/**`, `apps/fleet-agent/**`,
`packages/fleet-protocol/**`, or `os/box/**`, weekly schedule, and
`workflow_dispatch`. Serialized concurrency without cancelling in-progress runs.
All actions in the signing job pinned by full commit SHA. (`mode=resign` is
intentionally deferred for v1; with a 3-year signer rotated every 2 years,
kept `stable` bundles stay valid through the 12-month overlap, and we can
revisit before the 2028 rotation if >1-year rollbacks are ever needed.)

1. **Build & bake (`ubuntu-24.04-arm`, privileged):** Build `apps/box` and
   `apps/fleet-agent` (`linux/arm64`, version `<git-describe>+b<build>`,
   `build = BUILD_NUMBER_OFFSET + github.run_number`), assert `floor <= build`,
   bake `box-pi4` image + unsigned `.rugixb` bundle (packing
   `components/bac-os.toml`), and produce S9 SBOM/notices/source archive.
   Never builds `box-pi4-bench`.
2. **Sign, attest & publish (non-privileged, GitHub env `fleet-signing`, `main` only):**
   Verify signer cert matches key and chains to `os/box/root.crt` with
   `codeSigning` EKU, verify bundle header targets `box-pi4`, sign with
   `rugix-bundler signatures`, attest with `actions/attest`, upload via
   `@vercel/blob >= 2.4.0` `uploadPresigned` (`access: 'private', multipart: true`)
   to `apps/ci`'s `POST /v1/blob/upload` (`handleUploadPresigned()`, S8), and register the
   release at `apps/ci`'s `POST /v1/releases` (enforcing monotonic `build`,
   `floor <= build`, and `floor` marked `good` or `0`). Mint a fresh GitHub OIDC
   token per API call (`aud=https://ci.bigappleconnect.com`), sent in both
   `x-vercel-trusted-oidc-idp-token` (Trusted Sources edge check on
   `big-apple-connect-ci` pinned to `aud`, `repository`, `repository_id`, `ref`,
   `workflow_ref`, `environment`, `to.slugs: ["production"]`) and
   `Authorization: Bearer <token>`. Route-level JWT verification against GitHub's
   JWKS explicitly enforces `iss`, custom `aud`, `repository_id`, `ref`
   (`refs/heads/main`), `workflow_ref`, `environment` (`fleet-signing`),
   `event_name`, and `exp`/`iat`, and reads commit `sha` from the token claim (S5).

## Privacy and public promises

Before the first managed box leaves the bench, update `README.md`,
`apps/web/messages/en.json` (+ `PAGE_UPDATED` in `apps/web/app/site.ts`),
`SECURITY.md`, `apps/box/README.md`, and the printed box insert to distinguish:

- **Self-installed program:** unchanged; sends nothing.
- **Managed box we give you:** reports device health and receives signed updates
  from this project; never sends measurements. Vercel sees the box IP in
  transit; the fleet DB never stores it. Every release is built in public,
  signed, attested, and listed.

## Milestones and tickets

| Milestone | Ticket | Deliverable | Notes / Status |
|---|---|---|---|
| M0 | F1 | Clean branch `feat/ota-m0` + lean plan | Merged (#52) |
| M0 | F2 | Pre-build spikes (`S1`–`S11`) | Doc/source spikes recorded below; live/bench checks in M1/C3–C5 |
| M0 | F3 | Signing CA + `step` CLI runbook (`docs/ota-signing-policy.md`) | Policy merged (#52) & GitHub `fleet-signing` env created (`main` only); remaining: offline `step` CLI CA ceremony |
| M1 | B1 | `apps/box`: `version`, `self-check`, `--save-ok`, flag checks, schema tests | Merged (#53) |
| M1 | B2 | `os/box/`: Rugix Bakery Pi 4 image (no SSH in `box-pi4`), watchdog, floor unit, `rugix-ctrl-daemon`, SBOM/notices | Bench-verify `tryboot`, delta install, watchdog (S2/S4/S10) |
| M1 | B3 | `box-image.yml`: bake + sign + attest job (`box-pi4` only) | Never builds/signs `box-pi4-bench` |
| M1 | B4 | Bench runbook: manual update, rollback, unsigned bundle refused, watchdog fallback, floor rejection | End-to-end Pi 4 bench gate before boxes leave the bench |
| M2 | C1 | `packages/fleet-db`: 6 Drizzle tables + `drizzle-kit` migrations + column-scoped `roles.sql` + PGlite tests | Merged (#54) |
| M2 | C2 | `packages/fleet-protocol`: OpenAPI 3.0.3 + pinned `oapi-codegen` (Go) + Zod (TS) + `jose`/`go-jose` JWS + 1 golden fixture | Merged (#55) |
| M2 | C3 | `apps/checkin`: `/v1/enroll` + `/v1/checkin` (`status = 'active'` check, Firewall no-challenge S7, `ota-paused`) | Merged (#57) & live at `https://checkin.bigappleconnect.com` (Neon `bac_checkin`, Blob OIDC, Flags, Firewall S7 live-verified) |
| M2 | C4 | `apps/fleet` (human admin dashboard, zero Trusted Sources) + `apps/ci` (machine-only CI Blob/register API with Trusted Sources, `canary` auto-rollout) | Merged (#58, #61, #62, #63) & live at `https://fleet.bigappleconnect.com` and `https://ci.bigappleconnect.com` (`S5`/`S8` verified live; `S1` & first real DB registration still open) |
| M2 | C5 | `apps/fleet-agent`: enroll, serialized check-in, reboot re-confirm, download/lock/spare-slot handling (S3), trial/commit/rollback, `vcgencmd` (S11) | Zero SQLite deps; hardware-independent half can run against live `checkin` before Pi 4 arrives (also verifies `S1`) |
| M3 | P1 | 15-minute rollout/alert/cleanup Schedule (`schedule/v1beta` private function): `stable` stage advance/halt, open-attempt expiry, `bundle_pruned_at` (column + offer check + retention exclusions), Resend alerts, spare-slot rollback | Pure PGlite-tested evaluator + private Schedule route (`canary` auto-rollout already shipped in C4; manual `good`, reason-aware `rolled_back` skip, stage cohort drift implemented) |
| M3 | P2 | Privacy copy updates (`apps/web`, `README`, `SECURITY`, `apps/box/README`) + public `stable` release list | Required before any box leaves the bench |

### Bench verification matrix (gate for B4 / C5 / P1)

- Good update -> `committed`.
- Unsigned or foreign-signed bundle -> refused before writing spare slot.
- Broken `self-check` -> immediate reboot -> `rolled_back` (`local_check_failed`), not re-offered.
- Broken networking -> 30-min timeout -> old slot checks in -> `rolled_back` (`checkin_failed_on_new`).
- Internet unplugged during trial -> 30-min timeout -> old slot also offline ->
  `inconclusive`, retries later and commits (3 retries -> `checkin_unreachable_max_retries`, halts rollout without marking `bad`).
- Power cut during download or trial -> recovers cleanly; failed download clears spare-slot record; 3 failed trials -> `rolled_back` (`trial_aborted_max_retries`).
- Hung boot / crashed agent -> watchdog or 45-min timer reverts to old slot.
- Release below `floor` -> rejected before writing to spare slot.
- Time sync (NTP) blocked during trial while HTTPS works -> behaves as unreachable, no false `committed`.
- Rollback rollout (`allow_downgrade`) -> `rollback` directive installs the older signed build and commits.
- Pre-reboot re-confirm returns `none` -> staged attempt dropped, no reboot.
- Spare slot already holds the offered verified build -> `reboot --spare` with no download.
- Full data partition -> clear hard-failure reason; decide whether it should count toward auto-`bad`.

## Spike findings (`F2`, recorded 2026-12-04)

| # | Question | Verified answer / adopted design | Remaining live/bench check |
|---|---|---|---|
| S1 | Private Blob `206 Partial Content` + `If-Match` for `rugix-ctrl`? | `rugix-ctrl` never sends `HEAD`; probes `GET Range: bytes=0-0` + `If-Match`, falls back to `200`. | **Still open** — verify live against a signed private Blob `GET` URL in `C5` / `B3`. |
| S2 | Bundle size (<512 MB Blob cache?), bake time, delta savings? | Pi OS Lite bundles likely ~470–650 MB; adopt `[install] auto-index = true` so factory-flashed boxes use deltas. | Measure exact `.rugixb` size, bake time, and delta ratio in B2/B3. |
| S3 | `rugix-ctrl-daemon` policy & download cancel? | Refuses override flags when `dangerously-insecure = false`; no cancel RPC. Adopt `2h15m` signed URL + 2h timeout + `flock` wait on `/run/rugix/update-lock` before clearing flag. | Verify lock release on bench in C5. |
| S4 | Pi 4 watchdog fallback on hung trial? | `tryboot` is one-shot; `bcm2835_wdt` max heartbeat 15.999 s. Adopt `kernel_watchdog_timeout=120`, `panic=10 bcm2835_wdt.nowayout=1`, `RuntimeWatchdogSec=14s`, `RebootWatchdogSec=30s`. | Fault-inject kernel/initramfs/systemd hangs on Pi 4 in B2/B4. |
| S5 | Vercel Trusted Sources + GitHub OIDC? | Trusted Sources is project-wide and strips `x-vercel-trusted-oidc-idp-token` before WAF/`proxy.ts`. Isolate CI routes in `apps/ci` (`ci.bigappleconnect.com`) with Trusted Sources (`aud`, `repository`, `repository_id`, `ref`, `workflow_ref`, `environment`, `to.slugs: ["production"]`) + route JWKS verification, leaving `apps/fleet` with **zero** Trusted Sources. | Verified live (2026-12-04, run `47415593819`): `fleet` returned `302` for both `aud` values; `ci` accepted OIDC + verified JWKS + `headPrivateBlob` (`400 IMAGE_NOT_FOUND`). |
| S6 | Neon Marketplace roles / OIDC? | Neon Vercel OIDC not shipped yet; Console/API roles get `neon_superuser`. Use static SQL `CREATE ROLE` + column-scoped grants for `bac_checkin` stored as Sensitive `DATABASE_URL`. | Provisioned (`big-apple-connect-fleet`) & live-verified as `bac_checkin` (2026-12-04); revisit when Neon ships OIDC. |
| S7 | Vercel Firewall blocking Go client? | Keep `apps/checkin` Bot Protection Off, Attack Mode Off, rate limits returning `429`/`deny` (never `challenge`), explicit `User-Agent`. | Verified live (2026-12-04) via Go `net/http` against `https://checkin.bigappleconnect.com` (`GET`/other -> `403`, `POST /v1/*` -> JSON `400`/`403`, zero challenge). |
| S8 | >100 MB multipart presigned upload to private Blob? | Confirmed in `@vercel/blob >= 2.4.0` (`uploadPresigned` + `handleUploadPresigned` over OIDC; attach `BLOB_WEBHOOK_PUBLIC_KEY`, omit `onUploadCompleted`, validate exact `pathname`, `allowOverwrite: false`). | Verified live (2026-12-04): 120 MiB (`125,829,120` B) multipart upload over OIDC succeeded in 3s. |
| S9 | Raspberry Pi OS distribution compliance? | Requires `core/sbom`, `packages.tsv`, `NOTICES` (`LICENCE.broadcom`), self-hosted exact matching GPL/LGPL sources for >=3 years, and written offer with shipped boxes. | Included in B2/B3. |
| S10 | Pre-install floor check in Rugix? | Signed `components/bac-os.toml` + `/run/rugix/components/bac-floor.toml` + `require-bundle-components = true` blocks below-floor installs before writing spare slot. Keep root `pre-commit` backup. | Verify rejection on bench in B4. |
| S11 | Pi 4 throttling flags without `vcgencmd`? | Kernel sysfs only exposes last-2s under-voltage; use `vcgencmd get_throttled` (or `/dev/vcio`) with `SupplementaryGroups=video` + thermal sysfs for CPU temp. | Verify on Pi 4 bench in C5. |

## Out of scope (v1)

- Local resident web UI / HTTPS (`box.local` QR flow) — separate design; reconcile its LAN IP/key model before shipping.
- Re-signing old `stable` bundles (`mode=resign` — revisit before the 2028 signer rotation if >1-year rollbacks are needed).
- Multi-admin auth (`Sign in with Vercel` — add if a second admin joins).
- Wi-Fi boxes, app-only Rugix bundles, verified boot / disk encryption, and collecting measurements.
- M-Lab randomized speed-test schedule (bring back before shipping boxes to homes).
