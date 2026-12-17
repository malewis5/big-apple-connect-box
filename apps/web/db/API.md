# Measurements API (v1)

Portable HTTP + PostgreSQL contract for ingesting and viewing Big Apple Connect Box measurements.

This API is served inside `apps/web` for single-deploy simplicity, but its database schema (`schema.sql`) and storage layer (`lib/measurements/`) depend only on standard PostgreSQL (`DATABASE_URL`). Any municipality, agency, or community group can either self-host `apps/web` against their own Postgres instance or implement these endpoints in their own stack.

## Privacy model

- Only fields in the [schema 1 allowlist](../lib/measurements/validate.ts) are accepted. The box sends test outcomes and categorical errors, never arbitrary messages. Household addresses, DNS resolver addresses, interface names, server identifiers, M-Lab IDs, device health, traffic volume and detailed NDT samples stay on the box. The two fixed public ping targets are labels, not household addresses.
- **Split custody.** If an agency or partner wants to track which apartment received which unit, they keep `box_id <-> apartment` in their own system — never in this database.
- **Separated tokens.** Each box has two independent random secrets stored only as SHA-256 hashes in Postgres:
  - `ingest_token`: stays on the Pi; authorizes `POST /api/v1/ingest`.
  - `view_token`: printed in the resident's QR URL; authorizes `GET` and `DELETE` on `/api/v1/boxes/:viewToken`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes (for API routes) | Standard PostgreSQL connection string (`postgres://...`) |
| `PROVISION_API_KEY` | For `POST /api/v1/boxes` | Bearer secret authorizing bench provisioning |

Use a fresh PostgreSQL 14+ database. This schema does not migrate existing measurement tables:

```sh
psql "$DATABASE_URL" -f apps/web/db/schema.sql
```

## Endpoints

### `POST /api/v1/boxes`

Register a provisioned box. Requires `Authorization: Bearer <PROVISION_API_KEY>` and `Content-Type: application/json`.

Request body:

```json
{
  "box_id": "bac_7k4m9p2x",
  "ingest_token_hash": "<64-char lowercase sha256 hex>",
  "view_token_hash": "<64-char lowercase sha256 hex>",
  "development": "Queensbridge Houses",
  "isp": "optimum"
}
```

- `201 Created`: box registered.
- `409 Conflict`: `box_id` or a token hash is already registered.
- `400 Bad Request`: invalid field format.
- `401 Unauthorized`: missing or wrong `PROVISION_API_KEY`.
- `415 Unsupported Media Type`: non-JSON `Content-Type`.

### `POST /api/v1/ingest`

Upload a batch of measurements (or an empty heartbeat) from a box. Requires `Authorization: Bearer <ingest_token>` and `Content-Type: application/json`. Authentication is verified before parsing the batch body.

Both `schema: 1` and `app_version` are required. Omit `rounds` and `scans` for a heartbeat. A small example:

```json
{
  "schema": 1,
  "app_version": "v1.0.0",
  "rounds": [{
    "boot_id": "550e8400-e29b-41d4-a716-446655440000",
    "uptime_us": 3600500000,
    "at": "2026-12-10T14:01:00.000Z",
    "clock_synchronized": true,
    "version": "v1.0.0",
    "duration_us": 45000,
    "probe_count": 1,
    "probe_interval_us": 500000,
    "probe_timeout_us": 2000000,
    "network": null,
    "probes": [{"target":"router","seq":1,"offset_us":0,"outcome":"reply","error":null,"rtt_us":420}],
    "lookups": [{"name":"google.com","offset_us":0,"duration_us":14200,"outcome":"resolved","address_count":2}]
  }]
}
```

See the [full round and scan example](../lib/measurements/wire-fixture.ts) and [Go wire types](../../box/upload_contract.go). Fields below the batch level are required. `null` means not observed, not zero. Timestamps must be canonical UTC strings with milliseconds, from `1970-01-01T00:00:00.000Z` through `2100-01-01T00:00:00.000Z` inclusive. Fields ending in `_us` are nonnegative safe integers in microseconds. Offsets are measured from the parent start on a monotonic clock. Versions are `dev`, a 12-character lowercase hexadecimal revision optionally followed by `+dirty`, or `X.Y.Z` with an optional `v` prefix.

