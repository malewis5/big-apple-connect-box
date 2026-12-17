# V1 plan: wired internet diagnostics

> Collect the most useful underlying observations at the lowest reasonable cost. Preserve their timing, measurement context, and uncertainty. Derive conclusions later.

**Goal:** Give an administrator with read-only access to the Pi's monthly SQLite files enough evidence to reconstruct a reported incident. For boxes with upload enabled, preserve the same distinctions remotely wherever privacy allows. A standalone box remains useful without an account, backend, or internet connection.

This document records the implemented v1 design for a single test Raspberry Pi 5 (clean cutover, no backwards compatibility or migrations), synthetic verification results, and the remaining physical bench checklist. [The readiness assessment](v1_readiness.md) is the broader roadmap, not the release checklist. No WiFi testing in v1.

## 1. What v1 answers

| Question | Evidence recorded | What remains uncertain |
|---|---|---|
| Was the Pi measuring? | `rounds` (`boot_id`, `uptime_us`, `at`, `clock_synchronized`, `duration_us`, schedule), local `device_health` | A gap alone cannot distinguish power loss, a failed service, or a failed write. |
| Was the wired link up? | Route-independent `network_state` (`carrier`, `oper_state`, `speed_mbps`, `duplex`, `carrier_changes`, `mtu`, cumulative error/drop/CRC counters) | A counter increase does not identify a bad cable or port; counters reset across link/boot events. |
| Could the Pi reach the router? | `network_state` (`address_status`, `route_status`, `route_on_wired`, `has_gateway`), gateway burst `pings` | A router may ignore ICMP; neighbor state is deferred. |
| Could it reach the internet? | Separate timed per-packet `pings` (`seq` from 1) for `1.1.1.1` and `8.8.8.8` | Neither target represents the entire internet; two failures do not prove ISP fault. |
| Did name resolution work? | `dns_lookups` (`duration_us` on success and failure, `address_count`, typed `outcome`) | A cached answer does not establish upstream DNS availability. |
| Did latency change under load? | `latency_probes` (1 Hz before/during/between/after scans) alongside `scan_phases` and local `scan_samples` | The data cannot identify the exact queue or measure total household traffic. |

## 2. Implemented design and contract

Source of truth: [observations.go](apps/box/observations.go), [upload_contract.go](apps/box/upload_contract.go), [store.go](apps/box/store.go), and [schema.sql](apps/web/db/schema.sql).

