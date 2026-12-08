package update

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

// outbox makes an outbox holding a file for each name, with the name as
// its content, and returns its path.
func outbox(t *testing.T, names ...string) string {
	t.Helper()
	dir := t.TempDir()
	for _, name := range names {
		must(t, os.WriteFile(filepath.Join(dir, name), []byte(name), 0o644))
	}
	return dir
}

// left lists what is still in the outbox.
func left(t *testing.T, dir string) []string {
	t.Helper()
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

// recording stands in for the fleet page, answering every request with
// status, and returns the upload address and the bodies it was sent.
func recording(t *testing.T, status int) (string, *[]string) {
	sent := new([]string)
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		*sent = append(*sent, string(body))
		w.WriteHeader(status)
	})
	return strings.TrimSuffix(url, "/api/checkin") + "/api/upload", sent
}

// Files go oldest first, signed, as gzip, to /api/upload; each is deleted
// once the page has kept it. Files that aren't finished outbox files stay
// and aren't sent.
func TestUploadOutbox(t *testing.T) {
	var sent []string
	url := strings.TrimSuffix(fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if verified(t, r, body) == "" || r.URL.Path != "/api/upload" || r.Header.Get("Content-Type") != "application/gzip" {
			t.Errorf("%s %s %q", r.Method, r.URL.Path, r.Header.Get("Content-Type"))
		}
		sent = append(sent, string(body))
		if len(sent) == 1 {
			w.WriteHeader(http.StatusOK)
		} else {
			w.WriteHeader(http.StatusNoContent)
		}
	}), "/api/checkin") + "/api/upload"
	dir := outbox(t, "1796666400002-scan.json.gz", "1796666400000-pings.json.gz", "1796666400001-pings.json.gz",
		"1796666400003-scan.json.gz.tmp", "notes.txt")
	must(t, UploadOutbox(t.TempDir(), dir, url))
	want := []string{"1796666400000-pings.json.gz", "1796666400001-pings.json.gz", "1796666400002-scan.json.gz"}
	if !reflect.DeepEqual(sent, want) {
		t.Errorf("sent %q, want %q", sent, want)
	}
	if got := left(t, dir); !reflect.DeepEqual(got, []string{"1796666400003-scan.json.gz.tmp", "notes.txt"}) {
		t.Errorf("left %q", got)
	}
}

// A box the page doesn't trust yet gets 202, or 403 to an upload: nothing
// is kept, so nothing is deleted, it is no error, and the rest of even a
// full outbox aren't sent.
func TestUploadOutboxUnapproved(t *testing.T) {
	for _, status := range []int{http.StatusAccepted, http.StatusForbidden} {
		url, sent := recording(t, status)
		var names []string
		for i := range 100 {
			names = append(names, fmt.Sprintf("%013d-pings.json.gz", 1796666400000+i))
		}
		dir := outbox(t, names...)
		if err := UploadOutbox(t.TempDir(), dir, url); err != nil {
			t.Errorf("%d: error %v, want none", status, err)
		}
		if len(*sent) != 1 || len(left(t, dir)) != 100 {
			t.Errorf("%d: %d calls, %d files left: want one call and all 100 kept", status, len(*sent), len(left(t, dir)))
		}
	}
}

// A file the page refuses stays, and is an error, but the files after it
// are still sent. A file too large to be one of the box's (over the page's
// 512 KiB) is never sent.
func TestUploadOutboxRefused(t *testing.T) {
	if uploadLimit != 512<<10 {
		t.Errorf("limit %d, want 512 KiB", uploadLimit)
	}
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if string(body) == "2-scan.json.gz" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	dir := outbox(t, "1-scan.json.gz", "2-scan.json.gz", "3-scan.json.gz")
	os.WriteFile(filepath.Join(dir, "0-scan.json.gz"), make([]byte, uploadLimit+1), 0o644)
	err := UploadOutbox(t.TempDir(), dir, url)
	if err == nil || !strings.Contains(err.Error(), "2-scan.json.gz") || !strings.Contains(err.Error(), "larger than") {
		t.Errorf("error %v, want one naming the refused file and one for the large file", err)
	}
	if got := left(t, dir); !reflect.DeepEqual(got, []string{"0-scan.json.gz", "2-scan.json.gz"}) {
		t.Errorf("left %q, want the large and the refused file", got)
	}
}

