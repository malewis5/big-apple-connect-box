#!/bin/sh
# Audits a built Mender golden Raspberry Pi 5 disk image (.img or .img.gz).
# Verifies A/B partitions, signed-update enforcement, 3-layer mender-connect
# absence/disablement, resident hardening, and absence of per-box secrets.
#
# Run as root on Linux:
#   sudo sh image/test.sh image/out/big-apple-connect-os-*.img[.gz]
set -eu
[ $# -eq 1 ] || { echo "usage: $0 IMAGE.img[.gz]" >&2; exit 2; }

repo_root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd -P)
name=big-apple-connect-box
work=$(mktemp -d)
loop=""
cleanup() {
	cd /
	umount "$work/root" 2>/dev/null || true
	umount "$work/data" 2>/dev/null || true
	[ -z "$loop" ] || losetup -d "$loop" 2>/dev/null || true
	rm -rf "$work"
}
trap cleanup EXIT

case "$1" in
	*.gz)
		image="$work/golden.img"
		gzip -dc "$1" > "$image"
		;;
	*)
		image="$1"
		;;
esac

loop=$(losetup --find --show --partscan --read-only "$image")
mkdir -p "$work/root" "$work/data"

mount_part() {
	dev="$1"
	mnt="$2"
	tries=0
	until mount -o ro "$dev" "$mnt" 2>/dev/null; do
		tries=$((tries + 1))
		[ "$tries" -lt 10 ] || { echo "error: could not mount $dev" >&2; exit 1; }
		sleep 1
	done
}

# Mender layout: p1=boot, p2=rootfs A, p3=rootfs B, p4=/data
mount_part "${loop}p2" "$work/root"
mount_part "${loop}p4" "$work/data"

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
no() { ! ls -d "$@" >/dev/null 2>&1; }

cd "$work/root"

program="usr/lib/$name/$name"
check "big-apple-connect-box binary installed" test -x "$program"
check "binary is 64-bit ARM ELF" test "$(od -An -tx1 -j18 -N1 "$program" | tr -d ' \n')" = "b7"
check "/usr/bin symlink points to /usr/lib" test "$(readlink "usr/bin/$name")" = "/usr/lib/$name/$name"

for unit in "$name" "$name-ping" "$name-upload"; do
	check "$unit.service linked" test "$(readlink "etc/systemd/system/$unit.service")" = "/usr/lib/$name/$unit.service"
	check "$unit.timer enabled" test "$(readlink "etc/systemd/system/timers.target.wants/$unit.timer")" = "/usr/lib/$name/$unit.timer"
done

check "time-wait-sync enabled" test "$(readlink etc/systemd/system/sysinit.target.wants/systemd-time-wait-sync.service)" = "/usr/lib/systemd/system/systemd-time-wait-sync.service"
check "hardware watchdog configured (15s)" grep -Fxq 'RuntimeWatchdogSec=15s' etc/systemd/system.conf.d/90-box-watchdog.conf
check "journal stays in RAM" grep -Fxq 'Storage=volatile' etc/systemd/journald.conf.d/90-box-storage.conf

# Mender signature verification & device type.
check "artifact-verify-key.pem matches GitHub key" cmp -s "$repo_root/apps/box/scripts/mender/artifact-verify-key.pem" etc/mender/artifact-verify-key.pem
check "mender.conf enforces ArtifactVerifyKeys" grep -Fq '"/etc/mender/artifact-verify-key.pem"' etc/mender/mender.conf
check "mender.conf mode is 600" test "$(stat -c '%a' etc/mender/mender.conf)" = "600"
check "device_type is raspberrypi5" grep -Fxq 'device_type=raspberrypi5' "$work/data/mender/device_type"

# 3-layer mender-connect elimination.
check "mender-connect binary is NOT installed" no usr/bin/mender-connect usr/sbin/mender-connect
check "mender-connect vendor unit is NOT installed" no lib/systemd/system/mender-connect.service usr/lib/systemd/system/mender-connect.service
check "mender-connect.service is masked" test "$(readlink etc/systemd/system/mender-connect.service)" = "/dev/null"
check "mender-connect.conf disables Terminal, FileTransfer, PortForward, MenderClient" python3 - etc/mender/mender-connect.conf <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    cc = json.load(fh)
for key in ("FileTransfer", "MenderClient", "PortForward", "Terminal"):
    assert cc[key]["Disable"] is True, (key, cc)
PY

# Resident lockdown & per-box hygiene.
for unit in userconfig.service ssh.service ssh.socket avahi-daemon.service avahi-daemon.socket bluetooth.service; do
	check "$unit is masked" test "$(readlink "etc/systemd/system/$unit")" = "/dev/null"
done
check "first boot will run sysusers (no /etc/.updated)" no etc/.updated
check "no account has a password" sh -c '! grep -q -v -E "^[^:]*:[!*]" etc/shadow'
check "no SSH host keys" no etc/ssh/ssh_host_*
check "machine-id is uninitialized" test "$(cat etc/machine-id)" = "uninitialized"
check "no Wi-Fi credentials" no etc/NetworkManager/system-connections/*
check "no logs left on rootfs" test -z "$(find var/log -type f -size +0)"
check "no per-box upload.json or scans in /data" no "$work/data/$name/upload.json" "$work/data/$name/scans-*.db"

exit "$failed"
