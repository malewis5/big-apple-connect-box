package update

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"testing"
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
	state{LastResult: "up to date"}.write(dir)
	for range 2 {
		if err := checkIn(dir, url, "v0.1.3", 1234); err != nil {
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

// With no address, or a build that isn't a release, nobody is told and no
// id is made.
func TestCheckInTellsNobody(t *testing.T) {
	url := fleet(t, func(http.ResponseWriter, *http.Request) { t.Error("the fleet page was told") })
	dir := t.TempDir()
	CheckIn(dir, "", "v0.1.3", 1234)
	CheckIn(dir, url, "dev", 1234)
	if _, err := os.Stat(filepath.Join(dir, "id")); err == nil {
		t.Error("an id was made with nobody to tell")
	}
}

// The fleet page can't have a box send its id on to another address.
func TestCheckInFollowsNoRedirect(t *testing.T) {
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/checkin" {
			t.Errorf("followed a redirect to %s", r.URL.Path)
		}
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	if err := checkIn(t.TempDir(), url, "v0.1.3", 1234); err == nil {
		t.Error("no error from a redirect")
	}
}

// The version sent is the one the box runs. After the wake that installed
// v0.1.4 that is v0.1.4, though v0.1.3 is the program checking in; a box
// still on the program it came with sends that program's version.
func TestCheckInSendsTheVersionInUse(t *testing.T) {
	var got []string
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var sent struct{ Version string }
		json.Unmarshal(body, &sent)
		got = append(got, sent.Version)
		w.WriteHeader(http.StatusNoContent)
	})
	dir := t.TempDir()
	os.Symlink("/usr/lib/big-apple-connect-box/factory", filepath.Join(dir, "stable"))
	CheckIn(dir, url, "v0.1.3", 1234)
	os.Remove(filepath.Join(dir, "stable"))
	os.Symlink("versions/v0.1.4", filepath.Join(dir, "stable"))
	CheckIn(dir, url, "v0.1.3", 1234)
	if want := []string{"v0.1.3", "v0.1.4"}; !reflect.DeepEqual(got, want) {
		t.Errorf("sent versions %q, want %q", got, want)
	}
}
