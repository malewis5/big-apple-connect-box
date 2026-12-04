#!/usr/bin/env bash
set -euo pipefail

# Create the unprivileged measuring user (matching apps/box/deploy/install.sh).
if ! id -u big-apple-connect-box >/dev/null 2>&1; then
    useradd --system --no-create-home --shell /usr/sbin/nologin big-apple-connect-box
fi

# Enable clock wait-sync, boot self-check, and both measuring timers.
systemctl enable systemd-time-wait-sync.service
systemctl enable big-apple-connect-box-self-check.service
systemctl enable big-apple-connect-box.timer
systemctl enable big-apple-connect-box-ping.timer
