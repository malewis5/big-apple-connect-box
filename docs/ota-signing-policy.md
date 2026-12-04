# OTA Bundle Signing Policy and Runbook

Status: M0 / F3 policy and operator runbook (lean `step` CLI edition). Companion to [`docs/ota-plan.md`](ota-plan.md).

## 1. Trust Hierarchy & Rules

Rugix Ctrl verifies DER-encoded CMS signatures (`rugix-bundler signatures`) against X.509 roots in `/etc/rugix/ctrl.toml`. Rugix checks `notBefore` / `notAfter` against the device clock and does **not** check CRLs or OCSP.

- **Two independent offline ECDSA P-256 Root CAs (`notAfter` ~10 years from issuance, `notBefore` backdated to 2020-01-01; `pathlen:0`):**
  - `os/box/root.crt` (Primary) — issues online CI signer certs.
  - `os/box/root-backup.crt` (Cold Backup) — never used unless the primary root or online signer is lost/compromised.
  - Both are baked into `/etc/rugix/` on every `box-pi4` image (`[signatures] roots = ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]`, plus `algorithms = ["ecdsa-p256"]` on Rugix Ctrl >= 1.5.1).
- **One online CI Signer cert (ECDSA P-256, `notAfter` ~3 years from issuance, rotated every 2 years):**
  - Issued directly by `root.crt` with `CA:FALSE`, `keyUsage: digitalSignature`, and `extKeyUsage: codeSigning`.
  - `notBefore` backdated to `2020-01-01T00:00:00Z` so unsynced Pi 4 clocks never reject valid bundles.
  - Stored in GitHub environment `fleet-signing` (`main` branch only): `OTA_SIGNER_KEY_PEM` (secret) and `OTA_SIGNER_CERT_PEM` (variable).
- **Hard invariants:**
  1. **Dedicated roots:** Because Rugix accepts signer certs with no EKU, both Root CAs are dedicated solely to OTA signing, must only ever issue `codeSigning` end-entity leaves, and must **never** issue TLS, SSH, or dev/bench signers.
  2. **Offline roots:** Neither root private key (`root.key`, `root-backup.key`) ever touches GitHub, Vercel, or any CI runner. Store each PKCS#8-encrypted root key on separate offline USB drives, with passphrases stored separately (password manager + sealed backup).
  3. **Ephemeral signer key:** Generate `signer.key` on a RAM disk, upload directly to GitHub `fleet-signing`, and unmount/eject the RAM disk immediately so the private key never hits persistent disk.
  4. **Production-only signing:** `box-image.yml` **never** builds, signs, or attests `box-pi4-bench` (the local SSH bench image).

## 2. Offline CA & Signer Ceremony (`step` CLI)

