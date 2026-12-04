package main

import (
	"database/sql"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"sync"
	"testing"
	"time"
)

// Every column is read back, each with a different value, so a column saved
// under the wrong name shows up.
func TestSave(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "scans.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// A time outside UTC is stored as UTC.
	started := time.Date(2026, 11, 19, 10, 4, 5, 123_000_000, time.FixedZone("EST", -5*60*60))
	passed := Scan{
		StartedAt:   started,
		CompletedAt: started.Add(21 * time.Second),
		Version:     "5d607fc5af54",
		Passed:      true,
		Summary: Summary{
			ServerFQDN:             text("ndt-mlab1-lga05.mlab-oti.measurement-lab.org"),
			ServerIP:               text("198.51.100.7"),
			ClientIP:               text("203.0.113.5"),
			DownloadUUID:           text("dl-uuid"),
			DownloadThroughput:     number(93.5),
			DownloadLatency:        number(12.5),
			DownloadRetransmission: number(0.25),
			UploadUUID:             text("ul-uuid"),
			UploadThroughput:       number(21.25),
			UploadLatency:          number(15.75),
		},
		Link: Link{
			Interface: text("eth0"),
			Type:      text("ethernet"),
			SpeedMbps: intPtr(1000),
		},
	}
	failed := Scan{
		StartedAt:   started,
		CompletedAt: started,
		Version:     "5d607fc5af54+dirty",
		Error:       "download: no route to host\nupload: no route to host",
	}
	for _, scan := range []Scan{passed, failed} {
		if _, err := save(db, scan); err != nil {
			t.Fatal(err)
		}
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
		if err != nil {
			t.Fatal(err)
		}
		if _, err := save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
		if n := len(readScans(t, db)); n != i+1 {
			t.Errorf("open %d: %d scans, want %d", i+1, n, i+1)
		}
		db.Close()
	}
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
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		t.Fatal(err)
	}

	var scans [][]any
	for rows.Next() {
		values := make([]any, len(columns))
		pointers := make([]any, len(columns))
		for i := range values {
			pointers[i] = &values[i]
		}
		if err := rows.Scan(pointers...); err != nil {
			t.Fatal(err)
		}
		scans = append(scans, values)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return scans
}

// Every column of a round is read back as it was saved: a reply as its
// round-trip time, and a ping with no reply as what ping printed.
func TestSavePings(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "scans.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// A time outside UTC is stored as UTC.
	round := Ping{
		At:                time.Date(2026, 11, 20, 10, 41, 0, 12_000_000, time.FixedZone("EST", -5*60*60)),
		ClockSynchronized: true,
		BootID:            "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578",
		Uptime:            57630.62,
		Version:           "cc63008199f7",
	}
	router, internet := round, round
	router.Target, router.Received, router.RTT = "192.168.0.1", 1, number(0.283)
	internet.Target, internet.Output = "1.1.1.1", "1 packets transmitted, 0 received, 100% packet loss, time 0ms"
	// A later round, before the clock was set, during an OTA trial boot.
	unset := Ping{
		At: round.At.Add(time.Minute), BootID: "7c1e", Uptime: 48.25, Version: "cc63008199f7",
		Target: "8.8.8.8", Output: "ping: connect: Network is unreachable", UpdateInProgress: true,
	}

	if err := savePings(db, []Ping{router, internet}); err != nil {
		t.Fatal(err)
	}
	if err := savePings(db, []Ping{unset}); err != nil {
		t.Fatal(err)
	}

	want := [][]any{
		{int64(1), "2026-11-20T15:41:00.012Z", int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", 57630.62, "cc63008199f7", "192.168.0.1", int64(1), 0.283, nil, int64(0)},
		{int64(2), "2026-11-20T15:41:00.012Z", int64(1), "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578", 57630.62, "cc63008199f7", "1.1.1.1", int64(0), nil, "1 packets transmitted, 0 received, 100% packet loss, time 0ms", int64(0)},
		{int64(3), "2026-11-20T15:42:00.012Z", int64(0), "7c1e", 48.25, "cc63008199f7", "8.8.8.8", int64(0), nil, "ping: connect: Network is unreachable", int64(1)},
	}
	if got := readRows(t, db, `SELECT * FROM pings ORDER BY id`); !reflect.DeepEqual(got, want) {
		t.Errorf("pings:\n got  %v\n want %v", got, want)
	}
}

// A scan and a round of pings can finish at the same moment. A save that
// finds the database busy waits for it instead of failing.
func TestSaveWhileBusy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	other, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()

	for _, c := range []struct {
		name string
		save func() error
	}{
		{"a scan", func() error { _, err := save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now()}); return err }},
		{"a round of pings", func() error { return savePings(db, []Ping{{At: time.Now(), Target: "1.1.1.1"}}) }},
	} {
		// The other program is partway through saving.
		busy, err := other.Begin()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := busy.Exec(`INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received) VALUES ('', 0, '', 0.0, '', 'other', 0)`); err != nil {
			t.Fatal(err)
		}
		released := make(chan error, 1)
		go func() {
			time.Sleep(300 * time.Millisecond)
			released <- busy.Commit()
		}()

		if err := c.save(); err != nil {
			t.Errorf("%s: %v", c.name, err)
		}
		if err := <-released; err != nil {
			t.Fatal(err)
		}
	}
	if scans, pings := len(readScans(t, db)), len(readRows(t, db, `SELECT id FROM pings WHERE target <> 'other'`)); scans != 1 || pings != 1 {
		t.Errorf("%d scans and %d pings saved, want 1 of each", scans, pings)
	}
}

