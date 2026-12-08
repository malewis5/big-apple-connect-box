#!/bin/sh
# Installs the Big Apple Connect Box on a Raspberry Pi or other Linux system
# that uses systemd. Run it as root, from a folder that holds this script,
# the big-apple-connect-box program and the other files in deploy/:
#
#	sudo sh install.sh
#
# With DESTDIR set it writes the same files under that folder and starts
# nothing. The image build fills a Raspberry Pi OS image that way:
#
#	DESTDIR=/mnt/image sh install.sh
#
# Running it again replaces the program the box came with. A box that has
# since updated itself keeps running the version it chose. Saved scans and
# pings are kept.
set -eu

name=big-apple-connect-box
root=${DESTDIR:-}
units=$root/etc/systemd/system
cd "$(dirname "$0")"

# The program as it came. The units run it through the stable link, which
# tmpfiles.conf points here.
install -D -m 755 "$name" "$root/usr/lib/$name/factory/$name"

install -D -m 644 sysusers.conf "$root/usr/lib/sysusers.d/$name.conf"
install -D -m 644 tmpfiles.conf "$root/usr/lib/tmpfiles.d/$name.conf"
install -D -m 644 sysctl.conf "$root/usr/lib/sysctl.d/$name.conf"
install -D -m 644 "99-$name-leds.rules" "$root/usr/lib/udev/rules.d/99-$name-leds.rules"

install -d "$units/timers.target.wants" "$units/sysinit.target.wants"
install -m 644 "$name.service" "$name.timer" "$name-ping.service" "$name-ping.timer" \
	"$name-update.service" "$name-update.timer" "$units/"

# Turn the timers on from the next boot. These are the links `systemctl
# enable` makes, made by hand so that this works on an image too.
for timer in "$name" "$name-ping" "$name-update"; do
	ln -sf "/etc/systemd/system/$timer.timer" "$units/timers.target.wants/"
done

# From the next boot, hold time-sync.target until the clock has synced. The
# speed test and the update wait for that. The pings don't.
ln -sf /usr/lib/systemd/system/systemd-time-wait-sync.service "$units/sysinit.target.wants/"

# An image is done here: its first boot makes the accounts and the link,
# and lets the measuring account ping.
[ -z "$root" ] || exit 0

# Tighten any legacy pre-v2 scans.db* before granting the updater group access.
for f in "/var/lib/$name"/scans.db*; do
	[ -e "$f" ] && chmod 600 "$f"
done

systemd-sysusers "/usr/lib/sysusers.d/$name.conf"
systemd-tmpfiles --create "/usr/lib/tmpfiles.d/$name.conf"
# Use the new LED rule now for LEDs already present, as well as on next boot.
if udevadm control --reload-rules; then
	udevadm trigger --action=add --subsystem-match=leds --sysname-match=ACT --sysname-match=PWR || true
fi
/usr/lib/systemd/systemd-sysctl "/usr/lib/sysctl.d/$name.conf"
systemctl daemon-reload

# Restarted, not only started, so that a timer already running takes up a
# changed file.
systemctl restart "$name.timer" "$name-ping.timer" "$name-update.timer"

# Write it all to the card now. A power cut in the next few seconds could
# otherwise leave the program an empty file.
sync

echo "Installed. Scans and pings are saved to /var/lib/$name/scans-YYYY-MM.db."
systemctl list-timers "$name.timer" "$name-ping.timer" "$name-update.timer" --no-pager
