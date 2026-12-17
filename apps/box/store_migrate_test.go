package main

import (
	"database/sql"
	"errors"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func checkJournal(t *testing.T, db *sql.DB) {
	t.Helper()
	got := readRows(t, db, `SELECT version FROM schema_migrations ORDER BY version`)
	if !reflect.DeepEqual(got, [][]any{{int64(1)}}) {
		t.Fatalf("migration journal: %v, want just migration 1", got)
	}
}

// A later step fails after both migration 1 and its journal entry succeeded.
// The next open can retry from exactly the old v1 layout.
func TestMigrationFailureRollsBack(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := rawDB(t, path)
	_, err := db.Exec(schema + `PRAGMA user_version = 1`)
	must(t, err)
	_, err = save(db, fullScan())
	must(t, err)
	before := readScans(t, db)
	generation, err := readShardGeneration(db)
	must(t, err)
	steps := []string{httpsSchema, `CREATE TABLE extra(id INTEGER); INSERT INTO no_such_table VALUES(1)`}
	if err := migrateDB(db, steps); err == nil || !strings.Contains(err.Error(), "apply migration 2") {
		t.Fatalf("want failure in migration 2, got %v", err)
	}
	if version, tables := layout(t, db); version != 1 || !reflect.DeepEqual(tables, baselineTables) {
		t.Fatalf("partial migration: version %d, tables %v", version, tables)
	}
	checkJournal(t, testDB(t, path))
	after, err := readShardGeneration(db)
	must(t, err)
	if after != generation || !reflect.DeepEqual(readScans(t, db), before) {
		t.Fatal("retry changed the generation or original scan")
	}
}

// Later releases can append steps that need to run in order and cannot
// simply be executed a second time.
func TestMigrationAppendsInOrder(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := testDB(t, path)
	steps := []string{httpsSchema, `CREATE TABLE extra(id INTEGER)`, `CREATE INDEX by_id ON extra(id)`}
	must(t, migrateDB(db, steps))
	must(t, migrateDB(db, steps))
	got := readRows(t, db, `SELECT version FROM schema_migrations ORDER BY version`)
	if !reflect.DeepEqual(got, [][]any{{int64(1)}, {int64(2)}, {int64(3)}}) {
		t.Fatalf("after two upgrades: journal %v", got)
	}
}

func TestMigrationRefusesConflictingObjects(t *testing.T) {
	for _, ddl := range []string{
		`CREATE TABLE https_checks(unrelated TEXT)`,
		`CREATE VIEW https_checks AS SELECT id FROM rounds`,
		`CREATE VIEW schema_migrations AS SELECT id FROM rounds`,
	} {
		path := filepath.Join(t.TempDir(), "scans.db")
		db := rawDB(t, path)
		_, err := db.Exec(schema + `PRAGMA user_version = 1;` + ddl)
		must(t, err)
		before := readRows(t, db, `PRAGMA data_version`)
		if _, err := openDB(path); !errors.Is(err, errOtherSchema) {
			t.Fatalf("after %s: open returned %v", ddl, err)
		}
		if got := readRows(t, db, `PRAGMA data_version`); !reflect.DeepEqual(got, before) {
			t.Fatalf("after %s: database changed after refusal", ddl)
		}
	}
}

func TestUnsupportedMigrationRefused(t *testing.T) {
	for name, change := range map[string]string{
		"future":  `INSERT INTO schema_migrations VALUES (2)`,
		"gap":     `UPDATE schema_migrations SET version = 2`,
		"empty":   `DELETE FROM schema_migrations`,
		"damaged": `DROP TABLE https_checks`,
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "scans.db")
			db := testDB(t, path)
			_, err := db.Exec(change)
			must(t, err)
			before := readRows(t, db, `PRAGMA data_version`)
			if _, err := openDB(path); !errors.Is(err, errOtherSchema) {
				t.Fatalf("open: %v, want unsupported schema", err)
			}
			if got := readRows(t, db, `PRAGMA data_version`); !reflect.DeepEqual(got, before) {
				t.Fatalf("database changed after refusal: %v -> %v", before, got)
			}
		})
	}
}

// The shipped binaries check only user_version. v0.2.7 writes the original
// columns, and v0.2.8 also runs CREATE TABLE IF NOT EXISTS before HTTPS rows.
func TestRollbackToV1Writers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans.db")
	db := testDB(t, path)
	must(t, saveRound(db, fullRound()))
	must(t, db.Close())
	old := rawDB(t, path)
	if version, _ := layout(t, old); version != 1 {
		t.Fatalf("shipped writers would refuse user_version %d", version)
	}
	r := fullRound()
	r.HTTPS = nil
	must(t, saveRound(old, r))
	_, err := old.Exec(httpsSchema)
	must(t, err)
	must(t, saveRound(old, fullRound()))
	before := readRows(t, old, `PRAGMA data_version`)
	again := testDB(t, path)
	checkJournal(t, again)
	if got := readRows(t, old, `PRAGMA data_version`); !reflect.DeepEqual(got, before) {
		t.Fatal("reopening wrote to an already current database")
	}
	if got := count(t, again, "rounds", "https_checks"); !reflect.DeepEqual(got, []int{3, 4}) {
		t.Fatalf("rounds and HTTPS observations after rollback: %v", got)
	}
}
