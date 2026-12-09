#!/bin/sh
# Installs the Big Apple Connect Box on a Raspberry Pi or other Linux system
# that uses systemd. Run it as root from a folder holding this script, the
# big-apple-connect-box binary, and the other files in deploy/:
#
#	sudo sh install.sh
#
# /usr/lib/big-apple-connect-box is the single source of truth. Mender unpacks
# updates directly into that folder; when run from another folder (such as an
# unpacked release archive), this script stages the files there atomically
# first. Saved scans and pings in /data/big-apple-connect-box are kept.
set -eu

name=big-apple-connect-box
root=${ROOT:-}
src=$(cd "$(dirname "$0")" && pwd -P)
mkdir -p "$root/usr/lib"
lib_dir=$(cd "$root/usr/lib" && pwd -P)
dest="$lib_dir/$name"
units="$root/etc/systemd/system"

ensure_link() {
	if [ -L "$2" ] && [ "$(readlink "$2" 2>/dev/null || true)" = "$1" ]; then
		return 0
	fi
	ln -sfn "$1" "$2"
}

# Stage into /usr/lib/big-apple-connect-box when run from another directory
# (for example, a manual tar.gz install). Mender already unpacks into dest.
if [ "$src" != "$dest" ]; then
	stage="$lib_dir/.$name.new.$$"
	old="$lib_dir/.$name.old.$$"
	rm -rf "$stage" "$old"
	mkdir -p "$stage"
	install -m 755 "$src/$name" "$stage/$name"
	install -m 755 "$src/install.sh" "$stage/install.sh"
	install -m 644 "$src/sysusers.conf" "$src/tmpfiles.conf" "$src/sysctl.conf" "$stage/"
	for unit in "$src/$name"*.service "$src/$name"*.timer; do
		[ -f "$unit" ] || continue
		install -m 644 "$unit" "$stage/"
	done
	sync
	if [ -e "$dest" ]; then
		mv "$dest" "$old"
	fi
	if ! mv "$stage" "$dest"; then
		[ -e "$old" ] && mv "$old" "$dest" || true
		rm -rf "$stage"
		exit 1
	fi
	rm -rf "$old"
fi

chmod 755 "$dest/$name" "$dest/install.sh"

# Link the binary and systemd drop-in configs to the single source of truth.
mkdir -p "$root/usr/bin" \
	"$root/usr/lib/sysusers.d" \
	"$root/usr/lib/tmpfiles.d" \
	"$root/usr/lib/sysctl.d" \
	"$units/timers.target.wants" \
	"$units/sysinit.target.wants"

ensure_link "/usr/lib/$name/$name" "$root/usr/bin/$name"
ensure_link "/usr/lib/$name/sysusers.conf" "$root/usr/lib/sysusers.d/$name.conf"
ensure_link "/usr/lib/$name/tmpfiles.conf" "$root/usr/lib/tmpfiles.d/$name.conf"
ensure_link "/usr/lib/$name/sysctl.conf" "$root/usr/lib/sysctl.d/$name.conf"

# Link every unit and timer shipped in this release.
active_timers=""
for unit in "$dest/$name"*.service "$dest/$name"*.timer; do
	[ -f "$unit" ] || continue
	base=$(basename "$unit")
	ensure_link "/usr/lib/$name/$base" "$units/$base"
	case "$base" in
		*.timer)
			ensure_link "/usr/lib/$name/$base" "$units/timers.target.wants/$base"
			active_timers="$active_timers $base"
			;;
	esac
done

# Prune symlinks for any units or timers removed by an upgrade or rollback.
for link in "$units/$name"*.service "$units/$name"*.timer "$units/timers.target.wants/$name"*.timer; do
	[ -L "$link" ] || continue
	target=$(readlink "$link")
	case "$target" in
		"/usr/lib/$name/"*)
			if [ ! -e "$root$target" ]; then
				base=$(basename "$link")
				case "$base" in
					*.timer|*.service) systemctl stop "$base" 2>/dev/null || true ;;
				esac
				rm -f "$link"
			fi
			;;
	esac
done

# Hold time-sync.target until the clock has synced (speed tests wait for it; pings don't).
ensure_link /usr/lib/systemd/system/systemd-time-wait-sync.service "$units/sysinit.target.wants/systemd-time-wait-sync.service"

systemd-sysusers "$root/usr/lib/sysusers.d/$name.conf"
systemd-tmpfiles --create "$root/usr/lib/tmpfiles.d/$name.conf"
"${SYSTEMD_SYSCTL:-/usr/lib/systemd/systemd-sysctl}" "$root/usr/lib/sysctl.d/$name.conf"
systemctl daemon-reload

# Restart active timers so changed unit or timer files take effect immediately.
if [ -n "$active_timers" ]; then
	# shellcheck disable=SC2086
	systemctl restart $active_timers
fi

sync

echo "Installed. Scans and pings are saved to /data/$name/scans-YYYY-MM.db."
if [ -n "$active_timers" ]; then
	# shellcheck disable=SC2086
	systemctl list-timers $active_timers --no-pager || true
fi
