#!/bin/sh
# Builds the golden image: the official Raspberry Pi OS Lite with the Big
# Apple Connect Box installed. Flash it to a card and the box needs nothing
# more. Run as root on Linux:
#
#	sudo sh image/build.sh big-apple-connect-box_linux_arm64 box.img
#
# The image is left as it is, not compressed, so that test.sh can check it
# without unpacking it first. A release compresses it after that.
#
# Files are copied in and nothing in the image is run, so this works the
# same on an x86 machine. The official image holds no SSH host keys and no
# machine id, and grows to fill its card on first boot. This leaves all of
# that alone, so every box makes its own.
set -eu
[ $# -eq 2 ] || { echo "usage: $0 PROGRAM OUT.img" >&2; exit 2; }

# The official image to build on. A newer one needs both lines changed.
url=https://downloads.raspberrypi.com/raspios_lite_arm64/images/raspios_lite_arm64-2026-12-05/2026-12-05-raspios-trixie-arm64-lite.img.xz
sha256=995fcc1c74bc91003f861cc381847328ac2f9718bf9b3bcf972dbb11862f1a2b

deploy=$(dirname "$0")/../apps/box/deploy
work=$(mktemp -d)
loop=
cleanup() {
	umount "$work/root" 2>/dev/null || true
	[ -z "$loop" ] || losetup -d "$loop"
	rm -rf "$work"
}
trap cleanup EXIT

curl -fsSL -o "$work/box.img.xz" "$url"
echo "$sha256  $work/box.img.xz" | sha256sum --check
xz -d "$work/box.img.xz"

# The second partition is the root file system. Its device can be missing
# for a moment after losetup returns, while the kernel and udev read the
# partition table, so the mount is tried again for up to ten seconds.
loop=$(losetup --find --show --partscan "$work/box.img")
mkdir "$work/root"
tries=0
until mount "${loop}p2" "$work/root"; do
	tries=$((tries + 1))
	[ "$tries" -lt 10 ] || { echo "gave up: can't mount ${loop}p2" >&2; exit 1; }
	sleep 1
done

# install.sh takes the program from its own folder.
cp -r "$deploy" "$work/deploy"
install -m 755 "$1" "$work/deploy/big-apple-connect-box"
DESTDIR=$work/root sh "$work/deploy/install.sh"

# Some things in the official image must never start on a box. At first boot
# it asks for a user name and password on the screen and waits for a
# keyboard. Avahi and Bluetooth are on in the image: one answers the local
# network's questions about the box, the other listens by radio. SSH is off,
# but a file named ssh on the card turns it on, and so does systemd itself
# on a first boot that can write to the card from the start. Nobody logs in
# to a box, no account in the image has a password, and a box should listen
# on nothing. A masked unit can't be started or turned on.
for unit in userconfig.service ssh.service ssh.socket \
	avahi-daemon.service avahi-daemon.socket bluetooth.service; do
	ln -sf /dev/null "$work/root/etc/systemd/system/$unit"
done

# PID 1 feeds the hardware watchdog. Keep the journal off the SD card.
conf=$work/root/etc/systemd
mkdir -p "$conf/system.conf.d" "$conf/journald.conf.d"
printf '[Manager]\nRuntimeWatchdogSec=15s\n' > "$conf/system.conf.d/90-box-watchdog.conf"
printf '[Journal]\nStorage=volatile\n' > "$conf/journald.conf.d/90-box-storage.conf"

umount "$work/root"
losetup -d "$loop"
loop=
mv "$work/box.img" "$2"
