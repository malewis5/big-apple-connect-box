# Resident Raspberry Pi 5 Golden Image

Repeatable, publicly auditable pipeline to build hardened Raspberry Pi 5 SD card images for Big Apple Connect resident boxes using official `mender-convert` (`v5.3.1`).

## Security & Privacy Guarantees

Every resident image built from this folder enforces:

- **Signed updates only:** `/etc/mender/artifact-verify-key.pem` (copied from `apps/box/scripts/mender/artifact-verify-key.pem`) is wired into `ArtifactVerifyKeys` in `/etc/mender/mender.conf`, so the Pi rejects any unsigned `.mender` update even if a Mender server account is compromised.
- **No remote shell (`mender-connect` disabled at all device layers):**
  1. `MENDER_ADDON_CONNECT_INSTALL="n"` in `image/mender_convert_config` — the `mender-connect` package is never installed (and the build hook fails if the binary or unit appears).
  2. `/etc/systemd/system/mender-connect.service -> /dev/null` — masked so it cannot start.
  3. `/etc/mender/mender-connect.conf` (`0600`) — `Disable: true` on `Terminal`, `FileTransfer`, `PortForward`, and `MenderClient`.
  *(Also keep the **Troubleshoot** add-on disabled in Hosted Mender at the account level.)*
- **No inbound services or login:** `ssh.service`, `ssh.socket`, `userconfig.service`, `avahi-daemon.*`, and `bluetooth.service` are masked to `/dev/null`; no account has a password.
- **Zero per-box secrets in the golden image:** no `upload.json`, no SSH host keys, no Wi-Fi configs, and `/etc/machine-id` is set to `uninitialized`.

## Bench Workflow (Zero-Touch Provisioning)

### 1. Build the golden image once (requires Docker)

```sh
export MENDER_TENANT_TOKEN="<your Hosted Mender tenant token>"
sh image/build.sh
```

This downloads and SHA-256-verifies the pinned Raspberry Pi OS Trixie 64-bit Lite image, cross-compiles `apps/box` (`linux/arm64`), builds the hardened overlay (`image/build-overlay.sh`), and runs `mender-convert` (`v5.3.1`) into `image/out/` (gitignored, `0600`).

*(On Linux, audit the finished golden image with `sudo sh image/test.sh image/out/big-apple-connect-os-*.img.gz`.)*

### 2. Provision a resident box (API + QR sticker)

```sh
PROVISION_API_KEY=... pnpm --filter web db:provision \
  --api-url https://www.bigappleconnect.com \
  --development "Queensbridge Houses" \
  --isp optimum
```

This writes `provisioned/<box_id>/upload.json` (`0600`) and `provisioned/<box_id>/label.svg` (`0600`, printable QR sticker with fallback URL).

### 3. Flash and stamp the SD card

1. Flash the golden `.img` (from `image/out/`) to an SD card (e.g. Raspberry Pi Imager or `dd`).
2. Stamp the box's unique `upload.json` onto partition 4 (`/data`):

```sh
# Linux (direct block device or copied .img):
sudo sh image/stamp.sh --partition /dev/sdX4 provisioned/<box_id>/upload.json
# or against a mounted /data directory:
sh image/stamp.sh --data-dir /mnt/data provisioned/<box_id>/upload.json
```

On first boot, `systemd-sysusers` creates the `big-apple-connect-box` user, `systemd-tmpfiles` applies `Z /data/big-apple-connect-box` (giving the box user ownership of `upload.json` at `0600`), `/data` auto-grows to fill the SD card, and the box checks in within ~45 seconds.

## Verify Your Box (Public Audit)

Run `sh image/test-overlay.sh` (works on macOS and Linux, no root or Docker required) to verify the overlay generator, `mender_convert_config`, and `stamp.sh`. On any resident SD card mounted read-only on Linux, run `sudo sh image/test.sh <image>` or verify directly:

```sh
# Confirm mender-connect and sshd are masked and mender-connect is absent
test ! -e /usr/bin/mender-connect
readlink /etc/systemd/system/mender-connect.service   # -> /dev/null
readlink /etc/systemd/system/ssh.service              # -> /dev/null

# Confirm the signing key matches GitHub
sha256sum /etc/mender/artifact-verify-key.pem
```
