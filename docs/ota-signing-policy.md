# OTA Bundle Signing Policy and Runbook

Status: M0 / F3 policy and operator runbook, 2026-12-04. Companion to [`docs/ota-plan.md`](ota-plan.md).

This document defines the cryptographic trust hierarchy, certificate profiles, offline root CA handling, production-only signing boundary, signer rotation and re-signing procedures, and GitHub `fleet-signing` environment configuration for Big Apple Connect managed Raspberry Pi 4 boxes.

---

## 1. Rugix Signing and Verification Requirements

These rules reflect the exact verification behavior of Rugix Ctrl (`rugix-ctrl`, `rugix-bundler`, and `rugix-pki` as of Rugix 1.5.x):

| Aspect | Rugix Behavior | Design Implication |
|---|---|---|
| On-device config | `/etc/rugix/ctrl.toml` configures `[signatures]` with `roots = ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]` (and optional `algorithms = ["ecdsa-p256"]` on Rugix Ctrl 1.5.1+). | Baked into read-only `box-pi4` system images in B2. `rugix-ctrl-daemon` must refuse `--bundle-hash`, `--root-cert`, `--insecure-skip-bundle-verification`, and `--skip-compatibility-check` from unprivileged callers (tested in S3). |
| Signature container | DER-encoded RFC 5652 CMS `ContentInfo` (`id-signedData`) with **encapsulated** STLV `SignedMetadata { header_hash }` (`eContentType = id-data`), signed attributes (`content-type`, `message-digest`, `signing-time`), and embedded signer (plus any intermediate) certificates. | External signing (`openssl cms -sign`) must use `-outform DER -nosmimecap -nodetach -binary`. |
| What is signed | Only the bundle header hash (`rugix-bundler hash`). The header commits to every payload via hash trees / block indices. | Re-signing appends a CMS signature and changes the `.rugixb` **file** SHA-256 (producing a new Blob path), while leaving `rugix-bundler hash` unchanged. |
| Chain & EKU checks | `rugix-pki` validates chains via `rustls-webpki` against each configured root. Signer certificates must be X.509 v3, must have `CA:FALSE`, must include `digitalSignature` if `keyUsage` is present, and must include `codeSigning` (`1.3.6.1.5.5.7.3.3`) if `extendedKeyUsage` is present. | Because `rugix-pki` also accepts signer certs with *no* EKU, both Root CAs **must** be dedicated solely to OTA signing and must only ever issue `codeSigning` end-entity certs. |
| Algorithm matching | ECDSA P-256 uses `ecdsa-with-SHA256` with **absent** algorithm parameters and matching `sha256` CMS digest. `rugix-bundler` accepts PEM private keys in PKCS#8 (`BEGIN PRIVATE KEY`) or SEC1 (`BEGIN EC PRIVATE KEY`). | Standardize on ECDSA P-256 (`prime256v1`) with SHA-256 and PKCS#8 keys (`openssl genpkey`). |
| Clock & revocation | Validity (`notBefore` / `notAfter`) is checked against the device's `SystemTime::now()`. Rugix Ctrl does **not** check CRLs or OCSP. | Backdate `notBefore` to handle unsynced Pi 4 clocks; rotate signers well before `notAfter`; alert 60 days out; pre-bake a cold backup Root CA (`root-backup.crt`) so signer/root compromise can be revoked by dropping the old root. |
| Multiple signatures & limits | `rugix-bundler signatures sign` **appends** a new CMS message (input and output paths must differ). A bundle may hold up to 16 CMS messages (<=16 KiB each; <=256 KiB total signature section; <=16 signer infos per message). `rugix-ctrl` accepts the bundle if **any** signature verifies against **any** configured root. | Appending a new signature during re-signing preserves the bundle header hash and keeps old signatures intact; an ECDSA P-256 CMS message is ~1 KiB, so the 16-signature cap allows up to 15 re-signs per bundle (16 total CMS signatures including the original; ~30 years at a 2-year cadence). |

---

## 2. Trust Hierarchy and Certificate Profile

### 2.1 Hierarchy

We use a **two-tier hierarchy** with two independent offline Root CAs baked into every `box-pi4` image: a **Primary Offline Root CA** (`root.crt`) that directly issues online CI Signer certificates, and a **Backup Offline Root CA** (`root-backup.crt`) held cold and never used unless recovering from primary root loss or primary root/signer compromise.

```text
Primary Offline Root CA (root.crt — ECDSA P-256, 10-year forward lifetime, pathlen:0)
  └── Online CI Production Signer (ECDSA P-256, 3-year forward lifetime, rotated every 2 years)
        └── CMS signature embedded in box-pi4 *.rugixb bundles

Backup Offline Root CA (root-backup.crt — ECDSA P-256, 10-year forward lifetime, pathlen:0)
  └── (cold reserve; never used unless primary root is lost or primary root/signer must be revoked)
```

- **No intermediate CA for M0–M5.** A single-maintainer fleet has no multi-team delegation requirement. Directly issuing leaf signer certificates from the offline Root CA minimizes moving parts and eliminates an extra long-lived CA key.
- **`pathlen:0` on both Root CAs.** Prevents any certificate issued by either Root CA from acting as a subordinate CA. When we later migrate signing to a Cloud KMS (Section 6.5), the KMS HSM generates an ECDSA P-256 keypair and exports a CSR (or public key) that the offline Root CA signs directly as an end-entity `CA:FALSE` signer certificate — no intermediate CA is required.
- **Algorithm pinning (optional hardening in B2).** Once `os/box/` ships Rugix Ctrl 1.5.1+, `/etc/rugix/ctrl.toml` can set `algorithms = ["ecdsa-p256"]` under `[signatures]` so both the CMS signature and the root-to-signer certificate signature are pinned to ECDSA P-256.

### 2.2 Certificate Profile Specification

