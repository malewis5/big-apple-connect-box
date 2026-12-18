# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to a monthly SQLite database. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
- [Local measurements and uploads](#local-measurements-and-uploads)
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
./big-apple-connect-box upload # check sharing permission and send eligible results
./big-apple-connect-box coordinate # managed service: schedule activation, speed tests and uploads
./big-apple-connect-box health # print local health metrics without using the network
./big-apple-connect-box inventory # check permission before reporting health to Mender
./big-apple-connect-box version # print the build version
```

Only `coordinate` stays running. Systemd starts it for configured boxes;
the other commands do one job and exit.

## Local measurements and uploads

All boxes run local connectivity checks before a claim, during a pause and
during outages. Standalone installations need no configuration and run speed
tests on a randomized timer. On a provisioned card the coordinator owns speed
tests and uploads instead. Mender enrollment is independent.

For managed cards, install the provisioner’s `upload.json` in
`/data/big-apple-connect-box`, owned by `big-apple-connect-box` with mode
`0600`. For manual runs the program looks in its working directory. The file
contains only `endpoint` (an HTTPS origin plus `/api/v1/ingest`) and
`ingest_token`. HTTP is allowed only on loopback for tests. Use a fresh card
and identity for each resident. Never copy a Claim Key or account details to the Pi.

Each `upload` run sends an empty [upload policy request](../web/db/API.md#post-apiv1upload-policy)
with the ingest token. Unless the server confirms sharing and returns an
`upload_since` timestamp, the box sends neither data nor a heartbeat. There's
no cached policy. Only rounds and scans that started at or after that
boundary with a synchronized clock qualify, including on retries. Other
results stay local. An outage can delay eligible uploads, but resuming sharing
starts a new window even if the Pi missed the entire pause.

### Managed lifecycle

1. **Setup** installs the software and identity, cleans up the boot partition
   and starts `big-apple-connect-box-upload.service`. If you add `upload.json`
   manually after installation, start that service yourself.
2. **Awaiting activation** checks the upload policy immediately, then every
   15 seconds for the first 10 minutes of service uptime and every minute
   thereafter. There is no deadline to claim. Only a positive response, a
   synchronized clock and a start time inside the consent window allow the
   first automatic speed test. The service sends a heartbeat first.
3. **Active** runs one speed test, saves the result locally, then checks
   sharing again and uploads eligible results. It normally uploads every
   five minutes and after each test. Tests continue locally during a pause or
   outage. Resuming sharing does not trigger another initial test.

`scan-schedule.json` in the data directory holds only an identity fingerprint
and the next test time. Before spending bandwidth the coordinator reserves a
cooldown in case of interruption. After an attempt it draws a new interval
of 36 minutes to 11 hours 24 minutes (six hours on average). On restart it
resumes that schedule, not a catch-up queue. When upgrading from an older
release or recovering a missing schedule, it checks local scan history after
confirming sharing to avoid repeating a recent test. No schedule entry grants
permission to upload. The plain command without arguments remains a manual
speed test; it does not consult or advance the automatic schedule.

## Systemd installation

`deploy/install.sh` uses `/usr/lib/big-apple-connect-box` as the single source
of truth, links `/usr/bin/big-apple-connect-box`, `sysusers.d`, `tmpfiles.d`,
`sysctl.d`, and the five systemd unit files to it, creates one account
(`big-apple-connect-box`) that can't log in, and restarts the coordinator
and timers. When run from another directory (such as an unpacked release
archive), it stages the files into `/usr/lib/big-apple-connect-box` first:

```sh
sudo sh install.sh
```

- `big-apple-connect-box.timer` runs standalone speed tests at random times, six hours
  apart on average, as M-Lab asks of unattended clients. The test waits for
  the network and for the clock to be set.
- `big-apple-connect-box-ping.timer` runs pings, DNS lookups and HTTPS checks
  every minute from 30 seconds after boot. It does not wait for a network
  connection or a synchronized clock.
- `big-apple-connect-box-upload.service` runs the managed coordinator.
  When sharing is enabled, it uploads only structured
  measurements (timestamps, numbers, booleans, ephemeral `boot_id`, build
  `version`, and closed enums) — omitting
  `ClientIP`, M-Lab UUIDs, `ServerIP`, `ServerFQDN`, `interface`,
  `nameservers`, and all free-text `error`/`output` fields — and tracks
  progress in `upload-state.json` alongside the databases.
  If the server rejects a batch with HTTP 400, 413 or 422, the uploader
  splits it to isolate bad rows. It saves outstanding SQLite row ranges in
  `upload-state.json` together with the new cursors. Later runs process fresh
  data first, then retry up to four earlier ranges in rotation. Splitting is
  capped at 11 splits per run, so a range may contain more than one row.
  Pending retries cause a nonzero exit even if the heartbeat succeeds. The
  original rows stay in SQLite until normal monthly retention removes them.
  A network, authentication or server failure stops the run without skipping
  the affected batch. The ingest API ignores duplicates.
- Re-running `install.sh` preserves [the databases](#the-database) and upload state.

## Mender deployment

On managed boxes, updates are delivered via the Mender `directory` Update
Module (`big-apple-connect-box_<tag>_raspberrypi5.mender`):

- **Staged payload and install:** each `.mender` artifact unpacks the
  `big-apple-connect-box` binary and `deploy/` files directly into
  `/usr/lib/big-apple-connect-box`. The `ArtifactInstall_Leave_00_install`
  state script then runs `/usr/lib/big-apple-connect-box/install.sh` to wire
  symlinks for `/usr/bin/big-apple-connect-box`, the five systemd
  units (`big-apple-connect-box.{service,timer}`,
  `big-apple-connect-box-ping.{service,timer}`, and
  `big-apple-connect-box-upload.service`), `sysusers.d`, `tmpfiles.d`,
  and `sysctl.d`, prune any symlinks from removed units, and restart the coordinator and timers.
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

`health` reads monthly databases in read-only mode and inspects upload state. It prints fixed
`key=integer` lines without identifiers, addresses, timestamps, measurement
values or error text. It makes no network
requests and does not change what the resident API receives. On managed boxes,
Mender picks up the wrapper during its existing
[inventory poll](https://docs.mender.io/client-installation/inventory).

The signed application update includes `deploy/mender-inventory-bac-health`.
The installer links it into `/usr/share/mender/inventory` and leaves existing
manual inventory scripts alone. Before deployment, check for manual copies:
older wrappers can still report metrics without checking upload permission.
Rolling back to a release without the wrapper removes only the package's link.
No separate artifact or timer is needed.

For a managed first boot from the verified release archive, run
`sudo sh install.sh --mender`. The normal `sudo sh install.sh` from an unpacked
archive is standalone: it does not install the wrapper, even on a base image
with Mender installed. Neither command enrolls a device in Mender.

The wrapper uses `runuser` to run `inventory` as `big-apple-connect-box` in
`/data/big-apple-connect-box`, with a 12-second timeout. It checks sharing
permission before reading local health. Only a successful,
nonempty snapshot enables the GNU `df` free-space check and the following
`bac_*` inventory, including `bac_health_available=1`. An unclaimed or paused box or
failed command emits nothing and skips `df`. Check the latest Mender report;
`-1` means unknown. Managed inventory only counts synchronized measurements
that started within the current upload window. It excludes earlier upload times.
The local `health` command still covers the entire device history.

| Attribute | Meaning at collection time |
| --- | --- |
| `bac_measurement_age_min` | Minutes since the latest recorded attempt (including failures). Checks the last insertion in each table of each readable month, using scan completion or ping/DNS round start. |
| `bac_data_upload_age_min` | Minutes since the uploader last saved a successful non-empty batch. Heartbeats don't count. Unknown until a data upload with this version, including when upload is disabled on a new box. |
| `bac_new_scans`, `bac_new_rounds` | Scans and whole ping/DNS/HTTPS rounds awaiting initial processing past the saved cursors. No state file means all eligible rows; unreadable state means unknown. |
| `bac_deferred_batches` | Local count of outstanding retries. Managed inventory reports `-1` because retry ranges store row IDs, not times. |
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

These requests run even when measurement uploads are off. Each endpoint sees
an ordinary incoming connection, including the source IP. The box does not
record response content, headers, certificates, addresses or error messages
for these checks. They do not affect the dashboard's connectivity score.

## The database

Each UTC month has its own `scans-YYYY-MM.db` in the working directory
(`/data/big-apple-connect-box/` under systemd). SQLite uses a write-ahead log.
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
and `-shm` files to an archive outside the data directory, then restart the coordinator and timers.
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
