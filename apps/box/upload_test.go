package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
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

const ackZero = `{"box_id":"bac_test","schema":1,"accepted":{"rounds":0,"scans":0}}`

// writeIngestAck answers as a server that newly stored every parent.
func writeIngestAck(w http.ResponseWriter, payload wireBatch) {
	w.Header().Set("Content-Type", "application/json")
	_, _ = fmt.Fprintf(w, `{"box_id":"bac_test","schema":1,"accepted":{"rounds":%d,"scans":%d}}`,
		len(payload.Rounds), len(payload.Scans))
}

// roundAt is a small round that the internet answered, told from others by
// its boot id and its time.
func roundAt(at time.Time, bootID string) Round {
	return Round{
		RoundStamp: RoundStamp{At: at, ClockSynchronized: true, BootID: bootID, UptimeUS: at.Unix() % 86_400 * 1_000_000, Version: "dev"},
		ProbeCount: 1,
		Probes:     []Probe{{Role: TargetCloudflare, Target: "1.1.1.1", Sequence: 1, Outcome: ProbeReply, RTTUS: new(int64(5000))}},
	}
}

// bootIDs returns the boot id of every round in a batch.
func bootIDs(b wireBatch) []string {
	var ids []string
	for _, r := range b.Rounds {
		ids = append(ids, r.BootID)
	}
	return ids
}

// The keys of each object on the wire, as apps/web/lib/measurements/validate.ts
// allows them. That parser refuses a key it does not know and a key that is
// missing, so the two lists must be the same.
var wireKeys = map[string]string{
	"batch":   "app_version rounds scans schema",
	"round":   "at boot_id clock_synchronized duration_us lookups network probe_count probe_interval_us probe_timeout_us probes uptime_us version",
	"probe":   "error offset_us outcome rtt_us seq target",
	"lookup":  "address_count duration_us name offset_us outcome",
	"network": "address_status carrier carrier_changes counters_status duplex has_gateway interface_status link_status mtu offset_us oper_state route_on_wired route_status rx_crc_errors rx_dropped rx_errors speed_mbps tx_dropped tx_errors",
	"scan": "boot_id clock_synchronized completed_at download_latency download_retransmission download_throughput duration_us latency link_speed_mbps link_type " +
		"network passed phases started_at upload_latency upload_throughput uptime_us version",
	"phase":   "direction elapsed_us end_offset_us outcome sample_count setup_end_offset_us start_offset_us truncated",
	"latency": "error offset_us outcome phase rtt_us seq target",
}

