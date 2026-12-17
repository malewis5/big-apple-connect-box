package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

const consentTime = "2026-12-17T12:34:56.123Z"
const sharingEnabled = `{"active":true,"upload_since":"` + consentTime + `"}`

func TestSharingBoundary(t *testing.T) {
	for _, tc := range []struct{ body, want string }{
		{`{"active":false}`, ""},
		{sharingEnabled, consentTime},
		{`{"upload_since":"2024-02-29T00:00:00.000Z","active":true}`, "2024-02-29T00:00:00.000Z"},
	} {
		if got, err := sharingBoundary(strings.NewReader(tc.body)); err != nil || got != tc.want {
			t.Fatalf("%s: boundary %q, err %v", tc.body, got, err)
		}
	}
	for _, body := range []string{
		"", "<html>", "{}", `{"active":null}`, `{"active":"true"}`, `{"active":true}`,
		`{"active":false,"upload_since":null}`, `{"active":true,"upload_since":null}`,
		`{"active":true,"upload_since":1}`, `{"active":true,"upload_since":"2026-12-17T12:34:56Z"}`,
		`{"active":true,"upload_since":"2026-12-17T12:34:56.1234Z"}`,
		`{"active":true,"upload_since":"2026-12-17T12:34:56.123+00:00"}`,
		`{"active":true,"upload_since":"2026-12-17T12:34:56,123Z"}`,
		`{"active":true,"upload_since":"2026-12-17T9:34:56.123Z"}`,
		`{"active":true,"upload_since":"2026-02-29T12:34:56.123Z"}`,
		`{"active":false,"active":true,"upload_since":"` + consentTime + `"}`,
		`{"active":true,"upload_since":"` + consentTime + `","other":0}`,
		sharingEnabled + `{}`, sharingEnabled + strings.Repeat(" ", 1024),
	} {
		if got, err := sharingBoundary(strings.NewReader(body)); err == nil || got != "" {
			t.Errorf("accepted invalid permission response %q", body)
		}
	}
}

func sharingResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body))}
}

