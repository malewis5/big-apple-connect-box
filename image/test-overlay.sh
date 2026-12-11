#!/bin/sh
# Verifies the resident golden-image overlay builder (image/build-overlay.sh),
# Mender conversion config (image/mender_convert_config), and per-box stamping
# script (image/stamp.sh). Runs without root or Docker on macOS and Linux.
set -eu

repo_root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
work=$(mktemp -d)
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

failed=0
check() {
	what="$1"
	shift
	if "$@"; then
		echo "ok    $what"
	else
		echo "FAIL  $what"
		failed=1
	fi
}

mode_of() {
	if stat -c '%a' "$1" >/dev/null 2>&1; then
		stat -c '%a' "$1"
	else
		stat -f '%Lp' "$1"
	fi
}

echo "Cross-compiling apps/box for linux/arm64..."
bin="$work/big-apple-connect-box"
(
	cd "$repo_root/apps/box"
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -o "$bin" .
)

# 1. Build resident overlay (default hardened profile).
overlay="$work/overlay-resident"
MENDER_TENANT_TOKEN="test-tenant-token-123456" \
	sh "$repo_root/image/build-overlay.sh" "$bin" "$overlay"

check "mender_convert_config targets raspberrypi5" grep -Fxq 'MENDER_DEVICE_TYPE="raspberrypi5"' "$repo_root/image/mender_convert_config"
check "mender_convert_config disables mender-connect install" grep -Fxq 'MENDER_ADDON_CONNECT_INSTALL="n"' "$repo_root/image/mender_convert_config"
check "mender_convert_config disables mender-configure install" grep -Fxq 'MENDER_ADDON_CONFIGURE_INSTALL="n"' "$repo_root/image/mender_convert_config"
check "mender_convert_config enables /data growfs" grep -Fxq 'MENDER_DATA_PART_GROWFS="y"' "$repo_root/image/mender_convert_config"

check "box binary installed in /usr/lib/big-apple-connect-box" test -x "$overlay/usr/lib/big-apple-connect-box/big-apple-connect-box"
check "box binary is 64-bit ARM ELF" test "$(od -An -tx1 -j18 -N1 "$overlay/usr/lib/big-apple-connect-box/big-apple-connect-box" | tr -d ' \n')" = "b7"
check "/usr/bin/big-apple-connect-box symlink points to /usr/lib" test "$(readlink "$overlay/usr/bin/big-apple-connect-box")" = "/usr/lib/big-apple-connect-box/big-apple-connect-box"
check "sysusers.d symlink present" test "$(readlink "$overlay/usr/lib/sysusers.d/big-apple-connect-box.conf")" = "/usr/lib/big-apple-connect-box/sysusers.conf"
check "tmpfiles.d symlink present" test "$(readlink "$overlay/usr/lib/tmpfiles.d/big-apple-connect-box.conf")" = "/usr/lib/big-apple-connect-box/tmpfiles.conf"
check "sysctl.d symlink present" test "$(readlink "$overlay/usr/lib/sysctl.d/big-apple-connect-box.conf")" = "/usr/lib/big-apple-connect-box/sysctl.conf"
check "time-wait-sync enabled" test "$(readlink "$overlay/etc/systemd/system/sysinit.target.wants/systemd-time-wait-sync.service")" = "/usr/lib/systemd/system/systemd-time-wait-sync.service"

for unit in big-apple-connect-box big-apple-connect-box-ping big-apple-connect-box-upload; do
	check "$unit.service linked" test "$(readlink "$overlay/etc/systemd/system/$unit.service")" = "/usr/lib/big-apple-connect-box/$unit.service"
	check "$unit.timer enabled" test "$(readlink "$overlay/etc/systemd/system/timers.target.wants/$unit.timer")" = "/usr/lib/big-apple-connect-box/$unit.timer"
done

check "artifact-verify-key.pem matches repo public key" cmp -s "$repo_root/apps/box/scripts/mender/artifact-verify-key.pem" "$overlay/etc/mender/artifact-verify-key.pem"
check "artifact-verify-key.pem mode is 644" test "$(mode_of "$overlay/etc/mender/artifact-verify-key.pem")" = "644"
check "mender.conf mode is 600" test "$(mode_of "$overlay/etc/mender/mender.conf")" = "600"
check "mender-connect.conf mode is 600" test "$(mode_of "$overlay/etc/mender/mender-connect.conf")" = "600"

