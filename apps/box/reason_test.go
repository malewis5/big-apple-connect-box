package main

import (
	"database/sql"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// The tables hold no conclusions. These queries are how conclusions are
// reasoned from their rows, and TestReasoning checks that the rows are
// enough for each one.
//
// Two limits hold whatever the query. A new boot id says the box started
// again, not why: a power cut, a pulled plug and a restart look the same.
// And a start-up whose clock was never set can be measured, in seconds
// since it began, but not placed on the clock.
const reasoning = `
WITH
-- A round with what its pings, its lookups and its network reading came
-- to. "Internet" is the two internet addresses. A packet was sent if it got
-- a reply or timed out; a packet the kernel refused never left the box.
observed AS (
	SELECT r.id, r.boot_id, r.uptime_us / 1e6 AS uptime, r.at, r.clock_synchronized AS synced,
	       coalesce(max(p.role = 'router' AND p.outcome = 'reply'), 0) AS router_reply,
	       coalesce(max(p.role = 'router' AND p.outcome = 'timeout'), 0) AS router_timeout,
	       coalesce(max(p.role <> 'router' AND p.outcome = 'reply'), 0) AS internet_reply,
	       coalesce(max(p.role <> 'router' AND p.outcome = 'timeout'), 0) AS internet_timeout,
	       -- Every internet packet was refused for want of a way to send it.
	       coalesce(sum(p.role <> 'router') > 0 AND sum(p.role <> 'router') = sum(p.role <> 'router'
	           AND p.outcome = 'send_error' AND coalesce(p.error IN ('network_unreachable', 'host_unreachable'), 0)), 0) AS sends_refused,
	       -- Every lookup failed, and there was one. A lookup of unknown
	       -- outcome is not a failure.
	       coalesce((SELECT count(*) > 0 AND min(outcome NOT IN ('resolved', 'unknown')) FROM dns_lookups d WHERE d.round_id = r.id), 0) AS dns_failed,
	       -- The cable is out, unless the route is known to leave another way.
	       coalesce(n.link_status = 'ok' AND n.carrier = 0, 0)
	           AND NOT coalesce(n.route_status = 'ok' AND n.route_on_wired = 0, 0) AS link_down,
	       -- The table was read and has no default route. A table that could
	       -- not be read says nothing.
	       coalesce(n.route_status = 'absent', 0) AS no_route
	FROM rounds r LEFT JOIN pings p ON p.round_id = r.id LEFT JOIN network_state n ON n.round_id = r.id
	GROUP BY r.id
),
-- When each start-up began: the time of its latest round saved after the
-- clock was set, less that round's seconds since start-up. NULL for a
-- start-up whose clock was never set.
boots AS (
	SELECT boot_id, min(id) AS first_id, max(uptime) AS last_uptime,
	       (SELECT unixepoch(s.at, 'subsec') - s.uptime FROM observed s
	        WHERE s.boot_id = r.boot_id AND s.synced = 1 ORDER BY s.id DESC LIMIT 1) AS started
	FROM observed r GROUP BY boot_id
),
-- Every round with what it established, and its true time whatever the
-- box's clock said then. That time is NULL in a start-up whose clock was
-- never set. The first of these that holds is the round's state:
--
--   1. One reply from either internet address is the internet answering,
--      whatever else the round says: a round that lost some of its packets
--      is not an outage. If every lookup failed, that is said as well.
--   2. With no reply, what the box knew of its own connection comes first,
--      and blames nobody: the cable out, then no route, then every packet
--      refused with no cause read.
--   3. Packets that were sent and went unanswered are the internet silent,
--      if the router answered; or the router not reached, if a packet to it
--      was sent and went unanswered too.
--   4. Anything else established nothing: no socket, no permission, or
--      silence from the internet with no word either way from the router.
--      Such a round is "unknown", and is left out when uptime is worked out.
timeline AS (
	SELECT r.id, r.boot_id, r.uptime, r.at AS box_clock, r.synced, b.started, b.started + r.uptime AS t,
	       CASE WHEN r.internet_reply AND r.dns_failed THEN 'internet answered, dns failed'
	            WHEN r.internet_reply THEN 'internet answered'
	            WHEN r.link_down THEN 'link down'
	            WHEN r.no_route THEN 'no route'
	            WHEN r.sends_refused THEN 'network unreachable'
	            WHEN r.internet_timeout AND r.router_reply THEN 'router answered, internet silent'
	            WHEN r.internet_timeout AND r.router_timeout THEN 'router not reached'
	            ELSE 'unknown' END AS state,
	       lag(r.uptime) OVER start_up AS previous_uptime, lead(r.uptime) OVER start_up AS next_uptime
	FROM observed r JOIN boots b USING (boot_id)
	WINDOW start_up AS (PARTITION BY r.boot_id ORDER BY r.id)
),
-- Neighbouring rounds in the same state, as one stretch. Rounds are a minute
-- apart, so a step of more than 90 seconds means rounds are missing, and a
-- stretch never reaches across missing rounds or into another start-up. It
-- lasts until the next round begins, or to its own last round when none
-- follows.
stretches AS (
	SELECT boot_id, state, min(id) AS id, count(*) AS rounds, started,
	       min(uptime) AS began, max(CASE WHEN next_uptime - uptime <= 90 THEN next_uptime ELSE uptime END) AS ended
	FROM (SELECT *, sum(state IS NOT previous_state OR uptime - previous_uptime > 90) OVER (ORDER BY id) AS stretch
	      FROM (SELECT *, lag(state) OVER (PARTITION BY boot_id ORDER BY id) AS previous_state FROM timeline))
	GROUP BY stretch
)
`

func TestReasoning(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	clock := func(hms string) time.Time {
		at, err := time.Parse(time.RFC3339, "2026-12-01T"+hms+"Z")
		must(t, err)
		return at
	}
	// What the five packets to one address came to in a round.
	const (
		answered = "answered"
		silent   = "silent"   // sent, and none answered
		partial  = "partial"  // the second and fourth went unanswered
		noRoute  = "no route" // the kernel had no route to send them by
		notRun   = "not run"  // no socket could be opened
	)
	// round saves one round at the true time at, of a start-up that began at
	// started. The box's clock is slow by the amount given. An address with
	// no result is not pinged: with no route there is no router to ping.
	round := func(bootID string, started, at time.Time, synchronized bool, slow time.Duration, router, one, eight string) {
		t.Helper()
		r := Round{
			RoundStamp: RoundStamp{At: at.Add(-slow), ClockSynchronized: synchronized, BootID: bootID, UptimeUS: at.Sub(started).Microseconds(), Version: "test"},
			DurationUS: 4_000_000, ProbeCount: probesPerTarget, ProbeIntervalUS: probeInterval.Microseconds(), ProbeTimeoutUS: probeTimeout.Microseconds(),
			Network: &NetworkState{InterfaceStatus: ReadOK, LinkStatus: ReadOK, Carrier: new(true), CountersStatus: ReadOK, AddressStatus: ReadOK,
				RouteStatus: ReadOK, RouteOnWired: new(true), HasGateway: new(true)},
		}
		if router == "" { // the cable is out, and the route went with it
			r.Network.Carrier, r.Network.RouteStatus, r.Network.RouteOnWired, r.Network.HasGateway = new(false), ReadAbsent, nil, nil
		}
		for _, target := range []struct {
			role            TargetRole
			address, result string
		}{{TargetRouter, "192.168.0.1", router}, {TargetCloudflare, "1.1.1.1", one}, {TargetGoogle, "8.8.8.8", eight}} {
			for seq := 1; target.result != "" && seq <= probesPerTarget; seq++ {
				p := Probe{Role: target.role, Target: target.address, Sequence: seq, OffsetUS: int64(seq-1) * probeInterval.Microseconds()}
				switch {
				case target.result == answered, target.result == partial && seq%2 == 1:
					p.Outcome, p.RTTUS = ProbeReply, new(int64(300))
				case target.result == silent, target.result == partial:
					p.Outcome = ProbeTimeout
				case target.result == noRoute:
					p.Outcome, p.Error = ProbeSendError, ProbeErrNetworkUnreachable
				default:
					p.Outcome, p.Error = ProbeSocketError, ProbeErrPermission
				}
				r.Probes = append(r.Probes, p)
			}
		}
		must(t, saveRound(db, r))
	}

	// The first start-up, at 09:59:30, with the clock right throughout.
	first := clock("09:59:30")
	for at := clock("10:00:00"); !at.After(clock("11:29:00")); at = at.Add(time.Minute) {
		router, one, eight := answered, answered, answered
		switch hm := at.Format("15:04"); {
		case hm >= "10:30" && hm <= "10:41": // the internet is down for 12 minutes
			one, eight = silent, silent
		case hm >= "10:50" && hm <= "10:52": // no socket can be opened for 3 minutes
			router, one, eight = notRun, notRun, notRun
		case hm == "11:00": // one address loses two packets of five
			one = partial
		case hm == "11:05": // both miss, for a single round
			one, eight = silent, silent
		case hm >= "11:10" && hm <= "11:14": // the cable is out for 5 minutes
			router, one, eight = "", noRoute, noRoute
		case hm == "11:20" || hm == "11:25": // both miss, either side of missing rounds
			one, eight = silent, silent
		case hm >= "11:21" && hm <= "11:24": // no round is saved for 4 minutes
			continue
		}
		round("first", first, at, true, 0, router, one, eight)
	}
	// The power goes at about 11:29:40 and comes back at 11:40:00 with no
	// internet. The box's clock carries on from where it stopped, 10 minutes
	// 20 seconds slow. The power goes again at about 11:51 before the clock
	// is ever set.
	dark := clock("11:40:00")
	for at := clock("11:40:35"); !at.After(clock("11:50:35")); at = at.Add(time.Minute) {
		round("dark", dark, at, false, 10*time.Minute+20*time.Second, answered, silent, silent)
	}
	// The box starts again at 12:10:00, still with no internet and with its
	// clock now 29 minutes 20 seconds slow, until the internet and the time
	// server answer at 12:25:35.
	second := clock("12:10:00")
	for at := clock("12:10:35"); !at.After(clock("12:40:35")); at = at.Add(time.Minute) {
		if at.Before(clock("12:25:35")) {
			round("second", second, at, false, 29*time.Minute+20*time.Second, answered, silent, silent)
		} else {
			round("second", second, at, true, 0, answered, answered, answered)
		}
	}

	// A speed test in the first start-up, from 10:14:50 for 30 seconds: it is
	// under way when the 10:15 round begins.
	_, err := save(db, Scan{StartedAt: clock("10:14:50"), CompletedAt: clock("10:15:20"), Passed: true,
		ScanEvidence: ScanEvidence{ClockSynchronized: true, BootID: "first", UptimeUS: clock("10:14:50").Sub(first).Microseconds(), DurationUS: 30_000_000}})
	must(t, err)

	for _, c := range []struct {
		conclusion string
		query      string
		want       [][]any
	}{
		{
			// Between two start-ups whose clocks were set. A start-up in
			// between whose clock never was is known only by how long it ran.
			"when the box was off",
			`SELECT time(round(p.started + p.last_uptime), 'unixepoch'), time(round(b.started), 'unixepoch'),
			        round((b.started - p.started - p.last_uptime - unset.ran) / 60), unset.boots, round(unset.ran / 60)
			 FROM boots b
			 JOIN boots p ON p.first_id = (SELECT max(first_id) FROM boots WHERE first_id < b.first_id AND started IS NOT NULL)
			 JOIN (SELECT b.boot_id, count(x.boot_id) AS boots, coalesce(sum(x.last_uptime), 0) AS ran
			       FROM boots b LEFT JOIN boots x ON x.started IS NULL AND x.first_id < b.first_id
			            AND x.first_id > (SELECT max(first_id) FROM boots WHERE first_id < b.first_id AND started IS NOT NULL)
			       GROUP BY b.boot_id) unset USING (boot_id)
			 WHERE b.started IS NOT NULL`,
			// Last seen, started again, minutes off in all, start-ups in
			// between whose clock was never set, minutes those ran.
			[][]any{{"11:29:00", "12:10:00", 30.0, int64(1), 11.0}},
		},
		{
			"when the internet was out of reach for two rounds or more, and how far the pings got",
			`SELECT state, time(round(started + began), 'unixepoch'), time(round(started + ended), 'unixepoch'), rounds, ended - began, began < 120
			 FROM stretches WHERE state <> 'internet answered' AND rounds >= 2 ORDER BY id`,
			// What happened, from, until, rounds, seconds, whether it began as the box started.
			[][]any{
				{"router answered, internet silent", "10:30:00", "10:42:00", int64(12), 720.0, int64(0)},
				// Not an outage: nothing was measured.
				{"unknown", "10:50:00", "10:53:00", int64(3), 180.0, int64(0)},
				// The box's own reading: nobody else is blamed.
				{"link down", "11:10:00", "11:15:00", int64(5), 300.0, int64(0)},
				// The start-up whose clock was never set: how long, but not when.
				{"router answered, internet silent", nil, nil, int64(11), 600.0, int64(1)},
				// Began as the box started: the wait for the line to come back after the power cut.
				{"router answered, internet silent", "12:10:35", "12:25:35", int64(15), 900.0, int64(1)},
			},
		},
		{
			// 11:20 and 11:25 are not one outage: the rounds between them are missing.
			"single rounds that missed, which are not claimed as outages",
			`SELECT state, time(round(started + began), 'unixepoch'), ended - began FROM stretches WHERE state <> 'internet answered' AND rounds = 1 ORDER BY id`,
			[][]any{
				{"router answered, internet silent", "11:05:00", 60.0},
				{"router answered, internet silent", "11:20:00", 0.0},
				{"router answered, internet silent", "11:25:00", 60.0},
			},
		},
		{
			"when the box was running and saved no round, which says nothing about the internet",
			`SELECT boot_id, time(round(started + previous_uptime), 'unixepoch'), time(round(t), 'unixepoch'), uptime - previous_uptime
			 FROM timeline WHERE uptime - previous_uptime > 90 ORDER BY id`,
			[][]any{{"first", "11:20:00", "11:25:00", 300.0}}, // the last round before, the first after, seconds
		},
		{
			"the true time of the first round of each start-up saved before the clock was set",
			`SELECT boot_id, time(box_clock), time(round(t), 'unixepoch'), uptime FROM timeline
			 WHERE id IN (SELECT min(id) FROM timeline WHERE synced = 0 GROUP BY boot_id) ORDER BY id`,
			// The start-up, the box's clock, the true time, seconds since start-up.
			[][]any{
				{"dark", "11:30:15", nil, 35.0}, // its clock was never set, so there is no true time
				{"second", "11:41:15", "12:10:35", 35.0},
			},
		},
		{
			// Of the 128 rounds, 3 established nothing and are left out. The
			// 5 with the cable out are kept: the box had no connection then.
			"how much of the time the internet answered, of the rounds that established anything",
			`SELECT count(*), sum(state <> 'unknown'), sum(state = 'internet answered'),
			        round(100.0 * sum(state = 'internet answered') / sum(state <> 'unknown'), 2) FROM timeline`,
			[][]any{{int64(128), int64(125), int64(79), 63.2}},
		},
		{
			// A packet the kernel refused, or that had no socket, was never
			// sent: it is not counted as sent, and is not loss.
			"how many packets each address was sent, how many it left unanswered, and how many never left the box",
			`SELECT role, sum(outcome IN ('reply', 'timeout')), sum(outcome = 'timeout'), sum(outcome IN ('send_error', 'socket_error'))
			 FROM pings GROUP BY role ORDER BY role`,
			[][]any{
				{"1.1.1.1", int64(600), int64(207), int64(40)},
				{"8.8.8.8", int64(600), int64(205), int64(40)},
				{"router", int64(600), int64(0), int64(15)},
			},
		},
		{
			// Not an outage: the address answered in that round.
			"rounds that lost some of an address's packets and not all",
			`SELECT time(r.at), p.role, sum(p.outcome = 'timeout'), count(*)
			 FROM pings p JOIN rounds r ON r.id = p.round_id
			 GROUP BY p.round_id, p.role HAVING sum(p.outcome = 'timeout') BETWEEN 1 AND count(*) - 1`,
			[][]any{{"11:00:00", "1.1.1.1", int64(2), int64(5)}},
		},
		{
			// The link's own reading, where the pings alone say only that
			// the router was not reached.
			"when the cable was out, and what the pings came to then",
			`SELECT time(min(r.at)), time(max(r.at)), count(*), group_concat(DISTINCT t.state)
			 FROM network_state n JOIN rounds r ON r.id = n.round_id JOIN timeline t ON t.id = r.id
			 WHERE n.link_status = 'ok' AND n.carrier = 0`,
			[][]any{{"11:10:00", "11:14:00", int64(5), "link down"}},
		},
		{
			// Placed by time since start-up, which holds whatever the clock
			// said. Such a round is not part of an idle baseline.
			"rounds that ran while a speed test was under way",
			`SELECT time(r.at), (r.uptime_us - s.uptime_us) / 1e6
			 FROM rounds r JOIN scans s ON s.boot_id = r.boot_id
			  AND r.uptime_us < s.uptime_us + s.duration_us AND r.uptime_us + r.duration_us > s.uptime_us`,
			[][]any{{"10:15:00", 10.0}}, // the round, and seconds into the test
		},
	} {
		if got := readRows(t, db, reasoning+c.query); !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s:\n got  %v\n want %v", c.conclusion, got, c.want)
		}
	}
}

