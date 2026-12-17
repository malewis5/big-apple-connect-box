package main

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestHealthInventory(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	h.files[cpuTemperaturePath] = "47890\n"
	at := h.now.Add(-2 * time.Minute)
	older := at.AddDate(0, -1, 0)
	_, err := save(testDB(t, monthlyPath(dir, older)), Scan{StartedAt: older, CompletedAt: older, Error: "private\nbac_secret=1"})
	must(t, err)
	db := testDB(t, monthlyPath(dir, at))
	for _, bootID := range []string{"uploaded", "waiting"} {
		r := fullRound() // with addresses, names and error text that must not be printed
		r.At, r.BootID = at, bootID
		must(t, saveRound(db, r))
	}
	generation, err := readShardGeneration(db)
	must(t, err)
	// Keep good shards useful alongside a broken one. A cursor beyond the
	// last row is treated as a replay, just as in the uploader, and so is a
	// cursor saved for another generation of the file: the older month's
	// scan is counted though a cursor says it was sent.
	must(t, os.WriteFile(monthlyPath(dir, at.AddDate(0, -2, 0)), []byte("not a database"), 0600))
	statePath := filepath.Join(dir, uploadStateFile)
	state := `{"months":{"scans-2026-11.db":{"generation":"` + generation + `","round_id":1,"scan_id":50},"scans-2026-10.db":{"generation":"replaced","scan_id":1}},` +
		`"last_data_upload_at":"2026-11-20T14:41:00Z","deferred":[{"reason":"private"}]}`
	must(t, os.WriteFile(statePath, []byte(state), 0600))
	writeUploadConfig(t, dir, "https://example.invalid", "secret-token")
	var out strings.Builder
	runHealth(dir, h, &out)
	const want = `bac_measurement_age_min=2
bac_data_upload_age_min=60
bac_new_scans=1
bac_new_rounds=1
bac_deferred_batches=1
bac_unreadable_dbs=1
bac_clock_synchronized=1
bac_cpu_temp_c=47
`
	if out.String() != want {
		t.Fatalf("inventory:\n%swant:\n%s", out.String(), want)
	}
	if len(h.pinged) != 0 || strings.Contains(strings.Join(h.calls, " "), "lookup ") {
		t.Errorf("unexpected network calls: %v", h.calls)
	}
	got, err := os.ReadFile(statePath)
	must(t, err)
	if string(got) != state {
		t.Error("health modified upload state")
	}
}

func TestManagedInventoryUploadWindow(t *testing.T) {
	dir := t.TempDir()
	writeUploadConfig(t, dir, "https://unit.invalid"+ingestPath, "test-token")
	client := &http.Client{Transport: httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != uploadPolicyPath {
			t.Fatal("unexpected inventory request")
		}
		return policyResponse(200, policyEnabled), nil
	})}
	start, err := time.Parse(timeFormat, consentTime)
	must(t, err)
	h := piHost()
	h.now = start.Add(10 * time.Minute)
	path := monthlyPath(dir, start)
	db := testDB(t, path)
	for _, row := range []struct {
		at, completed time.Duration
		synced        bool
	}{
		{0, time.Minute, true},                     // already uploaded
		{0, 2 * time.Minute, true},                 // exact boundary
		{-time.Millisecond, 8 * time.Minute, true}, // completed in the window, started before it
		{9 * time.Minute, 9 * time.Minute, false},  // newest, but unsynchronized
	} {
		r := roundAt(start.Add(row.at), "boot")
		r.ClockSynchronized = row.synced
		must(t, saveRound(db, r))
		_, err := save(db, Scan{StartedAt: r.At, CompletedAt: start.Add(row.completed), ScanEvidence: ScanEvidence{ClockSynchronized: row.synced}})
		must(t, err)
	}
	generation, err := readShardGeneration(db)
	must(t, err)
	month := filepath.Base(path)
	state := uploadState{
		Months:           map[string]monthCursor{month: {Generation: generation, ScanID: 1, RoundID: 1}},
		Deferred:         []deferredBatch{{Month: month, Rounds: rowRange{3, 4}}},
		LastDataUploadAt: start.Add(-time.Millisecond),
	}
	statePath := filepath.Join(dir, uploadStateFile)
	must(t, saveUploadState(statePath, state))
	var out strings.Builder
	check := func(lines ...string) {
		t.Helper()
		for _, line := range lines {
			if !strings.Contains(out.String(), line+"\n") {
				t.Fatalf("missing %s in:\n%s", line, out.String())
			}
		}
		out.Reset()
	}
	must(t, runInventory(dir, client, h, &out))
	check("bac_measurement_age_min=8", "bac_new_scans=1", "bac_new_rounds=1", "bac_deferred_batches=-1", "bac_data_upload_age_min=-1")
	runHealth(dir, h, &out)
	check("bac_measurement_age_min=1", "bac_new_scans=3", "bac_new_rounds=3", "bac_deferred_batches=1", "bac_data_upload_age_min=10")
	state.LastDataUploadAt = start
	must(t, saveUploadState(statePath, state))
	must(t, runInventory(dir, client, h, &out))
	check("bac_data_upload_age_min=10")
}

