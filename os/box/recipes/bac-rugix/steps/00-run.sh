#!/usr/bin/env bash
set -euo pipefail

: "${RUGIX_ROOT_DIR:?RUGIX_ROOT_DIR must be set}"
: "${RUGIX_PROJECT_DIR:?RUGIX_PROJECT_DIR must be set}"
: "${RECIPE_DIR:?RECIPE_DIR must be set}"

BOARD="${RECIPE_PARAM_BOARD:-box-pi4}"
BUILD="${RECIPE_PARAM_BUILD:-1}"
VERSION="${RECIPE_PARAM_VERSION:-0.0.0-dev}"
FLOOR="${RECIPE_PARAM_FLOOR:-0}"
ALLOW_BENCH_ROOTS="${RECIPE_PARAM_ALLOW_BENCH_ROOTS:-false}"
BENCH_ROOTS_DIR="${RECIPE_PARAM_BENCH_ROOTS_DIR:-}"

die() {
  echo "bac-rugix: error: $*" >&2
  exit 1
}

if ! [[ "$BOARD" =~ ^[A-Za-z0-9._-]+$ ]]; then
  die "invalid board identifier: '$BOARD'"
fi

if ! [[ "$VERSION" =~ ^[A-Za-z0-9._+-]+$ ]]; then
  die "invalid version string: '$VERSION'"
fi

