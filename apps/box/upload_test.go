package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeUploadConfig(t *testing.T, dir, endpoint, token string) {
	t.Helper()
	cfg := uploadConfig{Endpoint: endpoint, IngestToken: token}
	data, err := json.Marshal(cfg)
	must(t, err)
	must(t, os.WriteFile(filepath.Join(dir, uploadConfigFile), data, 0o600))
}

func TestRunUploadSkipsWhenUnconfigured(t *testing.T) {
	dir := t.TempDir()
	called := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	if err := runUpload(dir, srv.Client()); err != nil {
		t.Fatalf("runUpload without upload.json: %v", err)
	}
	if called {
		t.Fatal("expected no HTTP calls when upload.json is absent")
	}
}

func TestLoadUploadConfigRejectsPlaintextRemoteHTTP(t *testing.T) {
	dir := t.TempDir()
	writeUploadConfig(t, dir, "http://example.com/api/v1/ingest", "secret-token")

	err := runUpload(dir, nil)
	if err == nil || !strings.Contains(err.Error(), "https") {
		t.Fatalf("got err %v, want https validation error", err)
	}
}

func TestRunUploadStripsPIIAndAdvancesCursor(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)

	// Seed a monthly SQLite DB with PII-bearing local fields: ClientIP,
	// DownloadUUID, UploadUUID, router LAN IP, and local DNS nameservers.
	db := testDB(t, monthlyPath(dir, at))
	clientIP := "198.51.100.42"
	dlUUID := "ndt-secret-download-uuid"
	ulUUID := "ndt-secret-upload-uuid"
	serverFQDN := "ndt-mlab1-lga0t.mlab-oti.measurement-lab.org"
	serverIP := "203.0.113.10"
	dl := 285.4
	dlLat := 12.8
	dlRet := 0.14
	ul := 34.2
	ulLat := 18.1
	iface := "eth0"
	linkType := "ethernet"
	speed := 1000

	_, err := save(db, Scan{
		StartedAt:   at,
		CompletedAt: at.Add(22 * time.Second),
		Version:     "0.2.3",
		Passed:      true,
		Summary: Summary{
			ServerFQDN:             &serverFQDN,
			ServerIP:               &serverIP,
			ClientIP:               &clientIP,
			DownloadUUID:           &dlUUID,
			DownloadThroughput:     &dl,
			DownloadLatency:        &dlLat,
			DownloadRetransmission: &dlRet,
			UploadUUID:             &ulUUID,
			UploadThroughput:       &ul,
			UploadLatency:          &ulLat,
		},
		Link: Link{
			Interface: &iface,
			Type:      &linkType,
			SpeedMbps: &speed,
		},
	})
	must(t, err)

	rttRouter := 0.42
	rttCloudflare := 9.5
	rttDNS := 14.2
	must(t, saveRound(db,
		[]Ping{
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Target: "192.168.1.1", Received: 1, RTT: &rttRouter,
			},
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Target: "1.1.1.1", Received: 1, RTT: &rttCloudflare,
			},
		},
		[]DNSLookup{
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Nameservers: "192.168.1.1,10.0.0.1", Name: "cloudflare.com",
				Resolved: true, RTT: &rttDNS,
			},
		},
	))

	var receivedBodies []string
	var authHeaders []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		b, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
		}
		receivedBodies = append(receivedBodies, string(b))
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"box_id":"bac_test","accepted":{"scans":1,"pings":2,"dns_lookups":1}}`))
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")

	// First upload sends the new rows.
	must(t, runUpload(dir, srv.Client()))
	if len(receivedBodies) != 1 {
		t.Fatalf("got %d requests, want 1", len(receivedBodies))
	}
	if authHeaders[0] != "Bearer ingest_secret_token_123" {
		t.Errorf("Authorization = %q, want Bearer token", authHeaders[0])
	}

	raw := receivedBodies[0]
	for _, forbidden := range []string{
		clientIP, dlUUID, ulUUID, "192.168.1.1", "10.0.0.1",
		"client_ip", "ClientIP", "download_uuid", "DownloadUUID",
		"upload_uuid", "UploadUUID", "nameservers",
	} {
		if strings.Contains(raw, forbidden) {
			t.Errorf("upload payload leaked forbidden value/key %q:\n%s", forbidden, raw)
		}
	}

	var got ingestPayload
	must(t, json.Unmarshal([]byte(raw), &got))
	if len(got.Scans) != 1 || len(got.Pings) != 2 || len(got.DNSLookups) != 1 {
		t.Fatalf("unexpected batch counts: scans=%d pings=%d dns=%d",
			len(got.Scans), len(got.Pings), len(got.DNSLookups))
	}
	if got.Pings[0].Target != "router" || got.Pings[1].Target != "1.1.1.1" {
		t.Errorf("ping targets = [%q, %q], want [router, 1.1.1.1]", got.Pings[0].Target, got.Pings[1].Target)
	}
	if !got.Scans[0].Passed || got.Scans[0].DownloadThroughput == nil || *got.Scans[0].DownloadThroughput != 285.4 {
		t.Errorf("unexpected scan payload: %+v", got.Scans[0])
	}

	// Second upload has no new rows -> sends heartbeat only.
	must(t, runUpload(dir, srv.Client()))
	if len(receivedBodies) != 2 {
		t.Fatalf("got %d requests, want 2", len(receivedBodies))
	}
	var hb ingestPayload
	must(t, json.Unmarshal([]byte(receivedBodies[1]), &hb))
	if len(hb.Scans) != 0 || len(hb.Pings) != 0 || len(hb.DNSLookups) != 0 {
		t.Errorf("expected heartbeat with no rows, got scans=%d pings=%d dns=%d",
			len(hb.Scans), len(hb.Pings), len(hb.DNSLookups))
	}
}

func TestRunUploadRetriesWithoutAdvancingCursorOnServerError(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	db := testDB(t, monthlyPath(dir, at))
	must(t, saveRound(db, []Ping{
		{At: at, ClockSynchronized: true, BootID: "b1", Uptime: 60, Version: "0.2.3", Target: "1.1.1.1", Received: 1},
	}, nil))

	fail := true
	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if fail {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":"db down"}`))
			return
		}
		var payload ingestPayload
		must(t, json.NewDecoder(r.Body).Decode(&payload))
		if len(payload.Pings) != 1 {
			t.Errorf("retry sent %d pings, want 1", len(payload.Pings))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")

	if err := runUpload(dir, srv.Client()); err == nil {
		t.Fatal("expected error on HTTP 500")
	}

	// Cursor must not have advanced; retry succeeds with the same ping.
	fail = false
	must(t, runUpload(dir, srv.Client()))
	if calls != 2 {
		t.Fatalf("calls = %d, want 2", calls)
	}
}