func TestHealthMissingAndCorruptTelemetry(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	delete(h.files, synchronizedPath)
	h.files[cpuTemperaturePath] = "900000\nbac_secret=1"
	check := func(want ...string) {
		t.Helper()
		var out strings.Builder
		runHealth(dir, h, &out)
		for _, line := range want {
			if !strings.Contains(out.String(), line+"\n") {
				t.Errorf("missing %q in:\n%s", line, out.String())
			}
		}
	}
	check("bac_measurement_age_min=-1", "bac_data_upload_age_min=-1", "bac_new_scans=0", "bac_new_rounds=0", "bac_clock_synchronized=0", "bac_cpu_temp_c=-1")
	entries, err := os.ReadDir(dir)
	must(t, err)
	if len(entries) != 0 {
		t.Fatalf("health created %v", entries)
	}
	must(t, os.WriteFile(monthlyPath(dir, h.now.AddDate(0, -1, 0)), []byte("broken"), 0600))
	check("bac_new_scans=-1", "bac_new_rounds=-1", "bac_unreadable_dbs=1")
	db := testDB(t, monthlyPath(dir, h.now))
	_, err = save(db, Scan{CompletedAt: h.now.Add(-48 * time.Hour)})
	must(t, err)
	check("bac_measurement_age_min=2880", "bac_new_scans=1")
	must(t, os.WriteFile(filepath.Join(dir, uploadStateFile), []byte("{broken"), 0600))
	check("bac_measurement_age_min=2880", "bac_data_upload_age_min=-1", "bac_new_scans=-1", "bac_deferred_batches=-1")
}

func TestHealthBounds(t *testing.T) {
	h := piHost()
	if ageMinutes(h.now, h.now.Add(time.Second)) != -1 || ageMinutes(h.now, h.now.AddDate(-1, 0, 0)) != 43200 {
		t.Fatal("future timestamps must be unknown and old ages capped")
	}
	dir := t.TempDir()
	db := testDB(t, monthlyPath(dir, h.now))
	_, err := db.Exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=10000)
		INSERT INTO scans (started_at, completed_at, clock_synchronized, boot_id, uptime_us, duration_us, version, passed)
		SELECT '', 'private', 0, '', 0, 0, '', 0 FROM n`)
	must(t, err)
	var out strings.Builder
	runHealth(dir, h, &out)
	if !strings.Contains(out.String(), "bac_new_scans=10000\n") || !strings.Contains(out.String(), "bac_measurement_age_min=-1\n") {
		t.Errorf("inventory: %s", out.String())
	}
}

func TestHealthDataUploadAgeExcludesHeartbeatsAndErrors(t *testing.T) {
	dir := t.TempDir()
	db := testDB(t, monthlyPath(dir, time.Now()))
	_, err := save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now(), ScanEvidence: ScanEvidence{ClockSynchronized: true}})
	must(t, err)
	var fail atomic.Bool
	srv := newIngestServer(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if fail.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		_, _ = w.Write([]byte(ackZero))
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL+ingestPath, "secret")
	before := time.Now()
	must(t, runUpload(dir, srv.Client()))
	path := filepath.Join(dir, uploadStateFile)
	uploaded := loadUploadStateOrReset(path).LastDataUploadAt
	if uploaded.Before(before) || uploaded.After(time.Now()) {
		t.Fatalf("data upload time = %v, want time of this upload", uploaded)
	}
	must(t, runUpload(dir, srv.Client())) // only a heartbeat
	if !loadUploadStateOrReset(path).LastDataUploadAt.Equal(uploaded) {
		t.Fatal("heartbeat changed last data upload time")
	}
	_, err = save(db, Scan{StartedAt: time.Now(), CompletedAt: time.Now(), ScanEvidence: ScanEvidence{ClockSynchronized: true}})
	must(t, err)
	fail.Store(true)
	if err := runUpload(dir, srv.Client()); err == nil {
		t.Fatal("expected upload failure")
	}
	if !loadUploadStateOrReset(path).LastDataUploadAt.Equal(uploaded) {
		t.Fatal("failed batch changed last data upload time")
	}
}