// When the page can't be reached, nothing is deleted and it isn't asked
// again for each file. Nothing goes over plain HTTP, or to where a
// redirect leads.
func TestUploadOutboxUnreachable(t *testing.T) {
	calls := 0
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		calls++
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	dir := outbox(t, "1-scan.json.gz", "2-scan.json.gz")
	if err := UploadOutbox(t.TempDir(), dir, "http"+strings.TrimPrefix(url, "https")); err == nil || !strings.Contains(err.Error(), "not HTTPS") {
		t.Errorf("error %v, want a refusal of plain HTTP", err)
	}
	if err := UploadOutbox(t.TempDir(), dir, url); err == nil {
		t.Error("no error from a redirect")
	}
	if calls != 2 || len(left(t, dir)) != 2 {
		t.Errorf("%d calls, left %q: want a redirect per file followed by none, and both kept", calls, left(t, dir))
	}
	if err := UploadOutbox(t.TempDir(), dir, ""); err != nil {
		t.Errorf("no address: error %v", err)
	}
}

// Only plain files in the outbox are sent: not a link to a file elsewhere,
// which could be anything the update account can read, and not a pipe,
// which would hold up the wake. They stay where they are.
func TestUploadOutboxBoundary(t *testing.T) {
	url, sent := recording(t, http.StatusNoContent)
	secret := filepath.Join(t.TempDir(), "key")
	os.WriteFile(secret, []byte("secret"), 0o600)
	dir := outbox(t, "3-scan.json.gz")
	os.Symlink(secret, filepath.Join(dir, "1-scan.json.gz"))
	if err := mkfifo(filepath.Join(dir, "2-scan.json.gz")); err != nil {
		t.Skip(err)
	}
	err := UploadOutbox(t.TempDir(), dir, url)
	if err == nil || !errors.Is(err, errNotRegular) {
		t.Errorf("error %v, want refusals of the link and the pipe", err)
	}
	if !reflect.DeepEqual(*sent, []string{"3-scan.json.gz"}) {
		t.Errorf("sent %q, want only the plain file", *sent)
	}
	if got := left(t, dir); !reflect.DeepEqual(got, []string{"1-scan.json.gz", "2-scan.json.gz"}) {
		t.Errorf("left %q", got)
	}
}

// A file the measuring account replaced while it was being sent is not the
// one the page kept, so it stays for the next wake.
func TestUploadOutboxReplacedMeanwhile(t *testing.T) {
	var dir string
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		name := filepath.Join(dir, "1-scan.json.gz")
		os.Remove(name)
		os.WriteFile(name, []byte("newer"), 0o644)
		w.WriteHeader(http.StatusNoContent)
	})
	dir = outbox(t, "1-scan.json.gz")
	if err := UploadOutbox(t.TempDir(), dir, url); err == nil || !strings.Contains(err.Error(), "replaced") {
		t.Errorf("error %v, want one about the replaced file", err)
	}
	if got, _ := os.ReadFile(filepath.Join(dir, "1-scan.json.gz")); string(got) != "newer" {
		t.Errorf("outbox file %q, want the newer one kept", got)
	}
}

// What an update wake does, check-in then outbox, against a page that has
// not approved the box and then has: while pending (202) nothing of the
// outbox is sent, and once approved (204) it drains.
func TestPendingBoxSendsNoOutbox(t *testing.T) {
	approved, uploads := false, 0
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		switch {
		case r.URL.Path == "/api/upload" && !approved:
			uploads++
			w.WriteHeader(http.StatusForbidden)
		case r.URL.Path == "/api/upload":
			uploads++
			w.WriteHeader(http.StatusNoContent)
		case !approved:
			w.WriteHeader(http.StatusAccepted)
		default:
			w.WriteHeader(http.StatusNoContent)
		}
	})
	upload := strings.TrimSuffix(url, "/api/checkin") + "/api/upload"
	dir, box := outbox(t, "1-scan.json.gz", "2-pings.json.gz", "3-pings.json.gz"), t.TempDir()
	wake := func() {
		if CheckIn(box, url, "", "v0.1.3", 60) {
			if err := UploadOutbox(box, dir, upload); err != nil {
				t.Error(err)
			}
		}
	}
	wake()
	if uploads != 0 || len(left(t, dir)) != 3 {
		t.Errorf("pending: %d uploads, left %q: want none sent and all kept", uploads, left(t, dir))
	}
	approved = true
	wake()
	if uploads != 3 || len(left(t, dir)) != 0 {
		t.Errorf("approved: %d uploads, left %q: want all three sent and deleted", uploads, left(t, dir))
	}
}
