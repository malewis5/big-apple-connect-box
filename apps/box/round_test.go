package main

import (
	"context"
	"path/filepath"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

func TestReadStamp(t *testing.T) {
	h := piHost()
	at := h.now
	got, err := readStamp(h)
	want := RoundStamp{At: at, ClockSynchronized: true, BootID: testBootID, UptimeUS: 57630620000, Version: version}
	if err != nil || got != want || !slices.Equal(h.calls, []string{"read " + synchronizedPath, "clock", "read " + bootIDPath, "read " + uptimePath}) {
		t.Fatalf("stamp %+v err %v calls %v", got, err, h.calls)
	}
	delete(h.files, synchronizedPath)
	h.files[uptimePath] = "1.000001 0"
	got, err = readStamp(h)
	if err != nil || got.ClockSynchronized || got.UptimeUS != 1000001 {
		t.Fatalf("stamp %+v err %v", got, err)
	}
	for _, bad := range []string{"", ".5", "1.", "1.2345678", "nan", "-0.1", "9223372036855"} {
		h.files[uptimePath] = bad
		if _, err := readStamp(h); err == nil {
			t.Errorf("accepted invalid uptime %q", bad)
		}
	}
}

func TestRunPingsUnavailable(t *testing.T) {
	for _, missing := range []string{bootIDPath, uptimePath, "database"} {
		h := piHost()
		dir := t.TempDir()
		if missing == "database" {
			dir = filepath.Join(dir, "missing")
		} else {
			delete(h.files, missing)
		}
		if err := runPings(dir, h); err == nil || len(h.pinged) != 0 {
			t.Fatalf("without %s: err %v pings %v", missing, err, h.pinged)
		}
	}
}

func (h outageHost) Lookup(ctx context.Context, name string) ([]string, time.Duration, error) {
	start := time.Now()
	<-ctx.Done()
	return nil, time.Since(start), ctx.Err()
}

func (outageHost) HTTPS(ctx context.Context, target httpsTarget) HTTPSCheck {
	start := time.Now()
	<-ctx.Done()
	return HTTPSCheck{Target: target.name, DurationUS: time.Since(start).Microseconds(), FailureStage: new("dns"), TimedOut: true}
}

func TestCollectRoundOutage(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := outageHost{piHost()}
		stamp, err := readStamp(h)
		if err != nil {
			t.Fatal(err)
		}
		r := collectRound(h, stamp)
		if r.DurationUS != 4000000 || r.ProbeCount != 5 || r.ProbeIntervalUS != 500000 || r.ProbeTimeoutUS != 2000000 || len(r.Probes) != 15 || len(r.Lookups) != 2 || r.Network == nil || r.Device == nil {
			t.Fatalf("round %+v", r)
		}
		if len(r.HTTPS) != 2 || r.HTTPS[0].Target != "cloudflare" || r.HTTPS[1].Target != "google" {
			t.Fatalf("missing HTTPS checks: %+v", r.HTTPS)
		}
		for _, c := range r.HTTPS {
			if c.OffsetUS != 0 || c.DurationUS != 4_000_000 || !c.TimedOut {
				t.Errorf("HTTPS did not run alongside pings: %+v", c)
			}
		}
		for i, l := range r.Lookups {
			if l.Outcome != LookupTimeout || l.OffsetUS != int64(i)*2000000 || l.DurationUS != 2000000 {
				t.Errorf("lookup %d: %+v", i, l)
			}
		}
	})
}

func TestRunPings(t *testing.T) {
	h := piHost()
	dir := t.TempDir()
	path := monthlyPath(dir, h.now)
	h.pings = map[string]error{"1.1.1.1": errTimeout, "8.8.8.8": errNoRoute}
	h.lookups["google.com"] = fakeLookup{err: context.DeadlineExceeded, elapsed: 2 * time.Second}
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for query, want := range map[string]int{
		`SELECT count(*) FROM https_checks WHERE status=204 AND failure_stage IS NULL AND ttfb_us=18000`:             2,
		`SELECT count(*) FROM rounds WHERE uptime_us=57630620000 AND probe_count=5`:                                  1,
		`SELECT count(*) FROM pings WHERE outcome='reply' AND rtt_us=283`:                                            5,
		`SELECT count(*) FROM pings WHERE outcome='timeout' AND error IS NULL AND rtt_us IS NULL`:                    5,
		`SELECT count(*) FROM pings WHERE outcome='send_error' AND error='network_unreachable' AND rtt_us IS NULL`:   5,
		`SELECT count(*) FROM dns_lookups WHERE outcome='timeout' AND duration_us=2000000 AND address_count IS NULL`: 1,
		`SELECT count(*) FROM dns_lookups WHERE outcome='resolved' AND duration_us=4200 AND address_count=1`:         1,
	} {
		var got int
		if err := db.QueryRow(query).Scan(&got); err != nil || got != want {
			t.Errorf("%s: got %d, want %d; err %v", query, got, want, err)
		}
	}
}