func TestRunUploadRefusesRedirects(t *testing.T) {
	dir := t.TempDir()
	redirected := false
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirected = true
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")

	err := runUpload(dir, defaultUploadClient())
	if err == nil || !strings.Contains(err.Error(), "HTTP 307") {
		t.Fatalf("got err %v, want HTTP 307 rejection", err)
	}
	if redirected {
		t.Fatal("uploader followed redirect and risked forwarding Authorization header")
	}
}

func TestRunUploadPrunesDeletedMonthsAndClampsBackwardScanClock(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)

	// Pre-seed state with an old deleted month.
	must(t, saveUploadState(filepath.Join(dir, uploadStateFile), uploadState{
		Months: map[string]monthCursor{
			"scans-2025-01.db": {ScanID: 99, PingID: 999, DNSID: 500},
		},
	}))

	db := testDB(t, monthlyPath(dir, at))
	// Scan where completed_at stepped backward before started_at.
	_, err := save(db, Scan{
		StartedAt:   at,
		CompletedAt: at.Add(-5 * time.Second),
		Version:     "0.2.3",
		Passed:      false,
		Error:       "clock step",
	})
	must(t, err)

	var got ingestPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		must(t, json.NewDecoder(r.Body).Decode(&got))
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")
	must(t, runUpload(dir, srv.Client()))

	if len(got.Scans) != 1 {
		t.Fatalf("got %d scans, want 1", len(got.Scans))
	}
	if got.Scans[0].CompletedAt != got.Scans[0].StartedAt {
		t.Errorf("completed_at = %q, want clamped to started_at %q",
			got.Scans[0].CompletedAt, got.Scans[0].StartedAt)
	}

	state, err := loadUploadState(filepath.Join(dir, uploadStateFile))
	must(t, err)
	if _, ok := state.Months["scans-2025-01.db"]; ok {
		t.Error("expected deleted month cursor scans-2025-01.db to be pruned")
	}
	if state.Months["scans-2026-12.db"].ScanID != 1 {
		t.Errorf("got scan cursor %d, want 1", state.Months["scans-2026-12.db"].ScanID)
	}
}
