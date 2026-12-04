#!/usr/bin/env bash
set -euo pipefail

# Rugix Ctrl hook: /etc/rugix/hooks/system-commit/post-commit/10-bac-post-commit.sh
# Per Rugix hook contract, ignore unknown operation/stage arguments.
if [ "$#" -ge 2 ]; then
  if [ "$1" != "system-commit" ] || [ "$2" != "post-commit" ]; then
    exit 0
  fi
fi

BAC_TRIAL_FILE="${BAC_TRIAL_FILE:-/run/bac/trial}"
BAC_UPDATE_FLOOR="${BAC_UPDATE_FLOOR:-/usr/libexec/bac/update-floor}"
SYSTEMCTL_BIN="${SYSTEMCTL_BIN:-systemctl}"

# 1. Remove /run/bac/trial FIRST so speed tests resume immediately after commit.
rm -f "$BAC_TRIAL_FILE"

# 2. Advance /var/lib/bac-ota/floor and refresh /run/rugix/components/bac-floor.toml.
"$BAC_UPDATE_FLOOR" --committed

# 3. Best-effort stop of the 45-minute fallback timer (which also no-ops if committed).
"$SYSTEMCTL_BIN" stop bac-trial-fallback.timer >/dev/null 2>&1 || true
