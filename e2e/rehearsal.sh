#!/bin/sh
# Plays the life of a box on one stand-in (see pi.sh) and checks every step:
# it comes up from a release, updates itself, refuses a release that fails
# its own test, updates again, and then survives being rolled back, emptied
# and cut off in the middle of a download.
#
#	e2e/rehearsal.sh NAME REPO N N1 BAD N3 FLEET
#
# REPO's releases are cut by hand while this runs. N must exist. The script
# says when it waits for N1, then BAD (a release whose self-test fails),
# then N3: each must become the latest release only then. FLEET is the
# fleet page, read with `vercel curl`.
#
# It prints ok or FAIL for each check and exits 1 if any failed. The stand-in
# is left up to look at: remove it with `e2e/pi.sh destroy NAME`.
set -u
[ $# -eq 7 ] || { echo "usage: $0 NAME REPO N N1 BAD N3 FLEET" >&2; exit 2; }
name=$1 repo=$2 n=$3 n1=$4 bad=$5 n3=$6 fleet=$7

pi=$(dirname "$0")/pi.sh
dir=/var/lib/big-apple-connect-box-update
factory=/usr/lib/big-apple-connect-box/factory
unit=big-apple-connect-box-update.service
failed=0

check() {
	what=$1
	shift
	if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; failed=1; fi
}
# Runs a line of shell as root in the box.
box() { "$pi" run "$name" sh -c "$1" 2>/dev/null; }
# Runs the program's update command as the update account, as its unit does.
as_updater() { box "cd $dir && runuser -u big-apple-connect-box-update -- stable/big-apple-connect-box update $1"; }
# Wakes the update unit. The box only looks for a release once a day, so the
# time of its last look is set back first.
wake() {
	box "sed -i 's/\"last_check\":\"[^\"]*\"/\"last_check\":\"2000-01-01T00:00:00Z\"/' $dir/state.json"
	"$pi" wake "$name" >/dev/null 2>&1
}
# The script wakes the box itself, so the hourly timer must not.
hold_timer() { box "systemctl stop big-apple-connect-box-update.timer"; }
on() { [ "$(box "readlink $dir/stable")" = "$1" ]; }
state_has() { box "cat $dir/state.json" | grep -q "$1"; }
versions_are() { [ "$(box "ls $dir/versions" | sort)" = "$(printf '%s\n' "$@" | sort)" ]; }
# The box works when the measuring account can run the program through the
# stable link and save a round of pings.
works() { "$pi" wake "$name" big-apple-connect-box-ping.service >/dev/null 2>&1; }
pings_by() { [ "$(box "sqlite3 -readonly /var/lib/big-apple-connect-box/scans.db \"select count(*) from pings where version = '$1'\"")" -gt 0 ]; }
# The fleet page lists this box, by the start of its id's hash, at a version.
seen_at() {
	id=$(box "sha256sum < $dir/id" | cut -c1-8)
	vercel curl "$fleet" --scope mattech 2>/dev/null | sed 's/<[^>]*>/ /g' | grep -q "$id  *$1 "
}
await() {
	echo "waiting for $1 to be the latest release of $repo"
	until curl -sI "https://github.com/$repo/releases/latest" | tr -d '\r' |
		grep -qix "location: https://github.com/$repo/releases/tag/$1"; do
		sleep 20
	done
}
# Starts an update and sends its program a signal once part of the new
# program is on disk: KILL ends it, STOP freezes it where it is. Prints how
# much had arrived.
midway() {
	box "systemctl start --no-block $unit
		timeout 60 sh -c 'until [ -s $dir/versions/tmp-*/big-apple-connect-box ]; do :; done'
		systemctl kill -s $1 $unit
		ls -l $dir/versions/tmp-*"
}

echo "1. Up from $n"
up=$("$pi" up "$name" "$repo" "$n" 2>&1) || { echo "$up"; exit 1; }
check "stable points at the factory folder" on "$factory"
check "the update, ping and speed-test timers each have a next run" \
	[ "$(echo "$up" | grep -c '^[A-Z][a-z][a-z] .*big-apple-connect-box.*\.timer')" = 3 ]
hold_timer

echo "2. $n1 is released"
await "$n1"
wake
check "the box moved to $n1" on "versions/$n1"
check "the measuring account still saves pings" works
check "those pings were saved by $n1" pings_by "$n1"
wake # run by the new version, so its check-in carries the new version
check "the fleet page shows this box at $n1" seen_at "$n1"

echo "3. $bad is released, and fails its self-test"
await "$bad"
wake; wake; wake
check "after three wakes the box is still on $n1" on "versions/$n1"
check "three strikes are recorded against $bad" state_has "\"$bad\":3"
wake
check "the fourth wake skipped it" state_has '"last_result":"skipped"'
check "and downloaded nothing" versions_are "$n1"

echo "4. $n3 is released"
await "$n3"
wake
check "the box moved to $n3" on "versions/$n3"
check "versions holds $n1 and $n3 and nothing else" versions_are "$n1" "$n3"

echo "5a. Rolled back"
as_updater --rollback
check "the box is back on $n1" on "versions/$n1"
wake
check "a wake does not install $n3 again" on "versions/$n1"
check "the box works" works

echo "5b. state.json filled with garbage"
box "echo garbage > $dir/state.json"
wake
check "the box works" works
check "state.json is whole again" state_has '"last_result"'
echo "      now on $(box "readlink $dir/stable")"

echo "5c. A version folder holding the wrong program"
as_updater --rollback
box "cp $dir/versions/$n1/big-apple-connect-box $dir/versions/$n3/ && echo '{}' > $dir/state.json"
wake
check "the box did not move to it" on "versions/$n1"
wake
check "the next wake installed the real $n3" on "versions/$n3"
check "the box works" works

echo "5d. The update folder deleted, then a restart"
box "rm -rf $dir"
"$pi" restart "$name" >/dev/null 2>&1
check "the factory link is back" on "$factory"
check "the box works" works
hold_timer

echo "5e. Restarted in the middle of a download"
midway STOP
"$pi" restart "$name" >/dev/null 2>&1
hold_timer
check "the box works" works
wake
check "the box updated again, to $n3" on "versions/$n3"

echo "5f. The update killed in the middle of a download"
as_updater --rollback
box "rm -rf $dir/versions/$n3 && echo '{}' > $dir/state.json"
midway KILL
check "the box works" works
wake
check "the next wake installed $n3" on "versions/$n3"
check "the box works" works

exit $failed
