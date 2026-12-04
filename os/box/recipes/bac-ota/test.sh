#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UPDATE_FLOOR="${SCRIPT_DIR}/files/libexec/update-floor"
CHECK_LOCAL_GATE="${SCRIPT_DIR}/files/libexec/check-local-gate"
TRIAL_GUARD="${SCRIPT_DIR}/files/libexec/trial-guard"
TRIAL_FALLBACK="${SCRIPT_DIR}/files/libexec/trial-fallback"
PRE_COMMIT_HOOK="${SCRIPT_DIR}/files/hooks/10-bac-local-gate.sh"
POST_COMMIT_HOOK="${SCRIPT_DIR}/files/hooks/10-bac-post-commit.sh"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/bac-ota-test.XXXXXX")"
trap 'rm -rf "$TMP_ROOT"' EXIT

MOCK_BIN="${TMP_ROOT}/bin"
mkdir -p "$MOCK_BIN"

pass_count=0
fail() {
  echo "FAIL: $*" >&2
  exit 1
}

pass() {
  pass_count=$((pass_count + 1))
  echo "PASS: $*"
}

file_mode() {
  local path="$1"
  if stat -c '%a' "$path" >/dev/null 2>&1; then
    stat -c '%a' "$path"
  else
    stat -f '%Lp' "$path"
  fi
}

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [ "$expected" != "$actual" ]; then
    fail "${label}: expected '${expected}', got '${actual}'"
  fi
}

assert_toml_floor() {
  local toml_file="$1"
  local expected_floor="$2"
  python3 - "$toml_file" "$expected_floor" <<'PY'
import sys, tomllib

path, expected = sys.argv[1], sys.argv[2]
with open(path, "rb") as f:
    data = tomllib.load(f)

assert data.get("id") == "bac.floor", f"unexpected id: {data!r}"
reqs = data.get("requires")
assert isinstance(reqs, list) and len(reqs) == 1, f"unexpected requires: {reqs!r}"
req = reqs[0]
assert req.get("id") == "bac.os", f"unexpected req id: {req!r}"
assert req.get("version") == f">={expected}", f"unexpected req version: {req!r}"
PY
}

# Mock rugix-ctrl controlled via MOCK_ACTIVE_GROUP / MOCK_DEFAULT_GROUP
cat > "${MOCK_BIN}/rugix-ctrl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${1:-}" = "system" ] && [ "${2:-}" = "info" ]; then
  cat <<JSON
{
  "boot": {
    "bootFlow": "tryboot",
    "activeGroup": "${MOCK_ACTIVE_GROUP:-a}",
    "defaultGroup": "${MOCK_DEFAULT_GROUP:-a}"
  }
}
JSON
  exit 0
fi
echo "unexpected rugix-ctrl args: $*" >&2
exit 1
EOF
chmod +x "${MOCK_BIN}/rugix-ctrl"

# Mock mountpoint controlled via MOCK_DATA_MOUNTED (1 or 0)
cat > "${MOCK_BIN}/mountpoint" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ "${MOCK_DATA_MOUNTED:-1}" = "1" ]; then
  exit 0
fi
exit 1
EOF
chmod +x "${MOCK_BIN}/mountpoint"

# Mock systemctl controlled via MOCK_* env vars and optional call log
cat > "${MOCK_BIN}/systemctl" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [ -n "${MOCK_SYSTEMCTL_LOG:-}" ]; then
  printf '%s\n' "$*" >> "$MOCK_SYSTEMCTL_LOG"
fi

cmd="${1:-}"
shift || true