check "mender.conf and mender-connect.conf are valid hardened JSON" python3 - "$overlay/etc/mender/mender.conf" "$overlay/etc/mender/mender-connect.conf" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    mc = json.load(fh)
assert mc["ServerURL"] == "https://hosted.mender.io/", mc
assert mc["TenantToken"] == "test-tenant-token-123456", mc
assert mc["ArtifactVerifyKeys"] == ["/etc/mender/artifact-verify-key.pem"], mc
assert "ArtifactVerifyKey" not in mc, mc

with open(sys.argv[2], "r", encoding="utf-8") as fh:
    cc = json.load(fh)
for key in ("FileTransfer", "MenderClient", "PortForward", "Terminal"):
    assert cc[key]["Disable"] is True, (key, cc)
PY

for masked in mender-connect.service userconfig.service ssh.service ssh.socket avahi-daemon.service avahi-daemon.socket bluetooth.service; do
	check "$masked is masked to /dev/null" test "$(readlink "$overlay/etc/systemd/system/$masked")" = "/dev/null"
done

check "hardware watchdog configured (15s)" grep -Fxq 'RuntimeWatchdogSec=15s' "$overlay/etc/systemd/system.conf.d/90-box-watchdog.conf"
check "systemd journal set to volatile" grep -Fxq 'Storage=volatile' "$overlay/etc/systemd/journald.conf.d/90-box-storage.conf"
check "no per-box upload.json in golden overlay" test ! -e "$overlay/data/big-apple-connect-box/upload.json"

# 2. Negative tests on build-overlay.sh.
not_arm="$work/not-arm"
printf '#!/bin/sh\necho hi\n' > "$not_arm"
chmod 755 "$not_arm"
check "build-overlay rejects non-ARM64 binary" sh -c "! MENDER_TENANT_TOKEN=tok sh '$repo_root/image/build-overlay.sh' '$not_arm' '$work/bad-arch' 2>/dev/null"
check "build-overlay requires MENDER_TENANT_TOKEN by default" sh -c "! MENDER_TENANT_TOKEN='' sh '$repo_root/image/build-overlay.sh' '$bin' '$work/no-tok' 2>/dev/null"
check "build-overlay rejects http:// server URL" sh -c "! MENDER_TENANT_TOKEN=tok sh '$repo_root/image/build-overlay.sh' --server-url http://hosted.mender.io/ '$bin' '$work/bad-url' 2>/dev/null"

# 3. Verify --dev-ssh keeps mender-connect masked while leaving ssh unmasked.
overlay_dev="$work/overlay-dev"
MENDER_TENANT_TOKEN="test-tenant-token-123456" \
	sh "$repo_root/image/build-overlay.sh" --dev-ssh "$bin" "$overlay_dev"
check "--dev-ssh still masks mender-connect.service" test "$(readlink "$overlay_dev/etc/systemd/system/mender-connect.service")" = "/dev/null"
check "--dev-ssh leaves ssh.service unmasked" test ! -L "$overlay_dev/etc/systemd/system/ssh.service"

# 4. Verify image/stamp.sh against a fake /data directory.
fake_data="$work/fake-data"
mkdir -p "$fake_data"
good_upload="$work/upload.json"
cat > "$good_upload" <<'EOF'
{
  "endpoint": "https://www.bigappleconnect.com/api/v1/ingest",
  "ingest_token": "0123456789abcdef0123456789abcdef"
}
EOF
bad_upload="$work/bad-upload.json"
printf '{"endpoint":"http://example.com/api/v1/ingest","ingest_token":"0123456789abcdef"}\n' > "$bad_upload"

check "stamp.sh rejects non-HTTPS upload.json" sh -c "! sh '$repo_root/image/stamp.sh' --data-dir '$fake_data' '$bad_upload' 2>/dev/null"
check "stamp.sh writes upload.json into /data/big-apple-connect-box" sh "$repo_root/image/stamp.sh" --data-dir "$fake_data" "$good_upload"
check "stamped upload.json mode is 600" test "$(mode_of "$fake_data/big-apple-connect-box/upload.json")" = "600"
check "stamped dir mode is 700" test "$(mode_of "$fake_data/big-apple-connect-box")" = "700"
check "stamped upload.json matches source" cmp -s "$good_upload" "$fake_data/big-apple-connect-box/upload.json"
check "stamp.sh refuses overwrite without --force" sh -c "! sh '$repo_root/image/stamp.sh' --data-dir '$fake_data' '$good_upload' 2>/dev/null"
check "stamp.sh overwrites with --force" sh "$repo_root/image/stamp.sh" --force --data-dir "$fake_data" "$good_upload"

exit "$failed"
