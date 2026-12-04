#!/usr/bin/env bash
set -euo pipefail

RECIPE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "==> Checking shell syntax (bash -n)"
bash -n \
  "${RECIPE_DIR}/steps/00-run.sh" \
  "${RECIPE_DIR}/files/gen-bundle-component.sh" \
  "${RECIPE_DIR}/test.sh"

echo "==> Validating static TOML & systemd drop-in files"
python3 - "$RECIPE_DIR" <<'PY'
import pathlib
import sys
import tomllib

recipe_dir = pathlib.Path(sys.argv[1])

recipe = tomllib.loads((recipe_dir / "recipe.toml").read_text())
assert "core/rugix-ctrl" in recipe["dependencies"]
assert "core/rugix-ctrl-daemon" in recipe["dependencies"]
assert "core/rugix-ctrl-daemon" in recipe["after"]
for param in ("board", "build", "version", "floor", "allow_bench_roots", "bench_roots_dir"):
    assert param in recipe["parameters"], f"missing parameter: {param}"
assert recipe["parameters"]["build"]["default"] == "1", f"expected default build '1', got {recipe['parameters']['build']}"

ctrl = tomllib.loads((recipe_dir / "files/ctrl.toml").read_text())
assert set(ctrl.keys()) == {"install", "signatures", "compatibility"}, f"unexpected ctrl.toml keys: {ctrl.keys()}"
assert ctrl["install"] == {"auto-index": True}
assert ctrl["signatures"] == {
    "roots": ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"],
    "algorithms": ["ecdsa-p256"],
}
assert ctrl["compatibility"] == {"require-bundle-components": True}

daemon = tomllib.loads((recipe_dir / "files/daemon.toml").read_text())
assert daemon["socket-path"] == "/run/rugix/ctrl.sock"
assert daemon["socket-group"] == "rugix-daemon"
assert daemon["dangerously-insecure"] is False
assert daemon["features"] == {
    "factory-reset": False,
    "system-commit": True,
    "system-reboot": True,
    "app-lifecycle": False,
}

dropin = (recipe_dir / "files/bac-floor.conf").read_text()
assert "[Unit]" in dropin
assert "After=bac-floor.service" in dropin
assert "Requires=bac-floor.service" in dropin
PY

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "==> Testing gen-bundle-component.sh"
stdout_toml="$(bash "${RECIPE_DIR}/files/gen-bundle-component.sh" 42)"
bundle_dir="${TMP_DIR}/bundle"
bash "${RECIPE_DIR}/files/gen-bundle-component.sh" 42 "$bundle_dir"
explicit_file="${TMP_DIR}/explicit/bac-os.toml"
bash "${RECIPE_DIR}/files/gen-bundle-component.sh" 42 "$explicit_file"

python3 - "$stdout_toml" "${bundle_dir}/components/bac-os.toml" "$explicit_file" <<'PY'
import pathlib
import sys
import tomllib

for label, raw in [
    ("stdout", sys.argv[1]),
    ("bundle_dir", pathlib.Path(sys.argv[2]).read_text()),
    ("explicit_file", pathlib.Path(sys.argv[3]).read_text()),
]:
    data = tomllib.loads(raw)
    assert data == {"id": "bac.os", "version": "42"}, f"{label}: unexpected {data}"
PY

for bad_build in "" "0" "abc" "-1" "1.2"; do
  if bash "${RECIPE_DIR}/files/gen-bundle-component.sh" "$bad_build" >/dev/null 2>&1; then
    echo "FAIL: gen-bundle-component.sh accepted invalid build '$bad_build'" >&2
    exit 1
  fi
done

echo "==> Testing 00-run.sh failure cases"
empty_proj="${TMP_DIR}/empty-proj"
mock_root_fail="${TMP_DIR}/root-fail"
mkdir -p "$empty_proj" "$mock_root_fail"

# 1. Missing production roots must fail clearly for box-pi4
if RUGIX_ROOT_DIR="$mock_root_fail" \
   RUGIX_PROJECT_DIR="$empty_proj" \
   RECIPE_DIR="$RECIPE_DIR" \
   RECIPE_PARAM_BOARD="box-pi4" \
   bash "${RECIPE_DIR}/steps/00-run.sh" >/dev/null 2>&1; then
  echo "FAIL: 00-run.sh succeeded on box-pi4 without signing roots" >&2
  exit 1
fi

# 2. allow_bench_roots=true must be refused on box-pi4
if RUGIX_ROOT_DIR="$mock_root_fail" \
   RUGIX_PROJECT_DIR="$empty_proj" \
   RECIPE_DIR="$RECIPE_DIR" \
   RECIPE_PARAM_BOARD="box-pi4" \
   RECIPE_PARAM_ALLOW_BENCH_ROOTS="true" \
   bash "${RECIPE_DIR}/steps/00-run.sh" >/dev/null 2>&1; then
  echo "FAIL: 00-run.sh allowed allow_bench_roots=true on box-pi4" >&2
  exit 1
fi

# 3. floor > build must fail
if RUGIX_ROOT_DIR="$mock_root_fail" \
   RUGIX_PROJECT_DIR="$empty_proj" \
   RECIPE_DIR="$RECIPE_DIR" \
   RECIPE_PARAM_BOARD="box-pi4" \
   RECIPE_PARAM_BUILD="5" \
   RECIPE_PARAM_FLOOR="6" \
   bash "${RECIPE_DIR}/steps/00-run.sh" >/dev/null 2>&1; then
  echo "FAIL: 00-run.sh allowed floor > build" >&2
  exit 1
fi