if ! [[ "$BUILD" =~ ^[0-9]+$ ]] || (( 10#$BUILD < 1 )); then
  die "build must be a positive integer (>= 1), got: '$BUILD'"
fi

if ! [[ "$FLOOR" =~ ^[0-9]+$ ]]; then
  die "floor must be a non-negative integer, got: '$FLOOR'"
fi

if (( 10#$FLOOR > 10#$BUILD )); then
  die "floor ($FLOOR) must not exceed build ($BUILD)"
fi

if [ "$ALLOW_BENCH_ROOTS" != "true" ] && [ "$ALLOW_BENCH_ROOTS" != "false" ]; then
  die "allow_bench_roots must be 'true' or 'false', got: '$ALLOW_BENCH_ROOTS'"
fi

if [ "$ALLOW_BENCH_ROOTS" = "true" ] && [ "$BOARD" != "box-pi4-bench" ]; then
  die "allow_bench_roots=true is only permitted for board=box-pi4-bench (got board='$BOARD')"
fi

validate_pem_cert() {
  local cert_path="$1"
  if [ ! -s "$cert_path" ]; then
    return 1
  fi
  grep -q -- "-----BEGIN CERTIFICATE-----" "$cert_path" && grep -q -- "-----END CERTIFICATE-----" "$cert_path"
}

register_rebuild_path() {
  local rel_path="$1"
  if [ -n "${RUGIX_REBUILD_IF_CHANGED:-}" ]; then
    printf '%s\n' "$rel_path" >> "$RUGIX_REBUILD_IF_CHANGED"
  fi
}

install -d -m 0755 \
  "${RUGIX_ROOT_DIR}/etc/rugix" \
  "${RUGIX_ROOT_DIR}/etc/rugix/components" \
  "${RUGIX_ROOT_DIR}/usr/lib/rugix/components" \
  "${RUGIX_ROOT_DIR}/etc/systemd/system/rugix-ctrl-daemon.service.d"

# --- 1. Signing root certificates & /etc/rugix/ctrl.toml ---
if [ "$ALLOW_BENCH_ROOTS" = "false" ]; then
  primary_root="${RUGIX_PROJECT_DIR}/root.crt"
  backup_root="${RUGIX_PROJECT_DIR}/root-backup.crt"

  if [ ! -f "$primary_root" ] || [ ! -f "$backup_root" ]; then
    die "missing production OTA signing roots in '${RUGIX_PROJECT_DIR}' (expected both root.crt and root-backup.crt). Provision offline ECDSA P-256 roots per docs/ota-signing-policy.md, or for local box-pi4-bench builds set allow_bench_roots=\"true\" and bench_roots_dir=\"/path/to/bench-certs\"."
  fi

  validate_pem_cert "$primary_root" || die "invalid PEM certificate: '$primary_root'"
  validate_pem_cert "$backup_root" || die "invalid PEM certificate: '$backup_root'"

  install -m 0644 "$primary_root" "${RUGIX_ROOT_DIR}/etc/rugix/root.crt"
  install -m 0644 "$backup_root" "${RUGIX_ROOT_DIR}/etc/rugix/root-backup.crt"
  register_rebuild_path "root.crt"
  register_rebuild_path "root-backup.crt"

  install -m 0644 "${RECIPE_DIR}/files/ctrl.toml" "${RUGIX_ROOT_DIR}/etc/rugix/ctrl.toml"
else
  roots_dir="${BENCH_ROOTS_DIR:-$RUGIX_PROJECT_DIR}"
  primary_root="${roots_dir}/root.crt"
  backup_root="${roots_dir}/root-backup.crt"

  if [ ! -f "$primary_root" ]; then
    die "bench signing override enabled for box-pi4-bench, but '${primary_root}' was not found. Supply a bench root.crt via bench_roots_dir."
  fi
  validate_pem_cert "$primary_root" || die "invalid bench PEM certificate: '$primary_root'"
  install -m 0644 "$primary_root" "${RUGIX_ROOT_DIR}/etc/rugix/root.crt"

  if [ "$roots_dir" = "$RUGIX_PROJECT_DIR" ]; then
    register_rebuild_path "root.crt"
  fi

  if [ -f "$backup_root" ]; then
    validate_pem_cert "$backup_root" || die "invalid bench backup PEM certificate: '$backup_root'"
    install -m 0644 "$backup_root" "${RUGIX_ROOT_DIR}/etc/rugix/root-backup.crt"
    if [ "$roots_dir" = "$RUGIX_PROJECT_DIR" ]; then
      register_rebuild_path "root-backup.crt"
    fi
    install -m 0644 "${RECIPE_DIR}/files/ctrl.toml" "${RUGIX_ROOT_DIR}/etc/rugix/ctrl.toml"
  else
    cat > "${RUGIX_ROOT_DIR}/etc/rugix/ctrl.toml" <<'EOF'
# Rugix Ctrl (>= 1.5.1) configuration for box-pi4-bench (single bench root).

[install]
auto-index = true

[signatures]
roots = ["/etc/rugix/root.crt"]
algorithms = ["ecdsa-p256"]

[compatibility]
require-bundle-components = true
EOF
    chmod 0644 "${RUGIX_ROOT_DIR}/etc/rugix/ctrl.toml"
  fi
fi

# --- 2. Privileged daemon policy (/etc/rugix/daemon.toml) ---
install -m 0644 "${RECIPE_DIR}/files/daemon.toml" "${RUGIX_ROOT_DIR}/etc/rugix/daemon.toml"

# --- 3. Systemd drop-in ordering rugix-ctrl-daemon after bac-floor.service ---
install -m 0644 "${RECIPE_DIR}/files/bac-floor.conf" \
  "${RUGIX_ROOT_DIR}/etc/systemd/system/rugix-ctrl-daemon.service.d/bac-floor.conf"

# --- 4. Release metadata (/etc/bac-release) ---
cat > "${RUGIX_ROOT_DIR}/etc/bac-release" <<EOF
BOARD=${BOARD}
BUILD=${BUILD}
VERSION=${VERSION}
FLOOR=${FLOOR}
EOF
chmod 0644 "${RUGIX_ROOT_DIR}/etc/bac-release"

# --- 5. Baked downgrade-floor baseline & system OS component metadata ---
cat > "${RUGIX_ROOT_DIR}/etc/rugix/components/bac-floor-baseline.toml" <<EOF
id = "bac.floor.baseline"

[[requires]]
id = "bac.os"
version = ">=${FLOOR}"
EOF
chmod 0644 "${RUGIX_ROOT_DIR}/etc/rugix/components/bac-floor-baseline.toml"

bash "${RECIPE_DIR}/files/gen-bundle-component.sh" \
  "$BUILD" \
  "${RUGIX_ROOT_DIR}/usr/lib/rugix/components/bac-os.toml"
