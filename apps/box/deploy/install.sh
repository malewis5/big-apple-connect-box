#!/bin/sh
# Installs the Big Apple Connect Box on a Raspberry Pi or other Linux system
# that uses systemd. Run it as root, from a folder that holds this script,
# the big-apple-connect-box program and the other files in deploy/:
#
#	sudo sh install.sh
#
# Running it again replaces /usr/bin/big-apple-connect-box. Saved scans and
# pings in /data/big-apple-connect-box are kept.
set -eu

name=big-apple-connect-box
units=/etc/systemd/system
cd "$(dirname "$0")"

install -D -m 755 "$name" "/usr/bin/$name"

install -D -m 644 sysusers.conf "/usr/lib/sysusers.d/$name.conf"
install -D -m 644 tmpfiles.conf "/usr/lib/tmpfiles.d/$name.conf"
install -D -m 644 sysctl.conf "/usr/lib/sysctl.d/$name.conf"

install -d "$units/timers.target.wants" "$units/sysinit.target.wants"
install -m 644 "$name.service" "$name.timer" "$name-ping.service" "$name-ping.timer" "$units/"

# Turn the timers on from the next boot.
for timer in "$name" "$name-ping"; do
	ln -sf "$units/$timer.timer" "$units/timers.target.wants/"
done

# From the next boot, hold time-sync.target until the clock has synced. The
# speed test waits for that. The pings don't.
ln -sf /usr/lib/systemd/system/systemd-time-wait-sync.service "$units/sysinit.target.wants/"

systemd-sysusers "/usr/lib/sysusers.d/$name.conf"
systemd-tmpfiles --create "/usr/lib/tmpfiles.d/$name.conf"
/usr/lib/systemd/systemd-sysctl "/usr/lib/sysctl.d/$name.conf"
systemctl daemon-reload

# Restarted, not only started, so that a timer already running takes up a
# changed file.
systemctl restart "$name.timer" "$name-ping.timer"

# Write it all to the card now. A power cut in the next few seconds could
# otherwise leave the program an empty file.
sync

echo "Installed. Scans and pings are saved to /data/$name/scans-YYYY-MM.db."
systemctl list-timers "$name.timer" "$name-ping.timer" --no-pager