// A round's lookups beside its pings separate a DNS outage (the addresses
// answer, both lookups fail) from an internet outage, and a resolver that
// answered "no such name" at once from one that never answered.
func TestReasoningDNS(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	started := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	saveAt := func(min int, internetOK bool, dns LookupOutcome) {
		t.Helper()
		r := Round{RoundStamp: RoundStamp{At: started.Add(time.Duration(min) * time.Minute), ClockSynchronized: true, BootID: "boot1", UptimeUS: int64(min) * 60_000_000, Version: "test"}}
		r.Probes = append(r.Probes, Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: 1, Outcome: ProbeReply, RTTUS: new(int64(300))})
		for _, role := range []TargetRole{TargetCloudflare, TargetGoogle} {
			p := Probe{Role: role, Target: string(role), Sequence: 1, Outcome: ProbeTimeout}
			if internetOK {
				p.Outcome, p.RTTUS = ProbeReply, new(int64(5000))
			}
			r.Probes = append(r.Probes, p)
		}
		for _, name := range []string{"cloudflare.com", "google.com"} {
			l := Lookup{Name: name, Nameservers: "192.168.0.1", Outcome: dns}
			switch dns {
			case LookupResolved:
				l.DurationUS, l.AddressCount = 4_000, new(2)
			case LookupNotFound:
				l.DurationUS = 3_000 // a failure, and a quick one
			default:
				l.DurationUS = 2_000_000
			}
			r.Lookups = append(r.Lookups, l)
		}
		must(t, saveRound(db, r))
	}

	saveAt(1, true, LookupResolved)
	saveAt(2, true, LookupTimeout)  // DNS down while IP connectivity still works
	saveAt(3, false, LookupTimeout) // whole internet down
	saveAt(4, true, LookupNotFound) // the resolver answers, and wrongly

	got := readRows(t, db, `
		SELECT r.uptime_us / 1e6,
		       CASE WHEN p.internet = 1 AND d.resolved = 1 THEN 'internet and dns answered'
		            WHEN p.internet = 1 THEN 'internet answered, dns failed'
		            ELSE 'internet silent' END AS state,
		       d.outcomes, d.slowest_us
		FROM rounds r
		JOIN (SELECT round_id, max(role <> 'router' AND outcome = 'reply') AS internet FROM pings GROUP BY round_id) p ON p.round_id = r.id
		JOIN (SELECT round_id, max(outcome = 'resolved') AS resolved, group_concat(DISTINCT outcome) AS outcomes, max(duration_us) AS slowest_us
		      FROM dns_lookups GROUP BY round_id) d ON d.round_id = r.id
		ORDER BY r.id`)
	want := [][]any{
		{60.0, "internet and dns answered", "resolved", int64(4_000)},
		{120.0, "internet answered, dns failed", "timeout", int64(2_000_000)},
		{180.0, "internet silent", "timeout", int64(2_000_000)},
		{240.0, "internet answered, dns failed", "not_found", int64(3_000)},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("dns reasoning:\n got  %v\n want %v", got, want)
	}
}

