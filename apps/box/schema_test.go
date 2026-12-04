package main

import (
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
)

type columnInfo struct {
	Name    string
	Type    string
	NotNull bool
	Default sql.NullString
	PK      int
}

type dbSchema map[string][]columnInfo

func inspectSchema(t *testing.T, db *sql.DB) dbSchema {
	t.Helper()
	rows, err := db.Query(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
	if err != nil {
		t.Fatal(err)
	}
	var tableNames []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			rows.Close()
			t.Fatal(err)
		}
		tableNames = append(tableNames, name)
	}
	if err := rows.Close(); err != nil {
		t.Fatal(err)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}

	out := dbSchema{}
	for _, table := range tableNames {
		colRows, err := db.Query("PRAGMA table_info(" + table + ")")
		if err != nil {
			t.Fatal(err)
		}
		var cols []columnInfo
		for colRows.Next() {
			var cid, notNull, pk int
			var c columnInfo
			if err := colRows.Scan(&cid, &c.Name, &c.Type, &notNull, &c.Default, &pk); err != nil {
				colRows.Close()
				t.Fatal(err)
			}
			c.NotNull = notNull != 0
			c.PK = pk
			cols = append(cols, c)
		}
		if err := colRows.Close(); err != nil {
			t.Fatal(err)
		}
		if err := colRows.Err(); err != nil {
			t.Fatal(err)
		}
		out[table] = cols
	}
	return out
}

func loadSnapshots(t *testing.T) []string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join("testdata", "schemas", "*.sql"))
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(paths)
	if len(paths) == 0 {
		t.Fatal("no schema snapshots found under testdata/schemas")
	}
	return paths
}

func schemaFromSQLFile(t *testing.T, sqlPath string) dbSchema {
	t.Helper()
	ddl, err := os.ReadFile(sqlPath)
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "snap.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec(string(ddl)); err != nil {
		t.Fatalf("exec %s: %v", sqlPath, err)
	}
	return inspectSchema(t, db)
}

