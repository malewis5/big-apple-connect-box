package update

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/malewis5/big-apple-connect-box/apps/box/diag"
)

// faulty makes the updater's folder and an outbox, each with a counted
// fault, and returns the folder and the outbox's diag.json.
func faulty(t *testing.T) (dir, outboxDiag string) {
	t.Helper()
	dir, outboxDiag = t.TempDir(), filepath.Join(t.TempDir(), "diag.json")
	at := time.Date(2026, 12, 8, 15, 30, 0, 0, time.UTC)
	must(t, diag.Record(filepath.Join(dir, "diag.json"), at, diag.Entry{Code: "update.check_failed", Subsystem: "update"}))
	must(t, diag.Record(outboxDiag, at.Add(time.Hour), diag.Entry{Code: "db.busy", Subsystem: "store", Message: "locked at 10.0.0.2"}))
	return dir, outboxDiag
}

func diagURL(url string) string { return strings.TrimSuffix(url, "/api/checkin") + "/api/diagnostics" }

// Both files' faults go together, signed, as JSON, to /api/diagnostics.
// Once the page has kept them (204 or 200) both files are cleared.
func TestUploadDiagnostics(t *testing.T) {
	for _, status := range []int{http.StatusNoContent, http.StatusOK} {
		var got diag.Payload
		url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			if verified(t, r, body) == "" || r.URL.Path != "/api/diagnostics" || r.Header.Get("Content-Type") != "application/json" || len(body) > diagLimit {
				t.Errorf("%s %s %q, %d bytes", r.Method, r.URL.Path, r.Header.Get("Content-Type"), len(body))
			}
			must(t, json.Unmarshal(body, &got))
			w.WriteHeader(status)
		})
		dir, outboxDiag := faulty(t)
		must(t, UploadDiagnostics(dir, outboxDiag, diagURL(url), "v0.1.7"))
		if got.Version != "v0.1.7" || len(got.Entries) != 2 || got.Entries[0].Code != "db.busy" || got.Entries[0].Message != "locked at [redacted]" || got.Entries[1].Code != "update.check_failed" {
			t.Errorf("%d: sent %+v", status, got)
		}
		for _, path := range []string{filepath.Join(dir, "diag.json"), outboxDiag} {
			if _, err := os.Stat(path); !os.IsNotExist(err) {
				t.Errorf("%d: %s kept (%v)", status, path, err)
			}
		}
	}
}

// Unless the page kept them, both files stay for the next wake: a box not
// approved yet (202, 403), a page in trouble (503) or out of reach.
func TestUploadDiagnosticsKept(t *testing.T) {
	for _, status := range []int{http.StatusAccepted, http.StatusForbidden, http.StatusServiceUnavailable, 0} {
		url := fleet(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(status) })
		if status == 0 {
			url = "https://127.0.0.1:1/api/checkin"
		}
		dir, outboxDiag := faulty(t)
		err := UploadDiagnostics(dir, outboxDiag, diagURL(url), "v0.1.7")
		if (err != nil) != (status != http.StatusAccepted) {
			t.Errorf("%d: error %v", status, err)
		}
		if len(diag.Read(filepath.Join(dir, "diag.json"))) != 1 || len(diag.Read(outboxDiag)) != 1 {
			t.Errorf("%d: diagnostics not kept", status)
		}
	}
}

// Faults the measuring account counts while the upload is in flight survive
// the 204: a new fault, and the 3 added to a fault sent with a count of 2.
func TestUploadDiagnosticsKeepsNewFaults(t *testing.T) {
	dir, outboxDiag := faulty(t)
	at := time.Date(2026, 12, 8, 17, 0, 0, 0, time.UTC)
	busy := diag.Entry{Code: "db.busy", Subsystem: "store", Message: "locked at 10.0.0.2"}
	must(t, diag.Record(outboxDiag, at, busy)) // db.busy ×2 when read
	var sent diag.Payload
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		must(t, json.Unmarshal(body, &sent))
		for range 3 {
			must(t, diag.Record(outboxDiag, at, busy))
		}
		must(t, diag.Record(outboxDiag, at, diag.Entry{Code: "dns.timeout", Subsystem: "ping"}))
		w.WriteHeader(http.StatusNoContent)
	})
	must(t, UploadDiagnostics(dir, outboxDiag, diagURL(url), "v0.1.7"))
	if len(sent.Entries) != 2 || sent.Entries[0].Code != "db.busy" || sent.Entries[0].Count != 2 {
		t.Fatalf("sent %+v", sent.Entries)
	}
	counts := map[string]int{}
	for _, e := range diag.Read(outboxDiag) {
		counts[e.Code] = e.Count
	}
	if len(counts) != 2 || counts["db.busy"] != 3 || counts["dns.timeout"] != 1 {
		t.Errorf("outbox left %v, want db.busy 3 and dns.timeout 1", counts)
	}
	if _, err := os.Stat(filepath.Join(dir, "diag.json")); !os.IsNotExist(err) {
		t.Errorf("own file kept (%v)", err)
	}
}

// Acking the outbox goes through readDiag: a link put in its place is
// removed, never followed, so the file it points to is untouched.
func TestUploadDiagnosticsAckLink(t *testing.T) {
	dir, outboxDiag := faulty(t)
	own, sent := filepath.Join(dir, "diag.json"), diag.Read(outboxDiag)
	must(t, os.Remove(outboxDiag))
	must(t, os.Symlink(own, outboxDiag))
	must(t, diag.Ack(outboxDiag, sent, readDiag))
	if _, err := os.Lstat(outboxDiag); !os.IsNotExist(err) {
		t.Errorf("link kept (%v)", err)
	}
	if got := diag.Read(own); len(got) != 1 || got[0].Code != "update.check_failed" {
		t.Errorf("followed the link: %+v", got)
	}
}

