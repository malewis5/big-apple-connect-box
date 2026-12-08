#!/bin/sh
# Checks a golden image made by build.sh: everything a box needs is in it,
# and nothing that would make two boxes alike or let someone in. Run as root
# on Linux, on the image as build.sh leaves it or as a release ships it:
#
#	sudo sh image/test.sh box.img
#	sudo sh image/test.sh box.img.xz
set -eu
[ $# -eq 1 ] || { echo "usage: $0 IMAGE.img[.xz]" >&2; exit 2; }

name=big-apple-connect-box
work=$(mktemp -d)
loop=
cleanup() {
	cd /
	umount "$work/root" 2>/dev/null || true
	[ -z "$loop" ] || losetup -d "$loop"
	rm -rf "$work"
}
trap cleanup EXIT

case $1 in
*.xz) image=$work/box.img; xz -dc "$1" > "$image" ;;
*) image=$1 ;;
esac
loop=$(losetup --find --show --partscan --read-only "$image")
mkdir "$work/root"
# Retried while udev reads the partition table, as in build.sh.
tries=0
until mount -o ro "${loop}p2" "$work/root"; do
	tries=$((tries + 1))
	[ "$tries" -lt 10 ] || { echo "gave up: can't mount ${loop}p2" >&2; exit 1; }
	sleep 1
done
cd "$work/root"

failed=0
check() { what=$1 && shift; if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; failed=1; fi; }
# True when none of the paths exist.
no() { ! ls -d "$@" >/dev/null 2>&1; }
# True when a link in the image points at a file in the image.
linked() { [ -f "./$(readlink "$1")" ]; }

program=usr/lib/$name/factory/$name
check "the program is in the factory folder" test -x "$program"
# Byte 18 of a Linux program names its processor: b7 is 64-bit ARM. Any
# other program would leave every box flashed from this image dead.
check "the program is for 64-bit ARM" test "$(od -An -tx1 -j18 -N1 "$program" | tr -d ' ')" = b7
check "updater belongs to the handoff group" grep -Fxq "m $name-update $name" usr/lib/sysusers.d/$name.conf
check "the outbox is writable by that group only" grep -Fxq "d /var/lib/$name/outbox 2770 $name $name -" usr/lib/tmpfiles.d/$name.conf
check "the file that lets the program ping" test -f usr/lib/sysctl.d/$name.conf
check "the udev rule that gives the measuring group LED access" test -f usr/lib/udev/rules.d/99-$name-leds.rules
# systemd makes the accounts only on a boot it takes for the first since
# /usr changed. This file would tell it there is nothing to do.
check "first boot will make the accounts" no etc/.updated
for unit in $name $name-ping $name-update; do
	check "$unit.service" test -f etc/systemd/system/$unit.service
	check "$unit.timer is on" linked etc/systemd/system/timers.target.wants/$unit.timer
done
for unit in $name $name-ping; do
	check "$unit protects the measuring directory" grep -Fxq 'StateDirectoryMode=0750' "etc/systemd/system/$unit.service"
done
check "ping can write the Pi LEDs" grep -Fxq 'ReadWritePaths=-/sys/class/leds/ACT -/sys/class/leds/PWR' "etc/systemd/system/$name-ping.service"
check "updater timer wakes 45 seconds after boot" grep -Fxq 'OnBootSec=45s' "etc/systemd/system/$name-update.timer"
check "updater timer adds up to 30 seconds of jitter" grep -Fxq 'RandomizedDelaySec=30s' "etc/systemd/system/$name-update.timer"
check "updater timer limits coalescing to one second" grep -Fxq 'AccuracySec=1s' "etc/systemd/system/$name-update.timer"
check "updater can read health" grep -Fxq "ReadOnlyPaths=-/var/lib/$name/health.json" "etc/systemd/system/$name-update.service"
check "updater can drain outbox" grep -Fxq "ReadWritePaths=-/var/lib/$name/outbox" "etc/systemd/system/$name-update.service"
check "PID 1 feeds the hardware watchdog" grep -Fxq 'RuntimeWatchdogSec=15s' etc/systemd/system.conf.d/90-box-watchdog.conf
check "the journal stays in memory" grep -Fxq 'Storage=volatile' etc/systemd/journald.conf.d/90-box-storage.conf
check "the clock is waited for" linked etc/systemd/system/sysinit.target.wants/systemd-time-wait-sync.service

# The user name question, SSH, Avahi and Bluetooth: see build.sh.
for unit in userconfig.service ssh.service ssh.socket \
	avahi-daemon.service avahi-daemon.socket bluetooth.service; do
	check "$unit can never start" test "$(readlink etc/systemd/system/$unit)" = /dev/null
done
check "no account has a password" sh -c '! grep -q -v -E "^[^:]*:[!*]" etc/shadow'

check "no SSH host keys" no etc/ssh/ssh_host_*
check "no machine id" test "$(cat etc/machine-id)" = uninitialized
check "no Wi-Fi or other network settings" no etc/NetworkManager/system-connections/*
check "no scans, versions or box id" no var/lib/$name var/lib/$name-update
check "no logs" test -z "$(find var/log -type f -size +0)"

exit $failed
