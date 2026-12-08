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
# fleet's address (https://fleet.bigappleconnect.com), signed in to as the
# operator FLEET_EMAIL with FLEET_PASSWORD, taken from the environment and
# never put in a command's arguments; the script says when to approve the box
# there, and waits for that at most APPROVE_WAIT seconds (30 minutes). It
# prints ok or FAIL for each check and exits 1 if any failed.
set -u
[ $# -eq 7 ] || { echo "usage: $0 NAME REPO N N1 BAD N3 FLEET" >&2; exit 2; }
name=$1 repo=$2 n=$3 n1=$4 bad=$5 n3=$6 fleet=${7%/}
: "${FLEET_EMAIL:?set FLEET_EMAIL to the fleet operator}" "${FLEET_PASSWORD:?set FLEET_PASSWORD}"
approve_wait=${APPROVE_WAIT:-1800}
pi=$(dirname "$0")/pi.sh
measures=big-apple-connect-box updates=big-apple-connect-box-update # the box's two accounts
dir=/var/lib/$updates
factory=/usr/lib/$measures/factory
data=/var/lib/$measures # the monthly scans-YYYY-MM.db, health.json and outbox/
unit=$updates.service
failed=0

check() { what=$1 && shift; if "$@"; then echo "ok    $what"; else echo "FAIL  $what"; failed=1; fi; }
# Runs a line of shell as root in the box.
box() { "$pi" run "$name" sh -c "$1" 2>/dev/null; }
# Runs the program's update command as the update account, as its unit does.
as_updater() { box "cd $dir && runuser -u $updates -- stable/$measures update $1"; }
# A box waits its turn, up to 47 hours from when it first sees a release
# (the stagger). The rehearsal can't wait that long, so it says each release
# was first seen long ago: long_seen TAG makes it the one seen, and a wake
# moves the sighting of the one already seen back to 2000.
long_ago=2000-01-01T00:00:00Z
long_seen() {
	box "perl -pi -e 's/\"first_seen_(tag|at)\":\"[^\"]*\",?//g;
		s/^\{/{\"first_seen_tag\":\"$1\",\"first_seen_at\":\"$long_ago\",/; s/,\}/}/' $dir/state.json"
}
# Wakes the update unit, with the time of its once-a-day look, and of the
# sighting its turn counts from, set back first.
wake() {
	box "sed -i 's/\"last_check\":\"[^\"]*\"/\"last_check\":\"$long_ago\"/;
		s/\"first_seen_at\":\"[^\"]*\"/\"first_seen_at\":\"$long_ago\"/' $dir/state.json"
	"$pi" wake "$name" >/dev/null 2>&1
}
on() { [ "$(box "readlink $dir/stable")" = "$1" ]; }
state_has() { box "cat $dir/state.json" | grep -q "$1"; }
versions_are() { [ "$(box "ls $dir/versions" | sort)" = "$(printf '%s\n' "$@" | sort)" ]; }
# Counts the pings saved, in every month's database.
pings() {
	box "for f in $data/scans-*.db; do sqlite3 -readonly \$f \"select count(*) from pings $1\"; done" |
		awk '{ n += $1 } END { print n + 0 }'
}
# The box works when a round of pings, run through the stable link, adds to those saved.
works() {
	before=$(pings "")
	"$pi" wake "$name" $measures-ping.service >/dev/null 2>&1 && [ "$(pings "")" -gt "$before" ]
}
# Whether an account can read this month's database (the newest), health.json, or write to outbox/.
reads_db() { box "f=\$(ls $data/scans-*.db | tail -n 1); runuser -u $1 -- test -r \"\$f\" && echo yes || echo no"; }
reads_health() { box "runuser -u $updates -- cat $data/health.json" | grep -q '"last_ping_ok_at"'; }
writes_outbox() { box "runuser -u $updates -- test -w $data/outbox"; }
# Prints every TCP and UDP socket that one of the box's two accounts holds,
# then how many lines of the kernel's lists it read: a number alone is none.
sockets="awk -v a=\$(id -u $measures) -v b=\$(id -u $updates) '\$8 == a || \$8 == b; END { print NR }' \
	/proc/net/tcp /proc/net/tcp6 /proc/net/udp /proc/net/udp6"
# The box's id: the SHA-256 of its Ed25519 public key. It is worked out in the
# box, from the seed in key, which goes through pipes there and never leaves
# it: only the id does. (The bytes before the seed make it a PKCS#8 key.)
box_id() {
	box "{ printf 302e020100300506032b657004220420; cat $dir/key; } | perl -ne 'chomp; print pack(\"H*\", \$_)' |
		openssl pkey -inform DER -pubout -outform DER | tail -c 32 | sha256sum | cut -c1-64"
}
# A JSON string's inside: backslashes and quotes escaped. printf is built in,
# so what it prints is in no command's arguments.
json() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
# Signs in to the fleet with Better Auth as the operator, sending the email and
# password on stdin, and keeps the session cookie in a private file.
jar=$(mktemp) && trap 'rm -f "$jar"' EXIT
sign_in() {
	printf '{"email":"%s","password":"%s"}' "$(json "$FLEET_EMAIL")" "$(json "$FLEET_PASSWORD")" |
		curl -fsS -c "$jar" -o /dev/null -H 'content-type: application/json' -H "origin: $fleet" \
			--data-binary @- "$fleet/api/auth/sign-in/email"
}
# Prints a fleet page, signed in, as text.
fleet_page() { sign_in && curl -fsS -b "$jar" "$fleet$1" | sed 's/<[^>]*>/ /g'; }
# Waits, at most approve_wait seconds, for the operator to approve the box.
# Only an approved box has a page with its uptime; any other is not found.
approved() {
	id=$(box_id) waited=0
	until fleet_page "/box/$id" | grep -q Uptime; do
		[ "$waited" -lt "$approve_wait" ] || return 1
		sleep 20 && waited=$((waited + 20))
	done
}
# The fleet page lists this box, by the start of its id, at a version.
seen_at() { fleet_page / | grep -q "$(box_id | cut -c1-8)  *$1 "; }
# The box's own page shows the health it last sent.
shows_health() { fleet_page "/box/$(box_id)" | grep -q 'Pings in 24 h'; }
# Waits for a release to be the latest, then wakes the box, its turn come.
released() {
	until curl -sI "https://github.com/$repo/releases/latest" | tr -d '\r' |
		grep -qix "location: https://github.com/$repo/releases/tag/$1"; do sleep 20; done
	long_seen "$1"
	wake
}
# Starts an update and, once part of the new program is on disk, ends it (KILL) or freezes it (STOP).
midway() {
	box "echo '{\"first_seen_tag\":\"$n3\",\"first_seen_at\":\"$long_ago\"}' > $dir/state.json"
	box "systemctl start --no-block $unit
		timeout 60 sh -c 'until [ -s $dir/versions/tmp-*/$measures ]; do :; done'
		systemctl kill -s $1 $unit"
}
# Puts the box a release behind: on the version before, nothing held against
# $n3, and its turn for $n3 come.
behind() {
	as_updater --rollback >/dev/null
	box "echo '{\"first_seen_tag\":\"$n3\",\"first_seen_at\":\"$long_ago\"}' > $dir/state.json"
}
# Nothing pending: the release switched to has been confirmed by a good ping.
confirmed() { ! state_has '"pending_tag"'; }
# Blocks names in the box's /etc/hosts until unblock: they resolve to nowhere.
block() { box "cp /etc/hosts /root/hosts && for h in $*; do echo \"0.0.0.0 \$h\"; done >> /etc/hosts"; }
unblock() { box "cp /root/hosts /etc/hosts"; }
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
check "only the measuring account can read this month's scans-*.db" [ "$(reads_db $measures) $(reads_db $updates)" = "yes no" ]
check "the update account can read health.json" reads_health
check "the update account can write to outbox/" writes_outbox
check "the box has its key" box "test -s $dir/key"
check "the operator can sign in to the fleet" sign_in
echo "   Approve $(box_id | cut -c1-8) in the fleet's pending list"
check "the box was approved within $approve_wait seconds" approved
wake # run by the new version, so its check-in carries the new version
check "a second wake leaves the box on $n1" on "versions/$n1"
check "and a good ping by $n1 confirmed it: nothing is pending" confirmed
check "the fleet page shows this box at $n1" seen_at "$n1"
check "and the box's page shows its health" shows_health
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
wake
check "a wake makes state.json again, and starts waiting for $n3" state_has "\"first_seen_tag\":\"$n3\""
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
no_strike() { [ "$(box "grep -c '\"$n3\":' $dir/state.json")" = 0 ]; }
echo "5e. GitHub's release downloads can't be reached while $n3 is fetched"
behind
box "rm -rf $dir/versions/$n3"
block release-assets.githubusercontent.com objects.githubusercontent.com
wake
unblock
check "the box stayed on $n1" on "versions/$n1"
check "the wake ended in: fetch failed" state_has '"last_result":"fetch failed"'
check "with no strike against $n3" no_strike
recovers
echo "5f. Sigstore's key server can't be found: the keys saved will do"
behind
box "rm -rf $dir/versions/$n3"
block tuf-repo-cdn.sigstore.dev
wake
unblock
check "the box moved to $n3 all the same" on "versions/$n3"
check "with no strike against $n3" no_strike
echo "5g. No DNS once $n3 is downloaded: its self-test, on 127.0.0.1, needs none"
behind
box "rm -rf $dir/versions/$n3"
box "cp /etc/resolv.conf /root/ && systemctl start --no-block $unit
	timeout 300 sh -c 'until [ -s $dir/versions/$n3/$measures ]; do :; done'; : > /etc/resolv.conf
	systemctl start $unit; cp /root/resolv.conf /etc/"
check "the box moved to $n3" on "versions/$n3"
check "with no strike against $n3" no_strike
check "and it saves pings" works
echo "5h. The program in use replaced by an empty file"
box ": > $dir/versions/$n3/$measures"
recovers
check "by way of the program the box came with" [ "$(box "readlink $dir/previous")" = "$factory" ]
echo "5i. The update folder deleted, then a restart"
box "rm -rf $dir"
"$pi" restart "$name" >/dev/null 2>&1
check "the factory link is back" on "$factory"
check "the box works" works
echo "5j. Restarted in the middle of a download"
midway STOP
"$pi" restart "$name" >/dev/null 2>&1
check "the box works" works
recovers
echo "5k. The update killed in the middle of a download"
behind
box "rm -rf $dir/versions/$n3"
midway KILL
check "the box works" works
recovers
exit $failed
