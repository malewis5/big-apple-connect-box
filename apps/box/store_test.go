package main

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func checkMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	must(t, err)
	if got := info.Mode().Perm(); got != want {
		t.Errorf("%s: mode %04o, want %04o", path, got, want)
	}
}

// gone fails the test unless nothing is at path.
func gone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("%s should not exist: %v", path, err)
	}
}

// writeFiles writes data to each name in dir with mode.
func writeFiles(t *testing.T, dir string, data []byte, mode os.FileMode, names ...string) {
	t.Helper()
	for _, name := range names {
		must(t, os.WriteFile(filepath.Join(dir, name), data, mode))
	}
}

// testDB opens the database at path, and closes it when the test ends.
func testDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := openDB(path)
	must(t, err)
	t.Cleanup(func() { db.Close() })
	return db
}

// readScans returns every column of every scan, in the table's column order.
func readScans(t *testing.T, db *sql.DB) [][]any {
	t.Helper()
	return readRows(t, db, `SELECT * FROM scans ORDER BY id`)
}

// readRows returns every value of every row a query returns.
func readRows(t *testing.T, db *sql.DB, query string) [][]any {
	t.Helper()
	rows, err := db.Query(query)
	must(t, err)
	defer rows.Close()
	columns, err := rows.Columns()
	must(t, err)

	var scans [][]any
	for rows.Next() {
		values := make([]any, len(columns))
		pointers := make([]any, len(columns))
		for i := range values {
			pointers[i] = &values[i]
		}
		must(t, rows.Scan(pointers...))
		scans = append(scans, values)
	}
	must(t, rows.Err())
	return scans
}

// Opening an existing database keeps its scans.
func TestOpenExisting(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	for i := range 2 {
		db, err := openDB(path)
		must(t, err)
		_, err = save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now()})
		must(t, err)
		if n := len(readScans(t, db)); n != i+1 {
			t.Errorf("open %d: %d scans, want %d", i+1, n, i+1)
		}
		db.Close()
	}
}

// A database from before rounds were stored whole is refused, by a save
// and by the check before a measurement, and nothing in it is changed.
func TestEarlierSchemaIsRefused(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	old, err := sql.Open("sqlite", path)
	must(t, err)
	_, err = old.Exec(`
		CREATE TABLE pings (id INTEGER PRIMARY KEY, at TEXT NOT NULL, target TEXT NOT NULL, received INTEGER NOT NULL) STRICT;
		INSERT INTO pings (at, target, received) VALUES ('2026-12-10T14:00:00.000Z', '1.1.1.1', 1);`)
	must(t, err)
	must(t, old.Close())

	if _, err := openDB(path); !errors.Is(err, errEarlierSchema) {
		t.Fatalf("open: %v, want %v", err, errEarlierSchema)
	}
	if _, err := checkDatabase(dir, at, true); !errors.Is(err, errEarlierSchema) {
		t.Fatalf("check: %v, want %v", err, errEarlierSchema)
	}
	old, err = sql.Open("sqlite", path)
	must(t, err)
	defer old.Close()
	want := [][]any{{"pings"}}
	if got := readRows(t, old, `SELECT name FROM sqlite_schema WHERE type = 'table'`); !reflect.DeepEqual(got, want) {
		t.Errorf("tables after refusal: %v, want %v", got, want)
	}
	if got := readRows(t, old, `SELECT count(*) FROM pings`); !reflect.DeepEqual(got, [][]any{{int64(1)}}) {
		t.Errorf("earlier pings: %v, want the one row", got)
	}
}

// A scan and a round of pings can finish at the same moment. A save that
// finds the database busy waits for it instead of failing.
func TestSaveWhileBusy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := testDB(t, path)
	other := testDB(t, path)

	for _, c := range []struct {
		name string
		save func() error
	}{
		{"a scan", func() error { _, err := save(db, fullScan()); return err }},
		{"a round of pings", func() error { return saveRound(db, fullRound()) }},
	} {
		// The other program is partway through saving.
		busy, err := other.Begin()
		must(t, err)
		_, err = busy.Exec(`INSERT INTO rounds (at, clock_synchronized, boot_id, uptime_us, version, duration_us, probe_count, probe_interval_us, probe_timeout_us)
			VALUES ('', 0, 'other', 0, '', 0, 0, 0, 0)`)
		must(t, err)
		released := make(chan error, 1)
		go func() {
			time.Sleep(300 * time.Millisecond)
			released <- busy.Commit()
		}()

		if err := c.save(); err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
		must(t, <-released)
	}
	if scans, rounds := len(readScans(t, db)), len(readRows(t, db, `SELECT id FROM rounds WHERE boot_id <> 'other'`)); scans != 1 || rounds != 1 {
		t.Errorf("%d scans and %d rounds saved, want 1 of each", scans, rounds)
	}
}