| Field | Offline Root CAs (`root.crt`, `root-backup.crt`) | Production Signer (`signer-YYYY-NN.crt`) |
|---|---|---|
| X.509 Version | v3 | v3 |
| Key Algorithm / Curve | ECDSA P-256 (`prime256v1` / `secp256r1`) | ECDSA P-256 (`prime256v1` / `secp256r1`) |
| Signature Algorithm | `ecdsa-with-SHA256` | `ecdsa-with-SHA256` |
| Private Key Format | PKCS#8 encrypted (`AES-256-CBC` with `scrypt` KDF, or PBKDF2 `-iter 600000`) | PKCS#8 PEM (`BEGIN PRIVATE KEY`) |
| Serial Number | Random 128-bit positive integer (`0x01` + 15 random bytes) | Random 128-bit positive integer (`0x01` + 15 random bytes) |
| Subject DN | `O=Big Apple Connect, OU=OTA Release Engineering, CN=Big Apple Connect OTA Root CA (2026)` *(backup: `...OTA Backup Root CA (2026)`)* | `O=Big Apple Connect, OU=OTA Release Engineering, CN=Big Apple Connect OTA Production Signer (YYYY-NN)` |
| `notBefore` | `2020-01-01 00:00:00 UTC` (`20200101000000Z`) | `2020-01-01 00:00:00 UTC` (`20200101000000Z`) |
| `notAfter` | `2036-12-31 23:59:59 UTC` (~10 years forward) | Issuance date + 3 years (e.g., `2029-12-31 23:59:59 UTC` for Dec 2026 `2026-01`; capped at root `notAfter`) |
| `basicConstraints` | `critical, CA:TRUE, pathlen:0` | `critical, CA:FALSE` |
| `keyUsage` | `critical, keyCertSign, cRLSign` | `critical, digitalSignature` |
| `extendedKeyUsage` | *(omitted)* | `codeSigning` (`1.3.6.1.5.5.7.3.3`) |
| `subjectKeyIdentifier` | `hash` | `hash` |
| `authorityKeyIdentifier` | `keyid:always` | `keyid:always` |

### 2.3 Backdated `notBefore` Rationale

Raspberry Pi 4 has **no battery-backed real-time clock**. Although `os/box/` persists `/var/lib/systemd/timesync` and `fleet-agent` gates outbound HTTPS on clock sync, a box can still observe a lagging clock during:

- initial boot of a freshly flashed SD card (whose clock starts at the image or `systemd` compile timestamp),
- manual local/bench recovery installs before NTP sync completes, or
- minor NTP clock skew immediately after a signer rotation.

Because `rugix-pki` validates the signer certificate against `SystemTime::now()`, a non-backdated `notBefore` set to the moment of signer rotation would cause `CertNotValidYet` failures on any box whose clock lags behind that rotation date.

**Rule:** Both the Root CA and every issued Production Signer certificate use the exact backdated value:

```text
notBefore = 20200101000000Z   (2020-01-01 00:00:00 UTC)
```

Why `2020-01-01T00:00:00Z`:

1. Safely predates every Raspberry Pi OS 64-bit release, `systemd` epoch, and project build date, while staying well clear of the Unix epoch (`1970-01-01`) boundary.
2. Encodes cleanly as RFC 5280 `UTCTime` (`200101000000Z`), matching `notAfter` (all `< 2050`).
3. Using the same `notBefore` on `root.crt` guarantees `root.notBefore <= signer.notBefore` for every signer issued during the 10-year root lifetime, so both `rustls-webpki` and `openssl verify` validate cleanly at any clock date from 2020 onward.

### 2.4 OpenSSL Configuration Templates

> **macOS prerequisite:** Apple's built-in `/usr/bin/openssl` is LibreSSL 3.3.x and OpenSSL `< 3.4` do **not** support `x509 -not_before` / `-not_after` (added in OpenSSL 3.4.0). All ceremonies must use **OpenSSL 3.4+** (e.g., Homebrew `openssl@3` >= 3.4 or `openssl@4`).

Verify OpenSSL before starting any ceremony:

```bash
OSSL=/opt/homebrew/bin/openssl
"$OSSL" version
"$OSSL" x509 -help 2>&1 | grep -q -- -not_before
# Expected: "OpenSSL 3.x.y ..." (>= 3.4) or "OpenSSL 4.x.y ..." and exit 0 from the -not_before check.
# Abort if output says "LibreSSL" or the -not_before check fails.
```

#### `root-ca.cnf`

```ini
[req]
default_md         = sha256
prompt             = no
distinguished_name = dn

[dn]
O  = Big Apple Connect
OU = OTA Release Engineering
CN = Big Apple Connect OTA Root CA (2026)

[v3_root_ca]
subjectKeyIdentifier   = hash
authorityKeyIdentifier = keyid:always
basicConstraints       = critical, CA:TRUE, pathlen:0
keyUsage               = critical, keyCertSign, cRLSign
```

#### `signer.cnf`

Update `CN` (e.g., `2026-01`, `2028-01`) for each new signer generation.

```ini
[req]
default_md         = sha256
prompt             = no
distinguished_name = dn

[dn]
O  = Big Apple Connect
OU = OTA Release Engineering
CN = Big Apple Connect OTA Production Signer (2026-01)

[v3_signer]
subjectKeyIdentifier   = hash
authorityKeyIdentifier = keyid:always
basicConstraints       = critical, CA:FALSE
keyUsage               = critical, digitalSignature
extendedKeyUsage       = codeSigning
```

### 2.5 Root CA Creation and Signer Issuance Commands

Run these commands only inside an offline ceremony workspace (see Section 3) with `umask 077`.

#### Step 1 — Generate the Primary and Backup Offline Root CAs (once per 10 years)

Encrypt each root key with `openssl pkcs8 -topk8 -v2 aes-256-cbc -scrypt` (or `-iter 600000` if targeting PBKDF2) rather than `genpkey -aes-256-cbc` (which defaults to 2048 PBKDF2 iterations). Use **two distinct, independent passphrases** for `root.key` and `root-backup.key`.

```bash
umask 077
OSSL=/opt/homebrew/bin/openssl

# --- Primary Offline Root CA ---
# 1. Generate scrypt-encrypted PKCS#8 ECDSA P-256 primary root key (prompts for passphrase)
"$OSSL" genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 \
  | "$OSSL" pkcs8 -topk8 -v2 aes-256-cbc -scrypt -out root.key

# 2. Generate CSR and self-sign with backdated notBefore and 10-year forward notAfter
"$OSSL" req -new -key root.key -config root-ca.cnf -out root.csr

ROOT_SERIAL="0x01$("$OSSL" rand -hex 15)"
"$OSSL" x509 -req -in root.csr \
  -signkey root.key \
  -set_serial "$ROOT_SERIAL" \
  -not_before 20200101000000Z \
  -not_after 20361231235959Z \
  -sha256 \
  -extfile root-ca.cnf -extensions v3_root_ca \
  -out root.crt

rm -f root.csr
chmod 400 root.key
chmod 644 root.crt

# --- Backup Offline Root CA (cold reserve; never used during normal operation) ---
# 3. Generate scrypt-encrypted PKCS#8 ECDSA P-256 backup root key (use a DIFFERENT passphrase)
"$OSSL" genpkey -algorithm EC -pkeyopt ec_paramgen_curve:prime256v1 \
  | "$OSSL" pkcs8 -topk8 -v2 aes-256-cbc -scrypt -out root-backup.key

# 4. Generate CSR with backup CN and self-sign
"$OSSL" req -new -key root-backup.key \
  -config root-ca.cnf \
  -subj "/O=Big Apple Connect/OU=OTA Release Engineering/CN=Big Apple Connect OTA Backup Root CA (2026)" \
  -out root-backup.csr

BACKUP_SERIAL="0x01$("$OSSL" rand -hex 15)"
"$OSSL" x509 -req -in root-backup.csr \
  -signkey root-backup.key \
  -set_serial "$BACKUP_SERIAL" \
  -not_before 20200101000000Z \
  -not_after 20361231235959Z \
  -sha256 \
  -extfile root-ca.cnf -extensions v3_root_ca \
  -out root-backup.crt

rm -f root-backup.csr
chmod 400 root-backup.key
chmod 644 root-backup.crt
```

