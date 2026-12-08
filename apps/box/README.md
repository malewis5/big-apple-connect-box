# The measuring program

This is the Linux / Raspberry Pi program that measures a home internet
connection and saves raw results to a private monthly database. For the project's goals and
quick-start download commands, see the [main README](../../README.md).

- [Usage](#usage)
- [Systemd installation](#systemd-installation)
- [What is frozen](#what-is-frozen)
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

`deploy/install.sh` installs the program, two accounts that can't log in,
three timers and the services they start. Run it as root from a folder that
holds it, the program and the other files in `deploy/` (a release archive is
such a folder):

```sh
sudo sh install.sh
```

- `big-apple-connect-box.timer` runs a speed test at random times, six hours
  apart on average, as M-Lab asks of unattended clients. The test waits for
  the network and for the clock to be set.
- `big-apple-connect-box-ping.timer` runs a round of pings every minute from
  30 seconds after boot. It waits for neither, so time without a connection
  is recorded too.
- `big-apple-connect-box-update.timer` schedules its first wake 45–75 seconds
  after boot, then wakes the update program every hour. The service still
  waits for the network and clock before checking in.
- Data is stored in `/var/lib/big-apple-connect-box/scans-YYYY-MM.db` and kept when
  `install.sh` runs again.

On a Raspberry Pi 5, the ping service updates the onboard LEDs after each round:

| LED | Meaning |
| --- | --- |
| Solid red | The router did not answer, there is no default route, or the round could not be saved. |
| Blinking green | The round saved and the router answered, but neither internet target replied. |
| Solid green | The round saved and the router and at least one internet target answered. |

The LEDs are best effort and do not affect the ping command's exit status.

With `DESTDIR` set, `install.sh` writes the same files under that folder and
starts nothing. The golden image is built that way.

## What is frozen

Nobody can log in to a box once it is in someone's home. A box can replace
its program, and nothing else. Every box ever flashed depends on these for
good:

- **Units:** the six files in `deploy/` ending `.service` and `.timer`.
- **Accounts:** `big-apple-connect-box` measures, `big-apple-connect-box-update`
  updates (`deploy/sysusers.conf`).
- **Paths:** the units run
  `/var/lib/big-apple-connect-box-update/stable/big-apple-connect-box`.
  `stable` is a link to `versions/<tag>` in the same folder, or to
  `/usr/lib/big-apple-connect-box/factory`, the program in the image, until
  the first update (`deploy/tmpfiles.conf`). Scans stay in
  `/var/lib/big-apple-connect-box/scans-YYYY-MM.db`.
- **Release names:** each release must carry the program as
  `big-apple-connect-box_linux_arm64` and its attestation as
  `attestation.json`, signed by `.github/workflows/release.yml` on `main` of
  this repository. Rename any of the three and no box can update again.
- **The repository:** never rename it or transfer it to another owner. Every
  box asks this repository, by name, for its updates, and accepts only what
  this repository and this owner signed.
- **Two commands of the program:** `version` prints the version and exits 0;
  the update unit runs it to tell whether the program in use can start.
  `selftest` is how the program in use asks a new version whether it can
  update itself: exit 0 is yes, 75 is "could not reach Sigstore, ask again
  later", anything else is no. It installs itself into a scratch box from a
  server of its own on `127.0.0.1`, using the `attestation.json` beside it,
  and downloads nothing from GitHub.
- **The box's key:** `/var/lib/big-apple-connect-box-update/key` holds the
  Ed25519 seed that signs every check-in and upload; the box id is the
  SHA-256 of its public key. Delete it and the box is a new box.
- **The outbox waits for approval:** a wake sends `outbox/` only after a
  check-in the fleet answered `200` or `204`. A box still pending (`202`, or
  `403` to an upload) sends none of it and keeps every file.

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

Each UTC month has its own `scans-YYYY-MM.db`, with three `STRICT` tables:
`scans`, `pings`, and `dns_lookups`. SQLite uses a write-ahead log. Only the
measuring account can read these files. Once the clock is synchronized,
measurements remove files for months older than 12 months, but always keep the
13 newest monthly databases in case the clock jumped forward. Before clock sync,
new measurements go in the newest existing monthly database, keeping their
original (unsynchronized) timestamps.

The updater reads `health.json` instead of the database. It contains timestamps,
counts, database size and an error category, never addresses or error text.
`pings_24h` counts *rounds*, not targets. A successful internet ping with a
synchronized clock sets `last_ping_ok_at`.

By default each measurement leaves a stripped, compressed summary in `outbox/`.
At most 100 are kept. To stop queuing summaries without disabling local measurements,
put `{"share_data":false}` in `config.json` in the measuring folder (mode `0640`).
The next time the measuring program checks the outbox, it removes queued batches
when sharing is off. A missing file or field means sharing is on; an unreadable or malformed setting
queues nothing. The outbox excludes IP addresses, interface names, UUIDs, and
raw errors. This setting does not change what the speed test sends to M-Lab.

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
- [`sigstore-go`](https://github.com/sigstore/sigstore-go): checks a
  release's attestation before the box updates itself.
- [`golang.org/x/net`](https://pkg.go.dev/golang.org/x/net): sends the pings.
- [`golang.org/x/mod`](https://pkg.go.dev/golang.org/x/mod): compares version
  numbers.
- [`x509roots/fallback`](https://pkg.go.dev/golang.org/x/crypto/x509roots/fallback): trusted roots when there is no system certificate pool.
- [`golang.org/x/sys`](https://pkg.go.dev/golang.org/x/sys): serializes the two measuring services while they save.

Only the tests import [`tcp-info`](https://github.com/m-lab/tcp-info).

## Releases

Every version and its changes are in [CHANGELOG.md](../../CHANGELOG.md).

[release-please](https://github.com/googleapis/release-please) opens a PR
with the next version and changelog. Merging the release PR on `main` creates
the version tag and a draft GitHub Release. The release workflow tests and
builds the tagged commit, packages the binaries and systemd files, and
generates checksums and third-party notices. It stops unless the new program's
`version` prints the tag: boxes go back to the program they came with when it
prints nothing.

It also builds the golden image, `big-apple-connect-box_raspberry-pi.img.xz`:
the official Raspberry Pi OS Lite with that release installed
(`image/build.sh`, checked by `image/test.sh`). Flash it to a card as it is,
with no OS customisation, and the box needs nothing more.

The publish job verifies the checksums, generates the GitHub build attestation
and checks both Linux archives and the image against it. It uploads the files and
`attestation.json` to the draft, then publishes it. If a build or upload
fails, use **Re-run failed jobs** on the original Actions run to finish the
draft.

Last, it runs the new program's `selftest`, as every box will before it
trusts the release. If that step fails, boxes won't take the release:
publish a newer one that fixes it.

Published releases are
[immutable](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases).
Verify a downloaded archive with
`gh release verify-asset TAG ARCHIVE --repo malewis5/big-apple-connect-box`.