// count returns how many rows each table holds, in the order given.
func count(t *testing.T, db *sql.DB, tables ...string) []int {
	t.Helper()
	var counts []int
	for _, table := range tables {
		var n int
		must(t, db.QueryRow(`SELECT count(*) FROM `+table).Scan(&n))
		counts = append(counts, n)
	}
	return counts
}

// A round is saved whole or not at all, so that no round is ever short of
// a ping, a DNS lookup or a reading that was made. The same goes for a scan.
func TestSaveAllOrNone(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	roundTables := []string{"rounds", "pings", "dns_lookups", "https_checks", "network_state", "device_health"}
	scanTables := []string{"scans", "scan_phases", "scan_samples", "latency_probes", "network_state"}

	for name, spoil := range map[string]func(*Round){
		// Every child that comes last, refused by its table.
		"a ping with no sequence":       func(r *Round) { r.Probes[len(r.Probes)-1].Sequence = 0 },
		"a round-trip time on no reply": func(r *Round) { r.Probes[1].RTTUS = new(int64(5)) },
		"a ping that says nothing":      func(r *Round) { r.Probes[0].Outcome = "" },
		"two pings with one sequence":   func(r *Round) { r.Probes[1].Sequence = 1 },
		"duplicate HTTPS target":        func(r *Round) { r.HTTPS[1].Target = r.HTTPS[0].Target },
		"invalid HTTPS target":          func(r *Round) { r.HTTPS[1].Target = "private" },
		"a lookup that says nothing":    func(r *Round) { r.Lookups[1].Outcome = "" },
		"a network reading unsaid":      func(r *Round) { r.Network.RouteStatus = "" },
		"a device reading unsaid":       func(r *Round) { r.Device.PowerStatus = "" },
		"more pings than a round holds": func(r *Round) { r.Probes = make([]Probe, maxProbesPerRound+1) },
		"more lookups than it holds":    func(r *Round) { r.Lookups = make([]Lookup, maxLookupsPerRound+1) },
	} {
		r := fullRound()
		spoil(&r)
		if err := saveRound(db, r); err == nil {
			t.Errorf("%s: no error, want one", name)
		}
		if got := count(t, db, roundTables...); !reflect.DeepEqual(got, []int{0, 0, 0, 0, 0, 0}) {
			t.Errorf("%s: saved %v rows of %v, want none", name, got, roundTables)
		}
	}

	for name, spoil := range map[string]func(*Scan){
		"two phases of one direction":   func(s *Scan) { s.Phases[1].Direction = DirectionDownload },
		"two samples with one sequence": func(s *Scan) { s.Samples[1].Sequence = 1 },
		"a latency ping in no phase":    func(s *Scan) { s.Latency[len(s.Latency)-1].Phase = "" },
		"a network reading unsaid":      func(s *Scan) { s.Network.LinkStatus = "" },
		"more samples than a scan holds": func(s *Scan) {
			s.Samples = make([]ScanSample, maxSamplesPerScan+1)
		},
		"more latency pings than it holds": func(s *Scan) {
			s.Latency = make([]LatencyProbe, maxLatencyProbesPerScan+1)
		},
	} {
		s := fullScan()
		spoil(&s)
		if _, err := save(db, s); err == nil {
			t.Errorf("%s: no error, want one", name)
		}
		if got := count(t, db, scanTables...); !reflect.DeepEqual(got, []int{0, 0, 0, 0, 0}) {
			t.Errorf("%s: saved %v rows of %v, want none", name, got, scanTables)
		}
	}

	// The bounds themselves are allowed.
	r := Round{}
	for i := range maxProbesPerRound {
		r.Probes = append(r.Probes, Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: i + 1, Outcome: ProbeTimeout})
	}
	must(t, saveRound(db, r))
	s := Scan{StartedAt: time.Now(), CompletedAt: time.Now()}
	for i := range maxSamplesPerScan {
		s.Samples = append(s.Samples, ScanSample{Direction: DirectionDownload, Source: SourceClient, Sequence: i + 1})
	}
	for i := range maxLatencyProbesPerScan {
		s.Latency = append(s.Latency, LatencyProbe{Phase: LatencyDownload, Probe: Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: i + 1, Outcome: ProbeTimeout}})
	}
	_, err := save(db, s)
	must(t, err)
}

