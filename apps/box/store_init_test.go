package main

import (
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"
)

// rawDB opens the file at path as SQLite and nothing more: no tables are
// made and no version is read.
func rawDB(t *testing.T, path string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout("+busyTimeout+")")
	must(t, err)
	t.Cleanup(func() { db.Close() })
	return db
}

// layout returns a database's version and the names of its tables.
func layout(t *testing.T, db *sql.DB) (version int, tables []string) {
	t.Helper()
	must(t, db.QueryRow(`PRAGMA user_version`).Scan(&version))
	for _, row := range readRows(t, db, `SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`) {
		tables = append(tables, row[0].(string))
	}
	return version, tables
}

var baselineTables = []string{"device_health", "dns_lookups", "latency_probes", "network_state", "pings",
	"rounds", "scan_phases", "scan_samples", "scans", "shard_generation"}

var allTables = []string{"device_health", "dns_lookups", "https_checks", "latency_probes", "network_state", "pings",
	"rounds", "scan_phases", "scan_samples", "scans", "schema_migrations", "shard_generation"}

// A new database gets every table and this build's version, and both a scan
// and a round can be saved to it.
func TestOpenCreatesTablesAndVersion(t *testing.T) {
	db := testDB(t, filepath.Join(t.TempDir(), "scans.db"))
	if version, tables := layout(t, db); version != schemaVersion || !reflect.DeepEqual(tables, allTables) {
		t.Fatalf("version %d with tables %v, want version %d with %v", version, tables, schemaVersion, allTables)
	}
	checkJournal(t, db)
	must(t, saveRound(db, fullRound()))
	_, err := save(db, fullScan())
	must(t, err)
}

// Opening a database that has its tables runs no DDL and takes no write
// lock: it is done every minute, and often while another run is saving.
func TestReopenRunsNoDDL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := testDB(t, path)
	must(t, saveRound(db, fullRound()))
	generation := readRows(t, db, `SELECT id FROM shard_generation`)
	var before int
	must(t, db.QueryRow(`PRAGMA schema_version`).Scan(&before))

	// Another run holds the write lock for longer than this test waits.
	busy, err := db.Begin()
	must(t, err)
	defer busy.Rollback()
	_, err = busy.Exec(`DELETE FROM device_health`)
	must(t, err)

	started := time.Now()
	again, err := openDB(path)
	must(t, err)
	defer again.Close()
	if waited := time.Since(started); waited > time.Second {
		t.Errorf("reopening waited %s for the write lock", waited)
	}
	var after int
	must(t, again.QueryRow(`PRAGMA schema_version`).Scan(&after))
	if after != before {
		t.Errorf("schema changed on reopen: %d -> %d", before, after)
	}
	if got := readRows(t, again, `SELECT id FROM shard_generation`); !reflect.DeepEqual(got, generation) {
		t.Errorf("generation changed on reopen: %v -> %v", generation, got)
	}
	if n := count(t, again, "rounds", "pings"); !reflect.DeepEqual(n, []int{1, 6}) {
		t.Errorf("reopened with %v rounds and pings, want the ones saved", n)
	}

	// A damaged file is refused, not silently repaired.
	must(t, busy.Rollback())
	_, err = db.Exec(`DROP TABLE device_health`)
	must(t, err)
	if _, err := openDB(path); !errors.Is(err, errOtherSchema) {
		t.Fatalf("open after dropping device_health: %v", err)
	}
	must(t, db.QueryRow(`SELECT count(*) FROM sqlite_schema WHERE name = 'device_health'`).Scan(&after))
	if after != 0 {
		t.Error("reopening created a table")
	}
}

// Concurrent timers can create a month or upgrade an existing one. Every
// opener goes straight on to save, sharing one generation and journal.
func TestConcurrentFirstOpen(t *testing.T) {
	for attempt := range 5 {
		path := filepath.Join(t.TempDir(), fmt.Sprintf("scans-%d.db", attempt))
		concurrentWriters(t, path)
	}
}

func TestConcurrentMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := rawDB(t, path)
	_, err := db.Exec(schema + `PRAGMA user_version = 1`)
	must(t, err)
	before, err := readShardGeneration(db)
	must(t, err)
	concurrentWriters(t, path)
	after, err := readShardGeneration(db)
	must(t, err)
	if before == "" || before != after {
		t.Fatalf("generation %q -> %q", before, after)
	}
}

func concurrentWriters(t *testing.T, path string) {
	t.Helper()
	const runs = 8
	var wg sync.WaitGroup
	errs := make([]error, runs)
	for i := range runs {
		wg.Go(func() {
			db, err := openDB(path)
			if err != nil {
				errs[i] = err
				return
			}
			defer db.Close()
			// Each run goes straight on to save.
			r := fullRound()
			r.UptimeUS = int64(i)
			errs[i] = saveRound(db, r)
		})
	}
	wg.Wait()
	must(t, errors.Join(errs...))

	db := testDB(t, path)
	if version, tables := layout(t, db); version != schemaVersion || !reflect.DeepEqual(tables, allTables) {
		t.Fatalf("version %d with tables %v", version, tables)
	}
	checkJournal(t, db)
	if n := count(t, db, "shard_generation", "rounds", "https_checks"); !reflect.DeepEqual(n, []int{1, runs, 2 * runs}) {
		t.Fatalf("generations, rounds and checks: %v", n)
	}
}