- A round contains up to 32 probes, 8 lookups and one optional wired network reading. The reading includes link and route status and cumulative error and drop counts. A scan contains its speed summary, up to two phases, a network reading or `null` and up to 600 latency probes. Sequence numbers start at 1 per target per parent. Only replies can carry an RTT. A timeout means a sent packet went unanswered; send and socket errors do not mean packet loss.
- Every scan phase includes `setup_end_offset_us`. This is the monotonic offset from scan start when the setup call returned, even on `start_error`. It is `null` if setup was never attempted. `start_offset_us` marks the attempt, not the start of data transfer. Only successful setup establishes a stream; `end_offset_us` records its end, not the end of a failed setup. When observed, offsets must be ordered: start ≤ setup end ≤ stream end.
- A request holds up to 500 rounds and 50 scans, subject to a total 512 KiB body limit. The whole batch commits atomically. Each parent type has its own key `(box_id, boot_id, uptime_us)`. The token determines the box. First write wins: retries cannot add or replace children. The server updates `last_seen_at` monotonically and records `app_version` even on heartbeats.
- `200 OK`: `{ "box_id": "...", "schema": 1, "accepted": { "rounds": 1, "scans": 0 } }`. Both counts are always present and count only newly inserted parents. An exact retry returns two zeros.
- `400 Bad Request`: unknown key at any depth, invalid field or wrong schema. `401 Unauthorized`: invalid bearer token. `413 Content Too Large`: body over 512 KiB. `415 Unsupported Media Type`: not JSON.

### `GET /api/v1/boxes/:viewToken?days=7`

Read status, recent speed tests, and reachability/outage summary for the box matching `:viewToken`, strictly scoped to the last `days` days (`1`–`30`, default `7`).

The server groups packets, network readings and DNS lookups by round without a raw-row limit. Scan latency probes never count toward reachability. The report includes scan summaries, not raw diagnostic children.

`reachability.uptime_pct` measures the box’s observed connectivity, not the provider’s uptime or a fraction of wall-clock time. It is `100 × online_rounds / measured_rounds`, rounded to two decimals, or `null` if none were measurable. `measured_rounds = total_rounds - ping_error_rounds`. Five successful checks and five with no route give 50%, even if there are additional inconclusive checks.

Each round contributes to the first matching state and its corresponding `*_rounds` count:

1. Any external reply wins over local evidence. The state is `online` unless there was at least one DNS lookup and all lookups failed (none resolved or unknown), in which case it is `dns_outage`.
2. `link_down`: an observed Ethernet link (`link_status=ok`) has no carrier, unless a known default route uses another interface (`route_status=ok`, `route_on_wired=false`).
3. `no_route`: the box read the routing table and found no default route (`route_status=absent`). A route without a gateway, an unreadable table and a missing reading do not establish this.
4. `send_unreachable`: at least one external probe was attempted and every external attempt failed to send with `network_unreachable` or `host_unreachable`. No packet loss or specific fault is inferred. These three local states count against connectivity but not toward the internet and DNS interruption estimate.
5. An external timeout with a router reply is `isp_outage`. Without a router reply, both an external timeout and a router timeout are required for `router_unreachable`. Neither state proves the cause.
6. Everything else is `ping_error` (inconclusive), including permission or socket errors alone. Only this state is excluded from the denominator.

Times are estimates. Within a boot, the latest available synchronized round anchors reported stretch times using uptime. Without an anchor, stretch timestamps are `null`. Gaps longer than 90 seconds and restarts split stretches. A lone observation can have zero estimated duration; it still counts as one check.

- Always returns `Cache-Control: no-store`.
- `status` is `"waiting"` (never checked in), `"online"` (seen within the last 15 minutes), or `"offline"`.
- `404 Not Found`: unknown or malformed `viewToken`.

### `DELETE /api/v1/boxes/:viewToken`

Delete the box and all of its stored measurements (`ON DELETE CASCADE`).

- `204 No Content`: deleted.
- `404 Not Found`: unknown or malformed `viewToken`.
