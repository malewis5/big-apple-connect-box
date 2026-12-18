#!/bin/sh
# Installs the Big Apple Connect Box on a Raspberry Pi or other Linux system
# that uses systemd. Run it as root from a folder holding this script, the
# big-apple-connect-box binary, and the other files in deploy/:
#
#	sudo sh install.sh
#
# /usr/lib/big-apple-connect-box is the single source of truth. Mender unpacks
# updates directly into that folder; when run from another folder (such as an
# unpacked release archive), this script stages the files there first. Saved
# scans and pings in /data/big-apple-connect-box are kept.
set -eu

name=big-apple-connect-box
health=mender-inventory-bac-health
case "$*" in
	''|--mender) ;;
	*) echo 'usage: install.sh [--mender]' >&2; exit 2 ;;
esac
root=${_BAC_TEST_ROOT:-}
src=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
install -d -m 755 "$root/usr/lib"
lib_dir=$(CDPATH= cd -- "$root/usr/lib" && pwd -P)
dest="$lib_dir/$name"
units="$root/etc/systemd/system"
inventory="$root/usr/share/mender/inventory/$health"
if [ "${1:-}" = --mender ] && [ ! -f "$src/$health" ]; then
	echo "Managed installation requires $health" >&2
	exit 1
fi

stage=""
old=""
cleanup() {
	if [ -n "$stage" ]; then rm -rf "$stage"; fi
	if [ -n "$old" ]; then rm -rf "$old"; fi
}
trap cleanup EXIT

ensure_link() {
	if [ -L "$2" ] && [ "$(readlink "$2" 2>/dev/null || true)" = "$1" ]; then
		return 0
	fi
	ln -sfn "$1" "$2"
}

# Stage into /usr/lib/big-apple-connect-box when run from another directory
# (for example, a manual tar.gz install). Mender already unpacks into dest.
if [ "$src" != "$dest" ]; then
	rm -rf "$lib_dir/.$name.new."* "$lib_dir/.$name.old."*
	stage="$lib_dir/.$name.new.$$"
	old="$lib_dir/.$name.old.$$"
	install -d -m 755 "$stage"
	install -m 755 "$src/$name" "$stage/$name"
	install -m 755 "$src/install.sh" "$stage/install.sh"
	# A base image may include Mender even for a standalone installation.
	# Stage the wrapper only for managed cards. OTAs already contain it.
	if [ "${1:-}" = --mender ]; then
		install -m 755 "$src/$health" "$stage/$health"
	fi
	install -m 644 "$src/sysusers.conf" "$src/tmpfiles.conf" "$src/sysctl.conf" "$stage/"
	for unit in "$src/$name"*.service "$src/$name"*.timer; do
		[ -f "$unit" ] || continue
		install -m 644 "$unit" "$stage/"
	done
	sync
	if [ -e "$dest" ] || [ -L "$dest" ]; then
		mv "$dest" "$old"
	fi
	if ! mv "$stage" "$dest"; then
		[ -e "$old" ] || [ -L "$old" ] && mv "$old" "$dest" || true
		exit 1
	fi
	stage=""
	rm -rf "$old"
	old=""
fi

# Ensure root ownership and traversable/executable permissions on the live
# directory regardless of umask or tarball metadata (e.g. older artifacts).
chmod 755 "$dest" "$dest/$name" "$dest/install.sh"
chmod 644 "$dest/sysusers.conf" "$dest/tmpfiles.conf" "$dest/sysctl.conf"
for unit in "$dest/$name"*.service "$dest/$name"*.timer; do
	[ -f "$unit" ] || continue
	chmod 644 "$unit"
done
if [ "$(id -u)" -eq 0 ]; then
	chown -R 0:0 "$dest"
fi

# Link the binary and systemd drop-in configs to the single source of truth.
install -d -m 755 \
	"$root/usr/bin" \
	"$root/usr/lib/sysusers.d" \
	"$root/usr/lib/tmpfiles.d" \
	"$root/usr/lib/sysctl.d" \
	"$units/timers.target.wants" \
	"$units/sysinit.target.wants"

