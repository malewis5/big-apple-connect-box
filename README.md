# Big Apple Connect Box

New York City launched
[Big Apple Connect](https://access.nyc.gov/programs/big-apple-connect/) to give
NYCHA residents "free, fast, reliable, and safe internet." This project checks
that promise from inside the home, where people actually use the connection,
and keeps the proof.

See it at [bigappleconnect.com](https://www.bigappleconnect.com).

> **This is an independent, personal project.** It is not affiliated with,
> endorsed by or run by the City of New York, NYCHA, or any internet provider.
> I'd welcome working with the city.

## What we're aiming for

1. **Measure what homes really get.** Day and night, not one speed test on a
   phone.
2. **Keep providers accountable.** Give households, advocates and the city
   evidence they can put next to what was promised.
3. **Help people get more from what they have.** Turn the results into plain
   advice for a home's own setup, like where the router sits.

## Where things stand

It's early. Here's what's real today and what isn't yet.

- **Works now:** a measuring program for Raspberry Pi and Linux with systemd
  timers. It runs unattended and saves every result to SQLite.
- **Next:** the box itself: a small, low-cost computer, ready to plug into
  your router.
- **Later:** an AI helper that reads your results, finds what's wrong and helps
  fix what it can, such as a busy Wi-Fi channel. When a provider blames your
  home or your equipment, it helps you push back. Also a website for a quick
  check with nothing to install.

## Quick start

On a 64-bit Raspberry Pi (or Linux `amd64`, swapping `arm64` for `amd64`),
install the program and its systemd timers:

```sh
curl -L -o big-apple-connect-box.tar.gz https://github.com/malewis5/big-apple-connect-box/releases/latest/download/big-apple-connect-box_linux_arm64.tar.gz
mkdir -p big-apple-connect-box && tar -xzf big-apple-connect-box.tar.gz -C big-apple-connect-box
sudo sh big-apple-connect-box/install.sh
```

To run a single check by hand instead:

```sh
curl -L -o big-apple-connect-box https://github.com/malewis5/big-apple-connect-box/releases/latest/download/big-apple-connect-box_linux_arm64
chmod +x big-apple-connect-box
./big-apple-connect-box        # one M-Lab speed test, saved to this month's scans-YYYY-MM.db
./big-apple-connect-box ping   # one round of pings and DNS lookups, saved to this month's scans-YYYY-MM.db
```

| System | Archive (program + systemd) | Standalone binary |
|---|---|---|
| Raspberry Pi (64-bit) | `big-apple-connect-box_linux_arm64.tar.gz` | `big-apple-connect-box_linux_arm64` |
| Linux (x86_64) | `big-apple-connect-box_linux_amd64.tar.gz` | `big-apple-connect-box_linux_amd64` |

[Verify a download](apps/box/README.md#verify-a-download) shows how to check
that your copy is genuine.

## What it measures

- **Speed tests (`scans`):** M-Lab NDT7 download and upload throughput,
  latency, download retransmission, server and test UUIDs, plus the box's
  interface, connection type (Ethernet or Wi-Fi) and negotiated link speed.
- **Reachability (`pings`):** every minute, one ping each to the router,
  `1.1.1.1` and `8.8.8.8`, stamped with the kernel boot ID, uptime and clock
  synchronization state so power cuts, router drops and ISP outages can be told
  apart.
- **Name lookups (`dns_lookups`):** alongside each minute's pings, DNS lookups
  for `cloudflare.com` and `google.com` through the box's configured resolver
  in `/etc/resolv.conf`.

## Your data

Full results stay on your computer, one SQLite file a month
(`/var/lib/big-apple-connect-box/scans-YYYY-MM.db` when installed with
systemd), readable only by the measuring account, and are never sent to this
project.

About once an hour a box checks in with the project's fleet server
(`https://fleet.bigappleconnect.com/api/checkin`), signed with the box's own
Ed25519 key: its program's version, how long it has been running, a few fixed
words for how its last update went, and a few numbers from `health.json` (pings
in the last day, how long since the last ping and scan, whether that scan
passed, the database size, and one word for the last error). The box is known
only by the SHA-256 of its public key. By default each measurement also leaves
a stripped summary in `outbox/`, uploaded the same way once the operator has
approved the box: no IP addresses, interface names, test UUIDs or error text.
Put `{"share_data":false}` in `/var/lib/big-apple-connect-box/config.json` to
stop that. The server saves no internet address; its host's own list of
requests does hold each sender's address.

A few outside services are used to take the measurements. The speed test runs
against [M-Lab](https://www.measurementlab.net), which publishes its test
records, including your public IP address.
[Outside services](apps/box/README.md#outside-services) lists every one and
what it receives.

The monthly databases hold your public IP address, so be careful who you share
them with.

## The repository

```
apps/box/      the measuring program, in Go (Linux / Raspberry Pi)
apps/web/      the website, in Next.js
apps/fleet/    the maintainer's private page listing the boxes, in Next.js
design/box/    Blender scripts for the box's 3D model and the site's icons
image/         scripts that build and check the Raspberry Pi image
e2e/           scripts that rehearse a box's life on a stand-in for a Pi
```

For the full details (what each scan and round records, the SQLite schema,
systemd setup and how releases are made), see
[`apps/box/README.md`](apps/box/README.md).

To work on it, install [Go](https://go.dev), [Node.js](https://nodejs.org)
and [pnpm](https://pnpm.io), then:

```sh
pnpm install
pnpm build    # build every app; the program lands in apps/box/bin
pnpm test     # run the tests
pnpm lint     # check every app
pnpm dev      # run the website at http://localhost:3000
```

## Get involved

Questions, problems and corrections are welcome as
[issues](https://github.com/malewis5/big-apple-connect-box/issues).
[CONTRIBUTING.md](CONTRIBUTING.md) explains how to propose a change. Report
security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

[Apache-2.0](LICENSE). Use, copy, change and share it for any purpose, as long as
you keep the copyright and license notices and say what you changed.
