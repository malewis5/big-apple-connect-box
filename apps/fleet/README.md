# `apps/fleet`

Private human-only admin dashboard (`fleet.bigappleconnect.com`) behind Vercel Deployment Protection ("All Deployments") with **zero Trusted Sources**.

## Routes

- `/` — Fleet overview (online/stale/offline counts, `ota-paused` status banner, 10-minute canary enrollment toggle, pending device approval/rejection with key fingerprint, box table with channel/pin/hold/relabel, typed-label Retire + Reactivate).
- `/releases` — Release list, mark `good` / `bad`, start staged rollout (requiring an active, unheld, unpinned first box on the target channel), and signed 10-minute image download (`/api/releases/[build]/image`).
- `/rollouts` — Active & recent rollouts, stage progress, per-box attempt status, and Pause / Resume / Abort controls.

CI upload and release registration routes live in the separate machine-only **`apps/ci`** project (`ci.bigappleconnect.com`) so GitHub Actions Trusted Sources can never bypass Deployment Protection on this admin dashboard.

## Required Vercel Project Configuration (`big-apple-connect-fleet`)

1. **Deployment Protection:** Vercel Authentication set to **All Deployments** (`ssoProtection: all`), with **no** external Trusted Sources configured.
2. **Storage:** Link Neon Postgres (`DATABASE_URL` + `DATABASE_URL_UNPOOLED`) and private Vercel Blob (`big-apple-connect-ota`) over OIDC (`BLOB_STORE_ID` + `BLOB_WEBHOOK_PUBLIC_KEY`).
3. **Flags (single owner: `big-apple-connect-checkin`):** Connect this project to `big-apple-connect-checkin`'s Flags via Vercel Flags Project Connections and set `CHECKIN_FLAGS_PROJECT_ID=<big-apple-connect-checkin project ID>`. If the flag cannot be read, the banner explicitly displays an **unknown** error state rather than falsely claiming updates are paused.
4. **Audit trail (v1):** Every admin mutation logs a structured JSON line to Vercel Runtime Logs.
