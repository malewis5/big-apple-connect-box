#!/usr/bin/env bash
set -euo pipefail

# Rugix Ctrl hook: /etc/rugix/hooks/system-commit/pre-commit/10-bac-local-gate.sh
# Per Rugix hook contract, ignore unknown operation/stage arguments.
if [ "$#" -ge 2 ]; then
  if [ "$1" != "system-commit" ] || [ "$2" != "pre-commit" ]; then
    exit 0
  fi
fi

BAC_CHECK_LOCAL_GATE="${BAC_CHECK_LOCAL_GATE:-/usr/libexec/bac/check-local-gate}"
exec "$BAC_CHECK_LOCAL_GATE"
