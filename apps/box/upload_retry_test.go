package main

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestUploadKeepsRejectedRowAndDeliversNewData(t *testing.T) {
	root, dir := uploadTestDirs(t)
	at := time.Date(2026, 11, 12, 1, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	db := testDB(t, path)
	_, err := save(db, Scan{StartedAt: at, CompletedAt: at, Version: "dev", ScanEvidence: ScanEvidence{BootID: "scan"}})
	must(t, err)
	for _, bootID := range []string{"a", "bad", "b"} {
		must(t, saveRound(db, roundAt(at, bootID)))
	}
	// Retry by ID, not slice index, including when there are gaps. A round's
	// children follow it to its new id.
	must(t, func() error {
		tx, err := db.Begin()
		if err != nil {
			return err
		}
		defer tx.Rollback()
		for _, stmt := range []string{`PRAGMA defer_foreign_keys = ON`, `UPDATE rounds SET id = id + 10`, `UPDATE pings SET round_id = round_id + 10`} {
			if _, err := tx.Exec(stmt); err != nil {
				return err
			}
		}
		return tx.Commit()
	}())
	later := at.AddDate(0, 1, 0)
	must(t, saveRound(testDB(t, monthlyPath(dir, later)), roundAt(later, "later")))

	var delivered []string
	var fixed atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b wireBatch
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
			return
		}
		if slices.Contains(bootIDs(b), "bad") && !fixed.Load() {
			http.Error(w, "invalid round", http.StatusBadRequest)
			return
		}
		for _, s := range b.Scans {
			delivered = append(delivered, s.BootID)
		}
		for _, round := range b.Rounds {
			// A round is never sent without its children.
			if len(round.Probes) != 1 {
				t.Errorf("round %s sent with %d probes, want 1", round.BootID, len(round.Probes))
			}
			delivered = append(delivered, round.BootID)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(ackZero))
	}))
	defer srv.Close()
	writeActiveConfig(t, root, srv.URL, "test")
	statePath := filepath.Join(dir, uploadStateFile)
	checkPending := func(want []string) {
		t.Helper()
		if err := runUpload(root, srv.Client()); err == nil || !strings.Contains(err.Error(), "HTTP 400") {
			t.Fatalf("want visible rejection, got %v", err)
		}
		if !slices.Equal(delivered, want) {
			t.Fatalf("delivered %v, want %v", delivered, want)
		}
		delivered = nil
		state := loadUploadStateOrReset(statePath)
		d := deferredBatch{Month: filepath.Base(path), Rounds: rowRange{12, 12}}
		if !slices.Equal(state.Deferred, []deferredBatch{d}) {
			t.Fatalf("retry queue: %+v", state.Deferred)
		}
	}
	checkPending([]string{"scan", "a", "b", "later"})
	must(t, saveRound(db, roundAt(at.Add(time.Minute), "fresh")))
	checkPending([]string{"fresh"})
	fixed.Store(true)
	must(t, runUpload(root, srv.Client()))
	must(t, runUpload(root, srv.Client()))
	if !slices.Equal(delivered, []string{"bad"}) || len(loadUploadStateOrReset(statePath).Deferred) != 0 {
		t.Fatalf("expected only the deferred round to replay once, got %v", delivered)
	}
}

func TestUploadRetryBoundsAndTransientFailures(t *testing.T) {
	b := wireBatch{Scans: make([]wireScan, maxScansPerBatch), Rounds: make([]wireRound, maxRoundsPerBatch)}
	for i := range b.Scans {
		b.Scans[i].id = int64(i + 1)
	}
	for i := range b.Rounds {
		b.Rounds[i].id = int64(i + 1)
	}
	for _, failure := range []error{errors.New("connection dropped"), &uploadHTTPError{statusCode: 401}, &uploadHTTPError{statusCode: 429}, &uploadHTTPError{statusCode: 503}} {
		u := batchSender{send: func(wireBatch) error { return failure }}
		if pending, err := u.deliver("month", b); err != failure || len(pending) != 0 || u.splits != 0 {
			t.Fatalf("unexpected retry for %v: %v %v", failure, pending, err)
		}
	}
	// One bad parent, wherever it is, is found within a run's splits and
	// everything else is delivered.
	for _, bad := range []deferredBatch{
		{Month: "month", Rounds: rowRange{maxRoundsPerBatch, maxRoundsPerBatch}},
		{Month: "month", Rounds: rowRange{1, 1}},
		{Month: "month", Scans: rowRange{7, 7}},
	} {
		u := batchSender{send: func(p wireBatch) error {
			for _, r := range p.Rounds {
				if r.id == bad.Rounds.First {
					return &uploadHTTPError{statusCode: 422}
				}
			}
			for _, s := range p.Scans {
				if s.id == bad.Scans.First {
					return &uploadHTTPError{statusCode: 422}
				}
			}
			return nil
		}}
		pending, err := u.deliver("month", b)
		must(t, err)
		if !slices.Equal(pending, []deferredBatch{bad}) || u.rounds+u.scans != maxRoundsPerBatch+maxScansPerBatch-1 || u.splits > maxSplitsPerRun {
			t.Fatalf("incorrect split for %+v: %+v, %+v", bad, pending, u)
		}
	}
	calls := 0
	u := batchSender{send: func(p wireBatch) error { calls++; return &uploadHTTPError{statusCode: 413} }}
	pending, err := u.deliver("month", b)
	must(t, err)
	if calls > 1+2*maxSplitsPerRun || len(pending) == 0 {
		t.Fatalf("unbounded retries or lost batch: %d calls, %d deferred", calls, len(pending))
	}
}

func TestUploadPrunesDeferredWithDatabase(t *testing.T) {
	root, dir := uploadTestDirs(t)
	path := filepath.Join(dir, uploadStateFile)
	must(t, saveUploadState(path, uploadState{Deferred: []deferredBatch{{Month: "scans-2024-01.db", Scans: rowRange{1, 2}}}}))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(ackZero))
	}))
	defer srv.Close()
	writeActiveConfig(t, root, srv.URL, "test")
	must(t, runUpload(root, srv.Client()))
	data, err := os.ReadFile(path)
	must(t, err)
	if strings.Contains(string(data), "scans-2024-01.db") {
		t.Fatalf("expired range retained: %s", data)
	}
}
