package main

import (
	"encoding/json"
	"fmt"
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

func writeIngestAck(w http.ResponseWriter, payload ingestPayload) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"box_id":"bac_test","accepted":{"scans":%d,"pings":%d,"dns_lookups":%d}}`,
		len(payload.Scans), len(payload.Pings), len(payload.DNSLookups))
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

func TestRunUploadNeverLeaksLocalOrFailurePII(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)

	// Seed BOTH passing and failing rows containing every possible local-only
	// value: ClientIP, M-Lab UUIDs, ServerIP/FQDN, USB MAC interface name,
	// Go DNS resolver error with IPv4 + IPv6, ping-not-run error with router IP,
	// and scan error with captive-portal hostname.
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
	iface := "enxb827eb123456"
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

	_, err = save(db, Scan{
		StartedAt:   at.Add(time.Hour),
		CompletedAt: at.Add(time.Hour + 5*time.Second),
		Version:     "0.2.3",
		Passed:      false,
		Error:       "download: x509: certificate valid for router.home on [2603:7000:abcd::1]:443",
	})
	must(t, err)

	rttRouter := 0.42
	must(t, saveRound(db,
		[]Ping{
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Target: "192.168.1.1", Received: 1, RTT: &rttRouter,
			},
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Target: "1.1.1.1", Received: 0, Output: "no reply",
			},
			{
				At: at.Add(2 * time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 180.5,
				Version: "0.2.3", Target: "8.8.8.8", Received: 0,
				Output: "ping not run: write ip4 192.168.1.23->192.168.1.1: permission denied",
			},
		},
		[]DNSLookup{
			{
				At: at.Add(time.Minute), ClockSynchronized: true, BootID: "boot-1", Uptime: 120.5,
				Version: "0.2.3", Nameservers: "192.168.1.1,10.0.0.1", Name: "cloudflare.com",
				Resolved: false,
				Error:    "lookup cloudflare.com. on 192.168.1.1:53: read udp [2603:7000:abcd::1]:41234->192.168.1.1:53: i/o timeout",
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
		var payload ingestPayload
		if err := json.Unmarshal(b, &payload); err != nil {
			t.Errorf("decode body: %v", err)
		}
		writeIngestAck(w, payload)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")

	must(t, runUpload(dir, srv.Client()))
	if len(receivedBodies) != 1 {
		t.Fatalf("got %d requests, want 1", len(receivedBodies))
	}
	if authHeaders[0] != "Bearer ingest_secret_token_123" {
		t.Errorf("Authorization = %q, want Bearer token", authHeaders[0])
	}

	raw := receivedBodies[0]
	for _, forbidden := range []string{
		clientIP, dlUUID, ulUUID, serverFQDN, serverIP, iface,
		"192.168.1.1", "192.168.1.23", "10.0.0.1", "2603:7000:abcd",
		"router.home", "permission denied", "i/o timeout",
		"client_ip", "download_uuid", "upload_uuid", "server_ip",
		"server_fqdn", "interface", "nameservers", `"error"`, `"output"`,
	} {
		if strings.Contains(raw, forbidden) {
			t.Errorf("upload payload leaked forbidden value/key %q:\n%s", forbidden, raw)
		}
	}

	var got ingestPayload
	must(t, json.Unmarshal([]byte(raw), &got))
	if len(got.Scans) != 2 || len(got.Pings) != 3 || len(got.DNSLookups) != 1 {
		t.Fatalf("unexpected batch counts: scans=%d pings=%d dns=%d",
			len(got.Scans), len(got.Pings), len(got.DNSLookups))
	}
	if got.Pings[0].Target != "router" || !got.Pings[0].Ran {
		t.Errorf("ping[0] = %+v, want router ran=true", got.Pings[0])
	}
	if got.Pings[1].Target != "1.1.1.1" || !got.Pings[1].Ran || got.Pings[1].Received {
		t.Errorf("ping[1] = %+v, want 1.1.1.1 ran=true received=false", got.Pings[1])
	}
	if got.Pings[2].Target != "8.8.8.8" || got.Pings[2].Ran {
		t.Errorf("ping[2] = %+v, want 8.8.8.8 ran=false", got.Pings[2])
	}
	if got.DNSLookups[0].Resolved {
		t.Errorf("dns[0].Resolved = true, want false")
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

func TestRunUploadFromRelativeDotDir(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	db := testDB(t, monthlyPath(dir, at))
	must(t, saveRound(db, []Ping{
		{At: at, ClockSynchronized: true, BootID: "b-rel", Uptime: 60, Version: "0.2.3", Target: "1.1.1.1", Received: 1},
	}, nil))

	var got ingestPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		must(t, json.NewDecoder(r.Body).Decode(&got))
		writeIngestAck(w, got)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")
	t.Chdir(dir)

	// Production main.go invokes runUpload(".", nil); verify relative paths work with mode=ro.
	must(t, runUpload(".", srv.Client()))
	if len(got.Pings) != 1 || got.Pings[0].BootID != "b-rel" {
		t.Fatalf("relative dir upload sent %+v, want 1 ping", got.Pings)
	}
}

func TestRunUploadPreservesRowsOn400AndContinuesPastCorruptShard(t *testing.T) {
	dir := t.TempDir()
	oct := time.Date(2026, 10, 10, 14, 0, 0, 0, time.UTC)
	nov := time.Date(2026, 11, 10, 14, 0, 0, 0, time.UTC)

	// Corrupt/empty October shard should not block November, but runUpload must
	// still return a non-nil error so systemd surfaces the skipped shard.
	must(t, os.WriteFile(monthlyPath(dir, oct), []byte("not sqlite"), 0o600))

	dbNov := testDB(t, monthlyPath(dir, nov))
	must(t, saveRound(dbNov, []Ping{
		{At: nov, ClockSynchronized: true, BootID: "b-nov", Uptime: 60, Version: "0.2.3", Target: "1.1.1.1", Received: 1},
	}, nil))

	reject400 := true
	var heartbeats, dataOK int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload ingestPayload
		must(t, json.NewDecoder(r.Body).Decode(&payload))
		if len(payload.Pings) == 0 && len(payload.Scans) == 0 && len(payload.DNSLookups) == 0 {
			heartbeats++
			writeIngestAck(w, payload)
			return
		}
		if reject400 {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"error":"version mismatch"}`))
			return
		}
		dataOK++
		writeIngestAck(w, payload)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")

	// On 400: returns error, sends best-effort heartbeat, and keeps the rejected row for retry.
	if err := runUpload(dir, srv.Client()); err == nil {
		t.Fatal("expected error on HTTP 400")
	}
	if heartbeats != 1 {
		t.Fatalf("heartbeats = %d, want 1", heartbeats)
	}

	// Once server accepts the schema: November retries the queued row, and
	// runUpload still reports the corrupt October shard as an error.
	reject400 = false
	err := runUpload(dir, srv.Client())
	if err == nil || !strings.Contains(err.Error(), "scans-2026-10.db") {
		t.Fatalf("got err %v, want corrupt October shard error", err)
	}
	if dataOK != 1 {
		t.Fatalf("dataOK = %d, want 1 (November batch uploaded after preserving cursor)", dataOK)
	}
}

