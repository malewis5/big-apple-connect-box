# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to a monthly SQLite database. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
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
./big-apple-connect-box ping   # run one round of pings + DNS lookups and save it locally
./big-apple-connect-box upload # upload new PII-stripped measurements if upload.json is present
./big-apple-connect-box health # print local health metrics from this directory; no network
```

Each invocation does one job and exits. Scheduling is handled by systemd timers
rather than a long-lived daemon.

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
- `big-apple-connect-box-ping.timer` runs a round of pings every minute from
  30 seconds after boot. It waits for neither, so time without a connection
  is recorded too.
- `big-apple-connect-box-upload.timer` runs 45 seconds after boot and then
  every 5 minutes. When `/data/big-apple-connect-box/upload.json` is present
  (`{"endpoint":"https://.../api/v1/ingest","ingest_token":"..."}`), it
  uploads schema 1 batches (`rounds` and `scans` with nested children)
  containing only explicitly allowlisted structured fields (timestamps,
  numbers, booleans, ephemeral `boot_id`, build `version`, and closed enums) —
  omitting IP addresses, interface names, DNS nameservers, M-Lab IDs/hostnames,
  traffic volume counters (`rx_bytes`, `tx_bytes`, `rx_packets`, `tx_packets`),
  local `device_health`, raw NDT7 `scan_samples`, and all free-text error
  `detail` fields — and tracks parent cursors (`round_id`, `scan_id`) and
  deferred ranges in `/data/big-apple-connect-box/upload-state.json`. Batches
  are cut by encoded size (`256 KiB` cap, well below the API's `512 KiB` limit)
  and parent count (up to 120 rounds and 25 scans per batch, up to 20 batches
  per 90-second run). When `upload.json` is absent, it exits cleanly without
  making network calls. Each parent (`round` or `scan`) is stored atomically
  with its children on the server under natural key
  `(box_id, boot_id, uptime_us)`, so retries are idempotent. If the server
  rejects a batch with HTTP 400, 413 or 422, the uploader splits it (up to 11
  splits per run) to isolate bad parents and saves deferred SQLite row ranges
  in `upload-state.json`. Later runs process fresh data first, then retry up to
  four deferred ranges in rotation. Pending retries cause a nonzero exit even
  if the heartbeat succeeds. A network, authentication or server failure stops
  the run without skipping the affected batch.
- Data is stored in `/data/big-apple-connect-box/scans-YYYY-MM.db` and kept
  when `install.sh` runs again.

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
- **Persistent data:** both services run with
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

`health` reads monthly databases in read-only mode and inspects upload state,
not `upload.json`. It prints fixed `key=integer` lines, with no identifiers,
addresses, timestamps, measurement values or error text. It makes no network
requests and does not change what the resident API receives. On managed boxes,
Mender picks up the wrapper during its existing
[inventory poll](https://docs.mender.io/client-installation/inventory).

The signed application update includes `deploy/mender-inventory-bac-health`.
The installer links it into `/usr/share/mender/inventory` and leaves existing
manual inventory scripts alone. Rolling back to a release without the wrapper
removes only the package's link. No separate artifact or timer is needed.

For a managed first boot from the verified release archive, run
`sudo sh install.sh --mender`. The normal `sudo sh install.sh` from an unpacked
archive is standalone: it does not install the wrapper, even on a base image
with Mender installed. Neither command enrolls a device in Mender.

The wrapper uses `runuser` to run `health` as `big-apple-connect-box` in
`/data/big-apple-connect-box`, with a 12-second timeout. It adds free space
from GNU `df`. Check `bac_health_available=1` and compare the following values
with the next Mender inventory report. `-1` means unknown.

| Attribute | Meaning at collection time |
| --- | --- |
| `bac_measurement_age_min` | Minutes since the latest recorded attempt (including failures). Checks the last insertion in `scans` (`completed_at`) and `rounds` (`at`) of each readable month. |
| `bac_data_upload_age_min` | Minutes since the uploader last saved a successful non-empty batch. Heartbeats don't count. Unknown until a data upload with this version, including when upload is disabled on a new box. |
| `bac_new_scans`, `bac_new_rounds` | Parent rows awaiting initial processing past the saved cursors (or all rows if the shard generation changed or no state file exists). Unreadable state means unknown. |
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
values. A failed wrapper invocation reports `bac_health_available=0`; ignore
previous CLI metrics then.

Deploy to one bench Pi first. Check the application version and wait for a
fresh inventory report. Verify `bac_health_available=1`, recent measurement
and data upload ages, and a draining backlog. Confirm that the original QR
page still shows both history and new results before expanding the rollout.
Recheck inventory after OS updates. A rollback does not erase past reports.

## What a scan records

All durations and offsets ending in `_us` are integer microseconds on Go's
monotonic clock relative to the parent's start stamp (`boot_id`, `uptime_us`).
`NULL` means not observed; `0` is an observed zero.

### Speed tests (`scans`, `scan_phases`, `scan_samples`, `latency_probes`, `network_state`)

Each run records:

- Start and completion timestamps (UTC, millisecond precision),
  `clock_synchronized`, kernel `boot_id`, `uptime_us`, monotonic `duration_us`,
  build `version`, pass/fail status, and any error message. A test passes only
  when both download and upload run for at least 9 seconds (M-Lab's own
  completeness threshold).
- M-Lab NDT7 summary fields: `ServerFQDN`, `ServerIP`, `ClientIP`,
  `DownloadUUID`, `DownloadThroughput` (Mbit/s), `DownloadLatency` (ms),
  `DownloadRetransmission` (%), `UploadUUID`, `UploadThroughput` (Mbit/s), and
  `UploadLatency` (ms). Unset values are stored as `NULL`, never `0`. Both
  `DownloadLatency` and `UploadLatency` are M-Lab's minimum TCP RTT, not
  typical loaded latency.
- Per-direction `scan_phases` (`download`, `upload`): outcome (`complete`,
  `short`, `start_error`, `not_started`, `unknown`), `start_offset_us` (when
  direction setup was attempted, including Locate/TLS/WebSocket negotiation),
  `setup_end_offset_us` (nullable, local + wire: monotonic offset when
  `StartDownload`/`StartUpload` returned on success or failure; `NULL` if not
  attempted), local-only `stream_start_offset_us` (when the stream opened on
  success; `NULL` if no stream started — no synthetic stream timestamps are
  invented), `end_offset_us` (when the stream finished draining; `NULL` if no
  stream started), receiver `elapsed_us` and local `bytes` (client `AppInfo`
  for download; server `TCPInfo` for upload), sample count, and truncation
  flag. Each direction retains its own evidence.
- Local-only numerical `scan_samples` (bounded to 2,048 samples per scan):
  direction, client/server source, sequence, receive `offset_us` (marking
  actual stream observations separately from attempted setup), reporter
  `elapsed_us` (prefers `AppInfo`, except server upload samples prefer
  `TCPInfo`), byte counters, and TCPInfo RTT / MinRTT / RTTVar where supplied.
- Loaded-latency `latency_probes` and local scan schedule columns
  (`latency_interval_us`, `latency_timeout_us`, `latency_before_us`,
  `latency_after_us`): 1 Hz pings to the gateway (when present), `1.1.1.1`,
  and `8.8.8.8` starting 5 seconds before `runTest` (outside its 55-second
  timeout) and ending 5 seconds afterward, tagged by send `offset_us` into
  `before`, `download`, `between`, `upload`, or `after`. Only sends in
  `[stream_start_offset_us, end_offset_us)` count as loaded; discovery,
  retries, and failed setup stay `before`/`between` until
  `setup_end_offset_us`. These probes stay separate from minute-by-minute round
  pings.
- Pre-test `network_state` snapshot; default-route link summary columns
  (`interface`, `link_type`, `link_speed_mbps`) are derived from that single
  snapshot (including alternate-route handling) rather than a second host read.

### Minute-by-minute rounds (`rounds`, `pings`, `dns_lookups`, `network_state`, `device_health`)

Each `ping` round reads the box stamp once — `clock_synchronized`
(`/run/systemd/timesync/synchronized`), box wall clock (`at`), kernel `boot_id`
(`/proc/sys/kernel/random/boot_id`), and kernel `uptime_us` (`/proc/uptime`) —
then:

1. Takes one route-independent `network_state` snapshot: finds the physical
   wired Ethernet interface under `/sys/class/net/` (distinguishing `ok`,
   `absent`, `ambiguous`, `unavailable`, `read_error`), reads link state
   (`carrier`, `oper_state`, `speed_mbps`, `duplex`, `carrier_changes`, `mtu`),
   cumulative kernel counters (`rx_errors`, `tx_errors`, `rx_dropped`,
   `tx_dropped`, `rx_crc_errors`, plus local-only `rx_bytes`, `tx_bytes`,
   `rx_packets`, `tx_packets`), wired IPv4 address/prefix, and `/proc/net/route`
   default-route status (`route_on_wired`, `has_gateway`, local `gateway`).
2. Reads local-only `device_health`: CPU temperature in milli-°C
   (`/sys/class/thermal/thermal_zone0/temp`), 1-minute load average
   (`/proc/loadavg`), `MemAvailable` in kB (`/proc/meminfo`), and Raspberry Pi
   `rpi_volt` hwmon undervoltage alarm (`/sys/class/hwmon/*/in0_lcrit_alarm`)
   when available without extra privileges or external commands.
3. Sends a 5-packet burst at 500 ms intervals (2-second timeout per packet)
   concurrently to the default gateway (when present), `1.1.1.1`, and `8.8.8.8`,
   using one unprivileged `udp4` ICMP socket per attempt and matching replies by
   sequence and per-packet nonce. Records one row per packet (`seq` from 1) with
   typed `outcome` (`reply`, `timeout`, `send_error`, `socket_error`, `unknown`),
   typed errno `error`, `rtt_us` (reply only), and bounded local `detail`.
   Send and socket errors are never collapsed into packet loss.
4. Looks up `cloudflare.com` and `google.com` (2-second timeout each) through
   `/etc/resolv.conf`, recording `offset_us`, `duration_us` on both success and
   failure, typed `outcome`, `address_count` (returned answer IP addresses are
   discarded and never stored locally or uploaded), local `nameservers`, and
   bounded local `detail`.
5. Saves the entire round and its children in one SQLite transaction.

## The database

Each UTC month has its own `scans-YYYY-MM.db` under
`/data/big-apple-connect-box/` in WAL mode, containing nine `STRICT` tables:
`rounds`, `pings`, `dns_lookups`, `scans`, `scan_phases`, `scan_samples`,
`latency_probes`, `network_state`, and `device_health` (plus `shard_generation`).
Once the clock is synchronized, measurements remove files for months older than
12 months while always keeping the 13 newest monthly databases. Before clock
sync, new measurements go into the newest existing monthly database, keeping
their original (unsynchronized) timestamps.

### Clean cutover from earlier schemas

There is no automatic schema migration. If an existing monthly database was
written by an earlier schema (or an unversioned dev shard), `openDB` refuses to
alter its tables or rows (`written by an earlier schema; move it out of the
data directory to start a new one`), though file permissions (`0600`) and
SQLite WAL/journal metadata can still be touched when opening it. To cut over
cleanly on a test box without deleting prior files:

1. Stop all three timers (`big-apple-connect-box*.timer`) and wait for any
   running `big-apple-connect-box*.service` units to finish.
2. Move all existing `scans-*.db*` (including any unversioned dev shards) and
   `upload-state.json` out of `/data/big-apple-connect-box/` into a backup
   directory **before** installing the new release. `upload.json` holds only
   `endpoint` and `ingest_token`; keep it only if you will re-provision the
   matching `ingest_token_hash` in the new cloud database (otherwise replace it
   with freshly generated credentials).
3. If upload is enabled, initialize a **new** PostgreSQL database from
   `apps/web/db/schema.sql` (do not run against legacy measurement tables) and
   re-provision the box via `POST /api/v1/boxes` with `ingest_token_hash`
   (matching `upload.json`) and a separate resident `view_token_hash` (from the
   resident `view_token`, which is not stored in `upload.json`).
4. Install the new release and start the timers (`install.sh`).
5. Verify a fresh round is written in `/data/big-apple-connect-box/`. When
   upload is configured (`upload.json` present), run
   `big-apple-connect-box upload` from `/data/big-apple-connect-box` as the
   `big-apple-connect-box` service user (unconfigured boxes exit 0 without
   uploading) and verify `GET /api/v1/boxes/:viewToken` returns the new data.

Stored rows hold only raw observations — no derived outage conclusions. Local
reference SQL (`reason_test.go`) and the cloud dashboard share the same
round-state precedence: external reply (`online`, or `dns_outage` if all DNS
lookups failed with non-unknown outcomes) > wired link down (`carrier = false`,
unless a default route is `ok` on another interface) > explicit missing default
route (`route_status = 'absent'`) > all external sends failed with
`network_unreachable`/`host_unreachable` > external timeouts with router reply
(`isp_outage`) > external timeouts with router timeout (`router_unreachable`) >
`ping_error` (unverified). Only `ping_error` is excluded from the uptime
denominator; local link/route failures count against uptime without claiming
ISP/provider downtime.

Using `boot_id`, `uptime_us`, and `clock_synchronized`, queries reconstruct
exact timestamps for pre-NTP rounds once any later round in the same boot
syncs. A boot whose clock never synced has `NULL` wall-clock timestamps in
local SQL, and does not appear in a windowed cloud view
(`GET /api/v1/boxes/:viewToken?days=N`) if its stale clock falls outside the
requested window. See `reason_test.go` for reference SQL queries and
`volume_test.go` for the opt-in 31-day SQLite storage simulation
(`BOX_VOLUME=1 go test -count=1 -run TestMonthlyVolume -timeout=15m -v .`).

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
