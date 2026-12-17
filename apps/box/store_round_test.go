package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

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
	for _, table := range []string{"pings", "dns_lookups", "https_checks"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM `+table+` JOIN rounds ON rounds.id = round_id WHERE at=? AND clock_synchronized=0`, epoch.Format(timeFormat)).Scan(&n); err != nil || n == 0 {
			t.Fatalf("%s lost boot observations: n=%d err=%v", table, n, err)
		}
	}
}