- **Time and keys:** All offsets and durations ending in `_us` are `int64` microseconds on Go's monotonic clock relative to the parent's start stamp. Parents (`rounds` and `scans`) are keyed remotely by `(box_id, boot_id, uptime_us)` and keep original wall-clock UTC timestamps plus `clock_synchronized`. Unsynchronized timestamps are never rewritten.
- **Uncertainty:** `NULL` means not observed; `0` is an observed zero. Each `network_state` and `device_health` group carries a closed `ReadStatus` (`ok`, `absent`, `unavailable`, `read_error`, `ambiguous`).
- **Typed outcomes:** Probes separate `reply`, `timeout`, `send_error`, `socket_error`, and `unknown`, with errno-derived `error` (`network_unreachable`, `host_unreachable`, `permission`, `other`). Send and socket errors are never collapsed into packet loss. Lookups separate `resolved`, `no_addresses`, `not_found`, `timeout`, `temporary`, `error`, and `unknown`.
- **Scheduled bursts ([round.go](apps/box/round.go), [ping.go](apps/box/ping.go), [host.go](apps/box/host.go), [dns.go](apps/box/dns.go)):** Keeps the existing [one-minute timer](apps/box/deploy/big-apple-connect-box-ping.timer) and [30-second service limit](apps/box/deploy/big-apple-connect-box-ping.service). Sends 5 probes per target at 500 ms intervals with 2 s per-packet timeout, concurrent across targets, one unprivileged `udp4` ICMP socket per attempt matched by sequence and per-packet nonce, plus 2 DNS lookups (`cloudflare.com`, `google.com`).
- **Local snapshots ([network.go](apps/box/network.go), [link.go](apps/box/link.go), [device.go](apps/box/device.go)):** Route-independent wired Ethernet discovery under `/sys/class/net/` (`type == 1`, `/device/uevent` present, no `DEVTYPE`, no `wireless` dir), link/counter/IPv4/route groups, and local-only `device_health` (CPU temp milli-°C, 1-min load average, `MemAvailable` kB, Raspberry Pi `rpi_volt` hwmon `in0_lcrit_alarm`). Preserves [boundary_test.go](apps/box/boundary_test.go) isolation: no extra privileges, no `os/exec`, no `golang.org/x/sys/unix`, no cgo; `syscall` is restricted strictly to allowlisted errno constants.
- **Scans and loaded latency ([scan.go](apps/box/scan.go), [ndt7.go](apps/box/ndt7.go), [latency.go](apps/box/latency.go), [summary.go](apps/box/summary.go)):** M-Lab latency summaries report minimum TCP RTT. Local `scans` rows persist the probe schedule (`latency_interval_us`, `latency_timeout_us`, `latency_before_us`, `latency_after_us`) and derive `Scan.Link` from the single pre-test `NetworkState` snapshot (including alternate-route handling). Each `scan_phases` row records `start_offset_us` (setup attempt, local + wire), nullable `setup_end_offset_us` (when `StartDownload`/`StartUpload` returned on success or failure, `NULL` if not attempted; local + wire), local-only `stream_start_offset_us` (when the stream opened on success, `NULL` if no stream started — no fake stream timestamps invented), `end_offset_us` (`NULL` if no stream), and receiver `elapsed_us` / local `bytes` (client `AppInfo` for download; server `TCPInfo` for upload). Only probes sent in `[stream_start_offset_us, end_offset_us)` count as loaded; discovery, retries, and failed setup stay `before`/`between` until `setup_end_offset_us`. Local `scan_samples` (max 2,048/scan) prefer `AppInfo` elapsed except server upload samples prefer `TCPInfo`. Up to 600 `latency_probes` run at 1 Hz from 5 s before `runTest` through 5 s afterward, outside its 55 s timeout. Correlate overlapping rounds by `(boot_id, uptime_us)`.
- **Atomic parent/child wire contract (schema 1):** Uploads nested `wireBatch{schema: 1, rounds: [...], scans: [...]}` cut by encoded size (`256 KiB` cap vs. API `512 KiB` limit) and parent count (up to 120 rounds / 25 scans per batch, up to 20 batches per 90 s run, up to 11 splits / 4 deferred retries per run). `health` reports `bac_new_scans` and `bac_new_rounds` past saved parent cursors. Each parent and its children are ingested atomically in one Postgres transaction under `(box_id, boot_id, uptime_us)` so retries are idempotent and partial parents never exist.
- **Uptime semantics and unsynced boot limits:** Local reference SQL ([reason_test.go](apps/box/reason_test.go)) and the cloud dashboard share exact round-state precedence: external reply (`online`, or `dns_outage` if all lookups failed with non-unknown outcomes) > wired link down (`carrier = false`, unless a default route is `ok` on another interface) > explicit missing default route (`route_status = 'absent'`) > all external sends failed with `network_unreachable`/`host_unreachable` > external timeouts with router reply (`isp_outage`) > external timeouts with router timeout (`router_unreachable`) > `ping_error` (unverified). Only `ping_error` is excluded from the uptime denominator; local link/route failures reduce uptime without claiming ISP/provider downtime. Pre-NTP rounds reconstruct exact timestamps via `(boot_id, uptime_us)` once any later round in the same boot syncs; a boot whose clock never synced has `NULL` wall-clock timestamps locally and does not appear in a windowed cloud view (`GET /api/v1/boxes/:viewToken?days=N`) if its stale clock falls outside the requested window.