// A round is saved whole or not at all, so that no round is ever short of
// a ping or DNS lookup that was made.
func TestSavePingsAllOrNone(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "scans.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	good := Ping{At: time.Now(), BootID: "be4c", Uptime: 60, Target: "192.168.0.1", Received: 1, RTT: number(0.283)}
	bad := good
	bad.Target, bad.Uptime = "1.1.1.1", math.NaN() // not a number, which the uptime column refuses
	if err := savePings(db, []Ping{good, bad}); err == nil {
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

// A database created by an older build (without link columns or dns_lookups)
// upgrades cleanly on open, keeping its existing scans intact.
func TestMigrateExistingDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	legacy, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = legacy.Exec(`
		CREATE TABLE scans (
			id                     INTEGER PRIMARY KEY,
			started_at             TEXT    NOT NULL,
			completed_at           TEXT    NOT NULL,
			version                TEXT    NOT NULL,
			passed                 INTEGER NOT NULL CHECK (passed IN (0, 1)),
			error                  TEXT,
			ServerFQDN             TEXT,
			ServerIP               TEXT,
			ClientIP               TEXT,
			DownloadUUID           TEXT,
			DownloadThroughput     REAL,
			DownloadLatency        REAL,
			DownloadRetransmission REAL,
			UploadUUID             TEXT,
			UploadThroughput       REAL,
			UploadLatency          REAL
		) STRICT;
		INSERT INTO scans (started_at, completed_at, version, passed, DownloadThroughput)
		VALUES ('2026-11-20T00:00:04.586Z', '2026-11-20T00:00:25.025Z', '0bd6a64c8148', 1, 880.5);
	`)
	if err != nil {
		t.Fatal(err)
	}
	legacy.Close()

	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	if _, err := save(db, Scan{
		StartedAt: now, CompletedAt: now.Add(20 * time.Second), Version: "new", Passed: true,
		Link: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(1000)},
	}); err != nil {
		t.Fatal(err)
	}
	if err := saveRound(db, nil, []DNSLookup{{
		At: now, ClockSynchronized: true, BootID: "boot1", Uptime: 30, Version: "new",
		Nameservers: "192.168.0.1", Name: "cloudflare.com", Resolved: true, RTT: number(3.5), UpdateInProgress: true,
	}}); err != nil {
		t.Fatal(err)
	}

	gotScans := readRows(t, db, `SELECT id, version, interface, link_type, link_speed_mbps FROM scans ORDER BY id`)
	wantScans := [][]any{
		{int64(1), "0bd6a64c8148", nil, nil, nil},
		{int64(2), "new", "eth0", "ethernet", int64(1000)},
	}
	if !reflect.DeepEqual(gotScans, wantScans) {
		t.Errorf("migrated scans:\n got  %v\n want %v", gotScans, wantScans)
	}
	gotDNS := readRows(t, db, `SELECT nameservers, name, resolved, rtt_ms, error, update_in_progress FROM dns_lookups ORDER BY id`)
	wantDNS := [][]any{{"192.168.0.1", "cloudflare.com", int64(1), 3.5, nil, int64(1)}}
	if !reflect.DeepEqual(gotDNS, wantDNS) {
		t.Errorf("dns_lookups:\n got  %v\n want %v", gotDNS, wantDNS)
	}
}