// With nothing counted, or no address, the page isn't asked.
func TestUploadDiagnosticsNothing(t *testing.T) {
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) { t.Errorf("asked %s", r.URL.Path) })
	must(t, UploadDiagnostics(t.TempDir(), filepath.Join(t.TempDir(), "diag.json"), diagURL(url), "v0.1.7"))
	dir, outboxDiag := faulty(t)
	must(t, UploadDiagnostics(dir, outboxDiag, "", "v0.1.7"))
	// A link or a pipe in the outbox is no file: it isn't read, so it can't
	// leak a file of the updater's or hold up the wake.
	outbox := t.TempDir()
	must(t, os.Symlink(filepath.Join(dir, "diag.json"), filepath.Join(outbox, "diag.json")))
	if got := readDiag(filepath.Join(outbox, "diag.json")); got != nil {
		t.Errorf("read through a link: %+v", got)
	}
	if err := mkfifo(filepath.Join(outbox, "pipe")); err == nil && readDiag(filepath.Join(outbox, "pipe")) != nil {
		t.Error("read a pipe")
	}
}

// A payload over the page's 8 KB drops its oldest entries, and they stay
// for the next upload, as do entries past the 16 the two files merge to.
func TestUploadDiagnosticsLimit(t *testing.T) {
	var sent diag.Payload
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if len(body) > diagLimit {
			t.Errorf("%d bytes", len(body))
		}
		json.Unmarshal(body, &sent)
		w.WriteHeader(http.StatusNoContent)
	})
	dir := t.TempDir()
	for i := range diag.MaxEntries {
		e := diag.Entry{Code: "net.error", Subsystem: "ping", Message: strings.Repeat(`"<`, 100), Site: strings.Repeat("x", 100) + string(rune('a'+i))}
		must(t, diag.Record(filepath.Join(dir, "diag.json"), t0.Add(time.Duration(i)*time.Hour), e))
	}
	own := filepath.Join(dir, "diag.json")
	must(t, UploadDiagnostics(dir, filepath.Join(t.TempDir(), "diag.json"), diagURL(url), "v0.1.7"))
	n := len(sent.Entries)
	if n == 0 || n == diag.MaxEntries || sent.Entries[0].Site[100] != 'a'+diag.MaxEntries-1 {
		t.Errorf("sent %d entries, want the newest that fit", n)
	}
	left := diag.Read(own)
	if len(left) != diag.MaxEntries-n || left[0].Site[100] != byte('a'+diag.MaxEntries-1-n) || left[len(left)-1].Site[100] != 'a' {
		t.Errorf("kept %d entries, want the %d oldest that didn't fit", len(left), diag.MaxEntries-n)
	}

	// 16 in each file merge to the 16 newest: the outbox's, all newer, go and
	// all 16 of the updater's wait.
	dir, outboxDiag := t.TempDir(), filepath.Join(t.TempDir(), "diag.json")
	own = filepath.Join(dir, "diag.json")
	for i := range diag.MaxEntries {
		must(t, diag.Record(own, t0.Add(time.Duration(i)*time.Hour), diag.Entry{Code: "net.error", Subsystem: "ping", Site: fmt.Sprintf("a.go:%d", i)}))
		must(t, diag.Record(outboxDiag, t0.Add(time.Duration(i+diag.MaxEntries)*time.Hour), diag.Entry{Code: "db.busy", Subsystem: "store", Site: fmt.Sprintf("b.go:%d", i)}))
	}
	must(t, UploadDiagnostics(dir, outboxDiag, diagURL(url), "v0.1.7"))
	if len(sent.Entries) != diag.MaxEntries {
		t.Fatalf("sent %d entries", len(sent.Entries))
	}
	if mine, theirs := diag.Read(own), diag.Read(outboxDiag); len(mine) != diag.MaxEntries || len(theirs) != 0 {
		t.Errorf("kept %d of the updater's and %d of the outbox's, want 16 and 0", len(mine), len(theirs))
	}
}

// The updater counts its failures in its own folder: a failed check, a
// rollback, an upload or check-in the page refused.
func TestUpdaterNotesFaults(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.1")
	site = "http://127.0.0.1:1"
	dir := t.TempDir()
	if Run(dir, "", Repo{Name: repo}, "v0.1.1") == nil {
		t.Fatal("no error from a check that failed")
	}
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusServiceUnavailable) })
	if CheckIn(dir, url, "", "v0.1.1", 0) {
		t.Error("approved by a page in trouble")
	}
	if UploadOutbox(dir, outbox(t, "1-scan.json.gz"), url) == nil {
		t.Error("no error from a refused upload")
	}
	codes := map[string]diag.Entry{}
	for _, e := range diag.Read(filepath.Join(dir, "diag.json")) {
		codes[e.Code+" "+e.Site[:strings.IndexByte(e.Site, ':')]] = e
	}
	check, upload := codes["update.check_failed update/run.go"], codes["outbox.upload_failed update/upload.go"]
	if check.Subsystem != "update" || codes["outbox.upload_failed update/checkin.go"].HTTPStatus != 503 || upload.Count != 1 || len(codes) != 3 {
		t.Errorf("noted %+v", codes)
	}

	// A release that never pinged is rolled back, and that is counted too.
	dir = switched(t, t0, "")
	wakeAt(t, dir, "", t0.Add(time.Hour))
	wakeAt(t, dir, "", t0.Add(3*time.Hour))
	runs(t, dir, "factory")
	if got := diag.Read(filepath.Join(dir, "diag.json")); len(got) != 1 || got[0].Code != "update.rollback" || got[0].Message != "rolled back v0.1.2" {
		t.Errorf("noted %+v, want the rollback", got)
	}
}