#### Step 2 — Issue a Production Signer Certificate (initial and each rotation)

Using `-set_serial "0x01$(openssl rand -hex 15)"` avoids maintaining a mutable `root.srl` state file across read-only offline backups. Only the Primary Root CA issues routine production signers; `root-backup.key` stays cold.

```bash
umask 077
OSSL=/opt/homebrew/bin/openssl
SIGNER_ID="2026-01"
SIGNER_NOT_AFTER="20291231235959Z"

# 1. Generate unencrypted PKCS#8 ECDSA P-256 signer private key (for GitHub secret)
"$OSSL" genpkey -algorithm EC \
  -pkeyopt ec_paramgen_curve:prime256v1 \
  -out "signer-${SIGNER_ID}.key"

# 2. Generate CSR (override CN per generation or edit signer.cnf)
"$OSSL" req -new -key "signer-${SIGNER_ID}.key" \
  -config signer.cnf \
  -subj "/O=Big Apple Connect/OU=OTA Release Engineering/CN=Big Apple Connect OTA Production Signer (${SIGNER_ID})" \
  -out "signer-${SIGNER_ID}.csr"

# 3. Sign with the offline Root CA (prompts for root.key passphrase)
SIGNER_SERIAL="0x01$("$OSSL" rand -hex 15)"
"$OSSL" x509 -req -in "signer-${SIGNER_ID}.csr" \
  -CA root.crt -CAkey root.key \
  -set_serial "$SIGNER_SERIAL" \
  -not_before 20200101000000Z \
  -not_after "$SIGNER_NOT_AFTER" \
  -sha256 \
  -extfile signer.cnf -extensions v3_signer \
  -out "signer-${SIGNER_ID}.crt"

rm -f "signer-${SIGNER_ID}.csr"
```

#### Step 3 — Verify Certificates Before Storing or Uploading

```bash
OSSL=/opt/homebrew/bin/openssl
SIGNER_ID="2026-01"

# 1. Confirm keypair public keys match and root keys use scrypt KDF
diff <("$OSSL" pkey -in "signer-${SIGNER_ID}.key" -pubout) \
     <("$OSSL" x509 -in "signer-${SIGNER_ID}.crt" -pubkey -noout)
"$OSSL" asn1parse -in root.key | grep -i scrypt
"$OSSL" asn1parse -in root-backup.key | grep -i scrypt

# 2. Inspect subject, issuer, serial, validity, and SHA-256 fingerprint
"$OSSL" x509 -in root.crt -noout -subject -serial -dates -fingerprint -sha256
"$OSSL" x509 -in root-backup.crt -noout -subject -serial -dates -fingerprint -sha256
"$OSSL" x509 -in "signer-${SIGNER_ID}.crt" -noout -subject -issuer -serial -dates -fingerprint -sha256

# 3. Inspect extensions (confirm CA:FALSE, Digital Signature, Code Signing, UTCTime)
"$OSSL" x509 -in "signer-${SIGNER_ID}.crt" -noout -text
"$OSSL" asn1parse -in "signer-${SIGNER_ID}.crt" | grep -E "UTCTIME|GENERALIZEDTIME"

# 4. Verify chain and codeSigning purpose at current time and backdated Pi clock (2020-01-02)
"$OSSL" verify -CAfile root.crt -purpose codesign "signer-${SIGNER_ID}.crt"
"$OSSL" verify -CAfile root.crt -purpose codesign -attime 1577923200 "signer-${SIGNER_ID}.crt"
"$OSSL" verify -CAfile root-backup.crt root-backup.crt

# 5. Optional CMS sign/verify round-trip check
printf 'bac-ota-cms-selftest' > /tmp/cms-test.raw
"$OSSL" cms -sign \
  -in /tmp/cms-test.raw \
  -signer "signer-${SIGNER_ID}.crt" -inkey "signer-${SIGNER_ID}.key" \
  -out /tmp/cms-test.cms -outform DER \
  -nosmimecap -nodetach -binary
"$OSSL" cms -verify \
  -in /tmp/cms-test.cms -inform DER \
  -CAfile root.crt -purpose codesign \
  -out /tmp/cms-test.out
cmp /tmp/cms-test.raw /tmp/cms-test.out
rm -f /tmp/cms-test.raw /tmp/cms-test.cms /tmp/cms-test.out
```

Only `root.crt` and `root-backup.crt` (public certificates) are committed to this repository (placed in `os/box/` so B2 bakes them into `/etc/rugix/root.crt` and `/etc/rugix/root-backup.crt`, and B3 verifies signed bundles against `os/box/root.crt`). Private keys are never committed. During B2/B3, also test signing and verifying a dummy bundle with `rugix-bundler` using throwaway keys before baking the final production roots into flashed SD cards.

---

## 3. Offline Root CA Storage, Backup, and Handling Rules

### 3.1 Ceremony Environment

- Perform root CA generation and every signer issuance on a trusted local machine with networking disabled (Wi-Fi off, Ethernet unplugged) or a dedicated offline Linux live USB.
- Work inside a RAM-backed or encrypted ephemeral volume (e.g., on macOS: a temporary encrypted APFS disk image or RAM disk that is unmounted and deleted immediately after the ceremony). Never write `root.key`, `root-backup.key`, or `signer-*.key` into a Git worktree, `/tmp` on unencrypted swap, or any cloud-synced directory (iCloud Drive, Dropbox, Google Drive, OneDrive, Time Machine unencrypted backups).

