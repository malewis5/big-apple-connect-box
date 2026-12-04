#!/usr/bin/env bash
set -euo pipefail

# Resolve a path parameter relative to RUGIX_PROJECT_DIR when not absolute.
resolve_path() {
    local p="$1"
    if [[ "$p" = /* ]]; then
        printf '%s\n' "$p"
    else
        printf '%s\n' "${RUGIX_PROJECT_DIR}/${p}"
    fi
}

# 1. Locate and install the prebuilt linux/arm64 big-apple-connect-box binary.
BINARY_SRC=""
if [[ -n "${RECIPE_INPUTS_DIR:-}" && -f "${RECIPE_INPUTS_DIR}/big-apple-connect-box" ]]; then
    BINARY_SRC="${RECIPE_INPUTS_DIR}/big-apple-connect-box"
else
    BINARY_PARAM="${RECIPE_PARAM_BINARY_PATH:-artifacts/big-apple-connect-box}"
    BINARY_SRC="$(resolve_path "${BINARY_PARAM}")"
    if [[ -n "${RUGIX_REBUILD_IF_CHANGED:-}" && "${BINARY_PARAM}" != /* && "${BINARY_PARAM}" != ../* ]]; then
        printf '%s\n' "${BINARY_PARAM}" >> "${RUGIX_REBUILD_IF_CHANGED}"
    fi
fi

if [[ ! -f "${BINARY_SRC}" ]]; then
    echo "error: big-apple-connect-box binary not found at ${BINARY_SRC}" >&2
    echo "hint: build with 'cd apps/box && GOOS=linux GOARCH=arm64 go build -o ../../os/box/artifacts/big-apple-connect-box .'" >&2
    exit 1
fi

install -D -m 0755 "${BINARY_SRC}" "${RUGIX_ROOT_DIR}/usr/local/bin/big-apple-connect-box"

# 2. Copy apps/box/deploy/ unit files UNCHANGED (D10).
DEPLOY_PARAM="${RECIPE_PARAM_DEPLOY_DIR:-../../apps/box/deploy}"
DEPLOY_DIR="$(resolve_path "${DEPLOY_PARAM}")"
if [[ ! -d "${DEPLOY_DIR}" && -n "${RUGIX_CONTEXT_DIR:-}" && -d "${RUGIX_CONTEXT_DIR}/apps/box/deploy" ]]; then
    DEPLOY_DIR="${RUGIX_CONTEXT_DIR}/apps/box/deploy"
fi

if [[ ! -d "${DEPLOY_DIR}" ]]; then
    echo "error: apps/box/deploy directory not found at ${DEPLOY_DIR}" >&2
    exit 1
fi

D10_UNITS=(
    "big-apple-connect-box.service"
    "big-apple-connect-box.timer"
    "big-apple-connect-box-ping.service"
    "big-apple-connect-box-ping.timer"
)

for unit in "${D10_UNITS[@]}"; do
    src="${DEPLOY_DIR}/${unit}"
    if [[ ! -f "${src}" ]]; then
        echo "error: expected D10 unit file missing: ${src}" >&2
        exit 1
    fi
    install -D -m 0644 "${src}" "${RUGIX_ROOT_DIR}/etc/systemd/system/${unit}"
done

# 3. Install OTA systemd drop-ins and boot self-check unit.
install -D -m 0644 \
    "${RECIPE_DIR}/files/etc/systemd/system/big-apple-connect-box.service.d/bac-ota.conf" \
    "${RUGIX_ROOT_DIR}/etc/systemd/system/big-apple-connect-box.service.d/bac-ota.conf"

install -D -m 0644 \
    "${RECIPE_DIR}/files/etc/systemd/system/big-apple-connect-box-ping.service.d/bac-ota.conf" \
    "${RUGIX_ROOT_DIR}/etc/systemd/system/big-apple-connect-box-ping.service.d/bac-ota.conf"

install -D -m 0644 \
    "${RECIPE_DIR}/files/etc/systemd/system/big-apple-connect-box-self-check.service" \
    "${RUGIX_ROOT_DIR}/etc/systemd/system/big-apple-connect-box-self-check.service"