# 4. build < 1 (e.g. 0) must fail (fleet-agent rejects BUILD < 1)
if RUGIX_ROOT_DIR="$mock_root_fail" \
   RUGIX_PROJECT_DIR="$empty_proj" \
   RECIPE_DIR="$RECIPE_DIR" \
   RECIPE_PARAM_BOARD="box-pi4" \
   RECIPE_PARAM_BUILD="0" \
   RECIPE_PARAM_FLOOR="0" \
   bash "${RECIPE_DIR}/steps/00-run.sh" >/dev/null 2>&1; then
  echo "FAIL: 00-run.sh allowed build=0" >&2
  exit 1
fi

echo "==> Testing 00-run.sh production box-pi4 happy path (ephemeral mock certs)"
prod_proj="${TMP_DIR}/prod-proj"
prod_root="${TMP_DIR}/prod-root"
rebuild_file="${TMP_DIR}/rebuild-if-changed"
mkdir -p "$prod_proj" "$prod_root"
printf '%s\n%s\n%s\n' '-----BEGIN CERTIFICATE-----' 'MOCKPRIMARY' '-----END CERTIFICATE-----' > "${prod_proj}/root.crt"
printf '%s\n%s\n%s\n' '-----BEGIN CERTIFICATE-----' 'MOCKBACKUP' '-----END CERTIFICATE-----' > "${prod_proj}/root-backup.crt"

RUGIX_ROOT_DIR="$prod_root" \
RUGIX_PROJECT_DIR="$prod_proj" \
RECIPE_DIR="$RECIPE_DIR" \
RUGIX_REBUILD_IF_CHANGED="$rebuild_file" \
RECIPE_PARAM_BOARD="box-pi4" \
RECIPE_PARAM_BUILD="17" \
RECIPE_PARAM_VERSION="0.2.0" \
RECIPE_PARAM_FLOOR="12" \
bash "${RECIPE_DIR}/steps/00-run.sh"

python3 - "$prod_root" "$rebuild_file" <<'PY'
import pathlib
import sys
import tomllib

root = pathlib.Path(sys.argv[1])
rebuild = pathlib.Path(sys.argv[2]).read_text().splitlines()

assert "root.crt" in rebuild and "root-backup.crt" in rebuild

ctrl = tomllib.loads((root / "etc/rugix/ctrl.toml").read_text())
assert ctrl["install"]["auto-index"] is True
assert ctrl["signatures"]["roots"] == ["/etc/rugix/root.crt", "/etc/rugix/root-backup.crt"]
assert ctrl["signatures"]["algorithms"] == ["ecdsa-p256"]
assert ctrl["compatibility"]["require-bundle-components"] is True

daemon = tomllib.loads((root / "etc/rugix/daemon.toml").read_text())
assert daemon["dangerously-insecure"] is False
assert daemon["features"]["system-commit"] is True
assert daemon["features"]["system-reboot"] is True
assert daemon["features"]["factory-reset"] is False
assert daemon["features"]["app-lifecycle"] is False

assert "MOCKPRIMARY" in (root / "etc/rugix/root.crt").read_text()
assert "MOCKBACKUP" in (root / "etc/rugix/root-backup.crt").read_text()

dropin = (root / "etc/systemd/system/rugix-ctrl-daemon.service.d/bac-floor.conf").read_text()
assert "After=bac-floor.service" in dropin
assert "Requires=bac-floor.service" in dropin

release = (root / "etc/bac-release").read_text().splitlines()
assert release == ["BOARD=box-pi4", "BUILD=17", "VERSION=0.2.0", "FLOOR=12"], release

baseline = tomllib.loads((root / "etc/rugix/components/bac-floor-baseline.toml").read_text())
assert baseline == {
    "id": "bac.floor.baseline",
    "requires": [{"id": "bac.os", "version": ">=12"}],
}, baseline

os_comp = tomllib.loads((root / "usr/lib/rugix/components/bac-os.toml").read_text())
assert os_comp == {"id": "bac.os", "version": "17"}, os_comp
PY

echo "==> Testing 00-run.sh box-pi4-bench override (single bench root)"
bench_certs="${TMP_DIR}/bench-certs"
bench_root="${TMP_DIR}/bench-root"
mkdir -p "$bench_certs" "$bench_root"
printf '%s\n%s\n%s\n' '-----BEGIN CERTIFICATE-----' 'MOCKBENCH' '-----END CERTIFICATE-----' > "${bench_certs}/root.crt"

RUGIX_ROOT_DIR="$bench_root" \
RUGIX_PROJECT_DIR="$empty_proj" \
RECIPE_DIR="$RECIPE_DIR" \
RECIPE_PARAM_BOARD="box-pi4-bench" \
RECIPE_PARAM_BUILD="3" \
RECIPE_PARAM_VERSION="0.0.0-bench" \
RECIPE_PARAM_FLOOR="0" \
RECIPE_PARAM_ALLOW_BENCH_ROOTS="true" \
RECIPE_PARAM_BENCH_ROOTS_DIR="$bench_certs" \
bash "${RECIPE_DIR}/steps/00-run.sh"

python3 - "$bench_root" <<'PY'
import pathlib
import sys
import tomllib

root = pathlib.Path(sys.argv[1])
ctrl = tomllib.loads((root / "etc/rugix/ctrl.toml").read_text())
assert ctrl["signatures"]["roots"] == ["/etc/rugix/root.crt"]
assert ctrl["signatures"]["algorithms"] == ["ecdsa-p256"]
assert ctrl["install"]["auto-index"] is True
assert ctrl["compatibility"]["require-bundle-components"] is True
assert not (root / "etc/rugix/root-backup.crt").exists()

release = (root / "etc/bac-release").read_text().splitlines()
assert release == ["BOARD=box-pi4-bench", "BUILD=3", "VERSION=0.0.0-bench", "FLOOR=0"], release
PY

echo "PASS: bac-rugix recipe tests"