| Local SQLite table | Parent and timing | Uploaded remotely (schema 1) | Local only / excluded |
|---|---|---|---|
| `rounds` | `(boot_id, uptime_us)`, UTC `at`, `duration_us`, schedule | Timing, sync marker, version, schedule | Local SQLite `id` |
| `network_state` | `round_id` or `scan_id`, `offset_us` | Group statuses, link state, error/drop/CRC counters, `route_on_wired`, `has_gateway` | `interface`, `ipv4`, `prefix_len`, `route_interface`, `gateway`, byte/packet traffic counters |
| `device_health` | `round_id`, `offset_us` | Never uploaded | All fields stay local |
| `pings` | `round_id`, `role`, `seq` (from 1), `offset_us` | `target` role, `seq`, `offset_us`, `outcome`, `error`, `rtt_us` | Raw `target` IP, `detail` text |
| `dns_lookups` | `round_id`, `name`, `offset_us` | Allowlisted `name`, `offset_us`, `duration_us`, `outcome`, `address_count` | `nameservers`, `detail` text; returned answer IPs are discarded (never stored locally or uploaded) |
| `scans`, `scan_phases`, `scan_samples` | `(boot_id, uptime_us)`, monotonic `duration_us`, local latency schedule | Safe M-Lab summaries, phase outcomes, `start_offset_us`, `setup_end_offset_us`, `end_offset_us`, elapsed time, sample counts and truncation, `network` | `ServerFQDN`, `ServerIP`, `ClientIP`, UUIDs, `error`/`detail`, `bytes`, `stream_start_offset_us`, local latency schedule columns, all `scan_samples` |
| `latency_probes` | `scan_id`, `role`, `seq` (from 1), `phase`, `offset_us` | `phase` + safe probe fields | Raw `target` IP, `detail` text |

## 3. Clean cutover and reset guidance

There is no automatic migration or legacy-schema support. `openDB` refuses to alter tables or rows in pre-v1 or unversioned dev SQLite shards (`errEarlierSchema`), though opening a shard can still touch file permissions (`0600`) and SQLite WAL/journal metadata. To cut over a test Pi without deleting prior files:

1. Stop all three box timers (`big-apple-connect-box*.timer`) and wait for any running `big-apple-connect-box*.service` units to finish.
2. Move all existing `scans-*.db*` (including any unversioned dev shards) and `upload-state.json` out of `/data/big-apple-connect-box/` into a backup directory **before** installing the new release. `upload.json` holds only `endpoint` and `ingest_token`; keep it only if re-provisioning the matching `ingest_token_hash` in the new cloud database.
3. If upload is enabled, initialize a **new** PostgreSQL database from [apps/web/db/schema.sql](apps/web/db/schema.sql) (never migrate legacy tables) and re-provision the box via `POST /api/v1/boxes` with `ingest_token_hash` (matching `upload.json`) and a separate resident `view_token_hash` (derived from the resident `view_token`, which is not in `upload.json`).
4. Install the new release and start the timers (`install.sh`).
5. Verify a fresh round is written in `/data/big-apple-connect-box/`. When upload is configured (`upload.json` present), run `big-apple-connect-box upload` from `/data/big-apple-connect-box` as the `big-apple-connect-box` service user (unconfigured boxes exit 0 without uploading) and verify `GET /api/v1/boxes/:viewToken` returns the new box data.

## 4. Verification: synthetic results vs. physical bench

Synthetic tests prove schema, bounded storage, SQL queries, and replay logic in isolation; they do **not** replace physical Raspberry Pi 5 bench verification.

### Measured synthetic results (reproducible, no live data)

| Check | Command | Measured result | Gate / status |
|---|---|---|---|
| 31-day SQLite normal month ([volume_test.go](apps/box/volume_test.go)) | `cd apps/box && BOX_VOLUME=1 go test -count=1 -run TestMonthlyVolume -timeout=15m -v .` | 44,640 rounds, 669,600 packets, 89,280 DNS, 124 scans, 49,600 samples, 11,160 scan probes (10 min/day upstream timeout): **59,736,000 B (56.97 MiB)** including WAL and SHM (22.79 s total suite) | Pass (< 256 MiB target, < 512 MiB `LimitFSIZE`) |
| 31-day SQLite persistent failure month ([volume_test.go](apps/box/volume_test.go)) | Same command | 44,640 rounds, 669,600 packets, 89,280 DNS, 124 scans with max 200-byte send/DNS/start errors, 3,720 scan probes: **242,589,584 B (231.35 MiB)** including WAL and SHM | Pass (< 256 MiB target, < 512 MiB `LimitFSIZE`) |
| Disposable PostgreSQL 16.11 30-day window ([postgres-window.test.ts](apps/web/lib/measurements/postgres-window.test.ts)) | `cd apps/web && env -i PATH=/opt/homebrew/bin:/usr/bin:/bin BAC_TEST_POSTGRES_BIN=/opt/homebrew/opt/postgresql@16/bin node --test lib/measurements/postgres-window.test.ts` | Private Unix socket, TCP disabled: 360 batches ingested, 43,200 rounds, 648,000 round probes, 86,400 lookups, 43,201 `network_readings`, 1 scan/phase/latency probe (numeric & `NULL` `setup_end_offset_us`); replay accepted 0 new parents; forced child constraint rolled back atomically; 30-day dashboard returned 43,200 rounds and 1-day returned 1,440 (7.21 s) | Pass (exit 0); `node --test "lib/**/*.test.ts"` 59 passed / 0 skipped, including memory and SQL parity for link-down/no-route/unreachable denominator and router-timeout rules |

