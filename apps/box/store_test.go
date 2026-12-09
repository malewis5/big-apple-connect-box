package main

import (
	"database/sql"
	"errors"
	"fmt"
	"math"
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

// Every column is read back, each with a different value, so a column saved
// under the wrong name shows up.
func TestSave(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	// A time outside UTC is stored as UTC.
	started := time.Date(2026, 11, 19, 10, 4, 5, 123_000_000, time.FixedZone("EST", -5*60*60))
	passed := Scan{
		StartedAt:              started,
		CompletedAt:            started.Add(21 * time.Second),
		Version:                "5d607fc5af54",
		Passed:                 true,
		ServerFQDN:             text("ndt-mlab1-lga05.mlab-oti.measurement-lab.org"),
		ServerIP:               text("198.51.100.7"),
		ClientIP:               text("203.0.113.5"),
		DownloadUUID:           text("dl-uuid"),
		DownloadThroughput:     new(93.5),
		DownloadLatency:        new(12.5),
		DownloadRetransmission: new(0.25),
		UploadUUID:             text("ul-uuid"),
		UploadThroughput:       new(21.25),
		UploadLatency:          new(15.75),
		Interface:              text("eth0"),
		Type:                   text("ethernet"),
		SpeedMbps:              new(1000),
	}
	failed := Scan{
		StartedAt:   started,
		CompletedAt: started,
		Version:     "5d607fc5af54+dirty",
		Error:       "download: no route to host\nupload: no route to host",
	}
	for _, scan := range []Scan{passed, failed} {
		_, err := save(db, scan)
		must(t, err)
	}

	want := [][]any{
		{
			int64(1), "2026-11-19T15:04:05.123Z", "2026-11-19T15:04:26.123Z",
			"5d607fc5af54", int64(1), nil, // a scan that passed has no error
			"ndt-mlab1-lga05.mlab-oti.measurement-lab.org", "198.51.100.7", "203.0.113.5",
			"dl-uuid", 93.5, 12.5, 0.25,
			"ul-uuid", 21.25, 15.75,
			"eth0", "ethernet", int64(1000),
		},
		// A failed scan is still saved, with why it failed, and NULL where
		// M-Lab returned nothing.
		{
			int64(2), "2026-11-19T15:04:05.123Z", "2026-11-19T15:04:05.123Z",
			"5d607fc5af54+dirty", int64(0), "download: no route to host\nupload: no route to host",
			nil, nil, nil, nil, nil, nil, nil, nil, nil, nil,
			nil, nil, nil,
		},
	}
	if got := readScans(t, db); !reflect.DeepEqual(got, want) {
		t.Errorf("scans:\n got  %v\n want %v", got, want)
	}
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

// Every column of a round is read back as it was saved: a reply as its
// round-trip time, and a ping with no reply as what ping printed.
func TestSavePings(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	// A time outside UTC is stored as UTC.
	round := Ping{
		At:                time.Date(2026, 11, 20, 10, 41, 0, 12_000_000, time.FixedZone("EST", -5*60*60)),
		ClockSynchronized: true,
		BootID:            "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578",
		Uptime:            57630.62,
		Version:           "cc63008199f7",
	}
	router, internet := round, round
	router.Target, router.Received, router.RTT = "192.168.0.1", 1, new(0.283)
	internet.Target, internet.Output = "1.1.1.1", "1 packets transmitted, 0 received, 100% packet loss, time 0ms"
	// A later round, before the clock was set.
	unset := Ping{At: round.At.Add(time.Minute), BootID: "7c1e", Uptime: 48.25, Version: "cc63008199f7", Target: "8.8.8.8", Output: "ping: connect: Network is unreachable"}

	must(t, saveRound(db, []Ping{router, internet}, nil))
	must(t, saveRound(db, []Ping{unset}, nil))

	want := [][]any{
		{int64(1), "2026-11-20T15:41:00.012Z", int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", 57630.62, "cc63008199f7", "192.168.0.1", int64(1), 0.283, nil},
		{int64(2), "2026-11-20T15:41:00.012Z", int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", 57630.62, "cc63008199f7", "1.1.1.1", int64(0), nil, "1 packets transmitted, 0 received, 100% packet loss, time 0ms"},
		{int64(3), "2026-11-20T15:42:00.012Z", int64(0), "7c1e", 48.25, "cc63008199f7", "8.8.8.8", int64(0), nil, "ping: connect: Network is unreachable"},
	}
	if got := readRows(t, db, `SELECT * FROM pings ORDER BY id`); !reflect.DeepEqual(got, want) {
		t.Errorf("pings:\n got  %v\n want %v", got, want)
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
		{"a scan", func() error { _, err := save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now()}); return err }},
		{"a round of pings", func() error { return saveRound(db, []Ping{{At: time.Now(), Target: "1.1.1.1"}}, nil) }},
	} {
		// The other program is partway through saving.
		busy, err := other.Begin()
		must(t, err)
		_, err = busy.Exec(`INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received) VALUES ('', 0, '', 0.0, '', 'other', 0)`)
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
	if scans, pings := len(readScans(t, db)), len(readRows(t, db, `SELECT id FROM pings WHERE target <> 'other'`)); scans != 1 || pings != 1 {
		t.Errorf("%d scans and %d pings saved, want 1 of each", scans, pings)
	}
}

// A round is saved whole or not at all, so that no round is ever short of
// a ping or DNS lookup that was made.
func TestSavePingsAllOrNone(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))

	good := Ping{At: time.Now(), BootID: "be4c", Uptime: 60, Target: "192.168.0.1", Received: 1, RTT: new(0.283)}
	bad := good
	bad.Target, bad.Uptime = "1.1.1.1", math.NaN() // not a number, which the uptime column refuses
	if err := saveRound(db, []Ping{good, bad}, nil); err == nil {
		t.Error("no error, want one")
	}
	if n := len(readRows(t, db, `SELECT id FROM pings`)); n != 0 {
		t.Errorf("%d pings saved, want none", n)
	}

	badDNS := DNSLookup{At: good.At, BootID: "be4c", Uptime: math.NaN(), Name: "cloudflare.com"}
	if err := saveRound(db, []Ping{good}, []DNSLookup{badDNS}); err == nil {
		t.Error("no error for bad DNS lookup, want one")
	}
	if p, d := len(readRows(t, db, `SELECT id FROM pings`)), len(readRows(t, db, `SELECT id FROM dns_lookups`)); p != 0 || d != 0 {
		t.Errorf("%d pings and %d dns_lookups saved, want none", p, d)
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

// One synchronized wake two years ahead creates a future shard. Twelve
// earlier months and their sidecars must still be available afterwards.
func TestRunPingsClockAheadKeepsHistory(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	start := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	sidecars := func(i int) []string {
		p := filepath.Base(monthlyPath(dir, start.AddDate(0, i, 0)))
		return []string{p, p + "-wal", p + "-shm"}
	}
	for i := range 13 {
		writeFiles(t, dir, []byte("retained"), 0600, sidecars(i)...)
	}
	h.now = start.AddDate(3, 0, 0)
	must(t, runPings(dir, h))
	for _, name := range sidecars(0) {
		gone(t, filepath.Join(dir, name))
	}
	for i := 1; i < 13; i++ {
		for _, name := range sidecars(i) {
			if data, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(data) != "retained" {
				t.Errorf("lost %s: %v", name, err)
			}
		}
	}
	checkMode(t, monthlyPath(dir, start.AddDate(3, 0, 0)), 0600)
}

func TestUnsynchronizedPingUsesNewestDatabase(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	at := h.now
	for _, offset := range []int{-1, 0} {
		h.now = at.AddDate(0, offset, 0)
		must(t, runPings(dir, h))
	}
	// Neither an orphan WAL nor a similarly named file is a database.
	writeFiles(t, dir, nil, 0600, "scans-2099-01.db-wal", "scans-2099-99.db")
	epoch := time.Unix(0, 0).UTC()
	h.now = epoch
	delete(h.files, synchronizedPath)
	must(t, runPings(dir, h))
	gone(t, monthlyPath(dir, epoch))
	db := testDB(t, monthlyPath(dir, at))
	for _, table := range []string{"pings", "dns_lookups"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM `+table+` WHERE at=? AND clock_synchronized=0`, epoch.Format(timeFormat)).Scan(&n); err != nil || n == 0 {
			t.Fatalf("%s lost boot observations: n=%d err=%v", table, n, err)
		}
	}
}