func TestRunUploadResetsCursorOnRecreatedShard(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)

	// Stale cursor higher than MAX(id) in recreated shard.
	must(t, saveUploadState(filepath.Join(dir, uploadStateFile), uploadState{
		Months: map[string]monthCursor{
			"scans-2026-12.db": {ScanID: 50, PingID: 500, DNSID: 500},
		},
	}))

	db := testDB(t, monthlyPath(dir, at))
	must(t, saveRound(db, []Ping{
		{At: at, ClockSynchronized: true, BootID: "b-new", Uptime: 60, Version: "0.2.3", Target: "1.1.1.1", Received: 1},
	}, nil))

	var got ingestPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		must(t, json.NewDecoder(r.Body).Decode(&got))
		writeIngestAck(w, got)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")
	must(t, runUpload(dir, srv.Client()))
	if len(got.Pings) != 1 || got.Pings[0].BootID != "b-new" {
		t.Fatalf("expected recreated shard row to upload, got %+v", got.Pings)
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

	must(t, saveUploadState(filepath.Join(dir, uploadStateFile), uploadState{
		Months: map[string]monthCursor{
			"scans-2025-01.db": {ScanID: 99, PingID: 999, DNSID: 500},
		},
	}))

	db := testDB(t, monthlyPath(dir, at))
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
		writeIngestAck(w, got)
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

	state := loadUploadStateOrReset(filepath.Join(dir, uploadStateFile))
	if _, ok := state.Months["scans-2025-01.db"]; ok {
		t.Error("expected deleted month cursor scans-2025-01.db to be pruned")
	}
	if state.Months["scans-2026-12.db"].ScanID != 1 {
		t.Errorf("got scan cursor %d, want 1", state.Months["scans-2026-12.db"].ScanID)
	}
}
