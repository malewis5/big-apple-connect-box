# Measurements API (v1)

Portable HTTP + PostgreSQL contract for ingesting and viewing Big Apple Connect Box measurements.

This API is served inside `apps/web` for single-deploy simplicity, but its database schema ([Drizzle migrations](migrations)) and storage layer (`lib/measurements/`) depend only on standard PostgreSQL (`DATABASE_URL`). Any municipality, agency, or community group can either self-host `apps/web` against their own Postgres instance or implement these endpoints in their own stack.

## Privacy model

- **Resident**: the printed Claim Key links one box to one verified account. The resident can claim multiple boxes. The QR code points to `/claim` and contains no key.
- **Device**: the Pi uses a separate random token to fetch its upload policy and send results. Only the provisioning operator handles the registration credential. Don’t put account information or a Claim Key on the Pi.
- **Storage**: the server stores hashes of both secrets. It associates results with a box ID linked to the account. The measurement [allowlist](../lib/measurements/validate.ts) accepts error categories but excludes arbitrary error messages, addresses of clients and resolvers, interface names and M-Lab IDs.
- **Legacy**: existing report tokens are not Claim Keys. They only grant access to their original QR reports. A claimed box has no view token.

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

Register an unclaimed box after verifying the flash. Requires `Authorization: Bearer <PROVISION_API_KEY>` and `Content-Type: application/json`.

Hash the ingest token as issued. For the Claim Key, remove spaces and hyphens, convert to uppercase, and hash the 12 ASCII characters. Use SHA-256 with lowercase hexadecimal output for both hashes. The key alphabet is `23456789ABCDEFGHJKMNPQRSTUVWXYZ`.

Example registration with illustrative hashes:

```json
{
  "box_id": "bac_7k4m9p2x",
  "ingest_token_hash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "claim_key_hash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "development": "Queensbridge Houses",
  "isp": "optimum"
}
```

- `201 Created`: registered or retried the same registration without changing ownership.
- `409 Conflict`: another registration uses the ID or a hash.
- `400 Bad Request`: invalid field format.
- `401 Unauthorized`: missing or wrong `PROVISION_API_KEY`.
- `415 Unsupported Media Type`: non-JSON `Content-Type`.

### `POST /api/v1/upload-policy`

Send an empty request with `Authorization: Bearer <ingest_token>`. The server returns `200` with `{"upload_since":null}` for an unclaimed, paused or legacy device, or `{"upload_since":"2026-12-17T14:28:09.123Z"}` when sharing is enabled. The response contains no account details. Missing or unknown credentials return `401`. Unavailable storage returns `503`. Polling never updates `last_seen_at` or saves measurements.

Check permission on every upload run, not when measuring. `upload_since` is the inclusive UTC millisecond cutoff for the current consent window. A pause disables uploads. Resuming starts a fresh window; an outage alone does not. See [local measurements and uploads](../../box/README.md#local-measurements-and-uploads).

### `POST /api/v1/ingest`

Send `Authorization: Bearer <ingest_token>` and `Content-Type: application/json`. The server checks upload permission before reading the request body and again when writing. Only send synchronized rounds (`at`) and scans (`started_at`) starting within the current window. A single ineligible row rejects the entire batch, including on retries.

Send `schema: 1` and `app_version` on every request. Omit `rounds` and `scans` for a heartbeat:

```json
{
  "schema": 1,
  "app_version": "dev"
}
```

A heartbeat updates `last_seen_at` and `app_version` without adding measurements. For a data upload, include `rounds` or `scans` with their nested observations. Don’t send top-level `pings` or `dns_lookups`.

A request can include up to 500 rounds and 50 scans within 512 KiB. Each batch commits atomically. Rounds and scans each use `(box_id, boot_id, uptime_us)` to identify duplicates. Retrying a parent doesn’t append or replace observations.

A `200 OK` receipt counts newly inserted rounds and scans. Heartbeats and exact retries return both counts as zero:

```json
{
  "box_id": "bac_7k4m9p2x",
  "schema": 1,
  "accepted": { "rounds": 0, "scans": 0 }
}
```

Error responses:

- `400 Bad Request`: unsupported schema, unknown field or invalid value
- `401 Unauthorized`: missing or invalid bearer token
- `403 Forbidden`: sharing is disabled, or the batch contains results outside the upload window or without clock sync
- `413 Content Too Large`: request body over 512 KiB
- `415 Unsupported Media Type`: content type other than JSON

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

### `GET /api/dashboard/boxes/:boxId?days=7`

Requires the owner’s signed-in session. Returns a private, uncached report for the selected box. A missing session returns `401`. An unknown box or a box that belongs to another account returns `404`. The report covers 1 to 30 days. Check `reachability.total_rounds` and `scans` for actual measurements, not just a recent check-in.

### `GET /api/v1/boxes/:viewToken?days=7` (legacy only)

Read status, recent speed tests, and reachability/outage summary for the box matching `:viewToken`, strictly scoped to the last `days` days (`1`–`30`, default `7`).

- Always returns `Cache-Control: no-store`.
- `status` is `"waiting"` (never checked in), `"online"` (seen within the last 15 minutes), or `"offline"`.
- `404 Not Found`: unknown or malformed `viewToken`.

### `DELETE /api/v1/boxes/:viewToken` (legacy only)

Delete the box and all of its stored measurements (`ON DELETE CASCADE`).

- `204 No Content`: deleted.
- `404 Not Found`: unknown or malformed `viewToken`.