// A child cannot be saved without its parent, or under two.
func TestChildrenNeedOneParent(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	must(t, saveRound(db, Round{}))
	_, err := save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now()})
	must(t, err)
	state := `offset_us, interface_status, link_status, counters_status, address_status, route_status) VALUES (`
	for name, insert := range map[string]string{
		"a ping of no round":                `INSERT INTO pings (round_id, role, seq, target, offset_us, outcome) VALUES (99, 'router', 1, '', 0, 'timeout')`,
		"a sample of no scan":               `INSERT INTO scan_samples (scan_id, direction, seq, source, offset_us) VALUES (99, 'upload', 1, 'client', 0)`,
		"a network reading of no parent":    `INSERT INTO network_state (` + state + `0, 'ok', 'ok', 'ok', 'ok', 'ok')`,
		"a network reading of two parents":  `INSERT INTO network_state (round_id, scan_id, ` + state + `1, 1, 0, 'ok', 'ok', 'ok', 'ok', 'ok')`,
		"a parent deleted from under a row": `DELETE FROM rounds WHERE id IN (SELECT round_id FROM pings)`,
	} {
		if name == "a parent deleted from under a row" {
			must(t, saveRound(db, fullRound()))
		}
		if _, err := db.Exec(insert); err == nil {
			t.Errorf("%s: no error, want one", name)
		}
	}
}

func TestMonthlyWAL(t *testing.T) {
	at := time.Date(2027, 4, 30, 23, 30, 0, 0, time.FixedZone("EDT", -4*3600))
	path := monthlyPath(t.TempDir(), at)
	if filepath.Base(path) != "scans-2027-05.db" {
		t.Fatal(path)
	}
	db := testDB(t, path)
	// Check two different connections. synchronous is a connection setting.
	for range 2 {
		c, err := db.Conn(t.Context())
		must(t, err)
		defer c.Close()
		var journal string
		var sync int
		if err = c.QueryRowContext(t.Context(), `PRAGMA journal_mode`).Scan(&journal); err != nil || journal != "wal" {
			t.Fatalf("journal %q: %v", journal, err)
		}
		if err = c.QueryRowContext(t.Context(), `PRAGMA synchronous`).Scan(&sync); err != nil || sync != 1 {
			t.Fatalf("synchronous %d: %v", sync, err)
		}
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		checkMode(t, path+suffix, 0600)
	}
}

func TestMonthlyRetention(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 3, 31, 23, 0, 0, 0, time.UTC)
	expired := []string{"scans-2026-02.db", "scans-2026-02.db-wal", "scans-2026-02.db-shm", "scans-2025-12.db-wal"}
	kept := []string{"scans-2026-03.db", "scans-2027-03.db", "scans-2028-01.db", "scans-2020-13.db", "scans.db", "scans-2020-01.db.bak"}
	// A full year of newer monthly databases makes February eligible for deletion.
	for i := 1; i < 12; i++ {
		kept = append(kept, fmt.Sprintf("scans-%s.db", time.Date(now.Year(), now.Month()-time.Month(i), 1, 0, 0, 0, 0, time.UTC).Format(monthFormat)))
	}
	writeFiles(t, dir, nil, 0600, slices.Concat(expired, kept)...)
	// Nothing goes before the clock is synchronized.
	must(t, pruneMonths(dir, now, false))
	for _, name := range expired {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
	must(t, pruneMonths(dir, now, true))
	for _, name := range expired {
		gone(t, filepath.Join(dir, name))
	}
	for _, name := range kept {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
}