// A run that is stopped while creating the tables leaves nothing behind:
// the tables and the version are one transaction. The next run starts over.
func TestInterruptedCreationStartsOver(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	raw := rawDB(t, path)
	tx, err := raw.Begin()
	must(t, err)
	_, err = tx.Exec(schema)
	must(t, err)
	must(t, tx.Rollback()) // stopped before the version was written
	if version, tables := layout(t, raw); version != 0 || tables != nil {
		t.Fatalf("after a rollback: version %d with tables %v, want an empty file", version, tables)
	}

	db := testDB(t, path)
	if version, tables := layout(t, db); version != schemaVersion || !reflect.DeepEqual(tables, allTables) {
		t.Fatalf("version %d with tables %v", version, tables)
	}
	must(t, saveRound(db, fullRound()))
}

// A run that finds another partway through creating the tables waits for
// it, then finds the tables made and makes nothing.
func TestOpenWaitsForCreationInProgress(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	raw := rawDB(t, path)
	// Already in WAL mode, as the first run's connection set it.
	_, err := raw.Exec(`PRAGMA journal_mode = WAL`)
	must(t, err)
	tx, err := raw.Begin()
	must(t, err)
	_, err = tx.Exec(schema)
	must(t, err)
	_, err = tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, schemaVersion))
	must(t, err)
	var generation string
	must(t, tx.QueryRow(`SELECT id FROM shard_generation`).Scan(&generation))
	finished := make(chan error, 1)
	go func() {
		time.Sleep(300 * time.Millisecond)
		finished <- tx.Commit()
	}()

	db, err := openDB(path)
	must(t, err)
	defer db.Close()
	must(t, <-finished)
	if got := readRows(t, db, `SELECT id FROM shard_generation`); !reflect.DeepEqual(got, [][]any{{generation}}) {
		t.Errorf("generation %v, want the first run's %q alone", got, generation)
	}
	must(t, saveRound(db, fullRound()))
}

// Neither a writable open nor the pre-measurement check should change an
// unsupported database, even to enable WAL.
func TestOtherSchemasAreRefusedUntouched(t *testing.T) {
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		name    string
		prepare string
		want    error
		version int
		tables  []string
	}{
		{
			"tables from before versions were written",
			`CREATE TABLE pings (id INTEGER PRIMARY KEY, at TEXT NOT NULL, target TEXT NOT NULL) STRICT; INSERT INTO pings (at, target) VALUES ('then', '1.1.1.1')`,
			errEarlierSchema, 0, []string{"pings"},
		},
		{
			// This build's tables without its version are not this build's:
			// nothing says the file was created whole.
			"v1 tables and no version", schema,
			errEarlierSchema, 0, baselineTables,
		},
		{
			"a later version",
			schema + fmt.Sprintf(`; PRAGMA user_version = %d`, schemaVersion+1),
			errOtherSchema, schemaVersion + 1, baselineTables,
		},
		{
			"unrelated version one database", `CREATE TABLE other (id INTEGER); PRAGMA user_version = 1`,
			errOtherSchema, 1, []string{"other"},
		},
		{
			"an unknown version with unknown tables",
			`CREATE TABLE measurements (id INTEGER PRIMARY KEY); PRAGMA user_version = 7000`,
			errOtherSchema, 7000, []string{"measurements"},
		},
		{
			"an unknown version and no tables", `PRAGMA user_version = 3`,
			errOtherSchema, 3, nil,
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := t.TempDir()
			path := monthlyPath(dir, at)
			raw := rawDB(t, path)
			_, err := raw.Exec(c.prepare)
			must(t, err)
			mode := readRows(t, raw, `PRAGMA journal_mode`)
			var before int
			must(t, raw.QueryRow(`PRAGMA schema_version`).Scan(&before))

			if _, err := openDB(path); !errors.Is(err, c.want) {
				t.Errorf("open: %v, want %v", err, c.want)
			}
			// Nothing is measured into a month that cannot take it.
			if _, err := checkDatabase(dir, at, true); !errors.Is(err, c.want) {
				t.Errorf("check before a measurement: %v, want %v", err, c.want)
			}
			if err := record(dir, path, at, true, func(db *sql.DB) error { return saveRound(db, fullRound()) }); !errors.Is(err, c.want) {
				t.Errorf("save: %v, want %v", err, c.want)
			}

			if got := readRows(t, raw, `PRAGMA journal_mode`); !reflect.DeepEqual(got, mode) {
				t.Errorf("journal mode changed from %v to %v", mode, got)
			}
			var after int
			must(t, raw.QueryRow(`PRAGMA schema_version`).Scan(&after))
			version, tables := layout(t, raw)
			if version != c.version || !reflect.DeepEqual(tables, c.tables) || after != before {
				t.Errorf("after refusal: version %d, tables %v, schema %d -> %d; want it untouched", version, tables, before, after)
			}
			if c.tables != nil && c.tables[0] == "pings" && len(c.tables) == 1 {
				if n := count(t, raw, "pings"); n[0] != 1 {
					t.Errorf("%d earlier pings, want the one row", n[0])
				}
			}
		})
	}
}

// A file that is not a database is an error, not a new month.
func TestOpenRefusesWhatIsNotADatabase(t *testing.T) {
	dir := t.TempDir()
	writeFiles(t, dir, []byte("not a database, and longer than a header would be: "+string(make([]byte, 100))), 0600, "scans.db")
	if db, err := openDB(filepath.Join(dir, "scans.db")); err == nil {
		db.Close()
		t.Fatal("opened a file that is not a database")
	}
}

// The check before a measurement creates a new month's database, so the
// measurement is not spent on a month that cannot be saved to.
func TestCheckDatabaseCreatesNewMonth(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path, err := checkDatabase(dir, at, true)
	must(t, err)
	if path != monthlyPath(dir, at) {
		t.Fatalf("checked %s", path)
	}
	checkMode(t, path, 0600)
	if version, tables := layout(t, rawDB(t, path)); version != schemaVersion || !reflect.DeepEqual(tables, allTables) {
		t.Fatalf("version %d with tables %v", version, tables)
	}
}
