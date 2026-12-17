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

- **Works now:** the measuring box on Raspberry Pi 5 (and any 64-bit Linux
  system with systemd timers) with over-the-air updates via
  [Mender](https://mender.io). Managed boxes start measuring only after the resident claims them.
- **Later:** an AI helper that reads your results, finds what's wrong and helps
  fix what it can, such as a busy Wi-Fi channel. When a provider blames your
  home or your equipment, it helps you push back. Also a website for a quick
  check with nothing to install.

## Quick start

For managed devices, follow [Provision and claim a box](apps/web/README.md#provision-and-claim-a-box). Use an image that includes activation support. Builds through v0.2.9 don’t wait for a claim.

For a standalone 64-bit Raspberry Pi, install the program and its systemd timers. With the activation-aware build, also [enable local-only measurements](apps/box/README.md#activation-and-standalone-use):

```sh
curl -L -o big-apple-connect-box.tar.gz https://github.com/malewis5/big-apple-connect-box/releases/latest/download/big-apple-connect-box_linux_arm64.tar.gz
mkdir -p big-apple-connect-box && tar -xzf big-apple-connect-box.tar.gz -C big-apple-connect-box
sudo sh big-apple-connect-box/install.sh
```

To run a single check by hand instead, use a fresh directory with the [standalone opt-in file](apps/box/README.md#activation-and-standalone-use):

```sh
curl -L -o big-apple-connect-box https://github.com/malewis5/big-apple-connect-box/releases/latest/download/big-apple-connect-box_linux_arm64
chmod +x big-apple-connect-box
./big-apple-connect-box        # one M-Lab speed test, saved to this month's scans-YYYY-MM.db
./big-apple-connect-box ping   # one round of pings, DNS lookups and HTTPS checks, saved locally
```

| System | Archive (program + systemd) | Standalone binary |
|---|---|---|
| Raspberry Pi / Linux (`arm64`) | `big-apple-connect-box_linux_arm64.tar.gz` | `big-apple-connect-box_linux_arm64` |

Other Linux architectures can [build from source](apps/box/README.md#build-from-source).
[Verify a download](apps/box/README.md#verify-a-download) shows how to check
that your copy is genuine.

## What it measures

- **Speed tests (`scans`):** at random times, about six hours apart on average,
  M-Lab NDT7 download and upload throughput, latency, download retransmission,
  server details, and download and upload test UUIDs, plus the box's interface,
  connection type (Ethernet or Wi-Fi) and negotiated link speed.
- **Reachability (`pings`):** every minute, five pings each to the router,
  `1.1.1.1` and `8.8.8.8`, stamped with the kernel boot ID, uptime and clock
  synchronization state so power cuts, router drops and ISP outages can be told
  apart.
- **Name lookups (`dns_lookups`):** alongside each minute's pings, DNS lookups
  for `cloudflare.com` and `google.com` through the box's configured resolver
  in `/etc/resolv.conf`.
- **HTTPS (`https_checks`):** each minute, two small requests check whether
  Cloudflare and Google return the expected HTTP 204 response over TLS.

## The repository

```
apps/box/      the measuring program, in Go (Linux / Raspberry Pi)
apps/web/      the website, in Next.js
```

For the full details (what each scan and round records, the SQLite schema,
systemd setup, [Mender](https://mender.io) device updates and how releases are
made), see [`apps/box/README.md`](apps/box/README.md).

To work on the website (`apps/web`), install [Node.js](https://nodejs.org)
and [pnpm](https://pnpm.io), then:

```sh
pnpm install
pnpm dev      # run the website at http://localhost:3000
pnpm lint     # check the website
pnpm build    # build the website
```

To work on the measuring program (`apps/box`), install [Go](https://go.dev),
then:

```sh
cd apps/box
go vet ./...
go test -count=1 ./...
GOOS=linux GOARCH=arm64 CGO_ENABLED=0 go build -o bin/big-apple-connect-box .
```

## Get involved

Questions, problems and corrections are welcome as
[issues](https://github.com/malewis5/big-apple-connect-box/issues).
[CONTRIBUTING.md](CONTRIBUTING.md) explains how to propose a change. Report
security problems privately, as [SECURITY.md](SECURITY.md) describes.

## License

[Apache-2.0](LICENSE). Use, copy, change and share it for any purpose, as long as
you keep the copyright and license notices and say what you changed.
