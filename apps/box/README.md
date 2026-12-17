# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to a monthly SQLite database. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
- [Activation and standalone use](#activation-and-standalone-use)
- [Systemd installation](#systemd-installation)
- [Mender deployment](#mender-deployment)
- [Fleet health](#fleet-health)
- [What a scan records](#what-a-scan-records)
- [The database](#the-database)
- [Verify a download](#verify-a-download)
- [Build from source](#build-from-source)
- [Releases](#releases)

## Usage

```sh
./big-apple-connect-box        # run one M-Lab NDT7 speed test and save it locally
./big-apple-connect-box ping   # save one round of pings, DNS lookups and HTTPS checks
./big-apple-connect-box upload # check activation, or upload PII-stripped measurements
./big-apple-connect-box health # print local health metrics if enabled; no network
./big-apple-connect-box version # print the build version, even before activation
```

Each invocation does one job and exits. Scheduling is handled by systemd timers
rather than a long-lived daemon. The speed scan, `ping` and `health` do
nothing until enabled as described below.

## Activation and standalone use

**Managed cards start inactive.** Install the provisioner's `upload.json` in
`/data/big-apple-connect-box`, owned by `big-apple-connect-box` with mode
`0600`. For manual runs the program looks in its current directory. Use the
original two fields only: `endpoint` (an HTTPS origin plus `/api/v1/ingest`)
and `ingest_token`. No QR, view or admin credential belongs on the box. HTTP
is allowed only on loopback for tests.

- Before activation there are no measurements, host snapshots, probes,
  database opens or creation, health metrics, uploads or heartbeats. Missing
  configuration is a no-op; malformed, linked or incorrectly permissioned
  configuration fails closed. Basic Mender operation continues independently.
- Only `upload` checks the server. It sends an empty `POST /api/v1/activation`
  to the same origin with the ingest token as a Bearer credential, without
  following redirects. `{"active":false}`, an error or an invalid reply leaves
  the box idle. The upload timer tries again on its next run.
- After the resident claims the box, HTTP 200 with `{"active":true}` lets the
  uploader create a fresh `measurements-…/` directory (`0700`) and atomically
  save `activation.json` (`0600`). Its HMAC binds that directory and endpoint
  to the token without storing the token again. Only then can the uploader
  send a heartbeat or data. The next scheduled scan and ping can run.
- Each subsequent command checks the file locally. Measurements continue
  offline across restarts; no network check is needed to start them. A new
  endpoint or token requires a new activation. Never clone an activated card
  or reuse credentials. Stop the timers and services before reprovisioning.
  Old directories and legacy flat databases, upload cursors and retries are
  left alone, **not** adopted by a new activation. Protect or archive old data
  separately before reassigning hardware. Do not roll back managed cards to
  builds without this gate: older builds can measure and upload flat files.

**Standalone, local-only:** to opt in on an unmanaged installation, create a
private `upload.json` containing only `{"local_only":true}` in a fresh data
folder (mode `0700`, config `0600`, owned by the account running the program).
This enables local tests and `health`, not activation checks or uploads. Tests
still use the network. The opt-in is refused if the managed package's inventory
wrapper or an activation marker is present. Missing or broken credentials never
select this mode. A standalone install alone does not enable measurement.

## Systemd installation

`deploy/install.sh` uses `/usr/lib/big-apple-connect-box` as the single source
of truth, links `/usr/bin/big-apple-connect-box`, `sysusers.d`, `tmpfiles.d`,
`sysctl.d`, and the six systemd unit files to it, creates one account
(`big-apple-connect-box`) that can't log in, and restarts the timers. When run
from another directory (such as an unpacked release archive), it stages the
files into `/usr/lib/big-apple-connect-box` first:

```sh
sudo sh install.sh
```

- `big-apple-connect-box.timer` runs a speed test at random times, six hours
  apart on average, as M-Lab asks of unattended clients. The test waits for
  the network and for the clock to be set.
- `big-apple-connect-box-ping.timer` runs pings, DNS lookups and HTTPS checks
  every minute from 30 seconds after boot. It does not wait for a network
  connection or a synchronized clock.
- `big-apple-connect-box-upload.timer` first runs 15 seconds after boot and
  then every 5 minutes (up to 10 seconds of jitter, after network-online).
  It checks activation until claimed. Once active, it uploads only structured
  measurements (timestamps, numbers, booleans, ephemeral `boot_id`, build
  `version`, and closed enums) — omitting
  `ClientIP`, M-Lab UUIDs, `ServerIP`, `ServerFQDN`, `interface`,
  `nameservers`, and all free-text `error`/`output` fields — and tracks
  progress in `upload-state.json` alongside the active databases.
  If the server rejects a batch with HTTP 400, 413 or 422, the uploader
  splits it to isolate bad rows. It saves outstanding SQLite row ranges in
  `upload-state.json` together with the new cursors. Later runs process fresh
  data first, then retry up to four earlier ranges in rotation. Splitting is
  capped at 11 splits per run, so a range may contain more than one row.
  Pending retries cause a nonzero exit even if the heartbeat succeeds. The
  original rows stay in SQLite until normal monthly retention removes them.
  A network, authentication or server failure stops the run without skipping
  the affected batch. The ingest API ignores duplicates.
- Re-running `install.sh` preserves [the databases](#the-database), activation
  and upload state.

## Mender deployment

On managed boxes, updates are delivered via the Mender `directory` Update
Module (`big-apple-connect-box_<tag>_raspberrypi5.mender`):

- **Staged payload and install:** each `.mender` artifact unpacks the
  `big-apple-connect-box` binary and `deploy/` files directly into
  `/usr/lib/big-apple-connect-box`. The `ArtifactInstall_Leave_00_install`
  state script then runs `/usr/lib/big-apple-connect-box/install.sh` to wire
  symlinks for `/usr/bin/big-apple-connect-box`, the six systemd
  units (`big-apple-connect-box.{service,timer}`,
  `big-apple-connect-box-ping.{service,timer}`, and
  `big-apple-connect-box-upload.{service,timer}`), `sysusers.d`, `tmpfiles.d`,
  and `sysctl.d`, prune any symlinks from removed units, and restart the timers.
- **Rollback:** if an upgrade rolls back, Mender restores the previous
  `/usr/lib/big-apple-connect-box` directory and the
  `ArtifactRollback_Leave_00_restore` state script re-runs
  `/usr/lib/big-apple-connect-box/install.sh` to restore the previous links and
  prune any units added by the failed release. On a failed first deploy, the
  rollback script stops any started timers and removes its links while leaving
  `/data/big-apple-connect-box` untouched.
- **Persistent data:** all three services run with
  `WorkingDirectory=/data/big-apple-connect-box` and
  `ReadWritePaths=/data/big-apple-connect-box` (created with mode `0700` and
  recursively chowned via `Z` in `deploy/tmpfiles.conf`), so monthly SQLite
  databases stay on `/data` and remain accessible across app updates,
  rollbacks, and reinstallation after a Mender A/B OS update.
- **Artifact signature verification:** the release workflow signs every
  `.mender` artifact with an ECDSA P-256 key (`MENDER_ARTIFACT_SIGNING_KEY`)
  and verifies it against the public key at
  [`scripts/mender/artifact-verify-key.pem`](scripts/mender/artifact-verify-key.pem).
  On a managed Pi, install that public key at
  `/etc/mender/artifact-verify-key.pem` (`0644`, owned by `root:root`), add
  `"ArtifactVerifyKeys": ["/etc/mender/artifact-verify-key.pem"]` to
  `/etc/mender/mender.conf`, and restart `mender-updated` so the box refuses
  unsigned or tampered updates.
- **Resident hardening (no remote shell):** disable Mender Connect /
  Troubleshoot at every layer so Mender can only deliver signed updates:
  1. **Hosted Mender account:** keep the Troubleshoot add-on disabled (it is
     what enables Remote Terminal, File Transfer, and Port Forward on the
     server side).
  2. **Golden image (`mender-convert`):** keep
     `MENDER_ADDON_CONNECT_INSTALL="n"` (or install only `mender-client4`
     without `mender-connect` if provisioning with APT).
  3. **On the Pi itself:** purge the package if present
     (`sudo apt-get purge -y mender-connect`) and mask the unit
     (`sudo systemctl mask mender-connect.service`). Combined with
     `ArtifactVerifyKeys`, a compromised Mender account can neither open a
     shell nor push an unsigned update to re-install it.

## Fleet health

`health` checks `upload.json` and activation locally before reading monthly
databases in read-only mode and inspecting upload state. It prints fixed
`key=integer` lines without identifiers, addresses, timestamps, measurement
values or error text. It makes no network
requests and does not change what the resident API receives. On managed boxes,
Mender picks up the wrapper during its existing
[inventory poll](https://docs.mender.io/client-installation/inventory).

The signed application update includes `deploy/mender-inventory-bac-health`.
The installer links it into `/usr/share/mender/inventory` and leaves existing
manual inventory scripts alone. Before deployment, check for manual copies:
older wrappers can still measure free space even when `health` is silent.
Rolling back to a release without the wrapper removes only the package's link.
No separate artifact or timer is needed.

For a managed first boot from the verified release archive, run
`sudo sh install.sh --mender`. The normal `sudo sh install.sh` from an unpacked
archive is standalone: it does not install the wrapper, even on a base image
with Mender installed. Neither command enrolls a device in Mender.

The wrapper uses `runuser` to run `health` as `big-apple-connect-box` in
`/data/big-apple-connect-box`, with a 12-second timeout. Only a successful,
nonempty snapshot enables the GNU `df` free-space check and the following
`bac_*` inventory, including `bac_health_available=1`. An inactive box or
failed command emits nothing and skips `df`. Check the latest Mender report;
`-1` means unknown.

| Attribute | Meaning at collection time |
| --- | --- |
| `bac_measurement_age_min` | Minutes since the latest recorded attempt (including failures). Checks the last insertion in each table of each readable month, using scan completion or ping/DNS round start. |
| `bac_data_upload_age_min` | Minutes since the uploader last saved a successful non-empty batch. Heartbeats don't count. Unknown until a data upload with this version, including when upload is disabled on a new box. |
| `bac_new_scans`, `bac_new_rounds` | Scans and whole ping/DNS/HTTPS rounds awaiting initial processing past the saved cursors. No state file means all rows; unreadable state means unknown. |
| `bac_deferred_batches` | Outstanding rejected batches if a deferred queue exists in upload state, otherwise zero. Separate from new rows. |
| `bac_unreadable_dbs` | Months that failed a query, not a full integrity check. Counts and ages cover readable months only; all unreadable means unknown row counts. |
| `bac_clock_synchronized` | `1` if the systemd time-sync marker is readable, `0` otherwise. This doesn't measure clock accuracy. |
| `bac_cpu_temp_c`, `bac_free_mib` | Pi thermal zone 0 in whole °C (0–150) and available MiB on the data filesystem (capped at 1,000,000). |

Ages cap at 30 days, counts at 10,000. Ignore ages if the clock is wrong;
future or invalid timestamps are skipped. The queries can race a write, prune
or upload; this is a snapshot, not proof of delivery or internet service.
With normal timers, investigate measurements older than 5 minutes or data
uploads older than 15 minutes with a growing backlog on a configured box.
Check Mender's own last check-in first: an offline device can't refresh these
values. Previously reported metrics can be stale; absence of a new snapshot
is not evidence of a healthy box.

Deploy to one bench Pi first. Before claiming, check the application version
and confirm there is no `bac_*` snapshot. Claim the box and wait for a fresh
inventory report. Verify `bac_health_available=1`, recent measurement
and data upload ages, and a draining backlog. Sign in to the owning account and confirm new results appear on the dashboard before expanding the rollout.
Recheck inventory after OS updates. A rollback does not erase past reports.

## What a scan records

### Speed tests (`scans`)

Each run records:

- Start and completion timestamps (UTC, millisecond precision), build version,
  pass/fail status, and any error message. A test passes only when both download
  and upload run for at least 9 seconds (M-Lab's own completeness threshold).
- M-Lab NDT7 summary fields: `ServerFQDN`, `ServerIP`, `ClientIP`,
  `DownloadUUID`, `DownloadThroughput` (Mbit/s), `DownloadLatency` (ms),
  `DownloadRetransmission` (%), `UploadUUID`, `UploadThroughput` (Mbit/s), and
  `UploadLatency` (ms). Unset values are stored as `NULL`, never `0`.
- Box link metadata from the default route in `/proc/net/route` and `/sys/class/net/<iface>`:
  `interface` (e.g. `eth0`, `wlan0`), `link_type` (`ethernet`, `wifi`, or Linux
  `DEVTYPE`), and `link_speed_mbps` (negotiated Ethernet speed in Mbit/s, such
  as `1000` or `100`).

### Minute-by-minute pings, DNS lookups and HTTPS checks

Each `ping` round reads the box state once — `clock_synchronized`
(`/run/systemd/timesync/synchronized`), box wall clock (`at`), kernel `boot_id`
(`/proc/sys/kernel/random/boot_id`), and kernel `uptime` (`/proc/uptime`) — then:

1. Sends a burst of five pings each to the default gateway (when present),
   `1.1.1.1` and `8.8.8.8`, with a 2-second timeout per packet. The program
   sends the pings itself and times the replies; it runs no `ping` command.
   It needs no privilege where the kernel's `net.ipv4.ping_group_range`
   covers its group, as it does on Raspberry Pi OS.
2. Looks up `cloudflare.com` and `google.com` (2-second timeout each) through
   the box's configured DNS resolver (`/etc/resolv.conf`), recording the
   configured `nameservers`, outcome and duration.
3. In parallel with those measurements, makes one IPv4 HTTPS GET each to
   [Cloudflare](https://cp.cloudflare.com/generate_204) and
   [Google](https://connectivitycheck.gstatic.com/generate_204). Each check
   uses a fresh connection, verifies the certificate and has a 4-second
   deadline. It expects `204 No Content` and never follows a redirect.
4. Saves the observations together in one SQLite transaction.

`https_checks` records the target label, offset from round start, DNS, TCP
and TLS durations, time to first response byte (including setup), total time
through response headers, HTTP status, failure stage and whether the check
timed out. Times are in microseconds. A missing timing is `NULL`, not zero.
An unset clock can cause certificate verification to fail. Check the round's
`clock_synchronized` flag before interpreting a TLS failure.

These requests run on activated boxes and in standalone local-only mode,
never on unclaimed managed boxes. Each endpoint sees an ordinary incoming
connection, including the source IP. The box does not
record response content, headers, certificates, addresses or error messages
for these checks. They do not affect the dashboard's connectivity score.

## The database

Each UTC month has its own `scans-YYYY-MM.db`. On a managed box, look in
`/data/big-apple-connect-box/` under the `data_dir` named in `activation.json`.
Standalone mode writes directly in the working directory. SQLite uses a
write-ahead log.
Once the clock is synchronized, measurements remove files for months older
than 12 months, but always keep the 13 newest monthly databases in case the
clock jumped forward.
Before clock sync, new measurements go in the newest existing monthly database,
keeping their original (unsynchronized) timestamps.

Stored rows hold only raw observations — no derived outage conclusions. Using
`boot_id`, `uptime`, and `clock_synchronized`, queries can reconstruct exact
timestamps even for rounds saved before NTP synchronized after a reboot, and
separate four states:

1. Box powered off / rebooted (gap between `boot_id` sessions)
2. Router unreachable (home cable or router issue)
3. Router answered, internet silent (ISP outage)
4. Internet answered, DNS failed (resolver outage)

See `reason_test.go` for the reference SQL queries verifying each case.

### Updates and rollback

No migration command or install hook is needed. After an update, the first
scan or ping to open a month for writing applies that file's pending migrations
before measuring. Concurrent writers take turns and recheck the journal under
`BEGIN IMMEDIATE`. Schema changes and their `schema_migrations` entries commit
together. If a step fails, the run stops and the next writable open retries.
An up-to-date file needs no schema writes. Upload and health reads never
migrate historical files, including months without HTTPS checks.

`PRAGMA user_version` stays at `1` so v0.2.7 and v0.2.8 can still read and
write after rollback. Migration 1 creates `https_checks` if absent or keeps
v0.2.8's existing table and rows. It doesn't backfill observations, change
row IDs or the shard generation, or reset upload cursors. Rollback leaves
additions in place. For future compatible changes, append an additive step
to `migrations` in `store_migrate.go`; don't renumber steps or change the
v1 baseline. Older writers must still work and readers must handle months
that haven't been upgraded.

A nonempty unversioned (pre-v1) file isn't converted. To start a fresh month,
stop the box timers and services, move the database and any matching `-wal`
and `-shm` files to an archive outside the data directory, then restart the timers.
Keep the archive for recovery; don't relabel it as v1. Unknown schema versions
and unsupported migration journals also block writes. Use a compatible build
rather than editing version markers.

## Verify a download

Each [release](https://github.com/malewis5/big-apple-connect-box/releases)
includes `checksums.txt`, the SHA-256 sum of every file. Download it and look
up your file's sum in it:

```sh
curl -L -O https://github.com/malewis5/big-apple-connect-box/releases/latest/download/checksums.txt
grep "$(sha256sum big-apple-connect-box_linux_arm64.tar.gz | cut -d' ' -f1)" checksums.txt
```

Each file also has a GitHub build attestation proving it was built by this
repository's release workflow, on `main`, from a specific commit:

```sh
gh attestation verify big-apple-connect-box_linux_arm64.tar.gz \
  --repo malewis5/big-apple-connect-box \
  --signer-workflow malewis5/big-apple-connect-box/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

## Build from source

With [Go](https://go.dev):

```sh
cd apps/box
go test ./...
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o bin/big-apple-connect-box .
```

The program uses these external Go modules:

- [`ndt7-client-go`](https://github.com/m-lab/ndt7-client-go): M-Lab's NDT7
  client, for the speed test.
- [`modernc.org/sqlite`](https://modernc.org/sqlite): pure-Go SQLite.
- [`golang.org/x/net`](https://pkg.go.dev/golang.org/x/net): sends the pings.
- [`x509roots/fallback`](https://pkg.go.dev/golang.org/x/crypto/x509roots/fallback): trusted roots when there is no system certificate pool.

## Releases

Every version and its changes are in [CHANGELOG.md](../../CHANGELOG.md).

[release-please](https://github.com/googleapis/release-please) opens a PR
with the next version and changelog. Merging the release PR on `main` creates
the version tag and a draft GitHub Release. The release workflow tests and
builds the tagged commit, packages the binaries and systemd files, and
generates checksums and third-party notices.

The publish job verifies the checksums, generates the GitHub build attestation,
uploads the release assets (including the `directory` Update Module `.mender`
artifact for `raspberrypi5`) to the draft, publishes it, and uploads the
`.mender` artifact to Hosted Mender. If a build or upload fails, use
**Re-run failed jobs** on the original Actions run to finish the draft.

Published releases are
[immutable](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).
Verify a downloaded archive with
`gh release verify-asset TAG ARCHIVE --repo malewis5/big-apple-connect-box`.
