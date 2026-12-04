#!/usr/bin/env bash
set -euo pipefail

# Tmpfiles for /run/bac and /run/bac/download
install -D -m 0644 "${RECIPE_DIR}/files/tmpfiles/bac.conf" \
  /usr/lib/tmpfiles.d/bac.conf

# OTA helper scripts
install -D -m 0755 "${RECIPE_DIR}/files/libexec/update-floor" \
  /usr/libexec/bac/update-floor
install -D -m 0755 "${RECIPE_DIR}/files/libexec/check-local-gate" \
  /usr/libexec/bac/check-local-gate
install -D -m 0755 "${RECIPE_DIR}/files/libexec/trial-guard" \
  /usr/libexec/bac/trial-guard
install -D -m 0755 "${RECIPE_DIR}/files/libexec/trial-fallback" \
  /usr/libexec/bac/trial-fallback

# Systemd units
install -D -m 0644 "${RECIPE_DIR}/files/systemd/bac-floor.service" \
  /usr/lib/systemd/system/bac-floor.service
install -D -m 0644 "${RECIPE_DIR}/files/systemd/bac-trial-guard.service" \
  /usr/lib/systemd/system/bac-trial-guard.service
install -D -m 0644 "${RECIPE_DIR}/files/systemd/bac-trial-fallback.timer" \
  /usr/lib/systemd/system/bac-trial-fallback.timer
install -D -m 0644 "${RECIPE_DIR}/files/systemd/bac-trial-fallback.service" \
  /usr/lib/systemd/system/bac-trial-fallback.service

# Rugix Ctrl system-commit hooks
install -D -m 0755 "${RECIPE_DIR}/files/hooks/10-bac-local-gate.sh" \
  /etc/rugix/hooks/system-commit/pre-commit/10-bac-local-gate.sh
install -D -m 0755 "${RECIPE_DIR}/files/hooks/10-bac-post-commit.sh" \
  /etc/rugix/hooks/system-commit/post-commit/10-bac-post-commit.sh

# Enable boot units (bac-trial-fallback.timer is armed dynamically on trial boots)
systemctl enable bac-floor.service bac-trial-guard.service