func TestSharingCheckFailures(t *testing.T) {
	const token = "private_fixture"
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"unclaimed", 200, `{"active":false}`},
		{"redirect", 307, sharingEnabled},
		{"invalid token", 401, token},
		{"rejected", 403, sharingEnabled},
		{"server error", 503, sharingEnabled},
		{"portal", 200, "<html>" + token},
		{"missing boundary", 200, `{"active":true}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if r.RequestURI != activationPath || r.Method != http.MethodPost || err != nil || len(body) != 0 ||
					r.Header.Get("Authorization") != "Bearer "+token || r.UserAgent() != "" || r.Header.Get("Cookie") != "" {
					t.Error("expected only the authenticated bodyless activation POST")
				}
				w.Header().Set("Location", "/unexpected")
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			writeUploadConfig(t, dir, srv.URL+ingestPath, token)
			var out strings.Builder
			for _, err := range []error{runUpload(dir, srv.Client()), runInventory(dir, srv.Client(), nil, &out)} {
				if (err == nil) != (tc.name == "unclaimed") || err != nil && strings.Contains(err.Error(), token) {
					t.Error("unexpected status or leaked a credential")
				}
			}
			entries, err := os.ReadDir(dir)
			must(t, err)
			if out.Len() != 0 || len(entries) != 1 || entries[0].Name() != uploadConfigFile {
				t.Fatalf("unexpected shared inventory or persisted permission: %q, %v", out.String(), entries)
			}
		})
	}
}

func TestLocalMeasurementAndInventory(t *testing.T) {
	dir := t.TempDir()
	var out strings.Builder
	must(t, runInventory(dir, nil, nil, &out)) // No upload config: no check or snapshot.
	if out.Len() != 0 {
		t.Fatal("unconfigured inventory reported metrics")
	}
	must(t, os.WriteFile(filepath.Join(dir, uploadConfigFile), []byte("{bad config"), 0o600))
	h := piHost()
	at := h.now
	must(t, runPings(dir, h))
	if _, err := os.Stat(monthlyPath(dir, at)); err != nil {
		t.Fatal(err)
	}
	runHealth(dir, h, &out)
	if !strings.Contains(out.String(), "bac_new_rounds=1\n") {
		t.Fatal("local health unavailable")
	}
	out.Reset()
	writeUploadConfig(t, dir, "https://unit.invalid"+ingestPath, "test-token")
	checks := 0
	client := &http.Client{Transport: httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
		checks++
		deadline, ok := r.Context().Deadline()
		if r.URL.Path != activationPath || !ok || time.Until(deadline) > 8*time.Second {
			t.Fatal("unbounded or unexpected inventory request")
		}
		if checks == 1 {
			return sharingResponse(200, sharingEnabled), nil
		}
		return sharingResponse(200, `{"active":false}`), nil
	})}
	must(t, runInventory(dir, client, h, &out))
	if !strings.Contains(out.String(), "bac_new_rounds=1\n") {
		t.Fatal("active inventory unavailable")
	}
	out.Reset()
	must(t, runInventory(dir, client, nil, &out))
	if checks != 2 || out.Len() != 0 {
		t.Fatal("inventory reused stale permission")
	}
}

func TestSharingConfig(t *testing.T) {
	dir := t.TempDir()
	const token = "private_fixture"
	client := &http.Client{Transport: httpsTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Fatal("attempted network request with invalid config")
		return nil, errors.New(token)
	})}
	invalid := func() {
		t.Helper()
		if err := runUpload(dir, client); err == nil || strings.Contains(err.Error(), token) {
			t.Fatal("invalid config accepted or credential disclosed")
		}
	}
	for _, endpoint := range []string{"https://unit.invalid/", "https://unit.invalid/prefix/api/v1/ingest", "https://private_fixture@unit.invalid/api/v1/ingest", "https://unit.invalid/api/v1/ingest?private_fixture", "https://unit.invalid/api/v1/ingest#private_fixture", "http://unit.invalid/api/v1/ingest"} {
		writeUploadConfig(t, dir, endpoint, token)
		invalid()
	}
	writeUploadConfig(t, dir, "https://unit.invalid"+ingestPath, token+"\n")
	invalid()
	writeUploadConfig(t, dir, "https://unit.invalid"+ingestPath, token)
	path := filepath.Join(dir, uploadConfigFile)
	must(t, os.Chmod(path, 0o644))
	invalid()
	must(t, os.Chmod(path, 0o600))
	must(t, os.Rename(path, path+".old"))
	must(t, os.Symlink(path+".old", path))
	invalid()
}

func TestUploadSinceBoundary(t *testing.T) {
	dir := t.TempDir()
	writeUploadConfig(t, dir, "https://unit.invalid"+ingestPath, "test-token")
	start, err := time.Parse(timeFormat, consentTime)
	must(t, err)
	path := monthlyPath(dir, start)
	db := testDB(t, path)
	// More than a full run's budget of old observations, then interleaved
	// eligible, old and unsynchronized rows (including an ineligible tail).
	const skip = maxBatchesPerRun*maxRoundsPerBatch + 1
	_, err = db.Exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<?)
		INSERT INTO rounds(at,clock_synchronized,boot_id,uptime_us,version,duration_us,probe_count,probe_interval_us,probe_timeout_us)
		SELECT ?,1,'old',i,'dev',0,0,0,0 FROM ids`, skip, start.Add(-time.Second).Format(timeFormat))
	must(t, err)
	add := func(id string, delta time.Duration, synced bool) {
		t.Helper()
		at := start.Add(delta)
		r := roundAt(at, id)
		r.ClockSynchronized = synced
		must(t, saveRound(db, r))
		_, err := save(db, Scan{StartedAt: at, CompletedAt: at.Add(time.Minute), Version: "dev", ScanEvidence: ScanEvidence{ClockSynchronized: synced, BootID: id}})
		must(t, err)
	}
	add("boundary", 0, true)
	add("unsynced", time.Hour, false)
	add("too-early", -time.Millisecond, true) // completed after the boundary
	add("later", time.Minute, true)
	add("tail", -time.Hour, true)
	var reply string
	var calls []string
	var sent []wireBatch
	client := &http.Client{Transport: httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
		calls = append(calls, r.URL.Path)
		if r.URL.Path == activationPath {
			if reply == "" {
				return nil, errors.New("test-token")
			}
			return sharingResponse(200, reply), nil
		}
		if r.URL.Path != ingestPath || r.Header.Get("X-Collection-Epoch") != "" {
			t.Fatal("unexpected ingest request")
		}
		var b wireBatch
		must(t, json.NewDecoder(r.Body).Decode(&b))
		sent = append(sent, b)
		return sharingResponse(200, ackZero), nil
	})}
	run := func(response string, want ...string) {
		t.Helper()
		reply, calls, sent = response, nil, nil
		err := runUpload(dir, client)
		if (err != nil) != (reply == "") || err != nil && strings.Contains(err.Error(), "test-token") {
			t.Fatalf("upload status: %v", err)
		}
		if reply == "" || reply == `{"active":false}` {
			if !slices.Equal(calls, []string{activationPath}) {
				t.Fatalf("unexpected requests %v", calls)
			}
			return
		}
		if !slices.Equal(calls, []string{activationPath, ingestPath}) || len(sent) != 1 {
			t.Fatalf("unexpected requests %v", calls)
		}
		b := sent[0]
		if !slices.Equal(bootIDs(b), want) || len(b.Scans) != len(want) {
			t.Fatalf("sent rounds %v and %d scans, want %v", bootIDs(b), len(b.Scans), want)
		}
		for i, id := range want {
			if b.Scans[i].BootID != id || !b.Scans[i].ClockSynchronized || !b.Rounds[i].ClockSynchronized || len(b.Rounds[i].Probes) != 1 {
				t.Fatalf("incorrect scan or round at %d", i)
			}
		}
	}
	run(`{"active":false}`)
	run(sharingEnabled, "boundary", "later")
	statePath := filepath.Join(dir, uploadStateFile)
	state := loadUploadStateOrReset(statePath)
	month := filepath.Base(path)
	if c := state.Months[month]; c.RoundID != skip+5 || c.ScanID != 5 {
		t.Fatalf("didn't advance through excluded tail: %+v", c)
	}
	run(sharingEnabled) // idle active heartbeat
	for id := int64(1); id <= maxRetriesPerRun; id++ {
		state.Deferred = append(state.Deferred, deferredBatch{Month: month, Rounds: rowRange{id, id}})
	}
	state.Deferred = append(state.Deferred, deferredBatch{Month: month, Rounds: rowRange{skip + 1, skip + 5}, Scans: rowRange{1, 5}})
	must(t, saveUploadState(statePath, state))
	run("") // offline: no cached permission
	run(`{"active":false}`)
	if len(loadUploadStateOrReset(statePath).Deferred) != maxRetriesPerRun+1 {
		t.Fatal("pause or failure consumed retries")
	}
	resume := fmt.Sprintf(`{"active":true,"upload_since":%q}`, start.Add(time.Minute).Format(timeFormat))
	run(resume, "later") // fresh boundary applies to both parts of a mixed retry
	if len(loadUploadStateOrReset(statePath).Deferred) != 0 {
		t.Fatal("retry remained pending")
	}
	must(t, os.WriteFile(statePath, []byte("{bad cursor"), 0o600))
	run(resume, "later") // resetting cursors cannot expose earlier data
	add("during-pause", time.Second, true)
	run(resume) // all new rows excluded; still sends a heartbeat
	if c := loadUploadStateOrReset(statePath).Months[month]; c.RoundID != skip+6 || c.ScanID != 6 {
		t.Fatalf("excluded-only cursor: %+v", c)
	}
}
