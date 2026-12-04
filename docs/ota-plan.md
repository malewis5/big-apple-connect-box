# OTA updates and fleet dashboard: design and plan

Status: M0 in progress on `feat/ota-m0`, 2026-12-04 (`F1` done; `F2` doc/source spikes recorded below with remaining live/bench checks called out; `F3` policy and runbook in `docs/ota-signing-policy.md`, awaiting offline CA ceremony and GitHub `fleet-signing` setup). Replaces the earlier ticket list.

Boxes we hand out sit in people's homes with nobody to maintain them. This
document designs two things for those boxes:

1. **Over-the-air (OTA) updates** that install themselves, prove the new
   system works, and go back to the old one when it doesn't.
2. **A private dashboard** to see every box, ship releases in stages and stop
   a bad one.

The cloud side runs entirely on Vercel. The box side uses
[Rugix](https://rugix.org) for A/B system updates.

- [Goals](#goals)
- [Decisions](#decisions)
- [Architecture](#architecture)
- [What each Vercel product does](#what-each-vercel-product-does)
- [Trust model](#trust-model)
- [The box](#the-box)
- [The update lifecycle](#the-update-lifecycle)
- [The device protocol](#the-device-protocol)
- [The control plane](#the-control-plane)
- [The release pipeline](#the-release-pipeline)
- [Privacy and public promises](#privacy-and-public-promises)
- [Milestones and tickets](#milestones-and-tickets)
- [Verify before building](#verify-before-building)
- [Out of scope](#out-of-scope)

## Goals

- A box never needs a visit because of software. A bad update reverts itself.
- An update never spoils a measurement. The box exists to measure the line;
  the updater works around the measurements, not the other way round.
- Only software built by this repository's CI from `main` can be installed,
  even if the dashboard, the database or the file store is compromised.
- The fleet service never receives measurements, and the code path that talks
  to it cannot read `scans.db`.
- No long-lived cloud credentials: no Vercel tokens in GitHub, no Blob or
  database passwords in environment variables where the platform offers an
  identity-based alternative.
- Sized for one maintainer and tens to a few hundred boxes.

## Decisions

| # | Decision | Choice | Why |
|---|---|---|---|
| D1 | Board | Raspberry Pi 4 Model B, Ethernet | It is the board the enclosure is modeled on (`design/box/build_box.py`). Rugix's `tryboot` flow supports Pi 4 and 5. |
| D2 | Unit of update | The whole system image, one version for everything | One artifact, one version, one tested combination. App-only updates are a later optimization. |
| D3 | Update engine | Rugix Ctrl (A/B slots, `tryboot`, state management, signed bundles, delta downloads) | Open source, built for exactly this, and it streams updates without scratch space. |
| D4 | Who can make an installable image | Only CI, with a signing certificate the box trusts | The dashboard chooses which signed release a box gets. It cannot create one. |
| D5 | Cloud shape | Two Vercel projects: a public device API and a protected admin app | Devices need a public endpoint; nothing else does. Each project gets only the access it needs. |
| D6 | Admin sign-in | Vercel Authentication on every deployment, plus Sign in with Vercel inside the app | No passwords to store. The first is a wall in front of the app; the second names who did what. |
| D7 | Device identity | An Ed25519 key made on the box; the box's id is a hash of the public key | Nothing secret is ever copied onto a box, and there is no id to assign or write back. |
| D8 | Rollout control | Our own state in Postgres, driven by a Vercel Workflow | Rollout state has to join releases, devices and attempts, and wait days between stages. |
| D9 | Self-installed program | Unchanged: no agent, nothing sent | The agent ships only in the image we flash. `install.sh` and the GitHub release files stay as they are. |
| D10 | Remote shell | None in production images | No SSH server is installed. A separate bench image has SSH for development. |

Considered and set aside: hosted fleet managers (Nexigon, Mender, Memfault,
balena). They would work, but they put a third party in the path to boxes in
people's homes, and this project's promise is that everything is open to
inspection.

## Architecture

```
            GitHub Actions (main)                        Admin (browser)
        build image, sign, attest                              |
                   | GitHub OIDC                               | Vercel Authentication
                   v                                           v  + Sign in with Vercel
        +------------------------------------------------------------------+
        | apps/fleet   fleet.bigappleconnect.com   (nothing public)        |
        |   dashboard, Server Actions, CI API, rollout Workflow, Schedules |
        +------------------------------------------------------------------+
               |                    |                         |
               v                    v                         v
        Vercel Blob (private)   Neon Postgres            Vercel Flags
        bundles and images      packages/fleet-db        ota-paused, intervals
               ^                    ^                         ^
               | signed GET URLs    | restricted role         |
        +------------------------------------------------------------------+
        | apps/checkin   checkin.bigappleconnect.com   (public, two routes)|
        |   POST /v1/enroll, POST /v1/checkin, Vercel Firewall in front    |
        +------------------------------------------------------------------+
                   ^                                   |
                   | Ed25519-signed HTTPS              | directive + bundle URL
                   |                                   v
        +------------------------------------------------------------------+
        | The box (Raspberry Pi 4, Rugix image)                            |
        |   measuring program   own user, owns scans.db                    |
        |   fleet-agent         own user, cannot see scans.db              |
        |   rugix-ctrl daemon   root; installs only signed bundles         |
        +------------------------------------------------------------------+
```

`fleet-agent` is a small Go program on the box, new in this plan. It checks
in with the fleet service, starts an update when told to, and decides
whether to keep it. It is not an AI agent, and it is unrelated to the AI
helper on the roadmap.

Repository layout:

```
apps/web/                 the public site (privacy copy changes only)
apps/fleet/               admin dashboard, CI API, workflows, schedules
apps/checkin/             device API
apps/box/                 the measuring program
apps/fleet-agent/         the agent (its own Go module, no SQLite dependency)
os/box/                   the Rugix Bakery project that builds the image
packages/fleet-db/        Drizzle schema, migrations, queries
packages/fleet-protocol/  request signing, payload schemas, shared test vectors
```

## What each Vercel product does

| Product | Job here |
|---|---|
| Next.js 16 (App Router) | Both apps, on the versions `apps/web` uses. The dashboard is Server Components with Server Actions for every change; there is no admin REST API. |
| Deployment Protection, Vercel Authentication, "All Deployments" | Puts all of `apps/fleet`, production included, behind a Vercel login. |
| Trusted Sources | Lets the GitHub Actions workflow through that wall with its own OIDC token (`x-vercel-trusted-oidc-idp-token`), pinned to `aud`, `repository`, `ref` (`refs/heads/main`), `workflow_ref`, `environment` (`fleet-signing`), and `to.slugs: ["production"]` via `PATCH /v9/projects/{idOrName}` (not `sub`, which changes for environment jobs; `PATCH` replaces `trustedSources` wholesale, so read-modify-write). CI mints a fresh OIDC token per API call and also sends `Authorization: Bearer <token>` so route-level JWT verification checks `iss`, custom `aud`, `repository_id`, `ref`, `workflow_ref`, and `environment` without depending on undocumented edge header pass-through. No bypass secret. |
| Sign in with Vercel | Identifies the admin inside the app. An allowlist of Vercel user ids decides who may act, and every change is recorded with that id. |
| Vercel Blob, private store | Holds update bundles and flashable images. CI uploads via `@vercel/blob >= 2.4.0` `uploadPresigned(..., { access: 'private', multipart: true })` against `handleUploadPresigned()` over OIDC (`BLOB_WEBHOOK_PUBLIC_KEY` attached, `onUploadCompleted` omitted); boxes download through signed `GET` URLs (`2h15m` TTL, aligned with the 2-hour download cap; `rugix-ctrl` never sends `HEAD`). S2 notes bundles may approach or exceed Blob's 512 MB CDN cache limit. |
| Vercel OIDC | How both apps reach Blob without stored keys. (Neon Vercel OIDC is not shipped yet; Neon uses Sensitive password-based connection strings until it lands.) |
| Neon Postgres (Marketplace) | All fleet state. Uses the Vercel-Managed Integration connected to `apps/fleet` (each preview deployment gets its own database branch), plus a SQL-created least-privilege role stored as a Vercel Sensitive `DATABASE_URL` on `apps/checkin`. |
| Vercel Workflow | Runs a staged rollout as one durable function: set a stage, sleep through the soak time, check health, wait for a human when halted. |
| Vercel Schedules | Runs idempotent private functions (no public URL; Schedules is Beta and function targets are not retried) on `apps/fleet` to mark boxes stale or offline, send alerts, and delete old check-ins and expired bundles. |
| Vercel Flags | `ota-paused`, a kill switch read on every check-in. It works from the Vercel dashboard even when our own dashboard or database is down. Also holds `checkin_interval_s` (clamped to `60`–`3600` seconds in both server and agent so a bad flag value cannot silence the fleet). |
| Vercel Firewall | In front of `apps/checkin`: only `POST /v1/*` (`403` otherwise), per-IP WAF rate limit using `429`/`deny` (never `challenge`), Bot Protection Off, Attack Mode never enabled (and excluded from team-level challenge rules), plus a per-device limit in code with `@vercel/firewall`. |
| Rolling Releases, Instant Rollback | `apps/checkin` is the fleet's only way in. New deployments of it take a fraction of traffic first. (Pro includes one project; this is the one.) |
| Vercel CI | Lint, test and build for the new apps and packages, tagged `ci` in `turbo.json` like the existing ones. |
| Observability, Runtime Logs | Structured logs keyed by device id; an alert on errors from `apps/checkin`. |

Deliberately not on Vercel:

- **Signing.** The signing key never touches the Vercel account, so taking
  over the dashboard does not grant the power to make an installable image.
- **Image builds.** Rugix Bakery needs a privileged container on an arm64
  machine. GitHub Actions has both.

## Trust model

| If this is compromised | They can | They cannot |
|---|---|---|
| The admin's Vercel account, `apps/fleet`, Postgres or Blob | Point boxes at any release CI has already signed; pause or stall updates; read box health | Install anything CI did not build from `main`; read measurements |
| `apps/checkin` | The same, plus see box IP addresses in transit | The same |
| The GitHub account or Actions workflow | Build, sign and publish an image using `OTA_SIGNER_KEY_PEM` and GitHub OIDC | Read measurements; hide an unauthorized build from the public repo and attestation log; forge the offline root CAs |
| A box's key | Send false health for that one box; halt an active rollout (one box) or, with a second distinct compromised box, mark a release `bad` | Install software on any box; spoof another box's identity or health |
| The signing key | Sign an image with any build number (Rugix has no CRL/OCSP, so bumping `floor` alone does not revoke it; recovery must drop the primary root via `root-backup.crt`, mark pre-recovery releases `bad` without re-signing them, and then raise `floor` to the recovery build once proven `good`). They still need the control plane to deliver it | - |
| The network between box and Vercel | Block updates | Alter one: bundles are verified block by block against the signature |

How that is enforced:

- **Signed bundles.** A dedicated offline primary root CA (10 years) issues an
  ECDSA P-256 signer certificate with the code-signing extended key usage
  (`extendedKeyUsage=codeSigning`), specified in `docs/ota-signing-policy.md`.
  A second, never-used offline backup root CA (`os/box/root-backup.crt` ->
  `/etc/rugix/root-backup.crt`, stored physically separate from the primary
  root) is pre-baked alongside `os/box/root.crt` -> `/etc/rugix/root.crt` and
  configured in `/etc/rugix/ctrl.toml`
  (`[signatures] roots = ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]`,
  plus `algorithms = ["ecdsa-p256"]` on Rugix Ctrl >= 1.5.1), enabling root
  failover and revocation of a compromised signer or lost primary root. CI
  signs each production bundle with `rugix-bundler signatures`. **Production
  only (hard invariant):** `box-image.yml` NEVER builds, signs, or attests
  `box-pi4-bench` images (which include SSH and stay local-only, unsigned or
  signed with a separate dev CA), so a compromised dashboard can never push an
  SSH image to home boxes. Because Rugix checks signer validity against the
  device's current clock, `docs/ota-signing-policy.md` sets a 3-year signer
  lifetime rotated every 2 years (12-month overlap) with a backdated
  `notBefore` (`2020-01-01`), a re-sign runbook for kept `stable` bundles, and
  an alert 60 days ahead of signer expiry.
- **The agent cannot choose its own trust.** It runs unprivileged with
  `SupplementaryGroups=rugix-daemon` and asks Rugix's root daemon
  (`core/rugix-ctrl-daemon`, socket `/run/rugix/ctrl.sock` owned
  `root:rugix-daemon`, mode `0660`) to install. That daemon enables only
  `system_commit` and `system_reboot` (leaving `dangerously_insecure`,
  `factory_reset` and `app_lifecycle` off), and is confirmed in Rugix's
  `daemon/policy.rs` to refuse `--bundle-hash`, `--root-cert`,
  `--insecure-skip-bundle-verification`, and `--skip-compatibility-check`
  from unprivileged callers (S3).
- **The signer key** is a secret (`OTA_SIGNER_KEY_PEM`, with public cert in
  variable `OTA_SIGNER_CERT_PEM`) of GitHub environment `fleet-signing` that
  only `main` can use; signing runs in its own non-privileged job separate
  from the privileged image bake, and all actions used in the signing and
  re-sign jobs are pinned by full commit SHA. This is the one long-lived
  secret in the design. Moving it into a cloud KMS, reached with GitHub OIDC
  through Rugix's external-signing path, is the planned hardening.
- **Downgrade floor.** Every image carries a build number and a `floor` in
  `/etc/bac-release`, a baked baseline floor requirement in
  `/etc/rugix/components/bac-floor-baseline.toml` (`bac.os >= <image-floor>`),
  and signed component metadata `components/bac-os.toml` (`id = "bac.os"`,
  `version = "<build>"`) in both `/usr/lib/rugix/components/` and the bundle
  header (packed via a custom Bakery bundle step before signing, since
  `core/bundle-rugix` does not yet copy `components/` automatically). The box
  stores the highest floor it has committed in root-owned
  `/var/lib/bac-ota/floor`. On **every committed boot** (not only first boot
  or `post-commit`), the root floor/boot unit atomically advances
  `/var/lib/bac-ota/floor` to `max(stored, image.floor)` and materializes
  `/run/rugix/components/bac-floor.toml` requiring `bac.os >= <floor>`.
  `rugix-ctrl-daemon.service` is ordered `After=` and `Requires=` this root
  floor unit so installs fail closed if the floor unit fails. With
  `[compatibility] require-bundle-components = true` in `/etc/rugix/ctrl.toml`
  (and `rugix-ctrl-daemon` refusing `--skip-compatibility-check`), Rugix
  rejects any bundle below the floor **before writing to the spare slot**
  (S10), closing the 45-minute temporary downgrade trial window. Before a
  spare-slot switch (`rugix-ctrl system reboot --spare`, which skips
  install-time compatibility checks), the agent also verifies that the locally
  recorded spare-slot build is `>= /var/lib/bac-ota/floor`; as a fast path,
  the agent skips offered releases whose server-reported build number is below
  the floor; and because Rugix's compatibility model is still marked
  experimental upstream, Rugix's root `system-commit/pre-commit` hook remains
  as defense-in-depth (check only — no side effects), while
  `system-commit/post-commit` advances `/var/lib/bac-ota/floor` and refreshes
  `/run/rugix/components/bac-floor.toml` immediately after the commit succeeds.
  Because a committed floor cannot be lowered remotely, `floor` is bumped only
  manually after a release is proven good (and set to the first home-ready
  release before handing out boxes); both CI and `apps/fleet` registration
  assert `floor <= build` and that `floor` references a release already marked
  `good` (or `0` / the initial home baseline).
- **Provenance in public.** Each bundle also gets a GitHub build attestation,
  like the release files do today.

## The box

### The image

Built with Rugix Bakery from `os/box/`, Raspberry Pi OS Lite (64-bit) as the
base, `rpi-tryboot` target.

- Two system slots (A and B) and one data partition. The system partitions
  are read-only; writes that nobody declared are thrown away at reboot.
- Declared persistent state, kept across updates:
  - `/var/lib/big-apple-connect-box` - `scans.db`
  - `/var/lib/bac-fleet` - the device key and agent state
  - `/var/lib/bac-ota` - root-owned committed floor (readable by `bac-fleet`;
    atomically advanced to `max(stored, image.floor)` on every committed boot
    by the root boot/floor unit and by the root `system-commit/post-commit`
    hook)
  - `/var/lib/systemd/timesync` - so the clock never restarts at the image's
    build date
- The Pi 4 bootloader update needed for `tryboot` (2023-05-11 or later) is
  included with Rugix's `core/rpi-include-firmware` recipe (note: it currently
  ships `pieeprom-2023-05-11.bin`, which enables `tryboot` but predates mid-2025
  Pi 4 EEPROM `BOOT_WATCHDOG_TIMEOUT` updates; S4 bench testing decides whether
  to bundle a newer EEPROM image).
- The hardware watchdog (`bcm2835_wdt`, max hardware heartbeat 15.999 s) is
  configured to cover both pre-systemd and post-systemd hangs so a hung trial
  boot resets the board and one-shot `tryboot` returns to the old system (S4):
  `config.txt` sets `kernel_watchdog_timeout=120` (`dtparam=watchdog=on` alone
  does not cover pre-systemd hangs), `cmdline.txt` sets
  `panic=10 bcm2835_wdt.nowayout=1`, and systemd sets `RuntimeWatchdogSec=14s`
  and `RebootWatchdogSec=30s`.
- `/etc/rugix/ctrl.toml` enables `[install] auto-index = true` (so the first
  OTA update from a factory-flashed SD card computes Slot A's block index and
  uses delta downloads instead of pulling a full bundle, per S2),
  `[compatibility] require-bundle-components = true` (S10), and
  `[signatures] roots = ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]`
  (plus `algorithms = ["ecdsa-p256"]` on Rugix Ctrl >= 1.5.1). A baseline
  floor file `/etc/rugix/components/bac-floor-baseline.toml`
  (`bac.os >= <image-floor>`) is baked into the image, and
  `rugix-ctrl-daemon.service` is ordered `After=` + `Requires=` the root
  boot/floor unit so installs fail closed if the floor unit fails.
- The measuring program's unit files are installed from `apps/box/deploy/`,
  unchanged from what `install.sh` uses (D9). Managed-image-only unit
  settings (`StateDirectoryMode=0700`, `--save-ok`) are layered on via
  systemd drop-ins in `os/box/`. Because `install.sh` does not run inside the
  image, `os/box/` enables `systemd-time-wait-sync.service`,
  `big-apple-connect-box.timer`, and `big-apple-connect-box-ping.timer`
  directly.
- `ca-certificates` is installed in the image so TLS and Rugix's OS trust
  store work cleanly.
- `/etc/bac-release` records the build number, version, commit, board and
  floor of the image.
- **Open-source and firmware compliance (S9):** each published release /
  flashed batch generates `sbom.spdx.json` and `sbom.cdx.json` (via Bakery
  `core/sbom`), `packages.tsv` (`dpkg-query` binary + source package versions),
  and `NOTICES` (`/usr/share/doc/*/copyright`, `LICENCE.broadcom`, Rugix and Go
  notices); archives and hosts exact matching GPL/LGPL source packages
  (`.dsc` + tarballs from Debian and `archive.raspberrypi.com`) for at least
  3 years; and ships a 3-year written source offer plus `LICENCE.broadcom`
  notice with every physical box.
- No SSH server, no password logins. A second system, `box-pi4-bench`, adds
  SSH with a key for the bench and is never built, signed, or attested by
  `box-image.yml` (local-only: unsigned or signed with a separate dev CA).

### Who can do what

| Runs as | What | Can write | Cannot |
|---|---|---|---|
| `big-apple-connect-box` | The measuring program and `self-check` | `/var/lib/big-apple-connect-box` (mode 0700 via `StateDirectoryMode=0700` on all three units) | Reach the agent's key; write `/run/bac` |
| `bac-fleet` (`SupplementaryGroups=rugix-daemon video`) | `fleet-agent` (started at boot; outbound HTTPS gated on clock sync) | `/var/lib/bac-fleet` (mode 0700), `/run/bac/download` (mode 0755, created by `tmpfiles.d`); talks to `/run/rugix/ctrl.sock` and `/dev/vcio` | See `/var/lib/big-apple-connect-box`; clear `/run/bac/trial`; become root |
| root | `rugix-ctrl daemon`, boot trial-guard unit, `pre-commit` / `post-commit` hooks | The spare slot, boot selection, `/run/bac/trial`, `/var/lib/bac-ota/floor` | Install an unsigned bundle |

"The agent never opens `scans.db`" is enforced four ways: separate Go module
(`apps/fleet-agent/` has no SQLite dependency), file permissions,
`InaccessiblePaths=` on the agent's units, and a CI check that the agent
binary links no SQLite package.

### Changes to the measuring program

- `big-apple-connect-box version` prints the version.
- `big-apple-connect-box self-check` opens the real database the way a scan
  does, applies migrations inside `BEGIN IMMEDIATE`, proves database
  writability (`BEGIN IMMEDIATE; ROLLBACK`), reads one row from each table,
  and exits 0. In the managed image it runs at boot as its own systemd oneshot
  unit (`big-apple-connect-box-self-check.service`,
  `User=big-apple-connect-box`, `StateDirectoryMode=0700`,
  `RemainAfterExit=yes`), so "ran this boot and passed" is simply
  `ActiveState=active`, readable via `systemctl show` with no `sudo`.
- `--save-ok` flag (passed only by the managed-image systemd drop-in, leaving
  manual CLI runs and `install.sh` unchanged): exit 0 when a speed test fails
  but is saved to `scans.db`, and exit 1 only when the program itself fails
  to run or save. That prevents measurement outcomes from leaking through
  unit status or `ExecMainStatus`.
- Update-in-progress flag files under `/run/bac` (world-readable directory
  created by `tmpfiles.d`, not `RuntimeDirectory=`, so restarting
  `fleet-agent` never wipes an active flag while the root daemon is still
  downloading):
  - `/run/bac/trial` — written at boot by a root oneshot unit whenever the
    system is running uncommitted, and removed first in
    `system-commit/post-commit` (and also cleaned up by the 45-minute root
    unit if the system is already committed, so a failed `post-commit` hook
    cannot leave it stuck). Because it is set before networking or clock
    sync, broken-networking trials are always flagged.
  - `/run/bac/download/updating` — written by `fleet-agent` while a download
    is active, ignored if its mtime is older than 3 hours (exceeding the
    2-hour download timeout cap).
  - If a scheduled speed test comes due while either flag is active,
    `big-apple-connect-box` skips that test cleanly and exits 0. That keeps
    `ProtectSystem=strict` and `TimeoutStartSec=3min` untouched and avoids
    running a speed test on top of a download or an uncommitted trial.
  - Each ping round (and `dns_lookups`) still runs and records
    `update_in_progress` when either flag is active, so pings or DNS checks
    taken during a download or a broken-networking trial boot cannot be
    mistaken for a real ISP outage in `scans.db`.

The speed test keeps its current schedule, on the hour and the half hour,
while we test. On slow home connections a large download can span more than
one slot; downloads are capped at 2 hours, stale download flags expire after
3 hours, and signed Blob URLs are valid for `2h15m`.

### The database rule

`scans.db` is on the data partition, so it does **not** go back when the
system does. The new program migrates it within a minute of the first boot,
before the update is committed. Therefore:

- Migrations only add. No renames, no drops, no changed meanings.
- Every release must run correctly against a database already migrated by
  the release after it. CI tests this with schema snapshots.

## The update lifecycle

One attempt, from the box's side:

1. **Offer.** A check-in answers with a release and an attempt id (with a
   `2h15m` signed `GET` Blob URL, tightly aligned with the 2-hour download
   timeout cap so an orphaned daemon download fails fast with `403` and
   releases `/run/rugix/update-lock` without needing a root cancel helper,
   per S3). The agent skips the offer right away if the server-reported build
   number is below the stored floor.
2. **Wait for a clear line.** The agent writes `/run/bac/download/updating`
   (mode `0644`) **first**, then waits for any speed test already running to
   finish. Writing first closes the race with a new test starting; any speed
   test that comes due before the download ends sees the flag and skips
   cleanly.
3. **Download and write.** With `/run/bac/download/updating` set, the agent
   clears any recorded spare-slot release metadata and runs
   `rugix-ctrl update install --reboot no --http-stall-timeout 60 --http-max-retries 5 <url>`
   with a 2-hour client timeout cap (treating `"another update is already in
   progress"` as transient backoff). Rugix checks signed component floor
   compatibility before writing, fetches only the blocks the box doesn't
   already have, and writes them to the spare slot. The running system is
   untouched. When the command finishes cleanly, the agent removes
   `/run/bac/download/updating`. After a 2-hour client timeout **or** an agent
   restart mid-download (because disconnecting from `rugix-ctrl-daemon` does
   not cancel an in-flight download, and `rugix-ctrl daemon info` reports
   static policy only, per S3), the agent waits for `/run/rugix/update-lock`
   to be released (checked via non-blocking `flock`, bounded by the `2h15m`
   signed URL expiry and 3h flag mtime expiry) before clearing
   `/run/bac/download/updating`.
4. **Reboot in a quiet moment.** Inside the reboot window the server gave
   (overnight for `stable`), right after a ping round finishes and not close
   to a speed test. The gap costs one or two ping rounds.
5. **Trial.** The box is now running the new system, uncommitted. Any reboot
   from here returns to the old one. At boot, a root oneshot unit (ordered
   before `rugix-ctrl-daemon.service` via `After=` + `Requires=`; the same
   unit that atomically advances `/var/lib/bac-ota/floor` to
   `max(stored, image.floor)` on every committed boot, materializes
   `/run/rugix/components/bac-floor.toml` for S10 pre-install floor
   enforcement, and arms the 45-minute trial deadline timer on an uncommitted
   boot) detects the uncommitted slot and writes `/run/bac/trial` so pings and
   DNS checks are flagged `update_in_progress` and speed tests skip even if
   networking or clock sync is broken.
6. **Verify.** `fleet-agent` starts at boot and runs a shared local-gate
   check script (dry-run mode) so it can distinguish "still waiting" (e.g.,
   first ping round has not finished yet, or a ping round is currently mid-run
   and systemd temporarily reset `ExecMainExitTimestampMonotonic`) from a hard
   failure (e.g., `self-check` failed). Once local gates pass and a signed
   check-in from the new system succeeds (outbound HTTPS waits for clock
   sync, bounded by the 30-minute trial timeout), `fleet-agent` asks Rugix to
   commit. Rugix's root `system-commit/pre-commit` hook runs the same gate
   script for real (check only, no side effects) so an unprivileged process
   cannot bypass it:
   - `/etc/bac-release`'s build number is not below `/var/lib/bac-ota/floor`;
   - `big-apple-connect-box-self-check.service` is `ActiveState=active`
     (`RemainAfterExit=yes`, run as `big-apple-connect-box`, no `sudo`);
   - at least one ping round has completed on this boot
     (`ExecMainExitTimestampMonotonic > 0` and `ExecMainStatus == 0`);
   - the timers are active and the data partition is mounted for real, not
     in memory.
   If `pre-commit` refuses and the dry-run script classifies the reason as
   "waiting" (for example, a ping round started mid-check), the agent retries
   within the 30-minute window rather than treating it as a permanent failure.
7. **Commit.** Only after the commit succeeds, Rugix's root
   `system-commit/post-commit` hook removes `/run/bac/trial` **first**,
   advances `/var/lib/bac-ota/floor` (if the new image's floor is higher), and
   refreshes `/run/rugix/components/bac-floor.toml`. The agent then records
   the previous release as verified in the spare slot and reports `committed`.

When verification does not pass:

- **A local check fails:** reboot at once. The old system comes back and
  reports `rolled_back` with the reason. The box will not try that release
  again.
- **Only the check-in fails:** keep trying for 30 minutes, then reboot. Back
  on the old system, try a check-in there:
  - it works: the new image broke networking. Report `rolled_back`.
  - it also fails: the home's internet is down. That is what these boxes are
    there to record, not a fault of the update. Report `inconclusive` later
    and retry with a growing delay, three times at most.
- **The agent itself is broken, the boot hangs, or power cuts during trial:**
  an independent root timer reboots any uncommitted system after 45 minutes
  (or clears `/run/bac/trial` if the system is already committed), and the
  hardware watchdog resets a hung boot. Because the old system cannot tell a
  power cut apart from an agent crash or boot hang on the first try, it
  reports `inconclusive` and retries with backoff up to three times; after
  three failed trials it reports `rolled_back` (reason
  `trial_aborted_max_retries`) and stops trying that release.

A reboot for an update is visible in the data as a new `boot_id` together
with a new `version` (which includes the build number, so even OS-only weekly
rebuilds change `version`) and the `update_in_progress` flag, so it can be
told apart from a power cut.

Going back after a commit: the previous system is still in the spare slot
unless a later download touched it. When the server offers a release that the
agent's local state confirms is cleanly sitting in the spare slot, the agent
first checks the locally recorded spare-slot build against
`/var/lib/bac-ota/floor` (since `rugix-ctrl system reboot --spare` skips
install-time compatibility checks; `pre-commit` still checks as
defense-in-depth). If it satisfies the floor, the agent switches slots and
verifies as above, with no download. Otherwise it skips the downgrade (or
downloads normally if the spare slot does not match the offered release).

Attempt states, mirrored on the server: `offered`, `downloading`, `staged`,
`trial`, then one of `committed`, `rolled_back`, `inconclusive`, `failed`
(download or install error) or `expired` (no word by the deadline).

## The device protocol

Two routes on `apps/checkin`, versioned in the path. `/v1` is never removed
while any box still speaks it.

### Signing

Every request carries `X-BAC-Device`, `X-BAC-Timestamp` (milliseconds) and
`X-BAC-Signature`, an Ed25519 signature over:

```
bac-fleet-v1\n<method>\n<path>\n<device id>\n<timestamp>\n<sha256 of body, hex>
```

For `POST /v1/checkin`, the server accepts a request when the device is
`active`, the timestamp is within 5 minutes of its own clock and strictly
greater than the last one it accepted from that device (enforced atomically
in Postgres), and the signature verifies against the device's stored public
key. For `POST /v1/enroll`, the server verifies the signature against the
`public_key` in the request body, confirms `X-BAC-Device` matches the hash of
that public key, checks the timestamp is within 5 minutes, and requires an
open, unused enrollment window. Bodies are capped at 16 KB. `fleet-agent`
sets an explicit `User-Agent` (`bac-fleet-agent/<version>`, per S7),
serializes all outbound requests through a single process/lock and generates
a fresh timestamp on retries so periodic and state-change check-ins cannot
race.

The same test vectors in `packages/fleet-protocol` are run by the TypeScript
server tests and the Go agent tests, so the two cannot drift apart.

Because the Pi has no clock battery, the speed test waits for
`time-sync.target`. `fleet-agent` starts at boot (so trial verification and
its 30-minute timeout still run even when a bad image breaks networking) and
gates only outbound HTTPS requests on `/run/systemd/timesync/synchronized`
(TLS itself rejects a stale clock before any application-level fallback could
run). A box whose home network blocks NTP surfaces as "enrolled but never
seen" or "offline" in the dashboard.

### `POST /v1/enroll`

Sent on first boot, signed with the new key: public key, board, image build.
It creates a pending enrollment row and is accepted only while an enrollment
window is open in the dashboard (backed by an `enrollment_windows` table with
a 10-minute expiry and a `pending_enrollments` table with unconditional
`UNIQUE(window_id)`, partial `UNIQUE(device_id)` / `UNIQUE(public_key)` on
`status = 'pending'`, and `status` in `pending`/`approved`/`rejected`, so
`apps/checkin`'s DB role atomically accepts at most one new box per window
while handling retries idempotently, and approving or rejecting a pending box
transitions `status` and closes `enrollment_windows.closed_at` rather than
deleting the row and making an unexpired window reusable). If no window is open
yet, the agent retries with backoff capped at 30 seconds (so a box never misses
a 10-minute enrollment window) until accepted and then persists its pending
enrolled state.

On the bench, boxes can be enrolled headlessly one at a time while the window
is open, or double-checked against the short key fingerprint shown on the HDMI
console when a monitor is attached. Once the local web UI (`box.local`,
reached via a QR code on the box) ships, it will display the same fingerprint
on the box's local status page too. The admin approves the pending box and
gives it a label; until approved, `POST /v1/checkin` returns `403` and the
agent backs off and retries. If the box was rejected (or receives a `403`
rejected/unknown response rather than pending approval), the agent allows
retrying `POST /v1/enroll` in a new enrollment window rather than staying stuck
forever.

### `POST /v1/checkin`

Every 15 minutes with random delay, and at once after each change of update
state.

Sent:

| Field | From |
|---|---|
| Build number, version, active slot, committed floor, update state, attempt id | `/etc/bac-release`, `/var/lib/bac-ota/floor`, `rugix-ctrl system info`, agent state |
| Uptime | `/proc/uptime` |
| Free space on the data partition, available memory | `statfs`, `/proc/meminfo` |
| CPU temperature, under-voltage and throttling flags | `/sys/class/thermal/thermal_zone0/temp`, `vcgencmd get_throttled` (or `/dev/vcio` mailbox ioctl) with `SupplementaryGroups=video` (S11 confirmed `rpi_volt` sysfs exposes only last-2s under-voltage) |
| For each unit: whether it last ran, when, and whether the *program* failed | `systemctl show` |
| Update events since the last check-in, each with its own id | agent state |

Never sent by the fleet agent: anything from `scans.db`, any measurement or
its outcome, the board's serial number, MAC addresses, or anything about the
home network. Requests stay strictly validated for privacy (no raw
`exit_status`, and update event `reason` values are restricted to short code
strings matching `^[a-z0-9_]{1,64}$`). (If the separate local HTTPS plan in
`PLAN-local-https.md` is built later, its LAN IP registration and device key
must be reconciled with this promise and identity model before shipping.)

Answered:

```json
{
  "checkin_interval_s": 900,
  "directive": {
    "action": "update",
    "attempt_id": "at_...",
    "release": { "build": 142, "version": "v0.0.4-17-g2d6b351+b142", "url": "https://...", "size_bytes": 412000000 },
    "reboot_window_utc": { "start": "07:00", "end": "10:00" }
  }
}
```

Both `apps/checkin` and `fleet-agent` clamp `checkin_interval_s` to
`60`–`3600` seconds so a bad flag value can never silence the fleet. Unlike
requests, responses are parsed forward-compatibly: unknown fields are ignored
and an unknown `directive.action` is treated as `none`, so `/v1` can evolve
without breaking deployed boxes.

The answer is protected by TLS only. That is enough: whatever URL it names,
the box installs it only if this project's CI signed it.

## The control plane

### Data model (`packages/fleet-db`)

| Table | Holds |
|---|---|
| `enrollment_windows` | id, opened by, expires at, closed at (admin-owned; `SELECT` for `apps/checkin`) |
| `pending_enrollments` | id, unique `window_id`, `device_id`, `public_key` (partial unique while `status = 'pending'`), board, initial build, `status` (`pending`/`approved`/`rejected`), `resolved_at`, `resolved_by`, created at (`SELECT`/`INSERT` for `apps/checkin` so retries are idempotent; `apps/fleet` transitions status and closes `enrollment_windows.closed_at` atomically rather than deleting rows, so a claimed window can never be reused) |
| `devices` | id, public key, label, status (`active`, `retired`), channel, pinned build, hold flag (admin-owned) |
| `device_runtime` | device id, active build/slot, committed floor, latest `HealthSnapshot` (JSON in `snake_case` matching `@bac/fleet-protocol`), last seen, `last_checkin_ts_ms` (written by `apps/checkin`) |
| `releases` | build number, board, version, commit, bundle and image paths, size, `bundle_file_sha256`, `bundle_header_hash` (`rugix-bundler hash`, invariant across re-signing), signer, signer expiry, attestation link, floor, status (`built`, `good`, `bad`) |
| `channels` | `canary` and `stable`, each with its current release and reboot window |
| `rollouts` | release, channel, stages, current stage, status, why it halted |
| `update_attempts` | device, release, rollout, state, timestamps for each step, reason |
| `device_events` | per-box timeline |
| `checkins` | one row per check-in, deleted after 30 days |
| `alerts` | open and resolved alerts |
| `audit_log` | who changed what, with before and after (append-only for `apps/fleet`: `SELECT`/`INSERT` only, no `UPDATE`/`DELETE`) |

`apps/checkin` connects with a least-privilege database role created via SQL
(`CREATE ROLE` + table-level `GRANT`s — **not** via the Neon Console or API,
which automatically grants `neon_superuser`) and stored as a Vercel Sensitive
`DATABASE_URL` on `apps/checkin` Production (S6; Neon Preview branches inherit
branch-scoped roles from the default branch). That role has table-level
`SELECT` on `enrollment_windows`, `devices`, `releases`, `channels` and
`rollouts`, `SELECT`/`INSERT` on `pending_enrollments`, and read/write on
`device_runtime`, `checkins`, `update_attempts` and `device_events`. On
`apps/fleet`, `audit_log` is append-only (`SELECT`/`INSERT` only, no
`UPDATE`/`DELETE`).

A label is an opaque code such as `BX-014`. Names, addresses and apartment
numbers do not go in this system.

### What a box is offered

On each check-in, in order:

1. `ota-paused` is on, or the box is on hold: nothing.
2. The box has a pinned build: that build.
3. The channel has an active rollout and the box is in its current stage:
   the rollout's release. A box's place in a rollout comes from a hash of
   its id and the rollout id, so it doesn't depend on who checks in first.
4. Otherwise: the channel's current release.

Nothing is offered when the box already runs it, when the release is marked
`bad`, when this box already rolled back from it, or when its build number is
below the box's floor.

### Rollouts

A rollout is one Vercel Workflow run.

- `canary` (bench boxes running `box-pi4` with the production roots and no
  SSH — never `box-pi4-bench`): starts by itself when CI registers a release,
  one stage, 100%.
- `stable`: started by hand from a release that has soaked on `canary`.
  Default stages: one named box, 10%, 50%, 100%, with a soak time after each.
- Between stages the workflow sleeps, then checks the gate. It halts when:
  - any box reports `rolled_back`;
  - a box that took the update has not checked in since, for longer than
    the soak time. A box that goes dark after an update is the worst case
    and gets the strictest rule;
  - too many attempts are `failed` or `expired`.
- A halted rollout alerts and waits for a person to resume or abort it.
  Non-network rollbacks (local-check failure or `trial_aborted_max_retries`)
  from **two distinct devices** mark the release `bad` everywhere
  (check-in-only rollbacks still halt the rollout for review, without
  auto-marking a release `bad` on flaky connections).
- "Roll back" in the dashboard is a new rollout to the previous release.

### Dashboard pages

| Page | Shows | Actions |
|---|---|---|
| Overview | Online, stale and offline counts; boxes per release; the active rollout; open alerts | Pause all updates |
| Boxes | Table with filters; per box: health, timeline, attempts | Change channel, pin, hold, relabel, retire |
| Enrollment | Pending boxes and their fingerprints | Open a window, approve, reject |
| Releases | Every build with its commit, floor, size, signer and attestation; where it is running | Start a rollout, mark bad, download the image to flash |
| Rollouts | Stage progress and every box's attempt | Pause, resume, abort |
| Audit log | Every change and who made it | - |

Online is a check-in within 45 minutes, stale within 24 hours, offline
beyond that. Offline often means the home's internet is down or the box is
unplugged, and the page says so.

### Alerts

An idempotent Vercel Schedule (private function target) every 15 minutes
opens and resolves alerts, and emails new ones through Resend, which
`apps/web` already uses: a box enrolled but never seen, a box offline for a
day, a box dark after an update, a halted rollout, low disk, under-voltage, a
program that keeps failing, a signer certificate approaching expiry (60 days
out, checking `min(signer_expires_at)` across both the latest release and all
kept `stable` releases), and no new image build in 14 days (catches GitHub
pausing scheduled workflows after 60 days without repo activity).

## The release pipeline

`.github/workflows/box-image.yml`, triggered on pushes to `main` that touch
`apps/box/**`, `apps/fleet-agent/**`, `packages/fleet-protocol/**` or
`os/box/**`, plus a weekly `schedule` (so Raspberry Pi OS security patches
ship even without code changes) and `workflow_dispatch`. **Hard invariant:**
`box-image.yml` NEVER builds, signs, or attests `box-pi4-bench` images, and
all actions in its signing and re-sign jobs are pinned by full commit SHA:

1. **Build & bake job (privileged arm64 runner):** test and build the
   measuring program and agent for `linux/arm64` with `main.version` set to
   `<git-describe>+b<build>` (so OS-only rebuilds still get a distinct
   version), bake the production `box-pi4` image and unsigned bundle with
   Rugix Bakery (packing signed component metadata `components/bac-os.toml`
   via a custom Bakery bundle step and baking
   `/etc/rugix/components/bac-floor-baseline.toml` for S10), and produce S9
   compliance artifacts (`core/sbom` SPDX/CycloneDX, `packages.tsv`,
   `NOTICES`, and exact matching GPL/LGPL source package archives). The build
   number is `BUILD_NUMBER_OFFSET + github.run_number` (offset defaults to
   `0` and can be raised if `github.run_number` ever resets; verified
   monotonically increasing by `apps/fleet`, while keeping the workflow
   filename stable). CI asserts `floor <= build` before baking, and `floor` is
   set to the first home-ready release before handing out boxes.
2. **Sign, attest & publish job (separate non-privileged job, GitHub
   environment `fleet-signing`, `main` only):** preflight that
   `OTA_SIGNER_CERT_PEM`'s public key matches `OTA_SIGNER_KEY_PEM` and chains
   to `os/box/root.crt`, verify the bundle's signed header identifies
   `box-pi4` (`bac.os`), sign the production bundle (never `box-pi4-bench`)
   using `OTA_SIGNER_KEY_PEM` (secret) and `OTA_SIGNER_CERT_PEM` (variable),
   verify the signature against `os/box/root.crt`, attest the bundle and image
   with `actions/attest` using a dedicated fresh-build predicate type
   (`https://bigappleconnect.com/attestations/ota-build/v1`), upload both
   files straight to private Blob via `@vercel/blob >= 2.4.0`
   `uploadPresigned(..., { access: 'private', multipart: true })` against
   `apps/fleet`'s `handleUploadPresigned()` endpoint (S8), and register the
   release. CI mints a **fresh GitHub OIDC token per API call** (never reusing
   one static 5-minute token across a long multipart upload and final
   registration), sending it in both `x-vercel-trusted-oidc-idp-token` (edge
   Trusted Sources) and `Authorization: Bearer <token>` (route-level JWKS
   verification and `sha` extraction, per S5); there is no Vercel token in
   GitHub.

On the `apps/fleet` side:

- Trusted Sources checks the token at the edge (pinned to `aud`, `repository`,
  `ref`, `workflow_ref`, `environment: ["fleet-signing"]`, and
  `to.slugs: ["production"]` via `PATCH /v9/projects/{idOrName}` — not `sub`,
  which uses the environment form for jobs in `fleet-signing`; read-modify-write
  because `PATCH` replaces the entire `trustedSources` map, per S5). Route-level
  JWT verification checks `Authorization: Bearer <token>` against GitHub's JWKS,
  enforcing `iss`, custom `aud`, `repository_id`, `ref`, `workflow_ref`, and
  `environment`, and takes the commit from its `sha` claim, not from the
  request.
- `handleUploadPresigned()` runs over Vercel OIDC (no `BLOB_READ_WRITE_TOKEN`),
  with `BLOB_WEBHOOK_PUBLIC_KEY` attached and `onUploadCompleted` omitted (S8).
  Because `handleUploadPresigned()` signs `body.payload.pathname`,
  `getSignedToken()` validates that `pathname` strictly matches the
  server-computed path (`bundles/pi4/142-2d6b351-<hash8>.rugixb`) and enforces
  `allowOverwrite: false` and `addRandomSuffix: false` (so retries after a
  partial upload never collide).
- Registering is idempotent per board and build number. The server confirms
  the file exists and its size before accepting, and enforces `floor <= build`
  plus that `floor` references a release already marked `good` (or `0` /
  initial home baseline).
- Re-signing a kept `stable` bundle runs as a `workflow_dispatch` mode
  (`mode=resign`, documented in `docs/ota-signing-policy.md`) of
  `box-image.yml` (so Trusted Sources still pins only one `workflow_ref`).
  The `resign` job preflights that `OTA_SIGNER_CERT_PEM` matches
  `OTA_SIGNER_KEY_PEM` and chains to `os/box/root.crt`, calls `apps/fleet`'s
  CI release-fetch route (R1) for metadata and a short-lived signed bundle
  download URL, and verifies the downloaded bundle independently of the
  control plane before signing:
  - parses `build` and `bac.os` / `box-pi4` identity from the bundle's own
    signed header (`components/bac-os.toml` / manifest) and confirms it
    matches `-f build` and `-f board` (not just the control-plane release
    hash);
  - runs `gh attestation verify` pinned to `box-image.yml` on `refs/heads/main`
    and the build attestation predicate type (plus `rugix-bundler signatures
    verify` against `os/box/root.crt` during proactive overlap rotation, so a
    compromised control plane cannot obtain a production signature on a
    substituted bundle even after signer expiry).
  After appending the new CMS signature, the job verifies the **newly added
  CMS entry independently** against `os/box/root.crt` (extracting and
  verifying the new CMS entry directly — or verifying past the old signer's
  `notAfter` — rather than relying solely on `rugix-bundler signatures verify`,
  which passes via the still-valid old signature during overlap), attests the
  re-signed bundle with a distinct re-sign predicate type
  (`https://bigappleconnect.com/attestations/ota-resign/v1`), uploads it with
  a fresh OIDC token, and calls a dedicated re-sign registration route (R1)
  that confirms `bundle_header_hash` matches the existing release while
  attaching the new `bundle_file_sha256`, rotated signer and updated signer
  expiry without colliding with the original commit `sha`.
- Concurrency is serialized without cancelling in-progress runs (GitHub keeps
  at most one pending run per concurrency group), so an older build can never
  land after a newer one.

The existing release-please flow and GitHub Release files are unchanged.
They remain the download for people who install the program themselves.

Old bundles are deleted by a Vercel Schedule: every release that was ever on
`stable` is kept, along with the last ten others.

## Privacy and public promises

Today the project says, in three places, that nothing is sent to it. A
managed box changes that for the people who receive one, and the words have
to change before the first box leaves the bench.

Two kinds of install, stated plainly everywhere:

- **The program you install yourself.** Unchanged. Nothing is sent to this
  project.
- **A box this project gives you.** It reports its own health to the project
  and receives software updates from it. It never sends measurements.

What must be said honestly:

- Check-in times are themselves a record of when the box was online. They
  are kept 30 days.
- The project can change the software on a managed box. The protection
  against misuse is that every release is built in public from this
  repository, signed, attested and listed.
- Vercel, as the host, sees the box's IP address on each request. The fleet
  database never stores it.

Files to change: `README.md` ("Your data"), the privacy page
(`apps/web/messages/en.json`, and `PAGE_UPDATED` in `app/site.ts`),
`SECURITY.md` (the fleet service, the image and the signing key come into
scope), `apps/box/README.md` ("Outside services"), and a printed notice that
goes in the box.

## Milestones and tickets

M1 and M2 mostly run side by side (only C5 waits for B2). Each ticket is one
pull request.

### M0 - Before anything ships

| Ticket | Deliverable | Done when |
|---|---|---|
| F1 | Clean branch from `main` (done: `feat/ota-m0` off `origin/main`, local `main` fast-forwarded, `v2` retired) | `git fetch` first (`origin/main` is ahead of the local ref and already contains `v2` via `#45`); start a clean branch from `origin/main`, carry over `docs/ota-plan.md`, and retire `v2`. |
| F2 | The spikes in [Verify before building](#verify-before-building) (doc/source research recorded below; live/bench checks called out for M1/R1) | Each has a written answer; this document is updated where one changes the design. |
| F3 | Signing CA and rotation policy (policy, OpenSSL configs, and runbook drafted and dry-run verified in `docs/ota-signing-policy.md`; offline CA ceremony and GitHub `fleet-signing` setup remaining) | Dedicated offline primary and cold backup root CAs (`root.crt`, `root-backup.crt`) generated with strong KDF (`scrypt`) and stored physically separate; signer cert issued with `extendedKeyUsage=codeSigning`, documented 3-year/overlapped lifetime, backdated `notBefore`, production-only signing rule (`box-image.yml` never builds/attests `box-pi4-bench`), and re-sign runbook for kept `stable` bundles; GitHub environment `fleet-signing` restricted to `main`. |

### M1 - A managed image, updated by hand on the bench

| Ticket | Deliverable | Depends on | Done when |
|---|---|---|---|
| B1 | Measuring program: `version`, `self-check` (migrates inside `BEGIN IMMEDIATE`, proves DB writability via `BEGIN IMMEDIATE; ROLLBACK`), `--save-ok` exit-0 flag, `/run/bac/trial` + `/run/bac/download/updating` (3h mtime expiry) skip and `update_in_progress` flag on pings and `dns_lookups` (keeping `apps/box/deploy/` unchanged for self-installers) (PR `#53` open, checks green) | F1 | `go test ./...` passes, including the schema-snapshot tests for the database rule; a speed test skips cleanly with exit 0 when either flag is active, and `--save-ok` exits 0 on saved failed tests. |
| B2 | `os/box/`: Bakery project for Pi 4 (`ca-certificates`, `/etc/rugix/ctrl.toml` with `roots = ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]`, `algorithms = ["ecdsa-p256"]`, `[install] auto-index = true`, and `[compatibility] require-bundle-components = true`, baked `/etc/rugix/components/bac-floor-baseline.toml`, custom Bakery bundle step packing `components/bac-os.toml`, watchdog config `kernel_watchdog_timeout=120` + `panic=10 bcm2835_wdt.nowayout=1` + `RuntimeWatchdogSec=14s`/`RebootWatchdogSec=30s`, enabled `systemd-time-wait-sync` + measuring timers, `tmpfiles.d` `/run/bac` + `/run/bac/download`, `StateDirectoryMode=0700` drop-ins on all three units, `--save-ok` drop-in, `self-check` oneshot unit with `RemainAfterExit=yes`, root boot floor/trial-guard unit advancing `/var/lib/bac-ota/floor` atomically to `max(stored, image.floor)` on every committed boot + materializing `/run/rugix/components/bac-floor.toml` + writing `/run/bac/trial` and arming the 45-min timer on uncommitted boots, `rugix-ctrl-daemon.service` ordered `After=` + `Requires=` the floor unit, `core/rugix-ctrl-daemon` with `system_commit` + `system_reboot` only, `core/sbom` + S9 notice/package manifests) | B1 | A flashed card boots; `scans.db` survives a reboot and an update; stray writes do not; no SSH; `rugix-ctrl system info` shows both slots; `/var/lib/bac-ota/floor` and `/run/rugix/components/bac-floor.toml` are populated on every committed boot; dummy bundle sign/verify passes with `rugix-bundler` before final roots are baked; first OTA uses delta blocks; S2 bake size/time and S4 watchdog matrix are measured on the bench. |
| B3 | `box-image.yml`: privileged bake job (production `box-pi4` only — NEVER builds/attests `box-pi4-bench`; incl. S9 SBOM/notices/source archive, `BUILD_NUMBER_OFFSET + github.run_number`, `floor <= build`), separate non-privileged sign/attest job (actions pinned by commit SHA, `OTA_SIGNER_KEY_PEM` secret + `OTA_SIGNER_CERT_PEM` var with key/cert/root preflight, distinct build vs re-sign attestation predicate types), `schedule` + `workflow_dispatch` (including `mode=resign` with signed-header `-f build`/`-f board` binding, mandatory `gh attestation verify`, and independent new-CMS-entry post-check) | B2, F3 | A merge or manual dispatch produces a signed production bundle, image, and S9 compliance artifacts; an unsigned or bench-signed bundle is refused on the bench box. |
| B4 | Bench runbook | B3 | By hand, from a laptop's web server: a good update commits; an uncommitted one falls back on reboot; a hung boot falls back through the watchdog (S4 four-point fault matrix); a bundle below the floor is rejected pre-install (S10). |

### M2 - See the fleet

| Ticket | Deliverable | Depends on | Done when |
|---|---|---|---|
| C1 | `packages/fleet-db`: schema (`enrollment_windows`, non-deleted `pending_enrollments` with unique `window_id` + `status` transitions closing the window atomically, `devices`, `device_runtime` with `snake_case` `HealthSnapshot`, `releases` with both `bundle_file_sha256` and `bundle_header_hash`, append-only `audit_log` with `SELECT`/`INSERT` only for `apps/fleet`, etc.), migrations, SQL-created least-privilege `apps/checkin` role with table-level grants (not Neon Console/API) (PR `#54` open) | - | Tests run against an in-process Postgres in Vercel CI. |
| C2 | `packages/fleet-protocol`: signing, strict request schemas (no `exit_status`, code-only `reason` `^[a-z0-9_]{1,64}$`), forward-compatible response parsing (ignore unknown fields, unknown `action` -> `none`), shared vectors (PR `#55` open) | - | TypeScript and Go tests pass on the same vector files. |
| C3 | `apps/fleet` scaffold: protection, sign-in, audit log, page shell | C1 | Signed out or not on the allowlist: no page and no action works. Every action writes an audit row. |
| C4 | `apps/checkin`: both routes, atomic single-box enrollment window (`enrollment_windows` + unique `window_id`), `checkin_interval_s` clamp (`60`–`3600`s), Firewall rules (`POST /v1/*` only, `429`/`deny` rate limit never `challenge`, Bot Protection/Attack Mode Off), limits, `ota-paused` | C1, C2 | Tests cover bad signatures, altered bodies, old and replayed timestamps, unknown and retired boxes, closed and already-used enrollment windows; Go client passes live WAF check (S7). |
| C5 | Agent (`apps/fleet-agent/`): started at boot (`SupplementaryGroups=rugix-daemon video`) with outbound HTTPS gated on clock sync, explicit `User-Agent` (`bac-fleet-agent/<version>`), `enroll` with retry backoff capped at 30s and re-enrollment allowed after `403`/rejection, serialized `checkin` with `checkin_interval_s` clamp (`60`–`3600`s) and forward-compatible response parsing, `vcgencmd get_throttled` (or `/dev/vcio` ioctl) + thermal sysfs CPU temp (S11), plus CI/Dependabot/Turbo wiring (`scripts/install-ci-tools.sh`, `.github/dependabot.yml`, `turbo.json`) | C2, B2 | A freshly flashed box appears as pending, is approved, and shows health. The agent module and binary have no SQLite dependency. |
| C6 | Dashboard: Enrollment, Boxes, Overview; idempotent alert Schedule (including signer expiry across latest + kept `stable` releases, and no release in 14 days) | C3, C4 | Unplugging the bench box raises an alert email; plugging it back resolves it. |
| C7 | Privacy and documentation changes | - | Merged before any box leaves the bench. |

### M3 - A release registry

| Ticket | Deliverable | Depends on | Done when |
|---|---|---|---|
| R1 | Private Blob store (`handleUploadPresigned` over OIDC with `BLOB_WEBHOOK_PUBLIC_KEY`, `onUploadCompleted` omitted, strict `pathname` validation + `allowOverwrite: false`), CI API behind Trusted Sources (`aud`, `repository`, `ref`, `workflow_ref`, `environment`, `to.slugs: ["production"]` pinned via read-modify-write `PATCH /v9/projects/{idOrName}`, route-level JWT verification via `Authorization: Bearer` checking `iss`, custom `aud`, `repository_id`, `ref`, `workflow_ref`, `environment`), release registration (`floor <= build` and `floor` marked `good` or `0`), CI release-fetch route (metadata + signed bundle download URL for `mode=resign`), and re-sign registration route verifying `bundle_header_hash` | C3 | Tests reject a token from another repository, branch or workflow. A fork's workflow gets nothing. Live smoke tests confirm S1 (`206` + `If-Match`), S5 (header/pinning), and S8 (`>100 MB` multipart presigned upload). |
| R2 | Pipeline uploads (`uploadPresigned` with `multipart: true`, hash-suffixed paths, fresh OIDC token per API call) and registers; Releases page | R1, B3 | A merge to `main` shows up as a release with its commit, floor, signer and attestation; the image can be downloaded to flash. No Vercel secret exists in GitHub. |

### M4 - The update loop

| Ticket | Deliverable | Depends on | Done when |
|---|---|---|---|
| O1 | Offer logic and attempts, in `apps/checkin` | R2, C4 | Tests cover pause, hold, pin, bad release, prior rollback and floor. |
| O2 | Agent: write `/run/bac/download/updating` before waiting for active speed test, wait for `/run/rugix/update-lock` release (non-blocking `flock` check) before clearing `/run/bac/download/updating` after both the `2h` download timeout and agent restarts (S3), `--http-stall-timeout 60 --http-max-retries 5` + `2h15m` signed `GET` URL, check locally recorded spare-slot build against `/var/lib/bac-ota/floor` before `--spare` switch, reboot in the window | O1, C5 | On the bench, a speed test due during a download or trial skips cleanly without failing its unit; ping and DNS rows carry the flag. |
| O3 | Agent `verify` + root `pre-commit` / `post-commit` hooks: shared gate script (`ExecMainExitTimestampMonotonic`, `self-check` active, retry on transient "waiting" refusal), `post-commit` clearing `/run/bac/trial` first then advancing floor and `/run/rugix/components/bac-floor.toml`, rollback reports, retry limits | O2 | The bench matrix below passes. |

The bench matrix for O3, each run end to end:

| Case | Expected |
|---|---|
| Good update | `committed`, dashboard shows the new build |
| Image whose `self-check` fails | Back on the old build, `rolled_back`, not offered again |
| Image with broken networking | Back after 30 minutes, `rolled_back` |
| Internet unplugged during the trial | Back after 30 minutes, `inconclusive`, retried later and commits |
| Power cut during the download | Old build keeps running; next attempt completes |
| Power cut during the trial | Old build comes back, `inconclusive`, retried and commits |
| Image whose agent crashes on start | Back after 45 minutes through the deadline timer; `inconclusive` until retry limit (3), then `rolled_back` (`trial_aborted_max_retries`) |
| Image that hangs at boot | Back through the watchdog; `inconclusive` until retry limit (3), then `rolled_back` (`trial_aborted_max_retries`) |
| Release below the floor | Never committed |

### M5 - Rollouts at fleet size

| Ticket | Deliverable | Depends on | Done when |
|---|---|---|---|
| P1 | Rollout workflow and page: stages, soak, gates, pause, resume, abort | O3 | A staged rollout over test boxes advances by itself and halts by itself when one box rolls back. |
| P2 | Automatic `canary` rollout; `stable` promotion; roll back through the spare slot | P1 | Rolling back to the previous release downloads nothing. |
| P3 | Mark-bad, retention and bundle cleanup | P1 | A release marked bad is never offered again; old bundles disappear from Blob. |
| P4 | Rolling Releases on `apps/checkin`; error alerting | C4 | A broken deployment of the device API reaches a fraction of boxes and is rolled back from the dashboard. |
| P5 | Public release log on bigappleconnect.com | R2 | Every release sent to `stable` is listed with its commit and attestation. |

## Verify before building

Each is a short experiment (F2). Doc and upstream-source verification is
recorded below (2026-12-04); items marked for live or bench verification are
executed during M1/R1 before boxes leave the bench.

| # | Question | Status and written answer (2026-12-04) | If the answer is no / fallback |
|---|---|---|---|
| S1 | Do signed `GET` URLs for a private Blob serve `206 Partial Content` with `Content-Range` and accept `If-Match` (strong ETag) for `rugix-ctrl update install` (`GET Range: bytes=0-0` probe + subsequent range fetches; confirmed `rugix-ctrl` never sends `HEAD`)? | `HEAD` non-issue confirmed in `rugix/rugix` (`http_source/mod.rs`): `rugix-ctrl` never sends `HEAD`, probes with `GET Range: bytes=0-0` (`Accept-Encoding: identity`), sends `If-Match` on subsequent ranges, and falls back to `200` streaming if ranges are unsupported. Issuing a `'get'`-only presigned URL is sufficient. **Remaining live smoke test (R1):** confirm private Blob presigned `GET` URLs return `206` + `Content-Range` and accept `If-Match` (including >512 MB origin path if S2 exceeds cache limit). | Stream via full `200` download, or use a public store with unguessable hash-suffixed paths. |
| S2 | How large is the bundle (does it stay under Blob's 512 MB cache limit?), how long does the bake take, and how much does a delta download save for a typical change? | **Needs actual bake measurement (B2/B3).** Upstream 64-bit Raspberry Pi OS Lite `.img.xz` is already 426.8 MiB (Bookworm) or 527.2 MiB (Trixie); per-64-KiB `casync-64` XZ bundles are estimated at ~470–600 MB (Bookworm) or ~580–700+ MB (Trixie), likely straddling/exceeding 512 MB. Rugix Ctrl 1.4 dynamic deltas save 30%–90% vs full compressed images, but factory-flashed SD slots need `[install] auto-index = true` in `/etc/rugix/ctrl.toml` (adopted). Native `ubuntu-24.04-arm` cold bake estimated ~3–8 min. Measure exact `.rugixb` size, bake time, and delta bytes (app-only + weekly OS rebuild via `rugix-bundler simulator`) in B2/B3. | Prune unused packages/firmware/docs, build minimal Debian arm64 + `core/rpi-debian-setup`, evaluate SquashFS (noting smaller delta ratio), or accept >512 MB origin-path delivery / bring app-only updates forward. |
| S3 | With `core/rugix-ctrl-daemon` (`system_commit = true`, `system_reboot = true`), does the unprivileged `bac-fleet` user get everything it needs (install, `--reboot no`, cancel a timed-out install, switch to spare, commit), AND does the daemon refuse `--bundle-hash`, `--root-cert`, `--insecure-skip-bundle-verification`, and `--skip-compatibility-check` from `bac-fleet`? | **Partial fallback adopted (verified in `rugix/rugix` + `rugix/rugix-bakery` source).** Confirmed: `/run/rugix/ctrl.sock` (`root:rugix-daemon`, `0660`; `bac-fleet` gets `SupplementaryGroups=rugix-daemon`), `--reboot no`, `system reboot --spare`, `system commit`, and refusal of all 4 override flags when `dangerously-insecure = false` (`daemon/policy.rs`). Gaps: no cancel RPC (client disconnect does not abort an in-flight daemon HTTP download) and `rugix-ctrl daemon info` does not report active-job state. **Adopted:** wait for `/run/rugix/update-lock` release (via non-blocking `flock`, bounded by 3h mtime expiry) before clearing `/run/bac/download/updating` after both the 2h client timeout and agent restarts, tighten signed URL TTL to `2h15m` (aligned with 2h cap) + `--http-stall-timeout 60 --http-max-retries 5`, and treat `"another update is already in progress"` as transient backoff. | If immediate cancel is ever needed, add a narrow root helper or polkit rule scoped strictly to restarting `rugix-ctrl-daemon.service`. |
| S4 | Does the Pi 4 watchdog reliably turn a hung trial boot into a fallback? | **Needs physical Pi 4 bench test (B2/B4).** Source-verified: `tryboot` is one-shot (cleared before Linux starts); `bcm2835_wdt` max hardware heartbeat is 15.999 s; `RuntimeWatchdogSec` alone does not cover pre-systemd hangs. **Adopted:** `config.txt` `kernel_watchdog_timeout=120`, `cmdline.txt` `panic=10 bcm2835_wdt.nowayout=1`, systemd `RuntimeWatchdogSec=14s` + `RebootWatchdogSec=30s`. Note: `core/rpi-include-firmware` bundles `pieeprom-2023-05-11.bin`, predating mid-2025 Pi 4 EEPROM `BOOT_WATCHDOG_TIMEOUT` updates. **Bench test:** fault-inject bad kernel/initramfs, kernel panic, pre-systemd hang, and post-systemd hang on Pi 4 and decide whether to ship a 2025/2026 EEPROM image. | Document a power cycle as the recovery for pre-kernel bootloader hangs; residents can do that. |
| S5 | Does Trusted Sources forward `x-vercel-trusted-oidc-idp-token` to the function, and can we pin `repository`, `ref` and `workflow_ref` via the Update Project API (not `sub`, since environment jobs change `sub`)? | **Claim pinning confirmed; header forwarding needs live smoke test (R1).** Confirmed via Vercel Trusted Sources & `PATCH /v9/projects/{idOrName}` docs: `trustedSources.oidcProviders["https://token.actions.githubusercontent.com"]` supports pinning `aud`, `repository`, `ref`, `workflow_ref`, `environment` (`fleet-signing`), and `to.slugs: ["production"]` in one rule without `sub` (note: `PATCH` replaces `trustedSources` wholesale — read-modify-write required). Edge forwarding of `x-vercel-trusted-oidc-idp-token` to Functions is undocumented. **Adopted:** CI mints a fresh OIDC token per API call and sends it in both `x-vercel-trusted-oidc-idp-token` (edge) and `Authorization: Bearer <token>` (route JWKS verification checking `iss`, custom `aud`, `repository_id`, `ref`, `workflow_ref`, `environment`, plus `sha` extraction). | Already mitigated by sending `Authorization: Bearer <token>` alongside `x-vercel-trusted-oidc-idp-token`. |
| S6 | Does Neon through the Marketplace offer identity-based credentials and two roles per database? | **Fallback adopted (confirmed via Neon Nov/Dec 2026 docs).** Neon Vercel OIDC is still on Neon's "What's coming" roadmap; both Marketplace integrations inject password-based `DATABASE_URL`/`PG*` (Sensitive env vars) using only the default owner role, and Neon Console/API roles automatically receive `neon_superuser`. **Adopted:** connect `apps/fleet` via the Vercel-Managed Integration (Preview Branching enabled), create the restricted `apps/checkin` role via SQL (`CREATE ROLE` + table-level `GRANT`s), and store its pooled `DATABASE_URL` as a Vercel Sensitive env var on `apps/checkin` Production. Revisit when Neon ships Vercel OIDC. | Integration-managed connection strings + SQL-provisioned least-privilege role (adopted). |
| S7 | Do any Firewall bot rules or challenges block the Go HTTP client? | **Confirmed (quick live post-deploy check in C4).** Bot Protection and AI Bots Managed Rulesets are Off by default and Attack Mode is manual, so defaults do not block Go `net/http`. However, enabling Bot Protection (`challenge`), Attack Mode, or any `challenge` WAF rule serves a JS Security Checkpoint that Go clients cannot solve. **Adopted:** keep `apps/checkin` as its own Vercel project with Bot Protection/AI Bots Off, Attack Mode never enabled (excluded from team challenge rules), WAF rate limits returning `429`/`deny` (never `challenge`), and explicit `User-Agent: bac-fleet-agent/<version>`. | Exempt `apps/checkin` from all challenge rules (adopted). |
| S8 | Does multipart presigned upload (`>100 MB`) from GitHub Actions to private Blob work cleanly via `@vercel/blob`? | **Confirmed in `@vercel/blob` `v2.9.0` source; needs live >100 MB smoke test (R1).** `uploadPresigned(pathname, fs.createReadStream(file), { access: 'private', multipart: true, handleUploadUrl, headers })` + `handleUploadPresigned()` works in Node 20+ over Vercel OIDC (no `BLOB_READ_WRITE_TOKEN`), streaming 8 MiB parts (8 concurrent, 128 MiB max RAM, retries, 5 TB max). **Adopted caveats:** attach `BLOB_WEBHOOK_PUBLIC_KEY` on `apps/fleet` (required by `handleUploadPresigned()`), omit `onUploadCompleted`, and strictly validate `pathname` inside `getSignedToken()` with `allowOverwrite: false` and `addRandomSuffix: false`. | Fall back to `createMultipartUploader`/`upload` with server-side `BLOB_READ_WRITE_TOKEN` on `apps/fleet` only (still never in GitHub). |
| S9 | What does distributing a Raspberry Pi OS image oblige us to publish (licenses, sources, a list of packages)? | **Confirmed (obligations adopted into B2/B3).** Physical pre-flashed SD cards + electronic OTA bundles trigger GPLv2/v3 Corresponding Source obligations (upstream Debian/RPi mirrors prune old versions and are insufficient; must self-host exact matching `.dsc` + source tarballs for >=3 years and include a 3-year written source offer with shipped boxes), LGPL notices/source, permissive/Apache NOTICE aggregation (`/usr/share/doc/*/copyright`, Go, Rugix), and `LICENCE.broadcom` reproduction. **Adopted:** Bakery `core/sbom` (`sbom.spdx.json`/`sbom.cdx.json`) + `packages.tsv` + `NOTICES` + archived matching source packages + 3-year written offer. | Already incorporated into B2/B3 release pipeline. |
| S10 | Can Rugix's experimental signed component metadata in bundle headers express and enforce "build >= floor" before installing to the spare slot? | **Confirmed (adopted as primary enforcement, keeping `pre-commit` backup).** `BundleHeader.components` is signed via `SignedMetadata.header_hash` and checked before writing to the spare slot. **Adopted:** pack `components/bac-os.toml` (`id = "bac.os"`, `version = "<build>"`) via a custom Bakery bundle step (since `core/bundle-rugix` does not yet copy `components/`), bake `/etc/rugix/components/bac-floor-baseline.toml` (`bac.os >= <image-floor>`), advance `/var/lib/bac-ota/floor` atomically to `max(stored, image.floor)` and materialize `/run/rugix/components/bac-floor.toml` on every committed boot and in `post-commit`, order `rugix-ctrl-daemon.service` `After=` + `Requires=` the floor unit, check spare-slot build against `/var/lib/bac-ota/floor` before `--spare` switch, and set `[compatibility] require-bundle-components = true` in `/etc/rugix/ctrl.toml`. Keep root `system-commit/pre-commit` as defense-in-depth while upstream marks compatibility checks experimental. | Rely on the root `system-commit/pre-commit` hook after boot (kept as defense-in-depth). |
| S11 | Does Raspberry Pi OS Lite on Pi 4 expose throttling flags via firmware sysfs without `vcgencmd`? | **Fallback adopted (confirmed in `rpi-6.12.y` kernel source).** `drivers/firmware/raspberrypi.c` has no `get_throttled` sysfs file, and `raspberrypi-hwmon`'s `/sys/class/hwmon/hwmonX/in0_lcrit_alarm` (`rpi_volt`) exposes only last-2s undervoltage (`BIT(16)`), omitting frequency capping, thermal throttling, soft temp limit, and boot-sticky history. **Adopted:** use `vcgencmd get_throttled` (or `/dev/vcio` mailbox ioctl) with `SupplementaryGroups=video` on `fleet-agent.service`, keeping `/sys/class/thermal/thermal_zone0/temp` for CPU temperature. Confirm sticky-bit behavior alongside `raspberrypi-hwmon` on Pi 4 bench. | `vcgencmd get_throttled` / `/dev/vcio` with `SupplementaryGroups=video` (adopted). |

## Out of scope

- The resident-facing local web UI and HTTPS setup (`PLAN-local-https.md`:
  `box.local`, reached via a QR code on the box). That is its own design;
  enrollment works headlessly (or via HDMI) now and will show the same
  fingerprint on `box.local` once that UI ships. Before shipping local HTTPS,
  reconcile its LAN IP registration and Ed25519 key with this plan's privacy
  promises and device identity.
- Wi-Fi boxes. Their network settings would need to persist across updates,
  and a mistake there strands a box.
- Updating only the program without a reboot (Rugix app bundles).
- M-Lab's randomized speed test schedule. The timer stays at every 30
  minutes for testing. Its own comment says to change this "before this runs
  on more than a test box", so it comes back before boxes go to homes.
- Rotating a box's key, and routine root-certificate replacement (beyond the
  pre-baked cold backup root). Both can be delivered later by an ordinary
  update.
- Verified boot and disk encryption.
- More than one admin role.
- Collecting measurements. If that ever happens it will be opt-in and a
  separate design, as the privacy page already promises.
