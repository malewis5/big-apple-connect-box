# Measurements API (v1)

Portable HTTP + PostgreSQL contract for ingesting and viewing Big Apple Connect Box measurements.

This API is served inside `apps/web` for single-deploy simplicity, but its database schema (`schema.sql`) and storage layer (`lib/measurements/`) depend only on standard PostgreSQL (`DATABASE_URL`). Any municipality, agency, or community group can either self-host `apps/web` against their own Postgres instance or implement these endpoints in their own stack.

## Privacy model

- **No PII in the cloud database.** Boxes are keyed only by a random opaque `box_id`. No resident names, emails, apartment numbers, or hardware MAC addresses are stored.
- **No household IP addresses or M-Lab lookup keys.** The ingest API explicitly rejects `client_ip`, `download_uuid`, `upload_uuid`, and local DNS `nameservers`. Router ping targets must be normalized to `"router"` before upload.
- **Split custody.** If an agency or partner wants to track which apartment received which unit, they keep `box_id <-> apartment` in their own system — never in this database.
- **Separated tokens.** Each box has two independent random secrets stored only as SHA-256 hashes in Postgres:
  - `ingest_token`: stays on the Pi; authorizes `POST /api/v1/ingest`.
  - `view_token`: printed in the resident's QR URL; authorizes `GET` and `DELETE` on `/api/v1/boxes/:viewToken`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | Yes (for API routes) | Standard PostgreSQL connection string (`postgres://...`) |
| `PROVISION_API_KEY` | For `POST /api/v1/boxes` | Bearer secret authorizing bench provisioning |

Apply the schema to any PostgreSQL 14+ database:

```sh
psql "$DATABASE_URL" -f apps/web/db/schema.sql
```

## Endpoints

### `POST /api/v1/boxes`

Register a provisioned box. Requires `Authorization: Bearer <PROVISION_API_KEY>`.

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

### `POST /api/v1/ingest`

Upload a batch of measurements (or an empty heartbeat) from a box. Requires `Authorization: Bearer <ingest_token>`.

Request body (all arrays optional; omitted arrays default to empty):

```json
{
  "app_version": "0.2.2",
  "scans": [
    {
      "started_at": "2026-12-10T14:00:00.000Z",
      "completed_at": "2026-12-10T14:00:22.410Z",
      "version": "0.2.2",
      "passed": true,
      "error": null,
      "server_fqdn": "ndt-mlab1-lga0t.mlab-oti.measurement-lab.org",
      "server_ip": "203.0.113.10",
      "download_throughput": 285.4,
      "download_latency": 12.8,
      "download_retransmission": 0.14,
      "upload_throughput": 34.2,
      "upload_latency": 18.1,
      "interface": "eth0",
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
      "version": "0.2.2",
      "target": "router",
      "received": true,
      "rtt_ms": 0.42,
      "output": null
    }
  ],
  "dns_lookups": [
    {
      "at": "2026-12-10T14:01:00.000Z",
      "clock_synchronized": true,
      "boot_id": "550e8400-e29b-41d4-a716-446655440000",
      "uptime": 3600.5,
      "version": "0.2.2",
      "name": "cloudflare.com",
      "resolved": true,
      "rtt_ms": 14.2,
      "error": null
    }
  ]
}
```

- Inserts are idempotent (`ON CONFLICT DO NOTHING`). Retrying the same batch is safe.
- Updates `boxes.last_seen_at` and (when supplied) `boxes.app_version`.
- Batch limits: max `50` scans, `1500` pings, `1000` DNS lookups per request; max request body `512 KiB`.
- `200 OK`: `{ "box_id": "...", "accepted": { "scans": 1, "pings": 1, "dns_lookups": 1 } }`.
- `401 Unauthorized`: invalid bearer token.
- `400 Bad Request`: invalid fields or forbidden PII keys (`client_ip`, `download_uuid`, `upload_uuid`, `nameservers`).

### `GET /api/v1/boxes/:viewToken?days=7`

Read status, recent speed tests, and reachability/outage summary for the box matching `:viewToken`.

- Query parameter `days`: integer `1`–`30` (default `7`).
- Always returns `Cache-Control: no-store`.
- `200 OK`:

```json
{
  "box_id": "bac_7k4m9p2x",
  "status": "online",
  "development": "Queensbridge Houses",
  "isp": "optimum",
  "app_version": "0.2.2",
  "last_seen_at": "2026-12-10T14:01:05.000Z",
  "window_days": 7,
  "scans": [],
  "reachability": {
    "total_rounds": 120,
    "online_rounds": 118,
    "isp_outage_rounds": 2,
    "router_unreachable_rounds": 0,
    "dns_outage_rounds": 0,
    "ping_error_rounds": 0,
    "uptime_pct": 98.33,
    "stretches": []
  }
}
```

- `status` is `"waiting"` (never checked in), `"online"` (seen within the last 15 minutes), or `"offline"`.
- `404 Not Found`: unknown or malformed `viewToken`.

### `DELETE /api/v1/boxes/:viewToken`

Delete the box and all of its stored measurements (`ON DELETE CASCADE`).

- `204 No Content`: deleted.
- `404 Not Found`: unknown or malformed `viewToken`.