// Each round's state is the first row of the table in the reasoning that
// holds, and only a round that established nothing is left out of uptime.
// The resident's report in apps/web follows the same table.
func TestReasoningStates(t *testing.T) {
	const (
		reply       = "reply"
		timeout     = "timeout"
		unreachable = "network unreachable" // refused: no way to send it
		noHost      = "host unreachable"    // refused: no way to that address
		denied      = "permission"          // refused: not allowed
		noSocket    = "no socket"
	)
	probe := func(role TargetRole, seq int, result string) Probe {
		p := Probe{Role: role, Target: "192.0.2.1", Sequence: seq}
		switch result {
		case reply:
			p.Outcome, p.RTTUS = ProbeReply, new(int64(300))
		case timeout:
			p.Outcome = ProbeTimeout
		case unreachable:
			p.Outcome, p.Error = ProbeSendError, ProbeErrNetworkUnreachable
		case noHost:
			p.Outcome, p.Error = ProbeSendError, ProbeErrHostUnreachable
		case denied:
			p.Outcome, p.Error = ProbeSendError, ProbeErrPermission
		default:
			p.Outcome, p.Error = ProbeSocketError, ProbeErrOther
		}
		return p
	}
	// A network reading: the link, and the default route.
	type reading struct {
		link    ReadStatus
		carrier *bool
		route   ReadStatus
		onWired *bool
	}
	up := &reading{ReadOK, new(true), ReadOK, new(true)}
	type observation struct {
		name     string
		router   []string // what each packet to the router came to; none when it was not pinged
		internet []string // what each packet to each internet address came to
		lookups  []LookupOutcome
		network  *reading
		want     string
	}
	save := func(t *testing.T, db *sql.DB, minute int, o observation) {
		t.Helper()
		r := Round{RoundStamp: RoundStamp{At: time.Date(2026, 12, 1, 10, minute, 0, 0, time.UTC), ClockSynchronized: true, BootID: "boot", UptimeUS: int64(minute+1) * 60_000_000}}
		for i, result := range o.router {
			r.Probes = append(r.Probes, probe(TargetRouter, i+1, result))
		}
		for _, role := range []TargetRole{TargetCloudflare, TargetGoogle} {
			for i, result := range o.internet {
				r.Probes = append(r.Probes, probe(role, i+1, result))
			}
		}
		for i, outcome := range o.lookups {
			r.Lookups = append(r.Lookups, Lookup{Name: []string{"cloudflare.com", "google.com"}[i], Outcome: outcome})
		}
		if n := o.network; n != nil {
			r.Network = &NetworkState{InterfaceStatus: ReadOK, LinkStatus: n.link, Carrier: n.carrier, CountersStatus: ReadOK, AddressStatus: ReadOK, RouteStatus: n.route, RouteOnWired: n.onWired}
		}
		must(t, saveRound(db, r))
	}
	states := func(t *testing.T, db *sql.DB) []string {
		t.Helper()
		var got []string
		for _, row := range readRows(t, db, reasoning+`SELECT state FROM timeline ORDER BY id`) {
			got = append(got, row[0].(string))
		}
		return got
	}
	uptime := func(t *testing.T, db *sql.DB) []any {
		t.Helper()
		return readRows(t, db, reasoning+`SELECT count(*), sum(state <> 'unknown'), sum(state = 'internet answered'),
			round(100.0 * sum(state = 'internet answered') / sum(state <> 'unknown'), 2) FROM timeline`)[0]
	}

	// Five minutes up, then five with no route: the box was running and had
	// no connection, so that is half the time, not all of it.
	t.Run("no route counts against uptime", func(t *testing.T) {
		db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
		for minute := range 10 {
			o := observation{router: []string{reply}, internet: []string{reply}, network: up}
			if minute >= 5 {
				o = observation{internet: []string{unreachable, unreachable}, network: &reading{ReadOK, new(true), ReadAbsent, nil}}
			}
			save(t, db, minute, o)
		}
		want := []string{"internet answered", "internet answered", "internet answered", "internet answered", "internet answered",
			"no route", "no route", "no route", "no route", "no route"}
		if got := states(t, db); !reflect.DeepEqual(got, want) {
			t.Errorf("states:\n got  %v\n want %v", got, want)
		}
		if got, want := uptime(t, db), []any{int64(10), int64(10), int64(5), 50.0}; !reflect.DeepEqual(got, want) {
			t.Errorf("rounds, counted, up, percent: %v, want %v", got, want)
		}
	})

	t.Run("every row of the table", func(t *testing.T) {
		db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
		down := &reading{ReadOK, new(false), ReadOK, new(true)}
		observations := []observation{
			// A reply wins over everything else the round says.
			{"one reply among lost packets", []string{timeout}, []string{timeout, reply, timeout}, nil, up, "internet answered"},
			{"a reply though the cable reads out", nil, []string{unreachable, reply}, nil, &reading{ReadOK, new(false), ReadAbsent, nil}, "internet answered"},
			{"a reply with every lookup failed", []string{reply}, []string{reply}, []LookupOutcome{LookupTimeout, LookupNotFound}, up, "internet answered, dns failed"},
			{"a reply with one lookup failed", []string{reply}, []string{reply}, []LookupOutcome{LookupTimeout, LookupResolved}, up, "internet answered"},
			{"a reply with a lookup of unknown outcome", []string{reply}, []string{reply}, []LookupOutcome{LookupTimeout, LookupUnknown}, up, "internet answered"},

			// The box's own connection, which blames nobody.
			{"cable out, route gone", nil, []string{unreachable}, nil, &reading{ReadOK, new(false), ReadAbsent, nil}, "link down"},
			{"cable out, route kept, packets unanswered", []string{timeout}, []string{timeout}, nil, down, "link down"},
			{"cable out, whether the route is wired not read", []string{timeout}, []string{timeout}, nil, &reading{ReadOK, new(false), ReadOK, nil}, "link down"},
			{"cable out, route unread", nil, []string{unreachable}, nil, &reading{ReadOK, new(false), ReadError, nil}, "link down"},
			{"no route, cable in", nil, []string{unreachable}, nil, &reading{ReadOK, new(true), ReadAbsent, nil}, "no route"},
			{"no route, link unread", nil, []string{unreachable}, nil, &reading{ReadError, nil, ReadAbsent, nil}, "no route"},
			{"every packet refused, nothing else read wrong", nil, []string{unreachable, noHost}, nil, up, "network unreachable"},
			{"every packet refused, route unread", nil, []string{noHost}, nil, &reading{ReadOK, new(true), ReadError, nil}, "network unreachable"},
			{"every packet refused, no reading at all", nil, []string{unreachable}, nil, nil, "network unreachable"},

			// The cable out matters only if it is how the box gets out.
			{"cable out, route by another interface, internet silent", []string{reply}, []string{timeout}, nil, &reading{ReadOK, new(false), ReadOK, new(false)}, "router answered, internet silent"},
			{"cable out, route by another interface, internet up", []string{reply}, []string{reply}, nil, &reading{ReadOK, new(false), ReadOK, new(false)}, "internet answered"},

			// Blame needs a packet that was sent and went unanswered.
			{"internet silent, router answers", []string{reply, timeout}, []string{timeout}, nil, up, "router answered, internet silent"},
			{"internet silent, router silent", []string{timeout}, []string{timeout}, nil, up, "router not reached"},
			{"some refused, some unanswered, router answers", []string{reply}, []string{unreachable, timeout}, nil, up, "router answered, internet silent"},

			// Rounds that established nothing.
			{"internet silent, no router to ping", nil, []string{timeout}, nil, up, "unknown"},
			{"internet silent, router packet refused", []string{unreachable}, []string{timeout}, nil, up, "unknown"},
			{"internet silent, router packet not allowed", []string{denied}, []string{timeout}, nil, up, "unknown"},
			{"refused for want of a route and for want of permission", []string{reply}, []string{unreachable, denied}, nil, up, "unknown"},
			{"not allowed to send", nil, []string{denied}, nil, up, "unknown"},
			{"no socket", []string{noSocket}, []string{noSocket}, nil, up, "unknown"},
			{"router answers, internet packets had no socket", []string{reply}, []string{noSocket}, nil, up, "unknown"},
			{"only the router was pinged, and it was refused", []string{unreachable}, nil, nil, up, "unknown"},
			{"no packets at all", nil, nil, nil, up, "unknown"},
			{"no packets and no reading", nil, nil, nil, nil, "unknown"},
		}
		var want []string
		for minute, o := range observations {
			save(t, db, minute, o)
			want = append(want, o.want)
		}
		got := states(t, db)
		for i, o := range observations {
			if got[i] != o.want {
				t.Errorf("%s: %q, want %q", o.name, got[i], o.want)
			}
		}
		if len(got) != len(want) {
			t.Fatalf("%d states for %d rounds", len(got), len(want))
		}
		// 29 rounds: 10 established nothing. Of the other 19, 5 are up; the
		// one whose lookups all failed is counted, and is not up.
		if got, want := uptime(t, db), []any{int64(29), int64(19), int64(5), 26.32}; !reflect.DeepEqual(got, want) {
			t.Errorf("rounds, counted, up, percent: %v, want %v", got, want)
		}
	})

	// With nothing established there is no figure, not a hundred or a zero.
	t.Run("nothing established", func(t *testing.T) {
		db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
		save(t, db, 0, observation{internet: []string{denied}, network: up})
		if got, want := uptime(t, db), []any{int64(1), int64(0), int64(0), nil}; !reflect.DeepEqual(got, want) {
			t.Errorf("rounds, counted, up, percent: %v, want %v", got, want)
		}
	})
}