// The current schema in store.go must match the latest snapshot in
// testdata/schemas so every schema change is explicitly recorded and checked
// against the additive database rule.
func TestSchemaMatchesLatestSnapshot(t *testing.T) {
	snapshots := loadSnapshots(t)
	latest := snapshots[len(snapshots)-1]

	db, err := openDB(filepath.Join(t.TempDir(), "scans.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	got := inspectSchema(t, db)
	want := schemaFromSQLFile(t, latest)
	if !reflect.DeepEqual(got, want) {
		t.Errorf("current schema does not match latest snapshot %s:\n got  %+v\n want %+v", latest, got, want)
	}
}

// The database rule (docs/ota-plan.md): migrations only add. No table drops,
// no column drops or renames, no column type changes, and every newly added
// NOT NULL column must carry a DEFAULT so a rolled-back older release can
// still INSERT without knowing about it.
func TestSchemaEvolutionIsAdditive(t *testing.T) {
	snapshots := loadSnapshots(t)
	schemas := make([]dbSchema, len(snapshots))
	for i, p := range snapshots {
		schemas[i] = schemaFromSQLFile(t, p)
	}

	for i := 1; i < len(snapshots); i++ {
		prevPath, nextPath := snapshots[i-1], snapshots[i]
		prev, next := schemas[i-1], schemas[i]

		for table, prevCols := range prev {
			nextCols, ok := next[table]
			if !ok {
				t.Errorf("%s -> %s: table %q was dropped or renamed", prevPath, nextPath, table)
				continue
			}
			if len(nextCols) < len(prevCols) {
				t.Errorf("%s -> %s: table %q lost columns (%d -> %d)", prevPath, nextPath, table, len(prevCols), len(nextCols))
				continue
			}
			for j, pc := range prevCols {
				nc := nextCols[j]
				if pc.Name != nc.Name || pc.Type != nc.Type || pc.NotNull != nc.NotNull || pc.PK != nc.PK {
					t.Errorf("%s -> %s: table %q column %d changed from %+v to %+v", prevPath, nextPath, table, j, pc, nc)
				}
			}
			for _, added := range nextCols[len(prevCols):] {
				if added.NotNull && !added.Default.Valid {
					t.Errorf("%s -> %s: table %q added NOT NULL column %q without DEFAULT (breaks rolled-back older builds)",
						prevPath, nextPath, table, added.Name)
				}
			}
		}
	}
}

// Every historical schema snapshot upgrades cleanly through openDB and
// selfCheck to the exact current schema while preserving existing rows.
func TestUpgradeFromEverySnapshot(t *testing.T) {
	snapshots := loadSnapshots(t)
	wantSchema := schemaFromSQLFile(t, snapshots[len(snapshots)-1])

	for _, snap := range snapshots {
		t.Run(filepath.Base(snap), func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "scans.db")
			ddl, err := os.ReadFile(snap)
			if err != nil {
				t.Fatal(err)
			}
			oldDB, err := sql.Open("sqlite", path)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := oldDB.Exec(string(ddl)); err != nil {
				t.Fatal(err)
			}
			// Seed one scan and one ping using the minimal 001 columns.
			if _, err := oldDB.Exec(`
				INSERT INTO scans (started_at, completed_at, version, passed, DownloadThroughput)
				VALUES ('2026-11-20T00:00:04.586Z', '2026-11-20T00:00:25.025Z', 'old-ver', 1, 500.5);
				INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms)
				VALUES ('2026-11-20T00:01:00.000Z', 1, 'boot-old', 60.0, 'old-ver', '1.1.1.1', 1, 2.5);
			`); err != nil {
				t.Fatal(err)
			}
			oldDB.Close()

			if err := selfCheck(path); err != nil {
				t.Fatalf("selfCheck on upgraded %s: %v", snap, err)
			}

			db, err := openDB(path)
			if err != nil {
				t.Fatalf("openDB on upgraded %s: %v", snap, err)
			}
			defer db.Close()

			if got := inspectSchema(t, db); !reflect.DeepEqual(got, wantSchema) {
				t.Errorf("upgraded schema does not match latest:\n got  %+v\n want %+v", got, wantSchema)
			}

			// Pre-existing rows remain intact, with default 0 for update_in_progress.
			gotScans := readRows(t, db, `SELECT version, DownloadThroughput FROM scans ORDER BY id`)
			if want := [][]any{{"old-ver", 500.5}}; !reflect.DeepEqual(gotScans, want) {
				t.Errorf("scans after upgrade: got %v, want %v", gotScans, want)
			}
			gotPings := readRows(t, db, `SELECT version, target, update_in_progress FROM pings ORDER BY id`)
			if want := [][]any{{"old-ver", "1.1.1.1", int64(0)}}; !reflect.DeepEqual(gotPings, want) {
				t.Errorf("pings after upgrade: got %v, want %v", gotPings, want)
			}

			// Current build writes cleanly to the upgraded database.
			now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
			if _, err := save(db, Scan{
				StartedAt: now, CompletedAt: now.Add(20 * time.Second), Version: "new", Passed: true,
				Link: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(1000)},
			}); err != nil {
				t.Fatalf("save scan after upgrade: %v", err)
			}
			if err := saveRound(db,
				[]Ping{{At: now, ClockSynchronized: true, BootID: "boot-new", Uptime: 10, Version: "new", Target: "1.1.1.1", Received: 1, RTT: number(1.2), UpdateInProgress: true}},
				[]DNSLookup{{At: now, ClockSynchronized: true, BootID: "boot-new", Uptime: 10, Version: "new", Name: "cloudflare.com", Resolved: true, RTT: number(3.4)}},
			); err != nil {
				t.Fatalf("saveRound after upgrade: %v", err)
			}
		})
	}
}