### 3.2 Offline Storage and Redundant Backup

Keep the **Primary Root CA** and **Backup Root CA** physically separated so no single loss or theft can expose both:

- **Primary Root CA drives (two physically separate, hardware- or APFS/LUKS-encrypted USB drives in different locations):**
  - `root.key` (scrypt-encrypted PKCS#8 private key, `chmod 400`)
  - `root.crt` (public primary root certificate)
  - `root-ca.cnf` and `signer.cnf` (exact configs used)
  - `issuance-log.txt` (append-only text log recording every issued signer: `SIGNER_ID`, CN, serial, SHA-256 fingerprint, `notBefore`, `notAfter`, issuance date, and retirement notes)
- **Backup Root CA drives (separate hardware- or APFS/LUKS-encrypted USB drive(s), stored physically separate from the primary root drives):**
  - `root-backup.key` (scrypt-encrypted PKCS#8 private key with an independent passphrase, `chmod 400`)
  - `root-backup.crt` (public backup root certificate)
  - `root-ca.cnf` and `signer.cnf`

Store each root key's passphrase (minimum 24 random characters or 6+ Diceware words, independent per root) **separately** from its USB drives:

- Primary copy in the maintainer's password manager (with MFA).
- Emergency printed copy sealed in a physical safe / lockbox separate from the corresponding USB drives.

### 3.3 Hard Handling Rules

1. **Neither Root CA private key (`root.key`, `root-backup.key`) ever touches GitHub, Vercel, any CI runner, or any cloud storage.**
2. **The Primary Root CA signs only production OTA signer certificates; `root-backup.key` stays cold unless primary recovery is invoked.** Never sign TLS certificates, SSH certs, dev/bench certs, or update bundles directly with either root key.
3. **Signer private keys (`signer-*.key`) are ephemeral on the workstation.** Once uploaded to the GitHub `fleet-signing` environment via `gh secret set` and verified by a test run, delete the local copy immediately (unmount RAM disk / encrypted image, or securely remove). Do not archive old signer private keys on the offline USB drives — if an older signer is ever retired, it should be irrecoverable.
4. **Keep `root.crt` and `root-backup.crt` public and pinned.** Publish both in `os/box/` so anyone auditing a released bundle can verify its signature independently.

### 3.4 Compromise and Loss Playbooks

| Incident | Immediate Action | Recovery Path |
|---|---|---|
| **Online signer key suspected compromised** (`OTA_SIGNER_KEY_PEM`) | 1. Flip `ota-paused` Vercel Flag to `true`. 2. Delete `OTA_SIGNER_KEY_PEM` from `fleet-signing`. 3. Audit GitHub Actions runs, `apps/fleet` audit log, and Blob objects. *(Note: an attacker with only the signer key still cannot deliver bundles without also compromising Vercel/control plane.)* | **Bumping `floor` alone does NOT neutralize a stolen signer:** Rugix Ctrl has no CRL/OCSP revocation, and an attacker holding a valid signer key can sign a malicious bundle claiming any arbitrarily high build number. To actually revoke the stolen signer: (1) activate the cold **Backup Root CA (`root-backup.key`)**, issue a recovery signer under `root-backup.crt`, and upload it to `fleet-signing`; (2) ship a recovery OTA (`build = R`) that removes `/etc/rugix/root.crt` from `/etc/rugix/ctrl.toml` and bakes a fresh cold backup root; (3) **never re-sign pre-recovery bundles under the backup root** and mark all pre-recovery releases (`< R`) `bad` so boxes cannot roll back to an image that still trusts `/etc/rugix/root.crt`; and (4) once `R` is proven `good` on the fleet, ship a follow-up release setting `floor = R` so Rugix's pre-install floor blocks any downgrade back to a pre-recovery root forever (including spare-slot rollbacks once the spare slot is overwritten). |
| **Primary Offline Root CA lost (not compromised)** | No immediate fleet outage while current signer is valid; backup root is already pre-baked on every box. | Activate the pre-baked **Backup Root CA (`root-backup.key` -> `/etc/rugix/root-backup.crt`)** — this works even if the active signer has already expired. Issue a new signer from `root-backup.key`, generate a fresh cold backup root (`root-backup-v2.crt`), upload the new signer to `fleet-signing`, ship an OTA that replaces the lost `/etc/rugix/root.crt` with the active root and bakes the fresh cold backup root, and re-sign kept `stable` bundles (safe here only because the lost primary root is not compromised). |
| **Primary Offline Root CA suspected compromised** | Flip `ota-paused` to `true`, halt rollouts, and treat all trust in `root.crt` as revoked. | Activate the physically separate **Backup Root CA (`root-backup.key`)** to issue a recovery signer, ship a recovery OTA (`build = R`) that immediately drops `/etc/rugix/root.crt` from `/etc/rugix/ctrl.toml` and introduces a fresh cold backup root, **mark all pre-recovery releases (`< R`) `bad` and NEVER re-sign pre-recovery `stable` bundles under `root-backup.key`** (they still embed the compromised `root.crt`), and once `R` is proven `good`, ship a follow-up release with `floor = R` to permanently block downgrade to any pre-recovery image (or re-flash boxes if control-plane integrity or `root-backup.key` is also in doubt). |

---

## 4. Production-Only Signing Rule (`box-pi4` vs `box-pi4-bench`)

From `docs/ota-plan.md` (D10, Trust model, and F3):

> **Hard invariant: `.github/workflows/box-image.yml` NEVER builds, signs, or attests `box-pi4-bench` images.** `box-pi4-bench` images (which include SSH) stay local-only (unsigned or signed with a separate throwaway dev CA), so a compromised dashboard can never push an SSH image to home boxes and `gh attestation verify` against `box-image.yml` can never validate a bench image.

### 4.1 Hard Separation Rules

| Image / System | SSH Installed? | Trusted Roots (`/etc/rugix/ctrl.toml`) | Signed by Production CA? | Distribution |
|---|---|---|---|---|
| `box-pi4` (production) | **No** (no `openssh-server`, no password logins) | Production Primary + Backup Root CAs (`/etc/rugix/root.crt`, `/etc/rugix/root-backup.crt`) | **Yes** — only in `box-image.yml` on `main` via `fleet-signing` | Private Vercel Blob + `apps/fleet` + public release log |
| `box-pi4-bench` (bench/dev) | **Yes** (key-only SSH for bench debugging) | None (unsigned) **or** a separate local throwaway dev CA | **NEVER** (never built or attested in `box-image.yml`) | Local SD card flash or local bench HTTP install (`--bundle-hash` as root) |

### 4.2 Defense-in-Depth Enforcement

The production-only boundary is enforced in four independent places:

1. **Bakery project (`os/box/`, B2):** `box-pi4` and `box-pi4-bench` are separate Bakery systems. `box-pi4` never includes SSH recipes and bakes in `root.crt` and `root-backup.crt`. `box-pi4-bench` never ships with production signing instructions and is excluded from CI release targets.
2. **CI workflow (`box-image.yml`, B3):**
   - `box-image.yml` hardcodes `box-pi4` and NEVER builds, signs, or attests `box-pi4-bench` (no matrix, no dispatch input allowing `box-pi4-bench`).
   - Before invoking `rugix-bundler signatures sign`, the non-privileged `sign` job asserts that the bundle's signed header (`components/bac-os.toml` / manifest) identifies `bac.os` for `box-pi4` (failing closed if `box-pi4-bench` or any non-production system name appears), and preflights that `OTA_SIGNER_CERT_PEM`'s public key matches `OTA_SIGNER_KEY_PEM` and chains to `os/box/root.crt`.
   - No PR, fork, or dev-branch workflow can access `fleet-signing`.
3. **Offline CA discipline:** Neither offline Root CA ever issues a dev/bench signer certificate. If a developer wants signed bench bundles for testing signature-verification logic, they generate a completely separate local throwaway dev CA (e.g., `CN=BAC Local Dev CA - DO NOT SHIP`) kept outside `fleet-signing` and never baked into `box-pi4`.
4. **Bench acceptance test (B3 / B4):** Before M1 closes, explicitly verify on a bench Pi 4 running `box-pi4` that:
   - an unsigned bundle is refused by `rugix-ctrl`, and
   - a `box-pi4-bench` bundle signed by a separate dev CA is refused by `rugix-ctrl`.

---

## 5. Signer Rotation Schedule, Alerting, and Re-Sign Runbook

### 5.1 Lifetime and Rotation Schedule

| Parameter | Value | Rationale |
|---|---|---|
| Root CA forward lifetime | **10 years** (`2020-01-01` -> `2036-12-31`) | Long enough to avoid frequent root transitions; start root replacement planning at Year 8 (`2034`). |
| Signer forward lifetime | **3 years** (`notBefore = 2020-01-01`, `notAfter = issuance date + 3 years`) | Long enough to survive unplugged residential boxes and avoid annual offline ceremonies. |
| Planned signer rotation cadence | **Every 2 years** (Month 24) | Bounds active CI key exposure to 2 years while exercising the offline CA and re-sign workflow regularly. |
| Overlap / grace window | **12 months** (Month 24 to Month 36) | Existing `stable` bundles remain valid for a full year after CI switches to the new signer, giving generous margin to re-sign kept `stable` bundles and catch offline boxes. |

Planned rotation calendar (illustrative for December 2026 bootstrap):

| Generation | `notBefore` | Active in CI | `notAfter` | Overlap Window |
|---|---|---|---|---|
| `2026-01` | `2020-01-01T00:00:00Z` | Dec 2026 – Dec 2028 | `2029-12-31T23:59:59Z` | Dec 2028 – Dec 2029 |
| `2028-01` | `2020-01-01T00:00:00Z` | Dec 2028 – Dec 2030 | `2031-12-31T23:59:59Z` | Dec 2030 – Dec 2031 |
| `2030-01` | `2020-01-01T00:00:00Z` | Dec 2030 – Dec 2032 | `2033-12-31T23:59:59Z` | Dec 2032 – Dec 2033 |
| `2032-01` | `2020-01-01T00:00:00Z` | Dec 2032 – Dec 2034 | `2035-12-31T23:59:59Z` | Dec 2034 – Dec 2035 |
| `2034-01` | `2020-01-01T00:00:00Z` | Dec 2034 – Dec 2036 *(plan root v2)* | `2036-12-31T23:59:59Z` *(capped at root `notAfter`)* | Root v2 transition |

### 5.2 Expiry Alerting Thresholds

| Threshold | Trigger | Mechanism | Required Action |
|---|---|---|---|
| **365 days before `notAfter`** (Month 24) | Planned rotation window opens | Maintainer calendar reminder (optional info banner in `apps/fleet`) | Schedule offline issuance of next signer generation, swap CI secrets, and re-sign kept `stable` bundles during the 12-month overlap window. |
| **60 days before `notAfter`** | Automated warning alert (`docs/ota-plan.md`, "Alerts") | `apps/fleet` 15-minute Vercel Schedule + Resend email | Triggered if **either** the latest release's signer **or** any kept `stable` release's `signer_expires_at` is within 60 days. Rotate signer and/or run the re-sign runbook immediately. |
| **14 days before `notAfter`** | Critical escalation | Repeat / high-priority Resend email + dashboard alert | Immediate operator intervention; any un-re-signed kept `stable` bundle will fail verification on devices once `notAfter` passes. |

> **Implementation note for C6 / R1:** Checking only the latest release's signer expiry is not sufficient — if CI was rotated to `2028-01` but a kept `stable` release was never re-signed, its `2026-01` signature would silently expire. The 60-day alert Schedule should inspect `min(signer_expires_at)` across the latest release **and** all kept `stable` releases.

### 5.3 Routine Signer Rotation Runbook

1. **Issue the new signer offline** (Section 2.5, Step 2) with the next `SIGNER_ID` (e.g., `2028-01`), `notBefore = 20200101000000Z`, and `notAfter = issuance date + 3 years` (never exceeding `root.crt`'s `notAfter`).
2. **Verify locally** (Section 2.5, Step 3) and append the new signer's serial, fingerprint, and dates to `issuance-log.txt` on both primary offline CA drives.
3. **Update GitHub environment `fleet-signing` via CLI (never copy private keys through the clipboard):**

   ```bash
   gh secret set OTA_SIGNER_KEY_PEM --env fleet-signing < "signer-${SIGNER_ID}.key"
   gh variable set OTA_SIGNER_CERT_PEM --env fleet-signing < "signer-${SIGNER_ID}.crt"
   ```

4. **Securely delete the local signer private key** (`signer-${SIGNER_ID}.key`).
5. **Verify on a fresh build:** trigger `box-image.yml` on `main` (via `workflow_dispatch` in normal `build` mode or wait for the next push/weekly schedule) and verify:
   - `rugix-bundler signatures verify` succeeds against `os/box/root.crt`,
   - `apps/fleet` Releases page shows the new signer CN/fingerprint and new `signer_expires_at`, and
   - the bench `canary` box (running `box-pi4`) installs and commits the new build.
6. **Re-sign kept `stable` bundles** using Section 5.4 below.

### 5.4 Re-Sign Runbook for Kept `stable` Bundles

`apps/fleet` retains every release that was ever promoted to `stable` (plus the last ten other builds). When rotating signers, re-sign all kept `stable` bundles (at minimum the current `stable` release and any rollback candidate) before the retiring signer reaches `notAfter`.

Per `docs/ota-plan.md`, re-signing runs as a **`workflow_dispatch` mode of `.github/workflows/box-image.yml`** on `main` so Vercel Trusted Sources stays pinned to a single `workflow_ref`. Actions invoked in the signing and re-sign jobs are pinned by full commit SHA.

#### Step-by-Step Procedure

1. **Identify kept `stable` releases needing re-signing:**
   Open `apps/fleet` -> **Releases** and filter for kept `stable` releases whose `signer_expires_at` belongs to the retiring signer. Note each release's `board` (e.g., `pi4`) and `build` number (e.g., `142`).
2. **Dispatch the re-sign workflow on `main`:**
   For each target release (run one at a time; workflow concurrency is serialized without cancelling in-progress runs):

   ```bash
   gh workflow run box-image.yml \
     --ref main \
     -f mode=resign \
     -f board=pi4 \
     -f build=142
   ```

3. **What the `resign` job executes (non-privileged runner, `environment: fleet-signing`, `main` only):**
   1. **Preflight signer material:** writes `OTA_SIGNER_KEY_PEM` (`chmod 600`, removed in `trap EXIT`) and `OTA_SIGNER_CERT_PEM` to `$RUNNER_TEMP`, verifies that `OTA_SIGNER_CERT_PEM`'s public key matches `OTA_SIGNER_KEY_PEM`, and confirms `openssl verify -CAfile os/box/root.crt -purpose codesign "$RUNNER_TEMP/signer.crt"` succeeds.
   2. **Fetch release metadata and bundle URL:** mints a fresh GitHub OIDC token (sending both `x-vercel-trusted-oidc-idp-token` and `Authorization: Bearer <token>`) and calls `apps/fleet`'s CI release-fetch route (R1) to obtain the release metadata and a short-lived signed download URL for the existing `.rugixb` bundle.
   3. **Download and verify provenance + release binding independently of the control plane** before touching the signing key:
      - Records `HEADER_HASH_BEFORE=$(rugix-bundler hash original.rugixb)` and confirms it matches the release record's `bundle_header_hash`.
      - Checks existing signature count via `rugix-bundler signatures list original.rugixb` (fails if already `>= 16`).
      - **Bind bundle header to requested `-f build` and `-f board`:** parses `components/bac-os.toml` / manifest directly from `original.rugixb`'s own signed header (`rugix-bundler inspect`) and asserts `id == "bac.os"`, `version == <build>`, and production `box-pi4` identity matching `-f board` (failing closed on mismatch or any non-production identity, so a compromised control plane cannot substitute a different build's bundle for `-f build`).
      - **Mandatory independent provenance verification (never trust the control-plane hash alone):** runs `gh attestation verify` against the repository's immutable GitHub **build** attestation predicate for `box-image.yml` on `refs/heads/main` (distinct from the re-sign predicate type, proving GitHub Actions built this exact `.rugixb` file from `main` — and because `box-image.yml` never builds or attests `box-pi4-bench`, this can never pass for a bench image):

        ```bash
        gh attestation verify original.rugixb \
          --repo malewis5/big-apple-connect-box \
          --signer-workflow malewis5/big-apple-connect-box/.github/workflows/box-image.yml \
          --cert-oidc-issuer https://token.actions.githubusercontent.com \
          --source-ref refs/heads/main \
          --predicate-type https://bigappleconnect.com/attestations/ota-build/v1
        ```

        *(For bundles that were previously re-signed, verify against the re-sign predicate type or original build attestation as recorded on the release, while still requiring the exact `box-image.yml` on `refs/heads/main` signer workflow.)*
      - **Existing CMS signature verification against `os/box/root.crt`:** during normal proactive rotation (within the 12-month overlap window), `rugix-bundler signatures verify original.rugixb os/box/root.crt` MUST also exit 0. If an emergency post-expiry re-sign is ever required after the old signer passed `notAfter`, the workflow refuses to sign unless explicitly dispatched with `-f allow_expired_resign=true` (and `gh attestation verify` + signed-header binding above MUST still succeed — never fall back to trusting only the control plane's release hash).
   4. **Append a fresh CMS signature** from the rotated signer in `fleet-signing`:

      ```bash
      rugix-bundler signatures sign \
        original.rugixb \
        "$RUNNER_TEMP/signer.crt" \
        "$RUNNER_TEMP/signer.key" \
        resigned.rugixb
      ```

   5. **Verify the newly added signature independently before publishing:**
      - `HEADER_HASH_AFTER=$(rugix-bundler hash resigned.rugixb)` equals `HEADER_HASH_BEFORE` (payloads and header are byte-for-byte identical).
      - Do **not** rely solely on `rugix-bundler signatures verify resigned.rugixb os/box/root.crt`, which passes via the still-valid old signature during the 12-month overlap window. Instead, extract the newly appended CMS entry (the signature added beyond the prior count) and verify it independently with `openssl cms -verify -inform DER -CAfile os/box/root.crt -purpose codesign` (confirming its encapsulated `SignedMetadata` matches `HEADER_HASH_AFTER` and its embedded signer cert matches `$RUNNER_TEMP/signer.crt`, and/or verifying at `-attime` past the old signer's `notAfter` so the old signature cannot satisfy the check). Also confirm `rugix-bundler signatures verify resigned.rugixb os/box/root.crt` exits 0.
   6. **Attest with a distinct re-sign predicate type:** generates a fresh GitHub attestation (`actions/attest`) for `resigned.rugixb` using a distinct re-sign predicate type (`https://bigappleconnect.com/attestations/ota-resign/v1`, separate from the fresh-build predicate type `https://bigappleconnect.com/attestations/ota-build/v1`).
   7. **Upload and register (fresh OIDC token per API call):** computes the new `.rugixb` file SHA-256 (`<new_hash8>`), mints a fresh GitHub OIDC token to request multipart presigned upload URLs from `apps/fleet` for the new immutable Blob path (`bundles/pi4/<build>-<orig_sha7>-<new_hash8>.rugixb`), uploads `resigned.rugixb` without overwriting the old Blob object, and mints another fresh GitHub OIDC token to call `apps/fleet`'s dedicated re-sign registration route (R1) with the existing `board` + `build`, new Blob path, file size, new bundle file hash, rotated signer identifier/fingerprint, updated `signer_expires_at`, and new attestation URL — updating the release record without colliding with the original commit `sha`.
4. **Verify after re-signing:**
   - Confirm in `apps/fleet` -> **Releases** that each re-signed `stable` release now lists the new signer, updated `signer_expires_at`, and new attestation link.
   - Confirm any 60-day signer expiry alert in `apps/fleet` resolves on the next 15-minute Schedule tick.
   - Spot-check by installing one re-signed bundle onto a bench Pi 4 running `box-pi4` (verifying `rugix-ctrl` accepts the bundle cleanly).
   - Verify the workflow run logs contain no private key material.

> **Why appending signatures works cleanly:** `rugix-bundler signatures sign` appends a new CMS signature to the bundle's `SIGNATURES` section while keeping the `BUNDLE_HEADER` (and therefore `rugix-bundler hash`) unchanged. `rugix-ctrl` accepts a bundle as soon as *any* embedded CMS signature verifies against `/etc/rugix/root.crt` or `/etc/rugix/root-backup.crt`. When the old signer expires, `rugix-ctrl` skips the expired CMS entry and accepts the newer signature. Because ECDSA P-256 CMS messages are ~1 KiB each and the cap is 16 signatures, a single kept `stable` bundle can be re-signed up to 15 times (16 total CMS signatures including the original; ~30 years at a 2-year cadence) — well beyond the 10-year Root CA lifetime.

---

## 6. GitHub Environment `fleet-signing` Setup and Hardening

### 6.1 Environment Configuration (`malewis5/big-apple-connect-box`)

Configure the repository environment at **Settings -> Environments -> `fleet-signing`**:

| Setting | Required Value | Rationale |
|---|---|---|
| Environment name | `fleet-signing` | Referenced exclusively by the non-privileged signing job in `.github/workflows/box-image.yml`. |
| Deployment branches and tags | **Selected branches and tags** -> Branch rule: `main` only | Prevents feature branches, release tags, PRs, and forks from ever accessing `OTA_SIGNER_KEY_PEM`. |
| Required reviewers | Off (rely on `main` branch protection) | `box-image.yml` runs unattended on merges to `main` and weekly `schedule` rebuilds. Merging to `main` is already gated by branch protection; `workflow_dispatch` requires repository write access. *(Optional: enable required reviewers only if you want manual approval on every weekly rebuild.)* |
| Prevent self-review / admin bypass | Keep `main` protected against force-push and unreviewed workflow edits | Prevents unreviewed changes to `.github/workflows/box-image.yml` from exfiltrating `OTA_SIGNER_KEY_PEM`. |

### 6.2 Secrets and Variables Inventory

| Name | Type | Scope | Value |
|---|---|---|---|
| `OTA_SIGNER_KEY_PEM` | **Environment Secret** | `fleet-signing` | Active production signer PEM private key (`-----BEGIN PRIVATE KEY-----...`). This is the **only** long-lived secret in the OTA design. |
| `OTA_SIGNER_CERT_PEM` | **Environment Variable** (or Secret) | `fleet-signing` | Active production signer PEM certificate (`-----BEGIN CERTIFICATE-----...`). Storing as a variable lets operators audit which signer generation is active without exposing the private key. |

**Explicitly NOT stored in GitHub:**

- Offline Root CA private keys (`root.key`, `root-backup.key`) or their passphrases.
- Vercel API tokens, Vercel Deployment Protection bypass secrets, Vercel Blob read/write tokens, or Neon Postgres credentials. CI reaches `apps/fleet` solely via fresh per-request GitHub Actions OIDC tokens sent in both `x-vercel-trusted-oidc-idp-token` (edge Trusted Sources) and `Authorization: Bearer <token>` (route-level JWKS verification).

> **OIDC `sub` claim & pinning note:** For jobs targeting `environment: fleet-signing`, GitHub sets the OIDC `sub` claim to `repo:malewis5/big-apple-connect-box:environment:fleet-signing` rather than `ref:refs/heads/main`. As noted in `docs/ota-plan.md`, Vercel Trusted Sources therefore pins the 5 claims `aud`, `repository`, `ref` (`refs/heads/main`), `workflow_ref`, and `environment` (`fleet-signing`) — plus `to.slugs: ["production"]` — **not** `sub`. Route-level JWT verification in `apps/fleet` verifies `iss`, custom `aud`, `repository_id`, `ref`, `workflow_ref`, and `environment`.

### 6.3 Non-Privileged Signing Job Separation (`box-image.yml`)

`.github/workflows/box-image.yml` separates image baking from bundle signing into two distinct jobs (and pins actions in the signing and re-sign jobs by full commit SHA):

| Job | Runner & Privilege | GitHub Environment | Permissions | Responsibilities |
|---|---|---|---|---|
| `bake` | Privileged `arm64` runner (container/loopback access for Rugix Bakery) | *(none — no secrets)* | `contents: read` | Tests & builds Go binaries (`apps/box`, `apps/fleet-agent`), bakes `box-pi4` image + unsigned `.rugixb` bundle (never `box-pi4-bench`), records SHA-256 checksums, uploads artifacts. |
| `sign-and-publish` | Standard non-privileged runner | `fleet-signing` (`main` only) | `contents: read`, `id-token: write`, `attestations: write` | Verifies `github.ref == 'refs/heads/main'`, verifies artifact checksums and `box-pi4` signed-header identity, writes signer key to `$RUNNER_TEMP` with `chmod 600` (removed in `trap EXIT`), preflights `OTA_SIGNER_CERT_PEM` matches `OTA_SIGNER_KEY_PEM` and chains to `os/box/root.crt`, signs bundle with `rugix-bundler signatures sign`, verifies against committed `os/box/root.crt`, attests with `actions/attest` (build predicate type), uploads to Blob via `apps/fleet` presigned URLs, and registers release (minting a fresh OIDC token per API call). |

Why this separation matters: Rugix Bakery requires a privileged container and executes third-party Debian/Raspberry Pi OS package scripts (`apt`, postinst hooks) inside chroot. Running signing in a separate non-privileged job ensures compromised upstream package build scripts during baking never have access to `OTA_SIGNER_KEY_PEM` or the `fleet-signing` OIDC token.

### 6.4 Verification Checklist for `fleet-signing`

Run these read-only checks after configuring `fleet-signing` (requires `gh auth status` with repo admin access):

```bash
# 1. Confirm environment exists and deployment_branch_policy uses custom_branch_policies
gh api repos/malewis5/big-apple-connect-box/environments/fleet-signing \
  --jq '{name, deployment_branch_policy}'

# 2. Confirm ONLY branch "main" is allowed (expect exactly one entry: {"name":"main","type":"branch"})
gh api repos/malewis5/big-apple-connect-box/environments/fleet-signing/deployment-branch-policies \
  --jq '.branch_policies[] | {name, type}'

# 3. Confirm expected secret and variable names exist (never prints secret values)
gh api repos/malewis5/big-apple-connect-box/environments/fleet-signing/secrets \
  --jq '.secrets[].name'
gh api repos/malewis5/big-apple-connect-box/environments/fleet-signing/variables \
  --jq '.variables[] | {name, updated_at}'
```

Negative checks (verified during B3):

- A pull request or push to a non-`main` branch cannot enter the `sign-and-publish` job and is rejected by GitHub environment protection rules.
- A forked repository workflow cannot access `fleet-signing` secrets and cannot obtain an OIDC token accepted by `apps/fleet` Trusted Sources.

### 6.5 Planned Hardening: Cloud KMS + GitHub OIDC

`OTA_SIGNER_KEY_PEM` is the sole long-lived secret in the M0–M5 design. The planned post-M5 hardening eliminates it without touching `/etc/rugix/root.crt` on deployed boxes:

1. Create an asymmetric **ECDSA P-256 (`SHA-256`)** signing key inside a Cloud KMS (AWS KMS `ECC_NIST_P256` or GCP Cloud KMS `EC_SIGN_P256_SHA256`) whose private key is non-exportable.
2. Export the KMS public key, build a CSR (or directly construct a certificate signed by the offline Root CA with the exact Section 2.2 signer profile: `CA:FALSE`, `digitalSignature`, `codeSigning`, `notBefore = 20200101000000Z`, 3-year `notAfter`).
3. Configure Cloud IAM workload identity federation trusting GitHub Actions OIDC pinned to `repository = malewis5/big-apple-connect-box`, `ref = refs/heads/main`, `environment = fleet-signing`, and `workflow_ref = .github/workflows/box-image.yml@refs/heads/main`.
4. Replace `rugix-bundler signatures sign` in `box-image.yml` with Rugix's external-signing path:
   - `rugix-bundler signatures prepare bundle.rugixb signed-metadata.raw`
   - Sign `signed-metadata.raw` via the KMS key (using a PKCS#11 provider with `openssl cms -sign -nosmimecap -nodetach -binary -outform DER` or a small KMS-backed CMS signer) producing `signed-metadata.cms`
   - `rugix-bundler signatures add bundle.rugixb signed-metadata.cms signed.rugixb`
   - `rugix-bundler signatures verify signed.rugixb os/box/root.crt`
5. Delete `OTA_SIGNER_KEY_PEM` from `fleet-signing` and re-sign kept `stable` bundles with the KMS signer.

---

## 7. Operator Checklist to Complete F3

Creating this policy document does **not** generate production keys or modify GitHub settings. Complete the following manual steps to close M0 ticket F3:

- [ ] **1. Prepare offline ceremony workstation.** Confirm Homebrew OpenSSL >= 3.4 (`/opt/homebrew/bin/openssl version` reports `OpenSSL 3.4+` or `4.x`, not `LibreSSL`, and `openssl x509 -help 2>&1 | grep -q -- -not_before` exits 0). Disconnect networking and mount an encrypted/RAM-backed working directory with `umask 077`.
- [ ] **2. Generate both offline Root CAs (primary and backup).** Copy `root-ca.cnf` from Section 2.4 and run Section 2.5 Step 1 to generate scrypt-encrypted `root.key`/`root.crt` and `root-backup.key`/`root-backup.crt` (`notBefore = 20200101000000Z`, `notAfter = 20361231235959Z`, with two independent passphrases). Record both SHA-256 fingerprints and serials.
- [ ] **3. Issue the initial production signer (`2026-01`).** Copy `signer.cnf` from Section 2.4 and run Section 2.5 Step 2 using `root.key` (`root-backup.key` remains unused) to generate `signer-2026-01.key` and `signer-2026-01.crt` (`notBefore = 20200101000000Z`, `notAfter = 20291231235959Z`).
- [ ] **4. Verify certificates.** Run every command in Section 2.5 Step 3 and confirm `scrypt` KDF on both root keys, `OK` on chain verification, `-purpose codesign`, backdated `-attime 1577923200`, `UTCTIME` encoding, and CMS round-trip. *(During B2/B3, also test signing and verifying a dummy bundle with `rugix-bundler` using throwaway keys before baking the final roots.)*
- [ ] **5. Store primary and backup Root CAs physically separate.** Copy `root.key`, `root.crt`, `root-ca.cnf`, `signer.cnf`, and `issuance-log.txt` onto two encrypted offline USB drives in separate physical locations; store `root-backup.key`, `root-backup.crt`, `root-ca.cnf`, and `signer.cnf` on separate encrypted USB drive(s) in a physically separate location. Save each root's independent passphrase in your password manager (and sealed emergency copies separate from the corresponding drives).
- [ ] **6. Create GitHub environment `fleet-signing`.** On `malewis5/big-apple-connect-box`, create environment `fleet-signing` with deployment branch policy restricted to **Selected branches -> `main` only**.
- [ ] **7. Provision signer material in `fleet-signing` via CLI (no clipboard).** Run `gh secret set OTA_SIGNER_KEY_PEM --env fleet-signing < signer-2026-01.key` and `gh variable set OTA_SIGNER_CERT_PEM --env fleet-signing < signer-2026-01.crt`.
- [ ] **8. Wipe local private keys.** Unmount/delete the ceremony workspace and verify neither `root.key`, `root-backup.key`, nor `signer-2026-01.key` remains on the workstation.
- [ ] **9. Verify GitHub environment rules.** Run the read-only `gh api` checks in Section 6.4 and confirm only `main` is permitted and both `OTA_SIGNER_KEY_PEM` and `OTA_SIGNER_CERT_PEM` are present.
- [ ] **10. Hand off public `root.crt` and `root-backup.crt` for B2 and schedule rotation.** Keep both public certs ready to commit into `os/box/` in ticket B2 (baked to `/etc/rugix/root.crt` and `/etc/rugix/root-backup.crt`), and set a calendar reminder for **December 2028** (Month 24) for the first routine signer rotation (`2028-01`).