// checkKeys fails unless the object has exactly the keys of its kind.
func checkKeys(t *testing.T, kind string, object any) map[string]any {
	t.Helper()
	m, ok := object.(map[string]any)
	if !ok {
		t.Fatalf("%s is %T, not an object", kind, object)
	}
	keys := slices.Sorted(maps.Keys(m))
	if got := strings.Join(keys, " "); got != wireKeys[kind] {
		t.Errorf("%s keys:\n got  %s\n want %s", kind, got, wireKeys[kind])
	}
	return m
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

	// Seed a passing and a failing scan and a round that between them hold
	// every local-only value: addresses, interface names, nameservers, M-Lab
	// ids and server, error text, NDT samples, traffic counters and the
	// box's own health.
	db := testDB(t, monthlyPath(dir, at))
	failed := failedScan()
	failed.Error = "download: x509: certificate valid for router.home on [2603:7000:abcd::1]:443"
	for _, scan := range []Scan{fullScan(), failed} {
		_, err := save(db, scan)
		must(t, err)
	}
	must(t, saveRound(db, fullRound()))

	var receivedBodies []string
	var authHeaders []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		b, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
		}
		receivedBodies = append(receivedBodies, string(b))
		var payload wireBatch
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
		"192.168.", "198.51.100.7", "203.0.113.5", "2603:7000:abcd", "eth0", "wlan0",
		"dl-uuid", "ul-uuid", "measurement-lab.org", "router.home",
		"permission denied", "i/o timeout", "no route to host", "network is unreachable", "stopped after", "hwmon",
		"ingest_secret_token_123",
		// The samples' and counters' numbers, and the box's own.
		"2900003", "116875004", "7654321", `:18,`, `:19,`, `:20,`, `:21,`,
		`"detail"`, `"nameservers"`, `"samples"`, `"device"`, `"bytes"`, `"interface"`, `"ipv4"`, `"gateway"`, `"error":"download`,
	} {
		if strings.Contains(raw, forbidden) {
			t.Errorf("upload payload leaked forbidden value/key %q:\n%s", forbidden, raw)
		}
	}

	// Every object has exactly the keys the server's parser allows.
	var body any
	must(t, json.Unmarshal([]byte(raw), &body))
	batch := checkKeys(t, "batch", body)
	for _, r := range batch["rounds"].([]any) {
		round := checkKeys(t, "round", r)
		checkKeys(t, "network", round["network"])
		for _, p := range round["probes"].([]any) {
			checkKeys(t, "probe", p)
		}
		for _, l := range round["lookups"].([]any) {
			checkKeys(t, "lookup", l)
		}
	}
	for i, s := range batch["scans"].([]any) {
		scan := checkKeys(t, "scan", s)
		if i == 0 {
			checkKeys(t, "network", scan["network"])
		} else if scan["network"] != nil {
			t.Errorf("a network reading that was not made is %v, want null", scan["network"])
		}
		for _, p := range scan["phases"].([]any) {
			checkKeys(t, "phase", p)
		}
		for _, p := range scan["latency"].([]any) {
			checkKeys(t, "latency", p)
		}
	}

	var got wireBatch
	must(t, json.Unmarshal([]byte(raw), &got))
	if got.Schema != 1 || got.AppVersion != version || len(got.Scans) != 2 || len(got.Rounds) != 1 {
		t.Fatalf("unexpected batch: schema=%d version=%q scans=%d rounds=%d", got.Schema, got.AppVersion, len(got.Scans), len(got.Rounds))
	}
	// One packet a row, each with what it came to. Only a packet that never
	// left the box has an error, and only a reply has a round-trip time.
	refused, unreachable, permission := "network_unreachable", "host_unreachable", "permission"
	wantProbes := []wireProbe{
		{Target: "router", Sequence: 1, OffsetUS: 101, Outcome: "reply", RTTUS: new(int64(283))},
		{Target: "router", Sequence: 2, OffsetUS: 500_102, Outcome: "timeout"},
		{Target: "1.1.1.1", Sequence: 1, OffsetUS: 103, Outcome: "send_error", Error: &refused},
		{Target: "1.1.1.1", Sequence: 2, OffsetUS: 500_104, Outcome: "send_error", Error: &unreachable},
		{Target: "8.8.8.8", Sequence: 1, OffsetUS: 105, Outcome: "socket_error", Error: &permission},
		{Target: "8.8.8.8", Sequence: 2, OffsetUS: 500_106, Outcome: "unknown"},
	}
	r := got.Rounds[0]
	if !reflect.DeepEqual(r.Probes, wantProbes) {
		t.Errorf("probes:\n got  %+v\n want %+v", r.Probes, wantProbes)
	}
	wantLookups := []wireLookup{
		{Name: "cloudflare.com", OffsetUS: 4_000_001, DurationUS: 14_200, Outcome: "resolved", AddressCount: new(4)},
		{Name: "google.com", OffsetUS: 4_014_300, DurationUS: 2_000_150, Outcome: "timeout"},
	}
	if !reflect.DeepEqual(r.Lookups, wantLookups) {
		t.Errorf("lookups:\n got  %+v\n want %+v", r.Lookups, wantLookups)
	}
	if r.BootID != "be4c3e01-e1a0-4a1f-bd4f-03b2e4364578" || r.UptimeUS != 57_630_620_000 || r.At != "2026-11-20T15:41:00.012Z" ||
		!r.ClockSynchronized || r.DurationUS != 6_014_450 || r.ProbeCount != 5 || r.ProbeIntervalUS != 500_000 || r.ProbeTimeoutUS != 2_000_000 {
		t.Errorf("round: %+v", r)
	}
	if n := r.Network; n == nil || n.InterfaceStatus != "ok" || n.LinkStatus != "absent" || n.CountersStatus != "unavailable" ||
		n.AddressStatus != "read_error" || n.RouteStatus != "ambiguous" || n.Carrier == nil || !*n.Carrier || *n.RxCRCErrors != 17 || *n.RouteOnWired {
		t.Errorf("network: %+v", n)
	}
	// A scan that failed still carries each half's evidence.
	if f := got.Scans[1]; f.Passed || f.DownloadThroughput != nil || len(f.Phases) != 2 ||
		f.Phases[0].SetupEndOffsetUS == nil || *f.Phases[0].SetupEndOffsetUS != 5_000_019 || f.Phases[1].SetupEndOffsetUS != nil ||
		f.Phases[0].Outcome != "start_error" || f.Phases[1].Outcome != "not_started" || f.Phases[0].EndOffsetUS != nil || len(f.Latency) != 1 {
		t.Errorf("failed scan: %+v", f)
	}
	if p := got.Scans[0]; !p.Passed || *p.DownloadThroughput != 93.5 || *p.LinkType != "ethernet" || *p.LinkSpeedMbps != 1000 ||
		p.UptimeUS != 3_600_250_000 || p.DurationUS != 31_000_456 || len(p.Latency) != 5 || p.Latency[1].Phase != "download" || *p.Latency[1].RTTUS != 48_302 ||
		p.Phases[0].StartOffsetUS != 5_000_001 || p.Phases[1].StartOffsetUS != 15_600_005 ||
		!p.Phases[0].Truncated || *p.Phases[0].ElapsedUS != 10_000_003 {
		t.Errorf("passed scan: %+v", p)
	}

	// Second upload has no new rows -> sends heartbeat only.
	must(t, runUpload(dir, srv.Client()))
	if len(receivedBodies) != 2 {
		t.Fatalf("got %d requests, want 2", len(receivedBodies))
	}
	if want := `{"schema":1,"app_version":"` + version + `"}`; receivedBodies[1] != want {
		t.Errorf("heartbeat is %s, want %s", receivedBodies[1], want)
	}
}

