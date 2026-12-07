#!/bin/sh
# Plays the life of a box on one stand-in (see pi.sh) and checks every step:
# it comes up from a release, updates itself, refuses a release that fails
# its own test, updates again, and then gets through being rolled back,
# damaged, cut off from the internet and stopped in the middle of a download.
#
#	e2e/rehearsal.sh NAME REPO N N1 BAD N3 FLEET
#
# REPO's releases are cut by hand while this runs: the script says when it
# waits for N1, BAD (a release whose self-test fails) and N3. FLEET is the
# fleet page. It prints ok or FAIL for each check and exits 1 if any failed.
set -u
[ $# -eq 7 ] || { echo "usage: $0 NAME REPO N N1 BAD N3 FLEET" >&2; exit 2; }
name=$1 repo=$2 n=$3 n1=$4 bad=$5 n3=$6 fleet=$7
pi=$(dirname "$0")/pi.sh
measures=big-apple-connect-box updates=big-apple-connect-box-update # the box's two accounts
dir=/var/lib/$updates
factory=/usr/lib/$measures/factory
unit=$updates.service
failed=0

check() { what=$1 && shift; if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; failed=1; fi; }
# Runs a line of shell as root in the box.
box() { "$pi" run "$name" sh -c "$1" 2>/dev/null; }
# Runs the program's update command as the update account, as its unit does.
as_updater() { box "cd $dir && runuser -u $updates -- stable/$measures update $1"; }
# Wakes the update unit, with the time of its once-a-day look set back first.
wake() {
	box "sed -i 's/\"last_check\":\"[^\"]*\"/\"last_check\":\"2000-01-01T00:00:00Z\"/' $dir/state.json"
	"$pi" wake "$name" >/dev/null 2>&1
}
on() { [ "$(box "readlink $dir/stable")" = "$1" ]; }
state_has() { box "cat $dir/state.json" | grep -q "$1"; }
versions_are() { [ "$(box "ls $dir/versions" | sort)" = "$(printf '%s\n' "$@" | sort)" ]; }
pings() { box "sqlite3 -readonly /var/lib/$measures/scans.db \"select count(*) from pings $1\""; }
# The box works when a round of pings, run through the stable link, adds to those saved.
works() {
	before=$(pings "")
	"$pi" wake "$name" $measures-ping.service >/dev/null 2>&1 && [ "$(pings "")" -gt "$before" ]
}
reads_db() { box "runuser -u $1 -- test -r /var/lib/$measures/scans.db && echo yes || echo no"; }
# Prints every TCP and UDP socket that one of the box's two accounts holds,
# then how many lines of the kernel's lists it read: a number alone is none.
sockets="awk -v a=\$(id -u $measures) -v b=\$(id -u $updates) '\$8 == a || \$8 == b; END { print NR }' \
	/proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6"
# The fleet page lists this box, by the start of its id's hash, at a version.
seen_at() {
	vercel curl "$fleet" --scope mattech 2>/dev/null | sed 's/<[^>]*>/ /g' |
		grep -q "$(box "sha256sum < $dir/id" | cut -c1-8)  *$1 "
}
# Waits for a release to be the latest, then wakes the box.
released() {
	until curl -sI "https://github.com/$repo/releases/latest" | tr -d '\r' |
		grep -qix "location: https://github.com/$repo/releases/tag/$1"; do sleep 20; done
	wake
}
# Starts an update and, once part of the new program is on disk, ends it (KILL) or freezes it (STOP).
midway() {
	box "systemctl start --no-block $unit
		timeout 60 sh -c 'until [ -s $dir/versions/tmp-*/$measures ]; do :; done'
		systemctl kill -s $1 $unit"
}
# Puts the box a release behind: on the version before, nothing held against $n3.
behind() { as_updater --rollback >/dev/null; box "echo '{}' > $dir/state.json"; }
# What every drill ends with: one wake leaves the box on $n3, and working.
recovers() {
	wake
	check "a wake leaves the box on $n3" on "versions/$n3"
	check "and it saves pings" works
}

echo "1. Up from $n"
up=$("$pi" up "$name" 2>&1 && "$pi" install "$name" "$repo" "$n" 2>&1) || { echo "$up"; exit 1; }
check "stable points at the factory folder" on "$factory"
check "the update, ping and speed-test timers are all running" [ "$(echo "$up" | grep -c '^3 timers listed')" = 1 ]
# From here the script wakes the box itself, so the hourly timer must not.
box "systemctl disable --now $updates.timer"
echo "2. Waiting for $n1 to be the latest release of $repo"
released "$n1"
check "the box moved to $n1" on "versions/$n1"
check "the measuring account still saves pings" works
check "those pings were saved by $n1" [ "$(pings "where version = '$n1'")" -gt 0 ]
check "neither of the box's accounts holds a network socket" [ "$(box "$sockets")" -ge 4 ]
check "only the measuring account can read scans.db" [ "$(reads_db $measures) $(reads_db $updates)" = "yes no" ]
wake # run by the new version, so its check-in carries the new version
check "a second wake leaves the box on $n1" on "versions/$n1"
check "the fleet page shows this box at $n1" seen_at "$n1"
echo "3. Waiting for $bad, a release that fails its self-test"
released "$bad"
check "the first wake ended in: selftest failed" state_has '"last_result":"selftest failed"'
wake; wake
check "after three wakes the box is still on $n1" on "versions/$n1"
check "three strikes are recorded against $bad" state_has "\"$bad\":3"
wake
check "the fourth wake skipped it" state_has '"last_result":"skipped"'
check "and downloaded nothing" versions_are "$n1"
echo "4. Waiting for $n3"
released "$n3"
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
recovers
check "state.json is whole again" state_has '"last_result":"updated"'
echo "5c. A fake program in the folder of the release to come"
behind
box "printf '#!/bin/sh\ntouch $dir/fake-ran\necho $n3\n' > $dir/versions/$n3/$measures"
recovers
check "the fake program was never run" [ "$(box "ls $dir | grep -c fake-ran")" = 0 ]
echo "5d. One of the saved Sigstore key files emptied"
behind
box ": > $dir/tuf/tuf-repo-cdn.sigstore.dev/root.json"
recovers
check "the key file is whole again" box "test -s $dir/tuf/tuf-repo-cdn.sigstore.dev/root.json"
echo "5e. GitHub and Sigstore can't be found while $n3 tests itself"
behind
box "cp /etc/resolv.conf /root/ && systemctl start --no-block $unit
	timeout 120 sh -c 'until [ -d $dir/versions/tmp-* ]; do :; done'; : > /etc/resolv.conf
	systemctl start $unit; cp /root/resolv.conf /etc/"
check "the box stayed on $n1" on "versions/$n1"
check "the wake ended in: fetch failed" state_has '"last_result":"fetch failed"'
check "with no strike against $n3" [ "$(box "grep -c '\"$n3\":' $dir/state.json")" = 0 ]
recovers
echo "5f. The program in use replaced by an empty file"
box ": > $dir/versions/$n3/$measures"
recovers
check "by way of the program the box came with" [ "$(box "readlink $dir/previous")" = "$factory" ]
echo "5g. The update folder deleted, then a restart"
box "rm -rf $dir"
"$pi" restart "$name" >/dev/null 2>&1
check "the factory link is back" on "$factory"
check "the box works" works
echo "5h. Restarted in the middle of a download"
midway STOP
"$pi" restart "$name" >/dev/null 2>&1
check "the box works" works
recovers
echo "5i. The update killed in the middle of a download"
behind
box "rm -rf $dir/versions/$n3"
midway KILL
check "the box works" works
recovers
exit $failed