case "$cmd" in
  show)
    unit=""
    value_only=0
    props=()
    while [ "$#" -gt 0 ]; do
      case "$1" in
        -p)
          props+=("$2")
          shift 2
          ;;
        --value)
          value_only=1
          shift
          ;;
        *)
          unit="$1"
          shift
          ;;
      esac
    done

    emit_prop() {
      local k="$1"
      local v="$2"
      if [ "$value_only" -eq 1 ]; then
        printf '%s\n' "$v"
      else
        printf '%s=%s\n' "$k" "$v"
      fi
    }

    for p in "${props[@]}"; do
      case "${unit}:${p}" in
        big-apple-connect-box-self-check.service:ActiveState)
          emit_prop "$p" "${MOCK_SELF_CHECK_STATE:-active}"
          ;;
        big-apple-connect-box.timer:ActiveState)
          emit_prop "$p" "${MOCK_BOX_TIMER_STATE:-active}"
          ;;
        big-apple-connect-box-ping.timer:ActiveState)
          emit_prop "$p" "${MOCK_PING_TIMER_STATE:-active}"
          ;;
        big-apple-connect-box-ping.service:ActiveState)
          emit_prop "$p" "${MOCK_PING_ACTIVE_STATE:-inactive}"
          ;;
        big-apple-connect-box-ping.service:SubState)
          emit_prop "$p" "${MOCK_PING_SUB_STATE:-dead}"
          ;;
        big-apple-connect-box-ping.service:Result)
          emit_prop "$p" "${MOCK_PING_RESULT:-success}"
          ;;
        big-apple-connect-box-ping.service:ExecMainExitTimestampMonotonic)
          emit_prop "$p" "${MOCK_PING_EXIT_TS:-123456}"
          ;;
        *)
          emit_prop "$p" ""
          ;;
      esac
    done
    exit 0
    ;;
  start|stop|reboot)
    exit 0
    ;;
  *)
    echo "unexpected systemctl args: $cmd $*" >&2
    exit 1
    ;;
esac
EOF
chmod +x "${MOCK_BIN}/systemctl"

export RUGIX_CTRL="${MOCK_BIN}/rugix-ctrl"
export SYSTEMCTL_BIN="${MOCK_BIN}/systemctl"
export MOUNTPOINT_BIN="${MOCK_BIN}/mountpoint"

# ---------------------------------------------------------------------------
# 1. update-floor tests (monotonicity, permissions, TOML, uncommitted boot)
# ---------------------------------------------------------------------------
RELEASE_FILE="${TMP_ROOT}/bac-release"
FLOOR_FILE="${TMP_ROOT}/var/lib/bac-ota/floor"
COMP_FILE="${TMP_ROOT}/run/rugix/components/bac-floor.toml"

export BAC_RELEASE_FILE="$RELEASE_FILE"
export BAC_FLOOR_FILE="$FLOOR_FILE"
export BAC_FLOOR_COMPONENT_FILE="$COMP_FILE"

cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=12
VERSION=0.1.0
FLOOR=10
EOF

MOCK_ACTIVE_GROUP=a MOCK_DEFAULT_GROUP=a "$UPDATE_FLOOR"
assert_eq "10" "$(tr -d '[:space:]' < "$FLOOR_FILE")" "initial floor"
assert_eq "644" "$(file_mode "$FLOOR_FILE")" "floor file mode"
assert_toml_floor "$COMP_FILE" "10"
pass "update-floor initializes floor=10 (0644) and valid bac-floor.toml"

# Monotonicity: lower image FLOOR must NOT lower stored floor
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=12
VERSION=0.1.0
FLOOR=5
EOF
MOCK_ACTIVE_GROUP=a MOCK_DEFAULT_GROUP=a "$UPDATE_FLOOR"
assert_eq "10" "$(tr -d '[:space:]' < "$FLOOR_FILE")" "monotonic floor preserved"
assert_toml_floor "$COMP_FILE" "10"
pass "update-floor never lowers stored floor (10 stays 10 when image floor=5)"

# Advance: higher image FLOOR advances stored floor
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=30
VERSION=0.2.0
FLOOR=25
EOF
MOCK_ACTIVE_GROUP=a MOCK_DEFAULT_GROUP=a "$UPDATE_FLOOR"
assert_eq "25" "$(tr -d '[:space:]' < "$FLOOR_FILE")" "advanced floor"
assert_toml_floor "$COMP_FILE" "25"
pass "update-floor advances floor from 10 to 25"

# Uncommitted trial boot: must NOT advance stored floor, but must still write component TOML and exit 0
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=100
VERSION=0.9.0
FLOOR=99
EOF
MOCK_ACTIVE_GROUP=b MOCK_DEFAULT_GROUP=a "$UPDATE_FLOOR"
assert_eq "25" "$(tr -d '[:space:]' < "$FLOOR_FILE")" "uncommitted trial must not advance floor"
assert_toml_floor "$COMP_FILE" "25"
pass "update-floor does not advance floor on uncommitted trial boot"

# ---------------------------------------------------------------------------
# 2. check-local-gate tests (exit 0 / exit 2 waiting / exit 1 hard failures)
# ---------------------------------------------------------------------------
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=30
VERSION=0.2.0
FLOOR=25
EOF
export BAC_DATA_MOUNT="${TMP_ROOT}/run/rugix/mounts/data"

