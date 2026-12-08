# bac

Small macOS CLI for flashing a Big Apple Connect Box SD card before shipping.

## Build

```sh
pnpm --filter cli build
```

This writes `packages/cli/bin/bac`. To install it into `~/.local/bin/bac`:

```sh
pnpm --filter cli install:bin
```

Or with Go directly (into `$(go env GOBIN)`):

```sh
go -C packages/cli install ./cmd/bac
```

## Usage

```sh
bac flash                  # download latest golden image, pick SD card, confirm, flash, eject
bac flash v0.2.0           # flash a specific release tag
bac flash --image box.img  # flash a local .img or .img.xz file
bac devices                # list eligible external physical disks
```

## Safety guardrails

`bac flash` never assumes a target drive. It always lists eligible drives, asks you to choose one by number, and requires typing the exact disk identifier (for example `disk4`) before erasing.

Every candidate drive is checked via `diskutil list -plist external physical` and `diskutil info -plist` (both when listing and again immediately before writing):

- Must be external (`Internal == false`, failing closed if absent) and removable/external.
- Must be a physical whole disk (virtual disks, `.dmg` images, and partitions are rejected).
- Must not contain macOS partitions (`Apple_APFS`, `Apple_HFS`, `Apple_CoreStorage`).
- `disk0` is always rejected.
- Must be writable and have no system mount points (`/`, `/System/*`, `/Users/*`, etc.).
- Must be 64 GiB or smaller by default (`--max-gb` to override), protecting external backup SSDs.
- Re-verified immediately before `/bin/dd` after `sudo -v` and `diskutil unmountDisk` succeed.

## Release verification

Every downloaded (or cached) release image is verified twice before flashing:

1. SHA-256 checked against `checksums.txt`.
2. Sigstore build provenance verified via `gh attestation verify` against the release's `attestation.json`, pinned to `malewis5/big-apple-connect-box/.github/workflows/release.yml` on `refs/heads/main`. Requires `gh` (`brew install gh`).
