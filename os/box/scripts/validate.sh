#!/usr/bin/env bash
set -euo pipefail

# Fast offline validation gate for os/box/ (runnable locally and in CI).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OS_BOX_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

echo "==> [1/6] Checking zero committed certificates or private keys under os/box/"
bad_certs="$(find "${OS_BOX_DIR}" -type f \( -name '*.crt' -o -name '*.key' -o -name '*.pem' \) | sort || true)"
if [ -n "${bad_certs}" ]; then
    echo "FAIL: found forbidden cert/key files under os/box/:" >&2
    printf '%s\n' "${bad_certs}" >&2
    exit 1
fi
echo "OK: zero .crt/.key/.pem files under os/box/"

echo "==> [2/6] Parsing all TOML files and verifying layer/recipe/security invariants"
python3 - "${OS_BOX_DIR}" <<'PY'
import pathlib
import sys
import tomllib

os_box = pathlib.Path(sys.argv[1])

# 1. Parse every .toml file under os/box/
toml_files = sorted(os_box.rglob("*.toml"))
assert toml_files, "No .toml files found under os/box/"
parsed = {}
for p in toml_files:
    rel = p.relative_to(os_box)
    with p.open("rb") as f:
        parsed[rel] = tomllib.load(f)
    print(f"  TOML OK: {rel}")

# 2. Verify rugix-bakery.toml systems and local layers
project = parsed[pathlib.Path("rugix-bakery.toml")]
systems = project.get("systems", {})
assert "box-pi4" in systems, "rugix-bakery.toml missing [systems.box-pi4]"
assert "box-pi4-bench" in systems, "rugix-bakery.toml missing [systems.box-pi4-bench]"

layers_dir = os_box / "layers"
recipes_dir = os_box / "recipes"

def load_layer(name: str) -> dict:
    rel = pathlib.Path("layers") / f"{name}.toml"
    assert rel in parsed, f"Referenced local layer '{name}' not found at {rel}"
    return parsed[rel]

def check_local_recipes(recipe_list, source_label: str):
    for ref in recipe_list:
        if "/" in ref:
            continue  # external/core repo recipe (e.g. core/ssh)
        recipe_toml = recipes_dir / ref / "recipe.toml"
        assert recipe_toml.is_file(), f"{source_label} references missing local recipe '{ref}' ({recipe_toml})"

# Check all systems reference existing layers and valid local recipes/mixins
for sys_name, sys_cfg in systems.items():
    layer_name = sys_cfg.get("layer")
    assert layer_name, f"System '{sys_name}' missing 'layer'"
    if "/" not in layer_name:
        load_layer(layer_name)
    assert sys_cfg.get("architecture") == "arm64", f"System '{sys_name}' expected architecture=arm64"
    assert sys_cfg.get("target") == "rpi-tryboot", f"System '{sys_name}' expected target=rpi-tryboot"

# Check all layer files for valid local parents and local recipes
for rel, cfg in parsed.items():
    if rel.parts[0] != "layers":
        continue
    parent = cfg.get("parent")
    if parent and "/" not in parent:
        load_layer(parent)
    check_local_recipes(cfg.get("recipes", []), str(rel))

# 3. Walk box-pi4 full parent chain: NEVER include core/ssh or allow_bench_roots="true"
def walk_layer_chain(start_layer: str):
    chain = []
    seen = set()
    cur = start_layer
    while cur and "/" not in cur:
        assert cur not in seen, f"Cycle detected in layer parent chain at '{cur}'"
        seen.add(cur)
        cfg = load_layer(cur)
        chain.append((cur, cfg))
        cur = cfg.get("parent")
    return chain

prod_chain = walk_layer_chain(systems["box-pi4"]["layer"])
prod_recipes = []
prod_excludes = []
for lname, lcfg in prod_chain:
    recipes = lcfg.get("recipes", [])
    excludes = lcfg.get("exclude", [])
    prod_recipes.extend(recipes)
    prod_excludes.extend(excludes)
    assert "core/ssh" not in recipes, f"SECURITY FAIL: box-pi4 chain layer '{lname}' includes core/ssh"
    bac_rugix_params = lcfg.get("parameters", {}).get("bac-rugix", {})
    assert bac_rugix_params.get("allow_bench_roots") != "true", (
        f"SECURITY FAIL: box-pi4 chain layer '{lname}' sets allow_bench_roots='true'"
    )

