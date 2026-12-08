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
	"github.com/malewis5/big-apple-connect-box/apps/box/diag"
)

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func checkMode(t *testing.T, path string, want os.FileMode) {
	t.Helper()
	info, err := os.Stat(path)
	must(t, err)
	if got := info.Mode().Perm(); got != want {
		t.Errorf("%s: mode %04o, want %04o", path, got, want)
	}
}

// gone fails the test unless nothing is at path.
func gone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("%s should not exist: %v", path, err)
	}
}

// writeFiles writes data to each name in dir with mode.
func writeFiles(t *testing.T, dir string, data []byte, mode os.FileMode, names ...string) {
	t.Helper()
	for _, name := range names {
		must(t, os.WriteFile(filepath.Join(dir, name), data, mode))
	}
}

func bytesAt(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	must(t, err)
	return data
}

func readHealth(t *testing.T, dir string) health {
	t.Helper()
	var h health
	must(t, json.Unmarshal(bytesAt(t, filepath.Join(dir, "health.json")), &h))
	return h
}

func goodClient() *fakeClient {
	return &fakeClient{fqdn: "ndt-mlab1.example.org", measured: map[spec.TestKind]*ndt7.LatestMeasurements{
		spec.TestDownload: downloaded(10 * time.Second), spec.TestUpload: uploaded(10 * time.Second),
	}}
}

func TestMonthlyWAL(t *testing.T) {
	at := time.Date(2027, 4, 30, 23, 30, 0, 0, time.FixedZone("EDT", -4*3600))
	path := monthlyPath(t.TempDir(), at)
	if filepath.Base(path) != "scans-2027-05.db" {
		t.Fatal(path)
	}
	db := testDB(t, path)
	// Check two different connections. synchronous is a connection setting.
	for range 2 {
		c, err := db.Conn(t.Context())
		must(t, err)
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
	writeFiles(t, dir, nil, 0600, slices.Concat(expired, kept)...)
	// Nothing goes before the clock is synchronized.
	must(t, pruneMonths(dir, now, false))
	for _, name := range expired {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
	must(t, pruneMonths(dir, now, true))
	for _, name := range expired {
		gone(t, filepath.Join(dir, name))
	}
	for _, name := range kept {
		checkMode(t, filepath.Join(dir, name), 0600)
	}
}

func TestHealthAcrossMonths(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	first := time.Date(2027, 1, 31, 0, 0, 0, 0, time.UTC)
	for _, at := range []time.Time{first, first.Add(time.Minute), first.Add(24 * time.Hour)} {
		h.now = at
		must(t, runPings(dir, h))
	}
	current := first.Add(24 * time.Hour).Format(timeFormat)
	if got := readHealth(t, dir); got.Pings24h != 2 || got.LastPingOKAt != current || got.LastScanOKAt != "" || got.LastError != "none" {
		t.Fatalf("after rollover: %+v", got)
	}
	for month, n := range map[string]int64{"scans-2027-01.db": 6, "scans-2027-02.db": 3} {
		db := testDB(t, filepath.Join(dir, month))
		if got := readRows(t, db, "SELECT count(*) FROM pings"); got[0][0] != n {
			t.Errorf("%s: %v", month, got)
		}
		db.Close()
	}
	// The clock suddenly jumps forward but is not synchronized. Keep all
	// private data and never hand the updater a future health confirmation.
	h.now = first.AddDate(5, 0, 0)
	delete(h.files, synchronizedPath)
	must(t, runPings(dir, h))
	if got := readHealth(t, dir); got.LastPingOKAt != current {
		t.Fatal(got)
	}
	checkMode(t, filepath.Join(dir, "scans-2027-01.db"), 0600)
}

// checkDocument checks that data holds exactly fields and no private value.
func checkDocument(t *testing.T, data []byte, fields string) map[string]any {
	t.Helper()
	var got map[string]any
	must(t, json.Unmarshal(data, &got))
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
	must(t, runPings(dir, h))
	must(t, run(dir, goodClient(), h))
	okScan := readHealth(t, dir).LastScanOKAt
	h.lookups = nil
	must(t, runPings(dir, h))
	got := readHealth(t, dir)
	if got.LastError != "dns" || got.LastScanOKAt != okScan || !got.LastScanPassed {
		t.Fatal(got)
	}
	okPing := got.LastPingOKAt
	h.now = h.now.Add(time.Minute)
	h.pings = map[string]error{"1.1.1.1": errors.New("private-err"), "8.8.8.8": errNoRoute}
	must(t, runPings(dir, h))
	got = readHealth(t, dir)
	if got.LastError != "network" || got.LastPingOKAt == okPing || got.LastPingOKAt != got.UpdatedAt {
		t.Fatal(got)
	}
	okPing = got.LastPingOKAt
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
	if err != nil || len(entries) != 6 {
		t.Fatalf("outbox %v: %v", entries, err)
	}
	for _, e := range entries {
		p := filepath.Join(out, e.Name())
		// Diagnostics carry an error's scrubbed text, never its addresses,
		// and are readable by whichever account didn't write them last.
		if e.Name() == "diag.json" {
			checkMode(t, p, 0644)
			if got := diag.Read(p); len(got) != 1 || got[0].Code != "scan.ndt7_failed" || got[0].Message != "upload: private-err [redacted]" {
				t.Errorf("diagnostics %+v, want the failed scan without its address", got)
			}
			continue
		}
		checkMode(t, p, 0660)
		gz, err := gzip.NewReader(bytes.NewReader(bytesAt(t, p)))
		must(t, err)
		data, err := io.ReadAll(gz)
		must(t, err)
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
	must(t, os.WriteFile(monthlyPath(dir, h.now), []byte("private-err"), 0600))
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
		must(t, <-done)
	}
	if h := readHealth(t, dir); h.LastPingOKAt == "" || h.LastScanOKAt == "" || !h.LastScanPassed || h.Pings24h != 1 {
		t.Fatal(h)
	}
}

func TestOutboxConsentAndCap(t *testing.T) {
	dir := t.TempDir()
	config := filepath.Join(dir, "config.json")
	for raw, want := range map[string]struct{ share, bad bool }{
		"{}": {true, false}, `{"share_data":true}`: {true, false}, `{"share_data":false}`: {false, false},
		`{"share_data":null}`: {false, true}, "{": {false, true},
	} {
		must(t, os.WriteFile(config, []byte(raw), 0640))
		if share, err := shareData(dir); share != want.share || (err != nil) != want.bad {
			t.Errorf("%s: %v,%v", raw, share, err)
		}
	}
	must(t, os.WriteFile(config, []byte(`{"share_data":false}`), 0640))
	must(t, runPings(dir, piHost()))
	if readHealth(t, dir).Pings24h != 1 {
		t.Fatal("opting out disabled measurement")
	}
	out := filepath.Join(dir, "outbox")
	gone(t, out) // never created while sharing was off
	must(t, os.Remove(config))
	must(t, os.Mkdir(out, 0770))
	for i := 1; i <= 100; i++ {
		writeFiles(t, out, nil, 0660, fmt.Sprintf("%d-scan.json.gz", i))
	}
	// Two batches in one millisecond both stay, and the cap holds.
	for range 2 {
		must(t, enqueue(dir, time.UnixMilli(101), sharedPings{Kind: "pings", Schema: 1}))
	}
	if entries, err := os.ReadDir(out); err != nil || len(entries) != 100 {
		t.Fatalf("outbox %d, %v", len(entries), err)
	}
	gone(t, filepath.Join(out, "1-scan.json.gz"))
	gone(t, filepath.Join(out, "2-scan.json.gz"))
	checkMode(t, filepath.Join(out, "101-pings.json.gz"), 0660)
	checkMode(t, filepath.Join(out, "102-pings.json.gz"), 0660)
}

func TestAtomicHandoffFailure(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "health.json")
	must(t, os.WriteFile(p, []byte("old"), 0644))
	if err := atomicFile(dir, p, 0644, func(w io.Writer) error { _, _ = w.Write([]byte("partial")); return io.ErrUnexpectedEOF }); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatal(err)
	}
	if string(bytesAt(t, p)) != "old" {
		t.Fatal("replaced complete file on error")
	}
	gone(t, filepath.Join(dir, ".handoff.tmp"))
}

