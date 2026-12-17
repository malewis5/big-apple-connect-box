package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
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

// A monthly database replaced under the same name has rows a saved cursor
// has never seen, whatever their ids. The cursor is bound to the file's
// generation, so every replacement is sent from its first row.
func TestRunUploadRecreatedShardGeneration(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	var requests []wireBatch
	srv := newIngestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload wireBatch
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode upload: %v", err)
		}
		requests = append(requests, payload)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(ackZero))
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL+ingestPath, "test-token")

	upload := func(n int, bootID string) monthCursor {
		t.Helper()
		requests = nil
		must(t, runUpload(dir, srv.Client()))
		if len(requests) != 1 {
			t.Fatalf("got %d requests, want 1", len(requests))
		}
		got := requests[0]
		if len(got.Scans) != n || len(got.Rounds) != n {
			t.Fatalf("%s: want %d of each parent, got %+v", bootID, n, got)
		}
		if n > 0 && (got.Scans[0].BootID != bootID || got.Rounds[0].BootID != bootID) {
			t.Fatalf("%s: unexpected first parents: %+v", bootID, got)
		}
		return loadUploadStateOrReset(filepath.Join(dir, uploadStateFile)).Months[filepath.Base(path)]
	}

	var previous monthCursor
	// A replacement with as many rows, with more, and with none.
	for _, tc := range []struct {
		bootID string
		n      int
	}{{"original", 1}, {"equal", 1}, {"higher", 2}, {"empty", 0}} {
		if previous.Generation != "" {
			must(t, os.Remove(path))
		}
		db := testDB(t, path)
		for i := range tc.n {
			when := at.Add(time.Duration(i) * time.Minute)
			_, err := save(db, Scan{StartedAt: when, CompletedAt: when, Version: "dev", ScanEvidence: ScanEvidence{ClockSynchronized: true, BootID: tc.bootID}})
			must(t, err)
			must(t, saveRound(db, roundAt(when, tc.bootID)))
		}
		generation, err := readShardGeneration(db)
		must(t, err)
		must(t, db.Close())
		if generation == previous.Generation {
			t.Fatalf("%s: reused generation %q", tc.bootID, generation)
		}
		id := int64(tc.n)
		want := monthCursor{Generation: generation, ScanID: id, RoundID: id}
		if got := upload(tc.n, tc.bootID); got != want {
			t.Fatalf("%s: saved cursor = %+v, want %+v", tc.bootID, got, want)
		}
		if got := upload(0, "heartbeat"); got != want {
			t.Fatalf("%s: idle cursor = %+v, want %+v", tc.bootID, got, want)
		}
		previous = want
	}
}

// A cursor with no generation, or another file's, never skips a row: it
// starts again from the first and takes the file's generation. A cursor of
// the same generation carries on where it stopped.
func TestUploadCursorIsBoundToGeneration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans-2026-12.db")
	db := testDB(t, path)
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	for i, bootID := range []string{"first", "second", "third"} {
		must(t, saveRound(db, roundAt(at.Add(time.Duration(i)*time.Minute), bootID)))
	}
	generation, err := readShardGeneration(db)
	must(t, err)
	for _, tc := range []struct {
		name   string
		cursor monthCursor
		want   []string
	}{
		{"a new file", monthCursor{}, []string{"first", "second", "third"}},
		{"no generation", monthCursor{RoundID: 2}, []string{"first", "second", "third"}},
		{"another generation", monthCursor{Generation: "previous", RoundID: 3, ScanID: 9}, []string{"first", "second", "third"}},
		{"the same generation", monthCursor{Generation: generation, RoundID: 2}, []string{"third"}},
		{"the same generation, past the last row", monthCursor{Generation: generation, RoundID: 99}, []string{"first", "second", "third"}},
		{"the same generation, nothing new", monthCursor{Generation: generation, RoundID: 3}, nil},
	} {
		batch, next, rows, err := readUploadBatch(path, tc.cursor, testUploadSince)
		must(t, err)
		if want := (monthCursor{Generation: generation, RoundID: 3}); !slices.Equal(bootIDs(batch), tc.want) || next != want || rows != (tc.want != nil) {
			t.Errorf("%s: sent %v with cursor %+v, want %v with %+v", tc.name, bootIDs(batch), next, tc.want, want)
		}
	}
}

// A file whose generation cannot be read is not a new file: nothing is
// sent and the cursor is kept.
func TestInvalidShardGenerationKeepsCursor(t *testing.T) {
	path := filepath.Join(t.TempDir(), "scans-2026-12.db")
	db := testDB(t, path)
	must(t, saveRound(db, roundAt(time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC), "first")))
	cursor := monthCursor{Generation: "previous", RoundID: 1}
	for _, spoil := range []string{`DELETE FROM shard_generation`, `INSERT INTO shard_generation VALUES ('short'), ('second')`} {
		_, err := db.Exec(spoil)
		must(t, err)
		if batch, got, rows, err := readUploadBatch(path, cursor, testUploadSince); err == nil || got != cursor || rows || len(batch.Rounds) != 0 {
			t.Fatalf("after %s: sent %d rounds with cursor %+v, err %v, want nothing, the cursor unchanged and an error", spoil, len(batch.Rounds), got, err)
		}
	}
}
