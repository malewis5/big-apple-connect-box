#!/bin/sh
# A stand-in for a Raspberry Pi, for testing while there is no Pi to hand.
#
# It is a Vercel Sandbox that boots Debian 13 (what Raspberry Pi OS is built
# from) in a container with real systemd as its first process, and installs
# one release of the box with that release's own install.sh. So the box's
# timers, account and unit sandboxing run as they do on a Pi.
#
# What it can't show: ARM (it is x86_64, so it runs the amd64 build), a real
# power cut, an SD card, Wi-Fi, or the clock of a Pi that boots at 1970.
#
#	e2e/pi.sh up NAME REPO TAG    e.g. up e2e-pi malewis5/big-apple-connect-box v0.1.2
#	e2e/pi.sh status NAME         timers, and saved pings by version
#	e2e/pi.sh wake NAME [UNIT]    start a unit now and wait for it (default: the update unit)
#	e2e/pi.sh logs NAME           what the box's units logged
#	e2e/pi.sh destroy NAME        remove the sandbox
#
# Needs the vercel CLI, logged in. It holds no secret. A sandbox stops by
# itself an hour after `up`, but stays listed until `destroy`.
set -eu

usage() {
	echo "usage: $0 up NAME REPO TAG | status NAME | wake NAME [UNIT] | logs NAME | destroy NAME" >&2
	exit 2
}
[ $# -ge 2 ] || usage
command=$1 name=$2
shift 2

# Only names that start with e2e-, so `destroy` can't remove a sandbox that
# someone made for something else.
case $name in
e2e-*) ;;
*)
	echo "NAME must start with e2e-" >&2
	exit 2
	;;
esac

sandbox() {
	subcommand=$1
	shift
	vercel sandbox "$subcommand" --scope mattech --project big-apple-connect-box "$@"
}

# Runs a command as root in the container. The sandbox has no systemd of its
# own, so the oldest process named systemd is the container's first process.
inside() {
	sandbox exec "$name" --sudo -- sh -c 'exec nsenter -a -t "$(pgrep -xo systemd)" "$@"' sh "$@"
}

# Run as root in the sandbox with REPO and TAG: builds the container's files
# and unpacks the release where the container will see it as /root/install.
# The packages are the parts of Raspberry Pi OS Lite the box uses, and
# sqlite3 so that `status` can count rows. The download is not verified
# here: checking a release is the box's own job, and the thing under test.
build='
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq systemd-container mmdebstrap debian-archive-keyring >/dev/null
mmdebstrap --variant=minbase \
	--include=systemd-sysv,systemd-timesyncd,dbus,iproute2,iputils-ping,ca-certificates,sqlite3 \
	trixie /var/lib/machines/pi
mkdir /var/lib/machines/pi/root/install
curl -fsSL "https://github.com/$1/releases/download/$2/big-apple-connect-box_linux_amd64.tar.gz" |
	tar -xz --no-same-owner -C /var/lib/machines/pi/root/install
'

# Run in the sandbox: waits until the container's systemd has finished
# starting, whether or not every unit of Debian's came up.
booted='
until nsenter -a -t "$(pgrep -xo systemd)" systemctl is-system-running --wait 2>/dev/null |
	grep -qx -e running -e degraded; do
	sleep 1
done
'

case $command in
up)
	[ $# -eq 2 ] || usage
	sandbox create --name "$name" --timeout 1h --non-persistent
	# A stand-in that failed half way is removed, not left running.
	trap 'sandbox remove "$name"' EXIT
	sandbox exec "$name" --sudo -- sh -euc "$build" sh "$1" "$2"
	# --keep-unit and --register=no: there is no systemd outside the
	# container to ask for a place to run it or to list it.
	sandbox exec "$name" --sudo --detach -- systemd-nspawn --quiet --boot \
		--directory /var/lib/machines/pi --keep-unit --register=no --console=pipe
	sandbox exec "$name" --sudo --timeout 2m -- sh -c "$booted"
	inside sh /root/install/install.sh
	# No speed tests on a schedule here. A data centre's line would put
	# misleading rows in M-Lab's public data, and each test moves gigabytes
	# that the sandbox is billed for. `wake NAME big-apple-connect-box.service`
	# still runs one.
	inside systemctl disable --now big-apple-connect-box.timer
	trap - EXIT
	;;
status)
	inside systemctl list-timers 'big-apple-connect-box*' --no-pager
	inside sqlite3 -readonly -header -column /var/lib/big-apple-connect-box/scans.db \
		'select version, count(*) as pings, max(at) as latest from pings group by version'
	;;
wake)
	inside systemctl start "${1:-big-apple-connect-box-update.service}"
	;;
logs)
	inside journalctl --no-pager -u 'big-apple-connect-box*'
	;;
destroy)
	sandbox remove "$name"
	;;
*)
	usage
	;;
esac