// A long time offline leaves more than one request can carry. Batches are
// cut by their encoded size on whole rounds, in order, with none sent twice.
func TestRunUploadSizesBatchesByBytes(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	db := testDB(t, monthlyPath(dir, at))
	// Rounds as large as a round can be: every packet a round may hold.
	const rounds = 3 * maxRoundsPerBatch
	for i := range rounds {
		r := fullRound()
		r.UptimeUS = int64(i+1) * 60_000_000
		r.ProbeCount = maxProbesPerRound
		r.Probes = nil
		for seq := range maxProbesPerRound {
			r.Probes = append(r.Probes, Probe{Role: TargetRouter, Target: "192.168.0.1", Sequence: seq + 1, OffsetUS: 1_000_000_000, Outcome: ProbeSendError, Error: ProbeErrNetworkUnreachable})
		}
		must(t, saveRound(db, r))
	}

	var uptimes []int64
	requests := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		must(t, err)
		var b wireBatch
		must(t, json.Unmarshal(body, &b))
		requests++
		// The body is the batch's parents and a few bytes around them.
		if len(body) > maxBatchBytes+100 || len(b.Rounds) > maxRoundsPerBatch || len(b.Rounds) == 0 {
			t.Errorf("request of %d bytes and %d rounds", len(body), len(b.Rounds))
		}
		for _, round := range b.Rounds {
			uptimes = append(uptimes, round.UptimeUS)
			if len(round.Probes) != maxProbesPerRound || len(round.Lookups) != 2 || round.Network == nil {
				t.Errorf("round sent short of its children: %d probes, %d lookups", len(round.Probes), len(round.Lookups))
			}
		}
		writeIngestAck(w, b)
	}))
	defer srv.Close()
	writeUploadConfig(t, dir, srv.URL, "test")
	must(t, runUpload(dir, srv.Client()))

	if len(uptimes) != rounds || requests <= 3 || requests > maxBatchesPerRun {
		t.Fatalf("%d rounds in %d requests, want %d cut by size into more than 3", len(uptimes), requests, rounds)
	}
	for i, uptime := range uptimes {
		if uptime != int64(i+1)*60_000_000 {
			t.Fatalf("round %d sent out of order or twice: uptime %d", i+1, uptime)
		}
	}
	if got := loadUploadStateOrReset(filepath.Join(dir, uploadStateFile)).Months[filepath.Base(monthlyPath(dir, at))].RoundID; got != rounds {
		t.Errorf("round cursor = %d, want %d", got, rounds)
	}
}

