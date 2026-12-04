# Big Apple Connect Box OS (`os/box/`)

Rugix Bakery (>= 0.9) image definitions for the Raspberry Pi 4 Model B appliance running 64-bit Raspberry Pi OS Lite (`core/raspios-bookworm`) with `rpi-tryboot` A/B updates and Rugix Ctrl (>= 1.5.1).

## Systems

| System | Layer | Purpose | SSH / Passwords | CI Signed? |
|---|---|---|---|---|
| `box-pi4` | `box-pi4` | Production home appliance image | Disabled (no `openssh-server`, no password logins) | Yes (`main` only) |
| `box-pi4-bench` | `box-pi4-bench` | Local bench debugging image | Adds SSH via `core/ssh` (`--param-file`) | Never |

Both systems inherit from the shared `box-pi4-common` layer (which contains `bac-base`, `bac-ota`, `bac-box`, `bac-fleet-agent`, and `bac-compliance`) and parameterize `bac-rugix` separately (`board = "box-pi4"`, `allow_bench_roots = "false"` vs `board = "box-pi4-bench"`, `allow_bench_roots = "true"`). Both use Rugix Bakery's standard `rpi-tryboot` pipeline, which publishes `system.img`, `system.rugixb` (`casync-64` chunked for delta updates), `system.rugixb-hash`, `sbom.spdx.json`, and `sbom.cdx.json` (`core/sbom`).

Persistent state on the Rugix data partition is strictly limited to four directories (declared in `recipes/bac-base/files/bac-state.toml`; `core/persist-fake-hwclock` is excluded):

- `/var/lib/big-apple-connect-box`
- `/var/lib/bac-fleet`
- `/var/lib/bac-ota`
- `/var/lib/systemd/timesync`

## Prerequisites

1. **Docker** with `arm64` emulation enabled on x86_64 hosts:
   ```sh
   docker run --privileged --rm tonistiigi/binfmt --install arm64
   ```
2. **Rugix Bakery launcher (`run-bakery`)**: download the pinned `run-bakery` script for Rugix Bakery `>= 0.9` into `os/box/` (or invoke `ghcr.io/rugix/rugix-bakery:v0.9`).
3. **Production OTA signing roots (`os/box/root.crt` and `os/box/root-backup.crt`)**:
   - Generated offline during the **F3** CA ceremony documented in [`docs/ota-signing-policy.md`](../../docs/ota-signing-policy.md).
   - **Never commit dummy/fake root certificates or any private keys (`*.key`, `*.pem`) to this repository.**

## Building

Run commands from `os/box/`:

### Local bench image (`box-pi4-bench`)

Create a local, gitignored parameter file (e.g. `/tmp/bench-params.toml`) with your SSH public key and bench signing roots directory (containing a throwaway bench `root.crt`, never committed to git):

```toml
[bac-rugix]
bench_roots_dir = "/path/to/bench-certs"

["core/ssh"]
root_authorized_keys = "ssh-ed25519 AAAA... you@host"
```

Bake the bench image:

```sh
./run-bakery bake system box-pi4-bench --param-file /tmp/bench-params.toml
```

For faster local iteration when you only need a flashable disk image:

```sh
./run-bakery bake system box-pi4-bench \
  --param-file /tmp/bench-params.toml \
  --artifact system.img \
  --disable-compression
```

Outputs are written to `os/box/build/box-pi4-bench/`.

### Production image (`box-pi4`)

Ensure `os/box/root.crt` and `os/box/root-backup.crt` from the F3 ceremony are present, then bake:

```sh
./run-bakery bake system box-pi4
```

Outputs in `os/box/build/box-pi4/`:

- `system.img` — flashable A/B SD card image
- `system.rugixb` — unsigned OTA update bundle (signed in CI by `.github/workflows/box-image.yml` in the `fleet-signing` environment on `main`)
- `system.rugixb-hash` — bundle header hash
- `sbom.spdx.json` and `sbom.cdx.json` — SPDX and CycloneDX SBOMs

## Flashing to a Raspberry Pi 4 SD Card

Flash `build/<system>/system.img` to a microSD card using Raspberry Pi Imager ("Use custom") or `dd`:

```sh
# Replace /dev/rdiskX (macOS) or /dev/sdX (Linux) with your SD card device.
sudo dd if=build/box-pi4-bench/system.img of=/dev/rdiskX bs=4m status=progress conv=fsync
```

**First-boot EEPROM update note:** `box-pi4` includes `core/rpi-include-firmware` (`model = "pi4"`), which automatically updates the Pi 4 bootloader EEPROM to a `tryboot`-capable version on first boot and then disables the update. Do not move an already-booted SD card to a different Pi 4 whose EEPROM has not been updated yet.

## Static Validation

Run the offline validation gate from the repo root (verifies all TOML files, recipe/layer wiring, `box-pi4` SSH/cert invariants, `bash -n`, `bac-ota` and `bac-rugix` test suites, and cross-unit systemd consistency):

```sh
bash os/box/scripts/validate.sh
```