ensure_link "/usr/lib/$name/$name" "$root/usr/bin/$name"
ensure_link "/usr/lib/$name/sysusers.conf" "$root/usr/lib/sysusers.d/$name.conf"
ensure_link "/usr/lib/$name/tmpfiles.conf" "$root/usr/lib/tmpfiles.d/$name.conf"
ensure_link "/usr/lib/$name/sysctl.conf" "$root/usr/lib/sysctl.d/$name.conf"

# Link the packaged wrapper without replacing a manual or provisioned copy.
if [ -f "$dest/$health" ]; then
	mkdir -p "${inventory%/*}"
	chmod 755 "$dest/$health"
	if [ ! -e "$inventory" ] && [ ! -L "$inventory" ]; then
		ln -s "/usr/lib/$name/$health" "$inventory"
	fi
elif [ -L "$inventory" ] && [ "$(readlink "$inventory")" = "/usr/lib/$name/$health" ]; then
	rm "$inventory"
fi

# Link every unit and timer shipped in this release.
active_timers=""
for unit in "$dest/$name"*.service "$dest/$name"*.timer; do
	[ -f "$unit" ] || continue
	base=$(basename "$unit")
	ensure_link "/usr/lib/$name/$base" "$units/$base"
	case "$base" in
		*.timer)
			# The flasher installs upload.json after this script. Never arm
			# standalone tests in that gap, even if setup is interrupted.
			if [ "$base" = "$name.timer" ] && [ "${1:-}" = --mender ]; then
				systemctl stop "$base" 2>/dev/null || true
				link="$units/timers.target.wants/$base"
				if [ "$(readlink "$link" 2>/dev/null || true)" = "/usr/lib/$name/$base" ]; then
					rm -f "$link"
				fi
				continue
			fi
			ensure_link "/usr/lib/$name/$base" "$units/timers.target.wants/$base"
			active_timers="$active_timers $base"
			;;
	esac
done

# Prune symlinks for any units or timers removed by an upgrade or rollback.
# Stop timers before services so a timer cannot re-trigger a stopped service.
for link in "$units/$name"*.timer "$units/$name"*.service; do
	[ -L "$link" ] || continue
	target=$(readlink "$link")
	case "$target" in
		"/usr/lib/$name/"*)
			if [ ! -e "$root$target" ]; then
				systemctl stop "$(basename "$link")" 2>/dev/null || true
				rm -f "$link"
			fi
			;;
	esac
done
for link in "$units/timers.target.wants/$name"*.timer; do
	[ -L "$link" ] || continue
	target=$(readlink "$link")
	case "$target" in
		"/usr/lib/$name/"*)
			[ -e "$root$target" ] || rm -f "$link"
			;;
	esac
done

# One managed service owns both speed tests and uploads. Its condition skips
# standalone installs. Provisioning starts it once upload.json is in place.
install -d -m 755 "$units/multi-user.target.wants"
ensure_link "/usr/lib/$name/$name-upload.service" "$units/multi-user.target.wants/$name-upload.service"

# Hold time-sync.target until the clock has synced (speed tests wait for it; pings don't).
ensure_link /usr/lib/systemd/system/systemd-time-wait-sync.service "$units/sysinit.target.wants/systemd-time-wait-sync.service"

systemd-sysusers "$root/usr/lib/sysusers.d/$name.conf"
systemd-tmpfiles --create "$root/usr/lib/tmpfiles.d/$name.conf"
"${_BAC_TEST_SYSTEMD_SYSCTL:-/usr/lib/systemd/systemd-sysctl}" "$root/usr/lib/sysctl.d/$name.conf"
systemctl daemon-reload

# Load the new binary on upgrades, not just the new unit definitions.
systemctl restart "$name-upload.service"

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