run_gate() {
  local rc=0
  GATE_OUT="$("$CHECK_LOCAL_GATE" "$@" 2>&1)" || rc=$?
  GATE_RC="$rc"
}

# All gates pass (with --dry-run)
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_SUB_STATE=dead \
MOCK_PING_RESULT=success \
MOCK_PING_EXIT_TS=987654 \
run_gate --dry-run
assert_eq "0" "$GATE_RC" "all gates pass exit code"
pass "check-local-gate exits 0 when all gates pass"

# Waiting: first ping round not completed yet (ExecMainExitTimestampMonotonic=0)
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_SUB_STATE=dead \
MOCK_PING_RESULT=success \
MOCK_PING_EXIT_TS=0 \
run_gate
assert_eq "2" "$GATE_RC" "ping not yet completed exit code"
[[ "$GATE_OUT" == *waiting* ]] || fail "expected 'waiting' in output, got: $GATE_OUT"
pass "check-local-gate exits 2 with 'waiting' when first ping round not completed"

# Waiting: ping currently mid-run
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=activating \
MOCK_PING_SUB_STATE=start \
MOCK_PING_RESULT=success \
MOCK_PING_EXIT_TS=0 \
run_gate
assert_eq "2" "$GATE_RC" "ping mid-run exit code"
[[ "$GATE_OUT" == *waiting* ]] || fail "expected 'waiting' in output, got: $GATE_OUT"
pass "check-local-gate exits 2 with 'waiting' when ping is mid-run"

# Hard failure: self-check failed
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=failed \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_EXIT_TS=987654 \
run_gate
assert_eq "1" "$GATE_RC" "self-check failed exit code"
pass "check-local-gate exits 1 when self-check failed"

# Hard failure: build < floor (must exit 1 even if ping hasn't completed yet)
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=20
VERSION=0.1.9
FLOOR=10
EOF
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_EXIT_TS=0 \
run_gate
assert_eq "1" "$GATE_RC" "build < floor exit code"
pass "check-local-gate exits 1 when build < floor (takes precedence over waiting)"

# Restore valid BUILD >= floor
cat > "$RELEASE_FILE" <<'EOF'
BOARD=pi4
BUILD=30
VERSION=0.2.0
FLOOR=30
EOF

# Hard failure: box timer inactive
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=inactive \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_EXIT_TS=987654 \
run_gate
assert_eq "1" "$GATE_RC" "box timer inactive exit code"
pass "check-local-gate exits 1 when big-apple-connect-box.timer is inactive"

# Hard failure: ping timer inactive
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=inactive \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_EXIT_TS=987654 \
run_gate
assert_eq "1" "$GATE_RC" "ping timer inactive exit code"
pass "check-local-gate exits 1 when big-apple-connect-box-ping.timer is inactive"

# Hard failure: data partition not mounted
MOCK_DATA_MOUNTED=0 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=inactive \
MOCK_PING_EXIT_TS=987654 \
run_gate
assert_eq "1" "$GATE_RC" "data partition unmounted exit code"
pass "check-local-gate exits 1 when data partition is not mounted"

# Hard failure: ping service failed
MOCK_DATA_MOUNTED=1 \
MOCK_SELF_CHECK_STATE=active \
MOCK_BOX_TIMER_STATE=active \
MOCK_PING_TIMER_STATE=active \
MOCK_PING_ACTIVE_STATE=failed \
MOCK_PING_RESULT=exit-code \
MOCK_PING_EXIT_TS=987654 \
run_gate
assert_eq "1" "$GATE_RC" "ping service failed exit code"
pass "check-local-gate exits 1 when ping service failed"

# ---------------------------------------------------------------------------
# 3. pre-commit hook tests
# ---------------------------------------------------------------------------
export BAC_CHECK_LOCAL_GATE="$CHECK_LOCAL_GATE"

rc=0
out="$(MOCK_DATA_MOUNTED=1 MOCK_SELF_CHECK_STATE=active MOCK_BOX_TIMER_STATE=active \
  MOCK_PING_TIMER_STATE=active MOCK_PING_ACTIVE_STATE=inactive MOCK_PING_EXIT_TS=0 \
  "$PRE_COMMIT_HOOK" system-commit pre-commit 2>&1)" || rc=$?
assert_eq "2" "$rc" "pre-commit waiting exit code"
[[ "$out" == *waiting* ]] || fail "pre-commit waiting output missing 'waiting': $out"
pass "pre-commit hook forwards exit 2 and 'waiting' output"