# Verify box-pi4 explicitly pins bac-rugix to production settings
box_pi4_cfg = load_layer("box-pi4")
assert "bac-rugix" in box_pi4_cfg.get("recipes", []), "layers/box-pi4.toml must invoke bac-rugix"
box_pi4_rugix = box_pi4_cfg.get("parameters", {}).get("bac-rugix", {})
assert box_pi4_rugix.get("board") == "box-pi4", f"box-pi4 bac-rugix board must be 'box-pi4', got {box_pi4_rugix}"
assert box_pi4_rugix.get("allow_bench_roots") == "false", (
    f"box-pi4 bac-rugix allow_bench_roots must be 'false', got {box_pi4_rugix}"
)

# Verify all 6 BAC recipes are wired into box-pi4 chain
for required_recipe in (
    "core/rpi-raspios-setup",
    "core/rpi-include-firmware",
    "bac-base",
    "bac-rugix",
    "bac-ota",
    "bac-box",
    "bac-fleet-agent",
    "bac-compliance",
):
    assert required_recipe in prod_recipes, f"box-pi4 chain missing required recipe '{required_recipe}'"
assert "core/persist-fake-hwclock" in prod_excludes, (
    "box-pi4 chain must exclude core/persist-fake-hwclock so only the 4 allowed dirs persist"
)

# Verify box-pi4-bench layer parameterizes bac-rugix for bench and includes core/ssh
bench_chain = walk_layer_chain(systems["box-pi4-bench"]["layer"])
assert "box-pi4" not in [name for name, _ in bench_chain], (
    "box-pi4-bench must inherit from box-pi4-common, not box-pi4"
)
bench_cfg = load_layer("box-pi4-bench")
assert "core/ssh" in bench_cfg.get("recipes", []), "layers/box-pi4-bench.toml must include core/ssh"
assert "bac-rugix" in bench_cfg.get("recipes", []), "layers/box-pi4-bench.toml must include bac-rugix"
bench_rugix = bench_cfg.get("parameters", {}).get("bac-rugix", {})
assert bench_rugix.get("board") == "box-pi4-bench", f"box-pi4-bench board mismatch: {bench_rugix}"
assert bench_rugix.get("allow_bench_roots") == "true", f"box-pi4-bench allow_bench_roots mismatch: {bench_rugix}"

# Verify persistent state config lists ONLY the 4 allowed directories
state_cfg = parsed[pathlib.Path("recipes/bac-base/files/bac-state.toml")]
persisted_dirs = [entry.get("directory") for entry in state_cfg.get("persist", [])]
expected_dirs = [
    "/var/lib/big-apple-connect-box",
    "/var/lib/bac-fleet",
    "/var/lib/bac-ota",
    "/var/lib/systemd/timesync",
]
assert persisted_dirs == expected_dirs, f"Unexpected persistent state dirs: {persisted_dirs}"

# Verify bac-base disables SSH and password logins
bac_base_install = (os_box / "recipes/bac-base/steps/10-install.sh").read_text()
assert "openssh-server" in bac_base_install and "purge" in bac_base_install, (
    "bac-base/steps/10-install.sh must purge openssh-server"
)
assert "usermod -p '*'" in bac_base_install, (
    "bac-base/steps/10-install.sh must disable password logins with usermod -p '*'"
)
print("OK: all TOML, layer/recipe wiring, and box-pi4 security invariants verified")
PY

echo "==> [3/6] Syntax-checking all shell scripts (bash -n) and executable permissions"
shell_scripts=()
while IFS= read -r script; do
    shell_scripts+=("${script}")
done < <(
    {
        find "${OS_BOX_DIR}" -type f -name '*.sh'
        find "${OS_BOX_DIR}/recipes" -type f -path '*/files/libexec/*'
    } | sort -u
)

if [ "${#shell_scripts[@]}" -eq 0 ]; then
    echo "FAIL: no shell scripts found under os/box/" >&2
    exit 1
fi

for script in "${shell_scripts[@]}"; do
    bash -n "${script}"
done
echo "OK: bash -n passed on ${#shell_scripts[@]} shell scripts"

# Verify step scripts and libexec helpers are executable
while IFS= read -r exec_file; do
    if [ ! -x "${exec_file}" ]; then
        echo "FAIL: expected executable bit on ${exec_file}" >&2
        exit 1
    fi
