# `apps/fleet-agent`

Unprivileged Go daemon for Big Apple Connect managed boxes (Raspberry Pi 4, Rugix A/B OTA).

`fleet-agent` owns device identity (`device.key`), enrollment, serialized Ed25519 JWS check-ins, health/unit reporting, signed bundle download/staging via `rugix-ctrl`, uncommitted trial verification/commit, and post-revert rollback classification. It has **zero SQLite dependencies** and runs as the unprivileged `bac-fleet` user with `InaccessiblePaths=/var/lib/big-apple-connect-box`.

## Build & Test

```bash
cd apps/fleet-agent

# Run unit and end-to-end tests with race detector
go test -race ./...

# Verify zero SQLite dependencies
go list -deps ./... | grep -i sqlite || echo "OK: zero SQLite deps"

# Cross-compile for Raspberry Pi 4 (linux/arm64)
GOOS=linux GOARCH=arm64 go build \
  -ldflags "-X main.Version=v0.1.0+b1" \
  -o bin/fleet-agent ./cmd/fleet-agent
```

## CLI Usage

```bash
fleet-agent version
fleet-agent --version
fleet-agent --base-url https://checkin.bigappleconnect.com --state-dir /var/lib/bac-fleet
```

## Deployment

Install the binary at `/usr/local/bin/fleet-agent` and the hardened unit from `deploy/fleet-agent.service` at `/etc/systemd/system/fleet-agent.service`:

- Runs as `User=bac-fleet`, `SupplementaryGroups=rugix-daemon video`
- `StateDirectory=bac-fleet` (`0700`) stores `device.key` (`0600`) and `state.json` (`0600`)
- `InaccessiblePaths=/var/lib/big-apple-connect-box` prevents access to `scans.db`
- `Restart=always`
