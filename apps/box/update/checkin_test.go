package update

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// fleet stands in for the fleet page over HTTPS and returns the address to
// check in at.
func fleet(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	server := httptest.NewTLSServer(handler)
	old := client.Transport
	client.Transport = httpsOnly{server.Client().Transport}
	t.Cleanup(func() {
		client.Transport = old
		server.Close()
	})
	return server.URL + "/api/checkin"
}

// A check-in is exactly four fields, and the id is the same every time.
func TestCheckIn(t *testing.T) {
	var got []string
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, r.Method+" "+r.URL.Path+" "+r.Header.Get("Content-Type")+" "+string(body))
		w.WriteHeader(http.StatusNoContent)
	})
	dir := t.TempDir()
	for range 2 {
		if err := checkIn(dir, url, "v0.1.3", 1234, "up to date"); err != nil {
			t.Fatal(err)
		}
	}
	id, err := os.ReadFile(filepath.Join(dir, "id"))
	if err != nil || !validID.Match(id) {
		t.Fatalf("id %q, error %v: want 32 hex characters", id, err)
	}
	if info, _ := os.Stat(filepath.Join(dir, "id")); info.Mode().Perm() != 0o600 {
		t.Errorf("id has mode %v, want 0600", info.Mode().Perm())
	}
	want := `POST /api/checkin application/json {"id":"` + string(id) + `","version":"v0.1.3","uptime_s":1234,"last_result":"up to date"}`
	if len(got) != 2 || got[0] != want || got[1] != want {
		t.Errorf("sent %q\nwant twice %q", got, want)
	}

	// A damaged id is replaced, not sent.
	os.WriteFile(filepath.Join(dir, "id"), []byte("192.168.0.1"), 0o600)
	if next, err := boxID(dir); err != nil || !validID.MatchString(next) || next == string(id) {
		t.Errorf("after damage: id %q, error %v", next, err)
	}
}

// The update goes on whatever happens to the check-in, and the check-in
// carries the last result on record. No address means no check-in and no id.
func TestRunChecksIn(t *testing.T) {
	checkinLimit = 300 * time.Millisecond
	t.Cleanup(func() { checkinLimit = 10 * time.Second })
	asked := 0
	for name, handler := range map[string]http.HandlerFunc{
		"a server error": func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		},
		"no answer in time": func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(time.Second)
		},
	} {
		t.Run(name, func(t *testing.T) {
			github(t, "SITE/owner/box/releases/tag/v0.1.2")
			url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
				asked++
				handler(w, r)
			})
			dir := box(t, "v0.1.1", "v0.1.2")
			if err := Run(dir, repo, "v0.1.1", url, 1234); err != nil {
				t.Fatal(err)
			}
			runs(t, dir, "v0.1.2")
		})
	}
	if asked != 2 {
		t.Errorf("the fleet page was asked %d times, want 2", asked)
	}

	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1", "v0.1.2")
	if err := Run(dir, repo, "v0.1.1", "", 1234); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "id")); err == nil {
		t.Error("an id was made with no fleet page to tell")
	}
}