// After a rollback from the current build to an older release, the older
// release's INSERT and SELECT queries must still succeed against scans.db
// migrated by this build.
func TestOldBuildsWorkOnCurrentSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	// Seed rows written by the current build (including update_in_progress = 1).
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	if _, err := save(db, Scan{
		StartedAt: now, CompletedAt: now.Add(20 * time.Second), Version: "new", Passed: true,
		Link: Link{Interface: text("eth0"), Type: text("ethernet"), SpeedMbps: intPtr(1000)},
	}); err != nil {
		t.Fatal(err)
	}
	if err := saveRound(db,
		[]Ping{{At: now, ClockSynchronized: true, BootID: "b-new", Uptime: 30, Version: "new", Target: "1.1.1.1", Received: 1, RTT: number(2.0), UpdateInProgress: true}},
		[]DNSLookup{{At: now, ClockSynchronized: true, BootID: "b-new", Uptime: 30, Version: "new", Name: "google.com", Resolved: true, RTT: number(4.0)}},
	); err != nil {
		t.Fatal(err)
	}

	// Simulate 001 build INSERTs (no link columns, no update_in_progress).
	if _, err := db.Exec(`
		INSERT INTO scans (
			started_at, completed_at, version, passed, error,
			ServerFQDN, ServerIP, ClientIP,
			DownloadUUID, DownloadThroughput, DownloadLatency, DownloadRetransmission,
			UploadUUID, UploadThroughput, UploadLatency
		) VALUES ('2026-12-04T12:30:00.000Z', '2026-12-04T12:30:20.000Z', 'v001', 1, NULL,
			'srv', '1.2.3.4', '5.6.7.8', 'dl', 100.0, 10.0, 0.1, 'ul', 20.0, 12.0)`); err != nil {
		t.Fatalf("001 scan INSERT failed on current schema: %v", err)
	}
	if _, err := db.Exec(`
		INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms, output)
		VALUES ('2026-12-04T12:31:00.000Z', 1, 'b-001', 60.0, 'v001', '1.1.1.1', 1, 3.0, NULL)`); err != nil {
		t.Fatalf("001/002 ping INSERT failed on current schema: %v", err)
	}

	// Simulate 002 build INSERTs (with link columns and dns_lookups, no update_in_progress).
	if _, err := db.Exec(`
		INSERT INTO scans (
			started_at, completed_at, version, passed, error,
			ServerFQDN, ServerIP, ClientIP,
			DownloadUUID, DownloadThroughput, DownloadLatency, DownloadRetransmission,
			UploadUUID, UploadThroughput, UploadLatency,
			interface, link_type, link_speed_mbps
		) VALUES ('2026-12-04T13:00:00.000Z', '2026-12-04T13:00:20.000Z', 'v002', 1, NULL,
			'srv', '1.2.3.4', '5.6.7.8', 'dl', 100.0, 10.0, 0.1, 'ul', 20.0, 12.0,
			'eth0', 'ethernet', 1000)`); err != nil {
		t.Fatalf("002 scan INSERT failed on current schema: %v", err)
	}
	if _, err := db.Exec(`
		INSERT INTO dns_lookups (at, clock_synchronized, boot_id, uptime, version, nameservers, name, resolved, rtt_ms, error)
		VALUES ('2026-12-04T13:01:00.000Z', 1, 'b-002', 60.0, 'v002', '192.168.0.1', 'cloudflare.com', 1, 3.2, NULL)`); err != nil {
		t.Fatalf("002 dns_lookups INSERT failed on current schema: %v", err)
	}

	// Verify old builds can read rows written by both old and new builds.
	if rows := readRows(t, db, `SELECT id, version, passed, DownloadThroughput FROM scans ORDER BY id`); len(rows) != 3 {
		t.Errorf("001/002 scan SELECT returned %d rows, want 3", len(rows))
	}
	gotPings := readRows(t, db, `SELECT version, target, received, rtt_ms, update_in_progress FROM pings ORDER BY id`)
	wantPings := [][]any{
		{"new", "1.1.1.1", int64(1), 2.0, int64(1)},
		{"v001", "1.1.1.1", int64(1), 3.0, int64(0)},
	}
	if !reflect.DeepEqual(gotPings, wantPings) {
		t.Errorf("pings:\n got  %v\n want %v", gotPings, wantPings)
	}
}

// The current build must continue running cleanly after a rollback from a
// future release that added new columns and tables to scans.db.
func TestCurrentBuildWorksOnFutureSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db, err := openDB(path)
	if err != nil {
		t.Fatal(err)
	}
	// Simulate a future release adding additive columns and a new table.
	if _, err := db.Exec(`
		ALTER TABLE scans ADD COLUMN future_tag TEXT;
		ALTER TABLE scans ADD COLUMN future_flag INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE pings ADD COLUMN future_note TEXT;
		ALTER TABLE pings ADD COLUMN future_seq INTEGER NOT NULL DEFAULT 0;
		ALTER TABLE dns_lookups ADD COLUMN future_rcode INTEGER NOT NULL DEFAULT 0;
		CREATE TABLE future_metrics (
			id    INTEGER PRIMARY KEY,
			at    TEXT NOT NULL,
			value REAL
		) STRICT;
		INSERT INTO future_metrics (at, value) VALUES ('2026-12-04T12:00:00.000Z', 42.5);
	`); err != nil {
		t.Fatal(err)
	}
	db.Close()

	// self-check, speed test run, and ping round must all succeed against the
	// future-migrated database.
	if err := selfCheck(path); err != nil {
		t.Fatalf("selfCheck failed on future schema: %v", err)
	}

	client := &fakeClient{measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(10 * time.Second),
		spec.TestUpload:   uploaded(10 * time.Second),
	}}
	if err := run(path, client, piHost(map[string]string{}), true); err != nil {
		t.Fatalf("run failed on future schema: %v", err)
	}

	h := piHost(map[string]string{pingRouter: pingReply, pingOne: pingReply, pingEight: pingReply})
	if err := runPings(path, h); err != nil {
		t.Fatalf("runPings failed on future schema: %v", err)
	}

	// Re-verify selfCheck after rows are populated in all tables.
	if err := selfCheck(path); err != nil {
		t.Fatalf("selfCheck failed on populated future schema: %v", err)
	}
}