// One synchronized wake two years ahead creates a future shard. Twelve
// earlier months and their sidecars must still be available afterwards.
func TestRunPingsClockAheadKeepsHistory(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	start := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	sidecars := func(i int) []string {
		p := filepath.Base(monthlyPath(dir, start.AddDate(0, i, 0)))
		return []string{p, p + "-wal", p + "-shm"}
	}
	for i := range 13 {
		writeFiles(t, dir, []byte("retained"), 0600, sidecars(i)...)
	}
	h.now = start.AddDate(3, 0, 0)
	must(t, runPings(dir, h))
	for _, name := range sidecars(0) {
		gone(t, filepath.Join(dir, name))
	}
	for i := 1; i < 13; i++ {
		for _, name := range sidecars(i) {
			if data, err := os.ReadFile(filepath.Join(dir, name)); err != nil || string(data) != "retained" {
				t.Errorf("lost %s: %v", name, err)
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
		must(t, runPings(dir, h))
	}
	// Neither an orphan WAL nor a similarly named file is a database.
	writeFiles(t, dir, nil, 0600, "scans-2099-01.db-wal", "scans-2099-99.db")
	epoch := time.Unix(0, 0).UTC()
	h.now = epoch
	delete(h.files, synchronizedPath)
	must(t, runPings(dir, h))
	gone(t, monthlyPath(dir, epoch))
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
	must(t, os.Mkdir(out, 0770))
	for i := range maxBatches {
		writeFiles(t, out, nil, 0660, fmt.Sprintf("%d-scan.json.gz", 1000+i))
	}
	must(t, enqueue(dir, time.UnixMilli(1), sharedPings{Schema: 1, Kind: "pings"}))
	if entries, err := os.ReadDir(out); err != nil || len(entries) != 100 {
		t.Fatalf("%d entries: %v", len(entries), err)
	}
	checkMode(t, filepath.Join(out, "1-pings.json.gz"), 0660)
	gone(t, filepath.Join(out, "1000-scan.json.gz"))
}

func TestOptOutPurgesQueuedBatches(t *testing.T) {
	dir := t.TempDir()
	h := piHost()
	must(t, runPings(dir, h))
	out := filepath.Join(dir, "outbox")
	writeFiles(t, out, nil, 0600, "unrecognized.json.gz", "keep.txt")
	must(t, os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"share_data":false}`), 0640))
	must(t, runPings(dir, h))
	entries, err := os.ReadDir(out)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep.txt" {
		t.Fatalf("remaining entries %v: %v", entries, err)
	}
	if got := readHealth(t, dir).Pings24h; got != 2 {
		t.Errorf("local rounds=%d, want 2", got)
	}
}
