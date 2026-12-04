#!/usr/bin/env bash
set -euo pipefail

# Ensure supplementary groups exist before adding bac-fleet.
# rugix-daemon grants access to the Rugix Ctrl daemon socket (S3).
# video grants access to /dev/vcio for vcgencmd get_throttled (S11).
if ! getent group rugix-daemon >/dev/null 2>&1; then
    groupadd --system rugix-daemon
fi
if ! getent group video >/dev/null 2>&1; then
    groupadd --system video
fi

# Create unprivileged system user with no login shell and no home directory.
# bac-fleet is intentionally NOT a member of big-apple-connect-box and has no
# access to /var/lib/big-apple-connect-box (0700 + InaccessiblePaths).
if ! id -u bac-fleet >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home --shell /usr/sbin/nologin bac-fleet
fi
usermod -aG rugix-daemon,video bac-fleet

systemctl enable fleet-agent.service
