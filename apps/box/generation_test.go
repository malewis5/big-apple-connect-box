package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestShardGenerationCreatedOnce(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "scans-2026-11.db")
	db := testDB(t, path)
	first, err := readShardGeneration(db)
	must(t, err)
	if first == "" {
		t.Fatal("new shard has no generation")
	}

	// A routine open must not need the write lock, even for an ignored insert.
	tx, err := db.Begin()
	must(t, err)
	defer tx.Rollback()
	_, err = tx.Exec(`DELETE FROM scans`)
	must(t, err)
	again, err := readShardGeneration(testDB(t, path))
	must(t, err)
	if again != first {
		t.Fatalf("generation changed on reopen: %q -> %q", first, again)
	}
	other, err := readShardGeneration(testDB(t, filepath.Join(dir, "scans-2026-12.db")))
	must(t, err)
	if other == first || other == "" {
		t.Fatalf("second shard generation = %q, first = %q", other, first)
	}
}

func TestRunUploadRecreatedShardGeneration(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	var requests []ingestPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload ingestPayload
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode upload: %v", err)
		}
		requests = append(requests, payload)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`))
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL, "test-token")

	upload := func(n int, version string) monthCursor {
		t.Helper()
		requests = nil
		must(t, runUpload(dir, srv.Client()))
		if len(requests) != 1 {
			t.Fatalf("got %d requests, want 1", len(requests))
		}
		got := requests[0]
		if len(got.Scans) != n || len(got.Pings) != n || len(got.DNSLookups) != n {
			t.Fatalf("%s: want %d of each measurement, got %+v", version, n, got)
		}
		if n > 0 && (got.Scans[0].Version != version || got.Pings[0].Version != version || got.DNSLookups[0].Version != version) {
			t.Fatalf("%s: unexpected first measurements: %+v", version, got)
		}
		return loadUploadStateOrReset(filepath.Join(dir, uploadStateFile)).Months[filepath.Base(path)]
	}

	var previous monthCursor
	for _, tc := range []struct {
		version string
		n       int
	}{{"original", 1}, {"equal", 1}, {"higher", 2}, {"empty", 0}} {
		if previous.Generation != "" {
			must(t, os.Remove(path))
		}
		db := testDB(t, path)
		for i := range tc.n {
			when := at.Add(time.Duration(i) * time.Minute)
			_, err := save(db, Scan{StartedAt: when, CompletedAt: when, Version: tc.version})
			must(t, err)
			must(t, saveRound(db, []Ping{{At: when, Target: "1.1.1.1", Version: tc.version}},
				[]DNSLookup{{At: when, Name: "google.com", Version: tc.version}}))
		}
		generation, err := readShardGeneration(db)
		must(t, err)
		must(t, db.Close())
		if generation == previous.Generation {
			t.Fatalf("%s: reused generation %q", tc.version, generation)
		}
		id := int64(tc.n)
		want := monthCursor{Generation: generation, ScanID: id, PingID: id, DNSID: id}
		if got := upload(tc.n, tc.version); got != want {
			t.Fatalf("%s: saved cursor = %+v, want %+v", tc.version, got, want)
		}
		if got := upload(0, "heartbeat"); got != want {
			t.Fatalf("%s: idle cursor = %+v, want %+v", tc.version, got, want)
		}
		previous = want
	}
}

func TestLegacyShardGeneration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans-2026-12.db")
	db := testDB(t, path)
	_, err := db.Exec(`DROP TABLE shard_generation`)
	must(t, err)
	must(t, saveRound(db, []Ping{{BootID: "first"}, {BootID: "second"}}, nil))
	must(t, db.Close())

	// An untouched legacy shard still honors old state, including MAX(id)
	// recovery. Restoring it over a known generation must replay both rows.
	for _, tc := range []struct {
		cursor monthCursor
		want   int
	}{
		{monthCursor{PingID: 1}, 1},
		{monthCursor{PingID: 99}, 2},
		{monthCursor{Generation: "previous", PingID: 2}, 2},
	} {
		batch, next, _, err := readUploadBatch(path, tc.cursor)
		must(t, err)
		if len(batch.Pings) != tc.want || next != (monthCursor{PingID: 2}) {
			t.Fatalf("legacy shard with %+v: got pings %+v, cursor %+v", tc.cursor, batch.Pings, next)
		}
	}

	// Only a writer upgrades the shard. The legacy cursor cannot prove that
	// these are the same rows, so replay once and bind it to the new ID.
	must(t, testDB(t, path).Close())
	batch, next, _, err := readUploadBatch(path, monthCursor{PingID: 2})
	must(t, err)
	if len(batch.Pings) != 2 || next.Generation == "" || next.PingID != 2 {
		t.Fatalf("upgraded shard: got pings %+v, cursor %+v", batch.Pings, next)
	}
	_, idle, rows, err := readUploadBatch(path, next)
	must(t, err)
	if rows || idle != next {
		t.Fatalf("replayed upgraded shard twice: rows=%t cursor=%+v", rows, idle)
	}
}

func TestInvalidShardGenerationIsNotLegacy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans-2026-12.db")
	db := testDB(t, path)
	_, err := db.Exec(`DELETE FROM shard_generation`)
	must(t, err)
	cursor := monthCursor{Generation: "previous", PingID: 1}
	if _, got, _, err := readUploadBatch(path, cursor); err == nil || got != cursor {
		t.Fatalf("empty generation table: got cursor %+v, err %v, want unchanged cursor and error", got, err)
	}
}
