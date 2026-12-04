#!/usr/bin/env bash
set -euo pipefail

resolve_path() {
    local p="$1"
    if [[ "$p" = /* ]]; then
        printf '%s\n' "$p"
    else
        printf '%s\n' "${RUGIX_PROJECT_DIR}/${p}"
    fi
}

# 1. Locate and install the prebuilt linux/arm64 fleet-agent binary.
BINARY_SRC=""
if [[ -n "${RECIPE_INPUTS_DIR:-}" && -f "${RECIPE_INPUTS_DIR}/fleet-agent" ]]; then
    BINARY_SRC="${RECIPE_INPUTS_DIR}/fleet-agent"
else
    BINARY_PARAM="${RECIPE_PARAM_BINARY_PATH:-artifacts/fleet-agent}"
    BINARY_SRC="$(resolve_path "${BINARY_PARAM}")"
    if [[ -n "${RUGIX_REBUILD_IF_CHANGED:-}" && "${BINARY_PARAM}" != /* && "${BINARY_PARAM}" != ../* ]]; then
        printf '%s\n' "${BINARY_PARAM}" >> "${RUGIX_REBUILD_IF_CHANGED}"
    fi
fi

if [[ ! -f "${BINARY_SRC}" ]]; then
    echo "error: fleet-agent binary not found at ${BINARY_SRC}" >&2
    echo "hint: build with 'cd apps/fleet-agent && GOOS=linux GOARCH=arm64 go build -o ../../os/box/artifacts/fleet-agent ./cmd/fleet-agent'" >&2
    exit 1
fi

install -D -m 0755 "${BINARY_SRC}" "${RUGIX_ROOT_DIR}/usr/local/bin/fleet-agent"

# 2. Install hardened fleet-agent.service (matching C5).
install -D -m 0644 \
    "${RECIPE_DIR}/files/etc/systemd/system/fleet-agent.service" \
    "${RUGIX_ROOT_DIR}/etc/systemd/system/fleet-agent.service"