// Concurrent opens (such as self-check + ping on an OTA trial boot) must
// migrate an older database cleanly without racing on ALTER TABLE ADD COLUMN.
func TestMigrateConcurrentOpen(t *testing.T) {
	for _, snap := range []string{
		filepath.Join("testdata", "schemas", "001_initial.sql"),
		filepath.Join("testdata", "schemas", "002_link_and_dns.sql"),
	} {
		ddl, err := os.ReadFile(snap)
		if err != nil {
			t.Fatal(err)
		}
		t.Run(filepath.Base(snap), func(t *testing.T) {
			for iter := range 5 {
				path := filepath.Join(t.TempDir(), "scans.db")
				legacy, err := sql.Open("sqlite", path)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := legacy.Exec(string(ddl)); err != nil {
					t.Fatal(err)
				}
				legacy.Close()

				const workers = 8
				start := make(chan struct{})
				errs := make(chan error, workers)
				var wg sync.WaitGroup
				for i := range workers {
					wg.Add(1)
					go func(worker int) {
						defer wg.Done()
						<-start
						if worker%2 == 0 {
							errs <- selfCheck(path)
							return
						}
						db, err := openDB(path)
						if err != nil {
							errs <- err
							return
						}
						errs <- db.Close()
					}(i)
				}
				close(start)
				wg.Wait()
				close(errs)

				for err := range errs {
					if err != nil {
						t.Fatalf("iter %d: concurrent open/migrate failed: %v", iter, err)
					}
				}
			}
		})
	}
}

func intPtr(v int) *int { return &v }

func TestTablesMatchSchema(t *testing.T) {
	db, err := openDB(filepath.Join(t.TempDir(), "scans.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	rows := readRows(t, db, `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	var schemaTables []string
	for _, r := range rows {
		schemaTables = append(schemaTables, r[0].(string))
	}

	got := append([]string(nil), tables...)
	sort.Strings(got)
	if !reflect.DeepEqual(got, schemaTables) {
		t.Errorf("tables in store.go (%v) do not match user tables in schema (%v)", got, schemaTables)
	}
}

func TestSelfCheck(t *testing.T) {
	t.Run("fresh empty database", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "scans.db")
		if err := selfCheck(path); err != nil {
			t.Fatalf("selfCheck on fresh db: %v", err)
		}
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("expected database to be created: %v", err)
		}
	})

	t.Run("populated database", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "scans.db")
		db, err := openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
		if _, err := save(db, Scan{StartedAt: now, CompletedAt: now, Version: "v1", Passed: true}); err != nil {
			t.Fatal(err)
		}
		if err := saveRound(db,
			[]Ping{{At: now, ClockSynchronized: true, BootID: "b1", Uptime: 10, Version: "v1", Target: "1.1.1.1", Received: 1, RTT: number(1.5), UpdateInProgress: true}},
			[]DNSLookup{{At: now, ClockSynchronized: true, BootID: "b1", Uptime: 10, Version: "v1", Name: "cloudflare.com", Resolved: true, RTT: number(2.5), UpdateInProgress: true}},
		); err != nil {
			t.Fatal(err)
		}
		db.Close()

		if err := selfCheck(path); err != nil {
			t.Fatalf("selfCheck on populated db: %v", err)
		}
	})

	t.Run("read-only database fails", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("running as root bypasses read-only permissions")
		}
		path := filepath.Join(t.TempDir(), "scans.db")
		db, err := openDB(path)
		if err != nil {
			t.Fatal(err)
		}
		db.Close()

		if err := os.Chmod(path, 0o444); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(path, 0o600) })

		if err := selfCheck(path); err == nil {
			t.Error("selfCheck succeeded on read-only database, want error")
		}
	})

	t.Run("missing parent directory fails", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "missing", "scans.db")
		if err := selfCheck(path); err == nil {
			t.Error("selfCheck succeeded for missing directory, want error")
		}
	})

	t.Run("corrupt database file fails", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "scans.db")
		if err := os.WriteFile(path, []byte("not a sqlite database"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := selfCheck(path); err == nil {
			t.Error("selfCheck succeeded on corrupt file, want error")
		}
	})
}
