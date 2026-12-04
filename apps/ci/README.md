# `apps/ci`

Machine-only CI release publisher (`ci.bigappleconnect.com`) isolated from the human admin dashboard (`apps/fleet`) so Vercel Deployment Protection + Trusted Sources enforces the CI-vs-human boundary at the project layer with zero custom auth or session code.

## Routes

- `POST /v1/blob/upload` — GitHub OIDC-authenticated `@vercel/blob/client` `handleUploadPresigned()` endpoint (`allowOverwrite: false`, `addRandomSuffix: false`, server-computed canonical pathname, `onUploadCompleted` omitted). B3 CI scripts should treat already-uploaded objects as idempotent on retry.
- `POST /v1/releases` — GitHub OIDC-authenticated release registration (idempotent per build with `FOR UPDATE` serialization on the `canary` channel row, verifies Blob object existence & size, enforces monotonic `build` and `floor <= build` referencing a `good` release or `0`, auto-starts a 100% `canary` rollout unless canary is currently `paused` or `halted`).

No admin UI pages or Server Actions exist in this deployment.

## Required Vercel Project Configuration (`big-apple-connect-ci`)

1. **Deployment Protection:** Vercel Authentication set to **All Deployments** (`ssoProtection: all`).
2. **Trusted Sources (`S5`):** Add External Service `https://token.actions.githubusercontent.com` (`to.slugs: ["production"]`) pinning:
   - `aud`: `https://ci.bigappleconnect.com`
   - `repository`: `malewis5/big-apple-connect-box`
   - `repository_id`: `1455771623`
   - `ref`: `refs/heads/main`
   - `workflow_ref`: `malewis5/big-apple-connect-box/.github/workflows/box-image.yml@refs/heads/main`
   - `environment`: `fleet-signing`
3. **Storage:** Link Neon Postgres (`DATABASE_URL`) and the private Vercel Blob store (`big-apple-connect-ota`) over OIDC (`BLOB_STORE_ID` + `BLOB_WEBHOOK_PUBLIC_KEY`).
