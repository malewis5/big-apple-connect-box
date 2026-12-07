# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to `scans.db`. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
- [Systemd installation](#systemd-installation)
- [What a scan records](#what-a-scan-records)
- [The database](#the-database)
- [Outside services](#outside-services)
- [Verify a download](#verify-a-download)
- [Build from source](#build-from-source)
- [Releases](#releases)

## Usage

```sh
./big-apple-connect-box        # run one M-Lab NDT7 speed test and save it to scans.db
./big-apple-connect-box ping   # run one round of pings + DNS lookups and save it to scans.db
```

Each invocation does one job and exits. Scheduling is handled by systemd timers
rather than a long-lived daemon.

## Systemd installation

`deploy/install.sh` installs the binary to `/usr/local/bin/big-apple-connect-box`,
creates an unprivileged `big-apple-connect-box` system user, installs four
systemd unit/timer files, and enables `systemd-time-wait-sync.service`:

```sh
sudo sh deploy/install.sh
```

- `big-apple-connect-box.timer` triggers `big-apple-connect-box.service` (waits
  for `network-online.target` and `time-sync.target` so scan timestamps are
  accurate).
- `big-apple-connect-box-ping.timer` triggers `big-apple-connect-box-ping.service`
  every minute starting 30 seconds after boot, without waiting for the network
  or NTP sync so offline periods and restarts are recorded accurately.
- Data is stored in `/var/lib/big-apple-connect-box/scans.db`. Re-running
  `install.sh` upgrades the binary in place and preserves existing data; new
  columns are migrated automatically on first open.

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
   `output`. Rows from builds up to 0.1.2
   hold what the system's `ping` printed.
2. Looks up `cloudflare.com` and `google.com` (2-second timeout each) through
   the box's configured DNS resolver (`/etc/resolv.conf`), recording the
   configured `nameservers`, whether the lookup resolved, latency in ms, or the
   error.
3. Saves all pings and DNS lookups of the round in a single SQLite transaction,
   which first deletes the rounds from over a year ago. The file stops growing
   at about a year of rounds (near 300 MB). Speed tests are kept for ever.

## The database

`scans.db` is a SQLite database with three `STRICT` tables: `scans`, `pings`,
and `dns_lookups`.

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

The program uses two external Go modules:
[`modernc.org/sqlite`](https://modernc.org/sqlite) (pure-Go SQLite) and
[`ndt7-client-go`](https://github.com/m-lab/ndt7-client-go) (M-Lab's NDT7
client).

## Releases

Every version and its changes are in [CHANGELOG.md](../../CHANGELOG.md).

[release-please](https://github.com/googleapis/release-please) opens a PR
with the next version and changelog. Merging the release PR on `main` creates
the version tag and a draft GitHub Release. The release workflow tests and
builds the tagged commit, packages the binaries and systemd files, and
generates checksums and third-party notices.

The publish job verifies the checksums, generates the GitHub build attestation
and checks both Linux archives against it. It uploads the files and
`attestation.json` to the draft, then publishes it. If a build or upload
fails, use **Re-run failed jobs** on the original Actions run to finish the
draft.

Published releases are
[immutable](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).
Verify a downloaded archive with
`gh release verify-asset TAG ARCHIVE --repo malewis5/big-apple-connect-box`.
