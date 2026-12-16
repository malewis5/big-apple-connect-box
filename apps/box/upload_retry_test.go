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
	"testing"
	"time"
)

func TestUploadKeepsRejectedRowAndDeliversNewData(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 11, 12, 1, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	db := testDB(t, path)
	_, err := save(db, Scan{StartedAt: at, CompletedAt: at, Version: "scan"})
	must(t, err)
	must(t, saveRound(db, []Ping{
		{At: at, BootID: "a"}, {At: at, BootID: "bad"}, {At: at, BootID: "b"},
	}, []DNSLookup{{At: at, Name: "google.com"}}))
	// Retry by ID, not slice index, including when there are gaps.
	_, err = db.Exec(`UPDATE pings SET id = id + 10`)
	must(t, err)
	later := at.AddDate(0, 1, 0)
	must(t, saveRound(testDB(t, monthlyPath(dir, later)), []Ping{{At: later, BootID: "later"}}, nil))

	var delivered []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b ingestPayload
		if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
			t.Error(err)
			return
		}
		for _, p := range b.Pings {
			if p.BootID == "bad" && r.URL.Path != "/fixed" {
				http.Error(w, "invalid ping", http.StatusBadRequest)
				return
			}
		}
		for _, s := range b.Scans {
			delivered = append(delivered, s.Version)
		}
		for _, p := range b.Pings {
			delivered = append(delivered, p.BootID)
		}
		for _, l := range b.DNSLookups {
			delivered = append(delivered, l.Name)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`))
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL, "test")
	statePath := filepath.Join(dir, uploadStateFile)
	checkPending := func(want []string) {
		t.Helper()
		if err := runUpload(dir, srv.Client()); err == nil || !strings.Contains(err.Error(), "HTTP 400") {
			t.Fatalf("want visible rejection, got %v", err)
		}
		if !slices.Equal(delivered, want) {
			t.Fatalf("delivered %v, want %v", delivered, want)
		}
		delivered = nil
		state := loadUploadStateOrReset(statePath)
		d := deferredBatch{Month: filepath.Base(path), Pings: rowRange{12, 12}}
		if !slices.Equal(state.Deferred, []deferredBatch{d}) {
			t.Fatalf("retry queue: %+v", state.Deferred)
		}
	}
	checkPending([]string{"scan", "a", "b", "google.com", "later"})
	must(t, saveRound(db, []Ping{{At: at.Add(time.Minute), BootID: "fresh"}}, nil))
	checkPending([]string{"fresh"})
	writeUploadConfig(t, dir, srv.URL+"/fixed", "test")
	must(t, runUpload(dir, srv.Client()))
	must(t, runUpload(dir, srv.Client()))
	if !slices.Equal(delivered, []string{"bad"}) || len(loadUploadStateOrReset(statePath).Deferred) != 0 {
		t.Fatalf("expected only the deferred ping to replay once, got %v", delivered)
	}
}

func TestUploadRetryBoundsAndTransientFailures(t *testing.T) {
	b := ingestPayload{Scans: make([]uploadScan, maxScansPerBatch), Pings: make([]uploadPing, maxPingsPerBatch), DNSLookups: make([]uploadDNSLookup, maxDNSPerBatch)}
	for i := range b.Scans {
		b.Scans[i].id = int64(i + 1)
	}
	for i := range b.Pings {
		b.Pings[i].id = int64(i + 1)
	}
	for i := range b.DNSLookups {
		b.DNSLookups[i].id = int64(i + 1)
	}
	for _, failure := range []error{errors.New("connection dropped"), &uploadHTTPError{statusCode: 401}, &uploadHTTPError{statusCode: 429}, &uploadHTTPError{statusCode: 503}} {
		u := batchSender{send: func(ingestPayload) error { return failure }}
		if pending, err := u.deliver("month", b); err != failure || len(pending) != 0 || u.splits != 0 {
			t.Fatalf("unexpected retry for %v: %v %v", failure, pending, err)
		}
	}
	u := batchSender{send: func(p ingestPayload) error {
		if len(p.DNSLookups) > 0 && p.DNSLookups[len(p.DNSLookups)-1].id == maxDNSPerBatch {
			return &uploadHTTPError{statusCode: 422}
		}
		return nil
	}}
	pending, err := u.deliver("month", b)
	must(t, err)
	if len(pending) != 1 || pending[0].DNS != (rowRange{maxDNSPerBatch, maxDNSPerBatch}) || u.dns != maxDNSPerBatch-1 || u.pings != maxPingsPerBatch || u.scans != maxScansPerBatch {
		t.Fatalf("incorrect split: %+v, %+v", pending, u)
	}
	calls := 0
	u = batchSender{send: func(p ingestPayload) error { calls++; return &uploadHTTPError{statusCode: 413} }}
	pending, err = u.deliver("month", b)
	must(t, err)
	if calls > 1+2*maxSplitsPerRun || len(pending) == 0 {
		t.Fatalf("unbounded retries or lost batch: %d calls, %d deferred", calls, len(pending))
	}
}

func TestUploadPrunesDeferredWithDatabase(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, uploadStateFile)
	must(t, saveUploadState(path, uploadState{Deferred: []deferredBatch{{Month: "scans-2024-01.db", Scans: rowRange{1, 2}}}}))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`))
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL, "test")
	must(t, runUpload(dir, srv.Client()))
	data, err := os.ReadFile(path)
	must(t, err)
	if strings.Contains(string(data), "scans-2024-01.db") {
		t.Fatalf("expired range retained: %s", data)
	}
}
