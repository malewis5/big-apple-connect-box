# Measurements API (v1)

Portable HTTP + PostgreSQL contract for ingesting and viewing Big Apple Connect Box measurements.

This API is served inside `apps/web` for single-deploy simplicity, but its database schema ([Drizzle migrations](migrations)) and storage layer (`lib/measurements/`) depend only on standard PostgreSQL (`DATABASE_URL`). Any municipality, agency, or community group can either self-host `apps/web` against their own Postgres instance or implement these endpoints in their own stack.

## Privacy model

- **Structurally zero-PII, zero free-text measurements.** Measurement tables accept only timestamps, numbers, booleans, compile-time build `version`, ephemeral per-boot kernel `boot_id`, and closed enums (`router | 1.1.1.1 | 8.8.8.8`, `cloudflare.com | google.com`, `ethernet | wifi | other`).
- **Local-only columns never enter the cloud.** The ingest API explicitly rejects `client_ip`, `download_uuid`, `upload_uuid`, `server_ip`, `server_fqdn`, `interface`, `nameservers`, `error`, and `output`. Those stay only in the box's local SQLite database.
- **Split custody.** If an agency or partner wants to track which apartment received which unit, they keep `box_id <-> apartment` in their own system — never in this database.
- **Separated tokens.** Each box has two independent random secrets stored only as SHA-256 hashes in Postgres:
  - `ingest_token`: stays on the Pi; authorizes `POST /api/v1/ingest`.
  - `view_token`: printed in the resident's QR URL; authorizes `GET` and `DELETE` on `/api/v1/boxes/:viewToken`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes (for API routes) | Standard PostgreSQL connection string (`postgres://...`) |
| `PROVISION_API_KEY` | For `POST /api/v1/boxes` | Bearer secret authorizing bench provisioning |

Production builds apply [versioned migrations](../README.md#postgresql-migrations)
before deploying the website and API. For local or self-hosted PostgreSQL 14+,
export `DATABASE_URL` and run `pnpm --filter web db:migrate` from the repository root.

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

Request body (all arrays optional; omitted arrays default to empty):

```json
{
  "app_version": "0.2.3",
  "scans": [
    {
      "started_at": "2026-12-10T14:00:00.000Z",
      "completed_at": "2026-12-10T14:00:22.410Z",
      "version": "0.2.3",
      "passed": true,
      "download_throughput": 285.4,
      "download_latency": 12.8,
      "download_retransmission": 0.14,
      "upload_throughput": 34.2,
      "upload_latency": 18.1,
      "link_type": "ethernet",
      "link_speed_mbps": 1000
    }
  ],
  "pings": [
    {
      "at": "2026-12-10T14:01:00.000Z",
      "clock_synchronized": true,
      "boot_id": "550e8400-e29b-41d4-a716-446655440000",
      "uptime": 3600.5,
      "version": "0.2.3",
      "target": "router",
      "received": true,
      "rtt_ms": 0.42,
      "ran": true
    }
  ],
  "dns_lookups": [
    {
      "at": "2026-12-10T14:01:00.000Z",
      "clock_synchronized": true,
      "boot_id": "550e8400-e29b-41d4-a716-446655440000",
      "uptime": 3600.5,
      "version": "0.2.3",
      "name": "cloudflare.com",
      "resolved": true,
      "rtt_ms": 14.2
    }
  ]
}
```

- Inserts are idempotent (`ON CONFLICT DO NOTHING`). `accepted` counts newly inserted rows (`0` on exact retry).
- Updates `boxes.last_seen_at` monotonically and (when supplied) `boxes.app_version`.
- Batch limits: max `50` scans, `1500` pings, `1000` DNS lookups per request; max request body `512 KiB`.
- `200 OK`: `{ "box_id": "...", "accepted": { "scans": 1, "pings": 1, "dns_lookups": 1 } }`.
- `401 Unauthorized`: invalid bearer token.
- `400 Bad Request`: invalid fields or forbidden local-only keys (`client_ip`, `download_uuid`, `upload_uuid`, `server_ip`, `server_fqdn`, `interface`, `nameservers`, `error`, `output`).

#### Optional HTTPS observations (schema 1)

Each `rounds[]` entry may include `https_checks` with at most one check each
for `cloudflare` and `google`. See the [complete example batch](../../box/testdata/ingest-v1.json).
Older rounds omit this field. The server stores checks with their parent round;
replaying the round does not append checks or change its receipt count.

`offset_us` is relative to round start. `dns_us`, `tcp_us` and `tls_us` are
stage durations. `ttfb_us` and `duration_us` are measured from request start
through the first response byte and the response headers, respectively.
Unobserved timings and HTTP `status` are `null`. `failure_stage` is `null`
for HTTP 204, `status` for other responses, or `dns`, `tcp`, `tls` or `http`
when no valid status was received. `timed_out` distinguishes a deadline from
other failures. The resident API does not expose or score these observations.

Deploy the updated web app **before** updating upload-enabled boxes. The
production migration adds `https_checks` if missing; older ingest validators
reject the new field.

### `GET /api/v1/boxes/:viewToken?days=7`

Read status, recent speed tests, and reachability/outage summary for the box matching `:viewToken`, strictly scoped to the last `days` days (`1`–`30`, default `7`).

- Always returns `Cache-Control: no-store`.
- `status` is `"waiting"` (never checked in), `"online"` (seen within the last 15 minutes), or `"offline"`.
- `404 Not Found`: unknown or malformed `viewToken`.

### `DELETE /api/v1/boxes/:viewToken`

Delete the box and all of its stored measurements (`ON DELETE CASCADE`).

- `204 No Content`: deleted.
- `404 Not Found`: unknown or malformed `viewToken`.
