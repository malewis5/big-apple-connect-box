# `@bac/fleet-protocol`

Shared device protocol implementation (TypeScript and Go) and canonical test vectors for Big Apple Connect managed boxes (`apps/fleet-agent`, `apps/checkin`, and `apps/fleet`).

## Identity and Encoding Conventions

- **Device keypair:** Ed25519 (RFC 8032), generated on the box.
- **Public key wire encoding (`public_key`):** Canonical standard Base64 (RFC 4648 §4, padded, 44 ASCII characters) of the raw 32-byte Ed25519 public key. Non-canonical trailing bits, URL-safe characters, missing padding, and whitespace are rejected.
- **Signature wire encoding (`X-BAC-Signature`):** Canonical standard Base64 (RFC 4648 §4, padded, 88 ASCII characters) of the raw 64-byte Ed25519 signature.
- **Device ID (`X-BAC-Device`):** Full lowercase hexadecimal SHA-256 digest (64 characters, `^[0-9a-f]{64}$`) of the raw 32-byte Ed25519 public key.
- **Short key fingerprint:** First 8 bytes (64 bits, 16 hex characters) of the same SHA-256 digest, uppercase, grouped into 4 blocks of 4 separated by hyphens (`XXXX-XXXX-XXXX-XXXX`, e.g. `21FE-31DF-A154-A261`) for HDMI console, `box.local`, and dashboard enrollment confirmation.
- **Explicit `User-Agent`:** `bac-fleet-agent/<version>` (e.g. `bac-fleet-agent/v0.0.4-17-g2d6b351+b142`).

## Request Signing (`bac-fleet-v1`)

Every device request carries:

- `X-BAC-Device`: 64-character lowercase hex device ID
- `X-BAC-Timestamp`: canonical base-10 non-negative Unix timestamp in milliseconds
- `X-BAC-Signature`: canonical standard Base64 Ed25519 signature

The Ed25519 signature is computed over the exact UTF-8 bytes of the 6-line LF-separated canonical string (no trailing newline):

```text
bac-fleet-v1\n<method>\n<path>\n<device id>\n<timestamp>\n<sha256 of body, hex>
```

Enforcement rules:

- **Body size cap:** `16384` bytes (`16 KiB`).
- **Clock skew window:** `|now_ms - timestamp_ms| <= 300000` (`±5` minutes).
- **Monotonicity (`POST /v1/checkin`):** `timestamp_ms > last_accepted_timestamp_ms` (checked strictly after Ed25519 signature verification so unauthenticated callers cannot probe a device's last accepted timestamp).
- **Key binding:** `X-BAC-Device` must match `SHA-256(public_key)`. On `POST /v1/enroll`, `public_key` comes from the JSON body; on `POST /v1/checkin`, it comes from the stored active device record.

## Routes and Schemas

- `POST /v1/enroll`: `EnrollRequest` (`public_key`, `board`, `build`, optional `version`) -> `EnrollResponse` (`device_id`, `fingerprint`, `status`, optional `retry_after_s`).
- `POST /v1/checkin`: `CheckinRequest` (release/slot/floor/update state, `health` snapshot with CPU temp in millidegrees C and Raspberry Pi `get_throttled` bitmask, systemd `units` status without `exit_status`, and `events` with per-event IDs and machine-code `reason` matching `^[a-z0-9_]{1,64}$`) -> `CheckinResponse` (`checkin_interval_s` and discriminated `directive` with `action`: `"none"`, `"update"`, or `"rollback"` with `prefer_spare_slot`).

Request schemas reject unknown fields strictly in both TypeScript (Zod) and Go (`encoding/json`) to enforce the device privacy boundary. Response schemas are forward-compatible: unknown fields are ignored, and unrecognized `directive.action` strings degrade cleanly to `action: "none"`.

## Shared Test Vectors

Both TypeScript (`test/vectors.test.ts`) and Go (`vectors_test.go`) execute against the exact same JSON vector files, exported for downstream consumers via `@bac/fleet-protocol/vectors/*` (TypeScript) and `fleetprotocol.VectorsFS` (Go `embed.FS`):

- `vectors/identity.json`: deterministic Ed25519 seeds (including RFC 8032 test vectors 1 & 2), public keys, device IDs, fingerprints, and invalid key/ID cases.
- `vectors/signing.json`: valid `POST /v1/enroll` and `POST /v1/checkin` signatures (empty, non-empty, boundary skew, exact 16 KiB body) plus negative verification vectors for every failure code.
- `vectors/schemas.json`: valid and invalid request/response JSON payloads for both endpoints.

## Running Checks

```sh
pnpm --filter @bac/fleet-protocol build
pnpm --filter @bac/fleet-protocol lint
pnpm --filter @bac/fleet-protocol test
```