func TestRunUploadFromRelativeDotDir(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	db := testDB(t, monthlyPath(dir, at))
	must(t, saveRound(db, roundAt(at, "b-rel")))

	var got wireBatch
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		must(t, json.NewDecoder(r.Body).Decode(&got))
		writeIngestAck(w, got)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")
	t.Chdir(dir)

	// Production main.go invokes runUpload(".", nil); verify relative paths work with mode=ro.
	must(t, runUpload(".", srv.Client()))
	if !slices.Equal(bootIDs(got), []string{"b-rel"}) {
		t.Fatalf("relative dir upload sent %+v, want 1 round", got.Rounds)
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
	must(t, saveRound(dbNov, roundAt(nov, "b-nov")))

	reject400 := true
	var heartbeats, dataOK int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload wireBatch
		must(t, json.NewDecoder(r.Body).Decode(&payload))
		if len(payload.Rounds) == 0 && len(payload.Scans) == 0 {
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
			"scans-2026-12.db": {ScanID: 50, RoundID: 500},
		},
	}))

	db := testDB(t, monthlyPath(dir, at))
	must(t, saveRound(db, roundAt(at, "b-new")))

	var got wireBatch
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		must(t, json.NewDecoder(r.Body).Decode(&got))
		writeIngestAck(w, got)
	}))
	defer srv.Close()

	writeUploadConfig(t, dir, srv.URL, "ingest_secret_token_123")
	must(t, runUpload(dir, srv.Client()))
	if !slices.Equal(bootIDs(got), []string{"b-new"}) {
		t.Fatalf("expected recreated shard row to upload, got %+v", got.Rounds)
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

func TestRunUploadPrunesDeletedMonthsAndKeepsBackwardScanClock(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)

	must(t, saveUploadState(filepath.Join(dir, uploadStateFile), uploadState{
		Months: map[string]monthCursor{
			"scans-2025-01.db": {ScanID: 99, RoundID: 999},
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

	var got wireBatch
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
	// The clock stepped back during the scan. Both times go as the box read
	// them: the scan's length is its duration_us, not their difference.
	if got.Scans[0].StartedAt != "2026-12-10T14:00:00.000Z" || got.Scans[0].CompletedAt != "2026-12-10T13:59:55.000Z" {
		t.Errorf("times sent as %q to %q, want them as recorded", got.Scans[0].StartedAt, got.Scans[0].CompletedAt)
	}

	state := loadUploadStateOrReset(filepath.Join(dir, uploadStateFile))
	if _, ok := state.Months["scans-2025-01.db"]; ok {
		t.Error("expected deleted month cursor scans-2025-01.db to be pruned")
	}
	if state.Months["scans-2026-12.db"].ScanID != 1 {
		t.Errorf("got scan cursor %d, want 1", state.Months["scans-2026-12.db"].ScanID)
	}
}
