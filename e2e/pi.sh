#!/bin/sh
# A stand-in for a Raspberry Pi, for testing while there is no Pi to hand.
#
# It is a Vercel Sandbox that boots Debian 13 (what Raspberry Pi OS is built
# from) in a container with real systemd as its first process. A release of
# the box is installed in it with that release's own install.sh, the way it
# is installed on a Pi. So the box's timers, accounts and unit sandboxing
# run as they do on a Pi.
#
# What it can't show: ARM (it is x86_64, so it runs the amd64 build), a real
# power cut, an SD card, Wi-Fi, or the clock of a Pi that boots at 1970.
#
#	e2e/pi.sh up NAME             make the stand-in: Debian, started, with no box in it
#	e2e/pi.sh install NAME REPO TAG   install a release, over what is there
#	                              e.g. install e2e-pi malewis5/big-apple-connect-box-staging v0.99.8
#	e2e/pi.sh status NAME         version in use, timers, and saved pings by version
#	e2e/pi.sh wake NAME [UNIT]    start a unit now and wait for it (default: the update unit)
#	e2e/pi.sh logs NAME           what the box's units logged
#	e2e/pi.sh run NAME COMMAND    run a command as root in the box
#	e2e/pi.sh restart NAME        cut the box off and boot it again on the same files
#	e2e/pi.sh destroy NAME        remove the sandbox
#
# Needs the vercel CLI, logged in. It holds no secret. A sandbox stops by
# itself two hours after `up`, but stays listed until `destroy`.
set -eu

usage() {
	echo "usage: $0 up NAME | install NAME REPO TAG | status NAME | wake NAME [UNIT] | logs NAME | run NAME COMMAND | restart NAME | destroy NAME" >&2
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

update=/var/lib/big-apple-connect-box-update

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

# Run as root in the sandbox: builds the container's files. sqlite3 is
# there so that `status` can count rows; a Pi doesn't have it.
build='
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq systemd-container mmdebstrap debian-archive-keyring >/dev/null
mmdebstrap --variant=minbase \
	--include=systemd-sysv,systemd-timesyncd,dbus,ca-certificates,sqlite3 \
	trixie /var/lib/machines/pi
'

# Run as root in the sandbox with REPO and TAG: unpacks the release where
# the container sees it as /root/install. The download is not verified
# here: checking a release is the box's own job, and the thing under test.
unpack='
rm -rf /var/lib/machines/pi/root/install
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

# Boots the container and waits for it. --keep-unit and --register=no:
# there is no systemd outside the container to ask for a place to run it or
# to list it.
boot() {
	sandbox exec "$name" --sudo --detach -- systemd-nspawn --quiet --boot \
		--directory /var/lib/machines/pi --keep-unit --register=no --console=pipe
	sandbox exec "$name" --sudo --timeout 2m -- sh -c "$booted"
}

case $command in
up)
	[ $# -eq 0 ] || usage
	sandbox create --name "$name" --timeout 2h --non-persistent
	# A stand-in that failed half way is removed, not left running.
	trap 'sandbox remove "$name"' EXIT
	sandbox exec "$name" --sudo -- sh -euc "$build"
	boot
	trap - EXIT
	;;
install)
	[ $# -eq 2 ] || usage
	sandbox exec "$name" --sudo -- sh -euc "$unpack" sh "$1" "$2"
	inside sh /root/install/install.sh
	# No speed tests on a schedule here. A data centre's line would put
	# misleading rows in M-Lab's public data, and each test moves gigabytes
	# that the sandbox is billed for. `wake NAME big-apple-connect-box.service`
	# still runs one.
	inside systemctl disable --now big-apple-connect-box.timer
	;;
status)
	inside readlink "$update/stable"
	inside systemctl list-timers 'big-apple-connect-box*' --no-pager
	# The newest month's database: each UTC month has its own scans-YYYY-MM.db.
	inside sh -c 'sqlite3 -readonly -header -column "$(ls /var/lib/big-apple-connect-box/scans-*.db | tail -n 1)" \
		"select version, count(*) as pings, max(at) as latest from pings group by version"'
	;;
wake)
	inside systemctl start "${1:-big-apple-connect-box-update.service}"
	;;
logs)
	inside journalctl --no-pager -u 'big-apple-connect-box*'
	;;
run)
	inside "$@"
	;;
restart)
	# The nearest thing to pulling the plug: every process in the container
	# is killed at once, with no shutdown. Files already written stay, which
	# a real power cut doesn't promise.
	sandbox exec "$name" --sudo -- sh -c \
		'kill -KILL "$(pgrep -xo systemd)"; while pgrep -x systemd-nspawn >/dev/null; do sleep 1; done'
	boot
	;;
destroy)
	sandbox remove "$name"
	;;
*)
	usage
	;;
esac