*Assumptions:* `volume_test.go` writes via one WAL connection per shard with a `FULL` checkpoint retaining sidecars; physical Pi SD-card open/close latency and `/data` partition headroom still require bench measurement.

### Physical Pi 5 bench acceptance checklist (pending)

Run on the test Pi 5 under the real systemd units and service sandbox (`big-apple-connect-box`):

- [ ] **Host read inventory & Pi-only power alarm snapshot:** Verify readable `/sys/class/net/<wired>/*`, `/proc/net/route`, `/sys/class/thermal/thermal_zone0/temp`, `/proc/loadavg`, `/proc/meminfo`, and Pi-only `/sys/class/hwmon/*/in0_lcrit_alarm` (`rpi_volt` -> `power_source = hwmon_in0_lcrit_alarm`, noting it is an alarm bit rather than a full firmware throttling bitmask) under `big-apple-connect-box-ping.service` in both cable-present and cable-absent states.
- [ ] **Cable removal, brief flap, speed renegotiation:** Confirm `carrier`, `oper_state`, `carrier_changes`, and `speed_mbps` reflect transitions without breaking round persistence, and confirm cable unplug reduces uptime as a local connectivity failure rather than `ping_error` or ISP outage.
- [ ] **No address, no route, gatewayless route:** Confirm distinguishable `address_status` / `route_status` / `has_gateway` records even when no gateway ping is attempted.
- [ ] **Total outage runtime:** Confirm a fully timed-out round (all targets + both DNS) finishes comfortably under 15 s (and within the 30 s service limit) with every probe recorded as `timeout` vs `send_error`.
- [ ] **Speed test, loaded latency & independent ping comparison:** Confirm scans fit inside the [3-minute service limit](apps/box/deploy/big-apple-connect-box.service), `scan_phases` (`start_offset_us`, `setup_end_offset_us`, `stream_start_offset_us`, `end_offset_us`), `scan_samples`, and `latency_probes` capture pre/during/between/post phases accurately, and compare `latency_probes` against an independent ping run during the scan while confirming throughput/RTT match an uninstrumented baseline.
- [ ] **Reboot before NTP sync and month rollover:** Confirm `boot_id` + `uptime_us` ordering and unsynchronized timestamp preservation.
- [ ] **Offline backlog and recovery (if upload enabled):** Disconnect uplink, verify local continuity, reconnect, and confirm idempotent replay without duplicates or 413/512 KiB batch failures.
- [ ] **Storage on `/data`:** Confirm actual `/data` partition size accommodates 13 retained monthly shards plus WAL/temp headroom.
- [ ] **Dual incident review:** Reconstruct a bench incident once from local SQLite alone and once from uploaded cloud fields; verify unknowns remain explicit rather than inferred.

## 5. Deferred beyond v1

Upload attempt telemetry (`upload_attempts`), gateway neighbor/ARP state, free disk space inside the collector binary (available via Mender inventory wrapper), fleet pilot rollout and legacy migration/compatibility, WiFi testing, dedicated third-party HTTPS probes, IPv6 diagnostics, direct DNS wire queries, DHCP lease integration, continuous event monitoring, faster polling, failure-triggered bursts, router/modem telemetry, and service-plan metadata.
