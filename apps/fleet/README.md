# `apps/fleet`

Private admin dashboard and CI release API (`fleet.bigappleconnect.com`) behind Vercel Deployment Protection ("All Deployments").

## Routes

- `/` — Fleet overview (online/stale/offline counts, enrollment window toggle, pending box approvals, box controls, typed-label Retire + Reactivate).
- `/releases` — Signed releases list, mark `good`/`bad`, start `stable`/rollback rollout, download flashable image.
- `/rollouts` — Active & recent rollouts, per-box attempt table, pause/resume/abort controls.
- `POST /api/ci/blob/upload` — GitHub OIDC-authenticated `@vercel/blob` `handleUploadPresigned()` endpoint (`allowOverwrite: false`, `addRandomSuffix: false`, `onUploadCompleted` omitted per S8; privacy is enforced by the private Blob store itself). *(B3 CI pipeline requirement: on retry after a partial failure, treat an existing immutable content-hashed object as already uploaded before calling `/api/ci/releases`.)*
- `POST /api/ci/releases` — GitHub OIDC-authenticated idempotent release registration (verifies Blob existence/size, monotonic build serialized via `FOR UPDATE`, `floor <= build` referencing a `good` release or `0`, auto-starts `canary` 100% rollout unless `canary` is paused/halted).
- `GET /api/releases/[build]/image` — Issues a 10-minute signed private Blob `GET` redirect for flashing.
- `proxy.ts` — Rejects requests carrying `x-vercel-trusted-oidc-idp-token` outside `/api/ci/` (defense-in-depth assuming Vercel forwards this header; verify in the live `S5` smoke test that `GET /` with a Trusted Sources OIDC token returns `403`, or add Sign in with Vercel if Vercel strips the header).

## Required Vercel Configuration

1. **Deployment Protection:** Enable Vercel Authentication on **All Deployments** (production included) on `big-apple-connect-fleet`.
2. **Trusted Sources (`S5`):** Pin GitHub OIDC (`https://token.actions.githubusercontent.com`) via read-modify-write `PATCH /v9/projects/big-apple-connect-fleet` to:
   - `aud`: `https://fleet.bigappleconnect.com`
   - `repository`: `malewis5/big-apple-connect-box`
   - `ref`: `refs/heads/main`
   - `workflow_ref`: `malewis5/big-apple-connect-box/.github/workflows/box-image.yml@refs/heads/main`
   - `environment`: `fleet-signing`
   - `to.slugs`: `["production"]`
   *(Do not pin `sub`, which changes for environment jobs.)*
3. **Database:** Connected to Neon `big-apple-connect-fleet` via the Vercel Marketplace integration.
4. **Private Blob (OIDC):** Link `big-apple-connect-ota` (`store_bYbucBp8mz5e6COv`) and upgrade the connection to OIDC (`BLOB_STORE_ID` + `BLOB_WEBHOOK_PUBLIC_KEY`, revoking `BLOB_READ_WRITE_TOKEN`).
5. **Vercel Flags:** Connect `big-apple-connect-checkin` via Project Connections and set `CHECKIN_FLAGS_PROJECT_ID=prj_RnccoCpOt5Iru0jP2wapLLqejTGn` so the `ota-paused` banner reads the single source of truth from `apps/checkin` over OIDC.
