package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/m-lab/ndt7-client-go"
	"github.com/m-lab/ndt7-client-go/spec"
)

func checkMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != want {
		t.Errorf("%s: mode %04o, want %04o", path, got, want)
	}
}

func TestMonthlyWAL(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2027, 4, 30, 23, 30, 0, 0, time.FixedZone("EDT", -4*3600))
	path := monthlyPath(dir, at)
	if filepath.Base(path) != "scans-2027-05.db" {
		t.Fatal(path)
	}
	db := testDB(t, path)
	// Check two different connections. synchronous is a connection setting.
	for range 2 {
		c, err := db.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		var journal string
		var sync int
		if err = c.QueryRowContext(t.Context(), `PRAGMA journal_mode`).Scan(&journal); err != nil || journal != "wal" {
			t.Fatalf("journal %q: %v", journal, err)
		}
		if err = c.QueryRowContext(t.Context(), `PRAGMA synchronous`).Scan(&sync); err != nil || sync != 1 {
			t.Fatalf("synchronous %d: %v", sync, err)
		}
	}
	for _, suffix := range []string{"", "-wal", "-shm"} {
		checkMode(t, path+suffix, 0600)
	}
}

func TestMonthlyRetention(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2027, 3, 31, 23, 0, 0, 0, time.UTC)
	expired := []string{"scans-2026-02.db", "scans-2026-02.db-wal", "scans-2026-02.db-shm", "scans-2025-12.db-wal"}
	kept := []string{"scans-2026-03.db", "scans-2027-03.db", "scans-2028-01.db", "scans-2020-13.db", "scans.db", "scans-2020-01.db.bak"}
	// A full year of newer monthly databases makes February eligible for deletion.
	for i := 1; i < 12; i++ {
		kept = append(kept, fmt.Sprintf("scans-%s.db", time.Date(now.Year(), now.Month()-time.Month(i), 1, 0, 0, 0, 0, time.UTC).Format(monthFormat)))
	}
	for _, name := range slices.Concat(expired, kept) {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := pruneMonths(dir, now, false); err != nil {
		t.Fatal(err)
	}
	for _, name := range expired {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
	if err := pruneMonths(dir, now, true); err != nil {
		t.Fatal(err)
	}
	for _, name := range expired {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expired %s: %v", name, err)
		}
	}
	for _, name := range kept {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
}

func bytesAt(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
func readHealth(t *testing.T, dir string) health {
	t.Helper()
	var h health
	if err := json.Unmarshal(bytesAt(t, filepath.Join(dir, "health.json")), &h); err != nil {
		t.Fatal(err)
	}
	return h
}
func goodClient() *fakeClient {
	return &fakeClient{fqdn: "ndt-mlab1.example.org", measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(10 * time.Second), spec.TestUpload: uploaded(10 * time.Second),
	}}
}

func TestHealthAcrossMonths(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	first := time.Date(2027, 1, 31, 0, 0, 0, 0, time.UTC)
	for _, at := range []time.Time{first, first.Add(time.Minute), first.Add(24 * time.Hour)} {
		h.now = at
		if err := runPings(dir, h); err != nil {
			t.Fatal(err)
		}
	}
	current := first.Add(24 * time.Hour).Format(timeFormat)
	got := readHealth(t, dir)
	if got.Pings24h != 2 || got.LastPingOKAt != current || got.LastScanOKAt != "" || got.LastError != "none" {
		t.Fatalf("after rollover: %+v", got)
	}
	for _, tc := range []struct {
		month string
		n     int64
	}{{"scans-2027-01.db", 6}, {"scans-2027-02.db", 3}} {
		db := testDB(t, filepath.Join(dir, tc.month))
		if got := readRows(t, db, "SELECT count(*) FROM pings"); got[0][0] != tc.n {
			t.Errorf("%s: %v", tc.month, got)
		}
		db.Close()
	}
	// The clock suddenly jumps forward but is not synchronized. Keep all
	// private data and never hand the updater a future health confirmation.
	h.now = first.AddDate(5, 0, 0)
	delete(h.files, synchronizedPath)
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if got := readHealth(t, dir); got.LastPingOKAt != current {
		t.Fatal(got)
	}
	checkMode(t, filepath.Join(dir, "scans-2027-01.db"), 0600)
}

func checkDocument(t *testing.T, data []byte, fields string) map[string]any {
	t.Helper()
	var got map[string]any
	if err := json.Unmarshal(data, &got); err != nil {
		t.Fatal(err)
	}
	want := strings.Fields(fields)
	if len(got) != len(want) {
		t.Errorf("unexpected fields: %s", data)
	}
	for _, key := range want {
		if _, ok := got[key]; !ok {
			t.Errorf("missing %s: %s", key, data)
		}
	}
	for _, pii := range []string{"203.0.113.5", "198.51.100.7", "dl-uuid", "ul-uuid", "192.168.0.1", "eth0", testBootID, "private-err", "1.1.1.1", "8.8.8.8"} {
		if bytes.Contains(data, []byte(pii)) {
			t.Errorf("found private value %q in %s", pii, data)
		}
	}
	return got
}

func TestHandoffAllowlistAndErrors(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	var okPing string
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if err := run(dir, goodClient(), h); err != nil {
		t.Fatal(err)
	}
	okScan := readHealth(t, dir).LastScanOKAt
	h.lookups = nil
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if got := readHealth(t, dir); got.LastError != "dns" || got.LastScanOKAt != okScan || !got.LastScanPassed {
		t.Fatal(got)
	} else {
		okPing = got.LastPingOKAt
	}
	h.pings = map[string]error{"1.1.1.1": errors.New("private-err"), "8.8.8.8": errNoRoute}
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if got := readHealth(t, dir); got.LastError != "network" || got.LastPingOKAt != okPing {
		t.Fatal(got)
	}
	c := goodClient()
	c.startErr = map[spec.TestKind]error{spec.TestUpload: errors.New("private-err 198.51.100.7")}
	if err := run(dir, c, h); err == nil {
		t.Fatal("expected failed scan")
	}
	if got := readHealth(t, dir); got.LastError != "scan" || got.LastScanPassed || got.LastScanOKAt == "" || got.LastScanOKAt != okScan || got.LastPingOKAt != okPing {
		t.Fatal(got)
	}
	healthPath := filepath.Join(dir, "health.json")
	checkMode(t, healthPath, 0644)
	checkDocument(t, bytesAt(t, healthPath), "updated_at last_ping_ok_at last_scan_ok_at last_scan_passed pings_24h db_mb last_error")
	out := filepath.Join(dir, "outbox")
	checkMode(t, out, 0770)
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 5 {
		t.Fatalf("outbox %v: %v", entries, err)
	}
	for _, e := range entries {
		p := filepath.Join(out, e.Name())
		checkMode(t, p, 0660)
		gz, err := gzip.NewReader(bytes.NewReader(bytesAt(t, p)))
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(gz)
		if err != nil {
			t.Fatal(err)
		}
		gz.Close()
		var m map[string]any
		switch {
		case strings.HasSuffix(p, "-scan.json.gz"):
			m = checkDocument(t, data, "schema kind started_at completed_at version passed error_kind server_fqdn download_throughput download_latency download_retransmission upload_throughput upload_latency link_type link_speed_mbps")
			if m["server_fqdn"] != "ndt-mlab1.example.org" || m["link_type"] != "ethernet" {
				t.Error(m)
			}
		case strings.HasSuffix(p, "-pings.json.gz"):
			m = checkDocument(t, data, "schema kind at clock_synchronized uptime_s version router_ok router_rtt_ms internet_ok internet_rtt_ms dns_ok dns_rtt_ms")
			if m["router_ok"] != true || m["router_rtt_ms"] != 0.283 {
				t.Error(m)
			}
		default:
			t.Fatalf("unrecognized name %s", e.Name())
		}
		if m["schema"] != float64(1) {
			t.Error(m)
		}
	}
	// If the monthly file is unreadable, there is still a zero-PII health update.
	h.now = h.now.AddDate(0, 1, 0)
	if err := os.WriteFile(monthlyPath(dir, h.now), []byte("private-err"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := runPings(dir, h); err == nil {
		t.Fatal("accepted bad DB")
	}
	if got := readHealth(t, dir); got.LastError != "db" || got.LastScanOKAt != okScan {
		t.Error(got)
	}
}

func TestConcurrentHandoff(t *testing.T) {
	dir := t.TempDir()
	start := make(chan struct{})
	done := make(chan error, 2)
	go func() { <-start; done <- run(dir, goodClient(), piHost()) }()
	go func() { <-start; done <- runPings(dir, piHost()) }()
	close(start)
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if h := readHealth(t, dir); h.LastPingOKAt == "" || h.LastScanOKAt == "" || !h.LastScanPassed || h.Pings24h != 1 {
		t.Fatal(h)
	}
}

func TestOutboxConsentAndCap(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "config.json")
	for _, tc := range []struct {
		raw        string
		share, bad bool
	}{{"{}", true, false}, {`{"share_data":true}`, true, false}, {`{"share_data":false}`, false, false}, {`{"share_data":null}`, false, true}, {"{", false, true}} {
		if err := os.WriteFile(config, []byte(tc.raw), 0640); err != nil {
			t.Fatal(err)
		}
		share, err := shareData(dir)
		if share != tc.share || (err != nil) != tc.bad {
			t.Errorf("%s: %v,%v", tc.raw, share, err)
		}
	}
	if err := os.WriteFile(config, []byte(`{"share_data":false}`), 0640); err != nil {
		t.Fatal(err)
	}
	h := piHost()
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if readHealth(t, dir).Pings24h != 1 {
		t.Fatal("opting out disabled measurement")
	}
	out := filepath.Join(dir, "outbox")
	if _, err := os.Stat(out); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("created outbox while sharing was off")
	}
	if err := os.Remove(config); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(out, 0770); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 100; i++ {
		if err := os.WriteFile(filepath.Join(out, fmt.Sprintf("%d-scan.json.gz", i)), nil, 0660); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		if err := enqueue(dir, time.UnixMilli(101), sharedPings{Kind: "pings", Schema: 1}); err != nil {
			t.Fatal(err)
		}
	}
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 100 {
		t.Fatalf("outbox %d, %v", len(entries), err)
	}
	for _, name := range []string{"1-scan.json.gz", "2-scan.json.gz"} {
		if _, err := os.Stat(filepath.Join(out, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatal(name)
		}
	}
	for _, name := range []string{"101-pings.json.gz", "102-pings.json.gz"} {
		checkMode(t, filepath.Join(out, name), 0660)
	}
}

func TestAtomicHandoffFailure(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "health.json")
	old := []byte("old")
	if err := os.WriteFile(p, old, 0644); err != nil {
		t.Fatal(err)
	}
	if err := atomicFile(dir, p, 0644, func(w io.Writer) error { _, _ = w.Write([]byte("partial")); return io.ErrUnexpectedEOF }); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	if !bytes.Equal(bytesAt(t, p), old) {
		t.Fatal("replaced complete file on error")
	}
	if _, err := os.Stat(filepath.Join(dir, ".handoff.tmp")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("left temporary file")
	}
}

// One synchronized wake two years ahead creates a future shard. Twelve
// earlier months and their sidecars must still be available afterwards.
func TestRunPingsClockAheadKeepsHistory(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	start := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	for i := range 13 {
		p := monthlyPath(dir, start.AddDate(0, i, 0))
		for _, suffix := range []string{"", "-wal", "-shm"} {
			if err := os.WriteFile(p+suffix, []byte("retained"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	h.now = start.AddDate(3, 0, 0)
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	for i := range 13 {
		p := monthlyPath(dir, start.AddDate(0, i, 0))
		for _, suffix := range []string{"", "-wal", "-shm"} {
			data, err := os.ReadFile(p + suffix)
			if i == 0 {
				if !errors.Is(err, os.ErrNotExist) {
					t.Errorf("oldest file %s: %v", p+suffix, err)
				}
			} else if err != nil || string(data) != "retained" {
				t.Errorf("lost %s: %v", p+suffix, err)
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
		if err := runPings(dir, h); err != nil {
			t.Fatal(err)
		}
	}
	// Neither an orphan WAL nor a similarly named file is a database.
	for _, name := range []string{"scans-2099-01.db-wal", "scans-2099-99.db"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	epoch := time.Unix(0, 0).UTC()
	h.now = epoch
	delete(h.files, synchronizedPath)
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(monthlyPath(dir, epoch)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected epoch shard: %v", err)
	}
	db := testDB(t, monthlyPath(dir, at))
	for _, table := range []string{"pings", "dns_lookups"} {
		var n int
		if err := db.QueryRow(`SELECT COUNT(*) FROM `+table+` WHERE at=? AND clock_synchronized=0`, epoch.Format(timeFormat)).Scan(&n); err != nil || n == 0 {
			t.Fatalf("%s lost boot observations: n=%d err=%v", table, n, err)
		}
	}
}

func TestOutboxKeepsNewBatchAfterClockReset(t *testing.T) {
	dir := t.TempDir()
	out := filepath.Join(dir, "outbox")
	if err := os.Mkdir(out, 0770); err != nil {
		t.Fatal(err)
	}
	for i := range maxBatches {
		name := fmt.Sprintf("%d-scan.json.gz", 1000+i)
		if err := os.WriteFile(filepath.Join(out, name), nil, 0660); err != nil {
			t.Fatal(err)
		}
	}
	if err := enqueue(dir, time.UnixMilli(1), sharedPings{Schema: 1, Kind: "pings"}); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 100 {
		t.Fatalf("%d entries: %v", len(entries), err)
	}
	checkMode(t, filepath.Join(out, "1-pings.json.gz"), 0660)
	if _, err := os.Stat(filepath.Join(out, "1000-scan.json.gz")); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("oldest existing batch should have gone: %v", err)
	}
}

func TestOptOutPurgesQueuedBatches(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	out := filepath.Join(dir, "outbox")
	for _, name := range []string{"unrecognized.json.gz", "keep.txt"} {
		if err := os.WriteFile(filepath.Join(out, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"share_data":false}`), 0640); err != nil {
		t.Fatal(err)
	}
	if err := runPings(dir, h); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep.txt" {
		t.Fatalf("remaining entries %v: %v", entries, err)
	}
	if got := readHealth(t, dir).Pings24h; got != 2 {
		t.Errorf("local rounds=%d, want 2", got)
	}
}
