# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to a private monthly database. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
- [Systemd installation](#systemd-installation)
- [Mender deployment](#mender-deployment)
- [What a scan records](#what-a-scan-records)
- [The database](#the-database)
- [Outside services](#outside-services)
- [Verify a download](#verify-a-download)
- [Build from source](#build-from-source)
- [Releases](#releases)

## Usage

```sh
./big-apple-connect-box        # run one M-Lab NDT7 speed test and save it locally
./big-apple-connect-box ping   # run one round of pings + DNS lookups and save it locally
```

Each invocation does one job and exits. Scheduling is handled by systemd timers
rather than a long-lived daemon.

## Systemd installation

`deploy/install.sh` installs `/usr/bin/big-apple-connect-box`, one account
(`big-apple-connect-box`) that can't log in, two timers and the services they
start. Run it as root from a folder that holds it, the program and the other
files in `deploy/` (a release archive is such a folder):

```sh
sudo sh install.sh
```

- `big-apple-connect-box.timer` runs a speed test at random times, six hours
  apart on average, as M-Lab asks of unattended clients. The test waits for
  the network and for the clock to be set.
- `big-apple-connect-box-ping.timer` runs a round of pings every minute from
  30 seconds after boot. It waits for neither, so time without a connection
  is recorded too.
- Data is stored in `/data/big-apple-connect-box/scans-YYYY-MM.db` and kept
  when `install.sh` runs again.

## Mender deployment

On managed boxes, updates are delivered via the Mender `directory` Update
Module (`big-apple-connect-box_<tag>_raspberrypi5.mender`):

- **Staged payload and install:** each `.mender` artifact unpacks the
  `big-apple-connect-box` binary and `deploy/` files into
  `/usr/lib/big-apple-connect-box`. The `ArtifactInstall_Leave_00_install`
  state script then runs `/usr/lib/big-apple-connect-box/install.sh` to install
  `/usr/bin/big-apple-connect-box`, the four measurement systemd units
  (`big-apple-connect-box.{service,timer}` and
  `big-apple-connect-box-ping.{service,timer}`), `sysusers.d`, `tmpfiles.d`,
  and `sysctl.d`, and restart the timers.
- **Rollback:** if a deployment rolls back, Mender restores the previous
  `/usr/lib/big-apple-connect-box` directory and the
  `ArtifactRollback_Leave_00_restore` state script re-runs
  `/usr/lib/big-apple-connect-box/install.sh` to restore the previous binary and
  systemd configuration.
- **Persistent data:** both services run with
  `WorkingDirectory=/data/big-apple-connect-box` and
  `ReadWritePaths=/data/big-apple-connect-box` (created with mode `0700` for
  `big-apple-connect-box` by `deploy/tmpfiles.conf`), so monthly SQLite
  databases stay local on `/data` and persist across updates and rollbacks.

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

### Minute-by-minute pings and DNS lookups (`pings`, `dns_lookups`)

Each `ping` round reads the box state once — `clock_synchronized`
(`/run/systemd/timesync/synchronized`), box wall clock (`at`), kernel `boot_id`
(`/proc/sys/kernel/random/boot_id`), and kernel `uptime` (`/proc/uptime`) — then:

1. Pings the default router (when `/proc/net/route` has one), `1.1.1.1`,
   and `8.8.8.8` with one packet and a 2-second timeout. The program sends
   the pings itself and times the replies; it runs no `ping` command. It
   needs no privilege where the kernel's `net.ipv4.ping_group_range` covers
   its group, as it does on Raspberry Pi OS. A ping with no reply saves
   `no reply`, `network unreachable` or `ping not run: <reason>` as its
   `output`.
2. Looks up `cloudflare.com` and `google.com` (2-second timeout each) through
   the box's configured DNS resolver (`/etc/resolv.conf`), recording the
   configured `nameservers`, whether the lookup resolved, latency in ms, or the
   error.
3. Saves all pings and DNS lookups of the round in a single SQLite transaction.

## The database

Each UTC month has its own `scans-YYYY-MM.db` under
`/data/big-apple-connect-box/`, with three `STRICT` tables: `scans`, `pings`,
and `dns_lookups`. SQLite uses a write-ahead log. Only the
`big-apple-connect-box` account can read these files. Once the clock is
synchronized, measurements remove files for months older than 12 months, but
always keep the 13 newest monthly databases in case the clock jumped forward.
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

## Outside services

| Service | Used for | What it receives |
|---|---|---|
| M-Lab (NDT7) | Speed test | A speed test from this connection. M-Lab publishes its test records, including your public IP address. |
| `1.1.1.1`, `8.8.8.8` | Reachability pings | One ICMP ping per minute each. |
| Configured DNS resolver (`/etc/resolv.conf`) | Name lookup checks | One lookup per minute each for `cloudflare.com` and `google.com`. |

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