done < <(
    {
        find "${OS_BOX_DIR}/recipes" -type f \( -path '*/steps/*-run*' -o -path '*/steps/*-install*' \)
        find "${OS_BOX_DIR}/recipes" -type f -path '*/files/libexec/*'
    } | sort -u
)
echo "OK: all recipe step scripts and libexec helpers are executable"

echo "==> [4/6] Checking cross-recipe systemd unit, tmpfiles, hook, and path consistency"
python3 - "${OS_BOX_DIR}" <<'PY'
import pathlib
import sys

os_box = pathlib.Path(sys.argv[1])

def read(rel: str) -> str:
    p = os_box / rel
    assert p.is_file(), f"Missing expected file: {p}"
    return p.read_text()

fleet_unit = read("recipes/bac-fleet-agent/files/etc/systemd/system/fleet-agent.service")
for required in (
    "User=bac-fleet",
    "Group=bac-fleet",
    "SupplementaryGroups=rugix-daemon video",
    "InaccessiblePaths=/var/lib/big-apple-connect-box",
    "/var/lib/bac-fleet",
    "/run/bac/download",
    "rugix-ctrl-daemon.service",
):
    assert required in fleet_unit, f"fleet-agent.service missing '{required}'"

tmpfiles = read("recipes/bac-ota/files/tmpfiles/bac.conf")
assert "/run/bac" in tmpfiles, "bac.conf missing /run/bac"
assert "/run/bac/download" in tmpfiles and "bac-fleet" in tmpfiles, (
    "bac.conf missing /run/bac/download owned by bac-fleet"
)

floor_service = read("recipes/bac-ota/files/systemd/bac-floor.service")
assert "ExecStart=/usr/libexec/bac/update-floor" in floor_service
assert "Before=rugix-ctrl-daemon.service" in floor_service

floor_dropin = read("recipes/bac-rugix/files/bac-floor.conf")
assert "After=bac-floor.service" in floor_dropin
assert "Requires=bac-floor.service" in floor_dropin

update_floor = read("recipes/bac-ota/files/libexec/update-floor")
assert "/var/lib/bac-ota/floor" in update_floor
assert "/run/rugix/components/bac-floor.toml" in update_floor
assert "/etc/bac-release" in update_floor

check_gate = read("recipes/bac-ota/files/libexec/check-local-gate")
assert "/var/lib/bac-ota/floor" in check_gate
assert "/etc/bac-release" in check_gate

pre_commit_hook = read("recipes/bac-ota/files/hooks/10-bac-local-gate.sh")
assert "/usr/libexec/bac/check-local-gate" in pre_commit_hook

post_commit_hook = read("recipes/bac-ota/files/hooks/10-bac-post-commit.sh")
assert "/run/bac/trial" in post_commit_hook
assert "/usr/libexec/bac/update-floor" in post_commit_hook

trial_guard = read("recipes/bac-ota/files/systemd/bac-trial-guard.service")
assert "ExecStart=/usr/libexec/bac/trial-guard" in trial_guard

trial_fallback = read("recipes/bac-ota/files/systemd/bac-trial-fallback.service")
assert "ExecStart=/usr/libexec/bac/trial-fallback" in trial_fallback

self_check = read("recipes/bac-box/files/etc/systemd/system/big-apple-connect-box-self-check.service")
assert "StateDirectoryMode=0700" in self_check
assert "ExecStart=/usr/local/bin/big-apple-connect-box self-check" in self_check

box_dropin = read("recipes/bac-box/files/etc/systemd/system/big-apple-connect-box.service.d/bac-ota.conf")
assert "StateDirectoryMode=0700" in box_dropin
assert "--save-ok" in box_dropin

ping_dropin = read("recipes/bac-box/files/etc/systemd/system/big-apple-connect-box-ping.service.d/bac-ota.conf")
assert "StateDirectoryMode=0700" in ping_dropin

print("OK: all cross-recipe systemd units, hooks, tmpfiles, and paths are consistent")
PY

echo "==> [5/6] Running bac-ota test suite"
bash "${OS_BOX_DIR}/recipes/bac-ota/test.sh"

echo "==> [6/6] Running bac-rugix test suite"
bash "${OS_BOX_DIR}/recipes/bac-rugix/test.sh"

echo "ALL VALIDATION CHECKS PASSED"