rc=0
"$PRE_COMMIT_HOOK" other-op other-stage || rc=$?
assert_eq "0" "$rc" "pre-commit unknown stage exit code"
pass "pre-commit hook ignores unknown operation/stage arguments"

# ---------------------------------------------------------------------------
# 4. post-commit hook ordering proof (removes /run/bac/trial BEFORE advancing floor)
# ---------------------------------------------------------------------------
TRIAL_FILE="${TMP_ROOT}/run/bac/trial"
mkdir -p "$(dirname "$TRIAL_FILE")"
printf 'trial\n' > "$TRIAL_FILE"

ORDER_SPY="${TMP_ROOT}/update-floor-spy.sh"
cat > "$ORDER_SPY" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ -e "${TRIAL_FILE}" ]; then
  echo "ORDER VIOLATION: ${TRIAL_FILE} still existed when update-floor started!" >&2
  exit 99
fi
exec "${UPDATE_FLOOR}" "\$@"
EOF
chmod +x "$ORDER_SPY"

BAC_TRIAL_FILE="$TRIAL_FILE" \
BAC_UPDATE_FLOOR="$ORDER_SPY" \
"$POST_COMMIT_HOOK" system-commit post-commit

[ ! -e "$TRIAL_FILE" ] || fail "post-commit did not remove trial file"
assert_eq "30" "$(tr -d '[:space:]' < "$FLOOR_FILE")" "post-commit advanced floor to 30"
assert_toml_floor "$COMP_FILE" "30"
pass "post-commit removes /run/bac/trial strictly before advancing floor to 30"

# ---------------------------------------------------------------------------
# 5. trial-guard and trial-fallback tests
# ---------------------------------------------------------------------------
SYS_LOG="${TMP_ROOT}/systemctl.log"
: > "$SYS_LOG"

BAC_TRIAL_FILE="$TRIAL_FILE" \
MOCK_ACTIVE_GROUP=b \
MOCK_DEFAULT_GROUP=a \
MOCK_SYSTEMCTL_LOG="$SYS_LOG" \
"$TRIAL_GUARD"

[ -f "$TRIAL_FILE" ] || fail "trial-guard did not create regular trial file on uncommitted boot"
grep -q "start --no-block bac-trial-fallback.timer" "$SYS_LOG" || fail "trial-guard did not arm 45-min fallback timer"
pass "trial-guard creates /run/bac/trial and arms bac-trial-fallback.timer on uncommitted boot"

: > "$SYS_LOG"
BAC_TRIAL_FILE="$TRIAL_FILE" \
MOCK_ACTIVE_GROUP=a \
MOCK_DEFAULT_GROUP=a \
MOCK_SYSTEMCTL_LOG="$SYS_LOG" \
"$TRIAL_GUARD"

[ ! -e "$TRIAL_FILE" ] || fail "trial-guard did not remove trial file on committed boot"
if grep -q "bac-trial-fallback.timer" "$SYS_LOG"; then
  fail "trial-guard should not arm fallback timer on committed boot"
fi
pass "trial-guard cleans up /run/bac/trial on committed boot"

# trial-fallback on uncommitted boot -> triggers reboot
: > "$SYS_LOG"
BAC_TRIAL_FILE="$TRIAL_FILE" \
MOCK_ACTIVE_GROUP=b \
MOCK_DEFAULT_GROUP=a \
MOCK_SYSTEMCTL_LOG="$SYS_LOG" \
"$TRIAL_FALLBACK"
grep -q "reboot --no-block" "$SYS_LOG" || fail "trial-fallback did not trigger reboot on uncommitted boot"
pass "trial-fallback triggers reboot when still uncommitted"

# trial-fallback on committed boot -> removes trial file, does not reboot
printf 'stale\n' > "$TRIAL_FILE"
: > "$SYS_LOG"
BAC_TRIAL_FILE="$TRIAL_FILE" \
MOCK_ACTIVE_GROUP=a \
MOCK_DEFAULT_GROUP=a \
MOCK_SYSTEMCTL_LOG="$SYS_LOG" \
"$TRIAL_FALLBACK"
[ ! -e "$TRIAL_FILE" ] || fail "trial-fallback did not remove stale trial file on committed boot"
if grep -q "reboot" "$SYS_LOG"; then
  fail "trial-fallback must not reboot on committed boot"
fi
pass "trial-fallback cleans up /run/bac/trial and skips reboot when committed"

echo "All ${pass_count} bac-ota tests passed."