Use [`step` CLI (`smallstep/cli`)](https://github.com/smallstep/cli) on an offline machine. Mount a RAM disk first for all private key material (macOS: `diskutil erasevolume HFS+ RAMDISK $(hdiutil attach -nomount ram://16384)` -> `/Volumes/RAMDISK`; Linux: `mount -t tmpfs -o size=8m,mode=0700 tmpfs /mnt/ramdisk`).

### Create Primary & Backup Root CAs (one-time)

Use a `root-ca.tpl` template enforcing `pathlen:0`:

```json
{
  "subject": {{ toJson .Subject }},
  "keyUsage": ["certSign", "crlSign"],
  "basicConstraints": { "isCA": true, "maxPathLen": 0 }
}
```

Create both roots and convert their private keys to PKCS#8 encrypted PEM (PBKDF2 600k iterations, replacing `step certificate create`'s legacy MD5 PEM encryption):

```sh
# Primary offline root (notAfter ~10 years from issuance; notBefore backdated)
step certificate create "Big Apple Connect OTA Root CA" root.crt root-legacy.key \
  --template root-ca.tpl --kty EC --crv P-256 \
  --not-before 2020-01-01T00:00:00Z --not-after 2036-12-31T23:59:59Z
step crypto key format --pem --pkcs8 root-legacy.key --out root.key

# Independent cold backup offline root (store on separate media + separate passphrase)
step certificate create "Big Apple Connect OTA Backup Root CA" root-backup.crt root-backup-legacy.key \
  --template root-ca.tpl --kty EC --crv P-256 \
  --not-before 2020-01-01T00:00:00Z --not-after 2036-12-31T23:59:59Z
step crypto key format --pem --pkcs8 root-backup-legacy.key --out root-backup.key
```

Copy `root.key` and `root-backup.key` to their separate encrypted offline USB drives (do not copy `*-legacy.key`). Commit only `root.crt` and `root-backup.crt` to `os/box/`.

### Issue a 3-Year CI Signer Cert (initial & every 2-year rotation)

Create `signer.tpl` on the RAM disk:

```json
{
  "subject": {{ toJson .Subject }},
  "keyUsage": ["digitalSignature"],
  "extKeyUsage": ["codeSigning"],
  "basicConstraints": { "isCA": false }
}
```

Issue the signer cert on the RAM disk (unencrypted PEM strictly for immediate upload to GitHub secret) and verify chain **and** `codeSigning` EKU with OpenSSL:

```sh
step certificate create "Big Apple Connect OTA Signer 2026" signer.crt signer.key \
  --template signer.tpl --kty EC --crv P-256 \
  --ca root.crt --ca-key root.key \
  --not-before 2020-01-01T00:00:00Z --not-after 2029-12-31T23:59:59Z \
  --no-password --insecure

# Verify chain + codeSigning EKU (step certificate verify does not check EKU)
openssl verify -CAfile root.crt -purpose codesign signer.crt
```

Upload to GitHub (`fleet-signing` environment, restricted to `main` branch), then immediately unmount/eject the RAM disk:

```sh
gh secret set OTA_SIGNER_KEY_PEM --env fleet-signing < signer.key
gh variable set OTA_SIGNER_CERT_PEM --env fleet-signing < signer.crt
# macOS: hdiutil detach /Volumes/RAMDISK   |   Linux: umount /mnt/ramdisk
```

## 3. Routine Rotation

Rotate the 3-year signer every **2 years** (12-month overlap; `apps/fleet` alerts 60 days before the latest or any kept `stable` release's `signer_expires_at`):

1. Issue a new 3-year signer cert from `root.crt` on a RAM disk and upload it to `fleet-signing`.
2. Ship a normal build from `main` to `canary` and `stable` under the new signer.
3. Re-signing historical bundles (`mode=resign`) is deferred for v1: `apps/checkin` simply skips offering any release whose `signer_expires_at` is within 24 hours. Revisit before the 2028 rotation only if rollbacks older than 12 months are ever required.

## 4. Incident Recovery

| Incident | Immediate action | Recovery |
|---|---|---|
| Online signer key (`OTA_SIGNER_KEY_PEM`) compromised | Flip `ota-paused = true` in Vercel Flags; delete `OTA_SIGNER_KEY_PEM`; audit CI runs & Blob. | **Bumping `floor` alone does NOT revoke a stolen signer** (Rugix has no CRL/OCSP). Activate `root-backup.key`, issue a recovery signer under `root-backup.crt`, ship recovery build `R` removing `/etc/rugix/root.crt` and baking a new cold backup root, mark all `< R` releases `bad`, then ship a follow-up release setting `floor = R`. The floor bump is not time-critical: boxes on `R` no longer trust `root.crt`, so the urgent step is getting every box onto `R`; CI only accepts `floor = R` once `R` is `good`, so let `R` finish its `stable` rollout before marking it `good`. |
| Primary root lost (not compromised) | No immediate outage while current signer is valid. | Activate `root-backup.key`, issue a new signer + fresh cold backup root, and ship an OTA replacing the lost `root.crt`. |
| Primary root compromised | Flip `ota-paused = true`; treat `root.crt` as revoked. | Same failover as compromised signer above, dropping `root.crt` immediately and marking all `< R` releases `bad`. |

## 5. GitHub `fleet-signing` & Vercel Trusted Sources Checklist

- Create GitHub environment `fleet-signing` with deployment branch policy restricted to `main` only.
- Store `OTA_SIGNER_KEY_PEM` (secret) and `OTA_SIGNER_CERT_PEM` (variable) on `fleet-signing`.
- Pin all actions in the signing job by full commit SHA.
- Configure Vercel Trusted Sources on `apps/ci` (`big-apple-connect-ci`, **not** `apps/fleet`) via read-modify-write `PATCH /v9/projects/{idOrName}` pinning `aud` (`https://ci.bigappleconnect.com`), `repository`, `repository_id`, `ref` (`refs/heads/main`), `workflow_ref`, `environment` (`fleet-signing`), and `to.slugs: ["production"]` (do **not** pin `sub`, which uses the environment form for environment jobs).
- Route-level JWT verification against GitHub's JWKS must explicitly check `iss`, custom `aud`, `repository_id`, `ref` (`refs/heads/main`), `workflow_ref`, and `environment` (`fleet-signing`), and extract commit `sha` from the verified token claim.
