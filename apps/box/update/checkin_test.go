package update

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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

// at sets the clock to t for the rest of the test.
func at(t *testing.T, when time.Time) {
	t.Helper()
	old := now
	now = func() time.Time { return when }
	t.Cleanup(func() { now = old })
}

// verified checks r's signature as the fleet page does, and returns the
// box id it proves, or "" with the test failed.
func verified(t *testing.T, r *http.Request, body []byte) string {
	t.Helper()
	pub, err := hex.DecodeString(r.Header.Get("X-Box-PubKey"))
	if err != nil || len(pub) != ed25519.PublicKeySize || r.Header.Get("X-Box-PubKey") != strings.ToLower(r.Header.Get("X-Box-PubKey")) {
		t.Errorf("public key %q", r.Header.Get("X-Box-PubKey"))
		return ""
	}
	sig, err := hex.DecodeString(r.Header.Get("X-Box-Sig"))
	if err != nil || len(sig) != ed25519.SignatureSize {
		t.Errorf("signature %q", r.Header.Get("X-Box-Sig"))
		return ""
	}
	ts := r.Header.Get("X-Box-Timestamp")
	if sec, err := strconv.ParseInt(ts, 10, 64); err != nil || time.Since(time.Unix(sec, 0)).Abs() > 120*time.Second {
		t.Errorf("timestamp %q", ts)
		return ""
	}
	sum := sha256.Sum256(body)
	message := r.Method + "\n" + r.URL.Path + "\n" + ts + "\n" + hex.EncodeToString(sum[:])
	if !ed25519.Verify(pub, []byte(message), sig) {
		t.Errorf("the signature doesn't verify over %q", message)
		return ""
	}
	return boxID(pub)
}

// healthJSON writes a health file and returns its path.
func healthJSON(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "health.json")
	must(t, os.WriteFile(path, []byte(content), 0o644))
	return path
}

// A check-in is signed, is exactly the contract's fields, and comes from
// the same box every time.
func TestCheckIn(t *testing.T) {
	var got, ids []string
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		ids = append(ids, verified(t, r, body))
		got = append(got, r.Method+" "+r.URL.Path+" "+r.Header.Get("Content-Type")+" "+string(body))
		w.WriteHeader(http.StatusNoContent)
	})
	dir := t.TempDir()
	state{LastResult: "up to date"}.write(dir)
	for range 2 {
		_, err := checkIn(dir, url, filepath.Join(dir, "no-health.json"), "v0.1.3", 1234)
		must(t, err)
	}
	want := `POST /api/checkin application/json {"version":"v0.1.3","uptime_s":1234,"last_result":"up to date","health":null}`
	if len(got) != 2 || got[0] != want || got[1] != want {
		t.Errorf("sent %q\nwant twice %q", got, want)
	}
	if len(ids) != 2 || ids[0] == "" || ids[0] != ids[1] {
		t.Errorf("box ids %q, want the same one twice", ids)
	}
}

// The health file is cut down to counts and ages. Ages are null until the
// first success, and a clock that is behind gives 0, not less.
func TestCheckInHealth(t *testing.T) {
	at(t, time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC))
	path := healthJSON(t, `{"updated_at":"2026-12-07T18:00:00Z","last_ping_ok_at":"2026-12-07T17:59:00Z",
		"last_scan_ok_at":"","last_scan_passed":true,"pings_24h":1440,"db_mb":12,"last_error":"dns"}`)
	if got, _ := json.Marshal(readHealth(path)); string(got) != `{"pings_24h":1440,"last_ping_age_s":60,"last_scan_age_s":null,"last_scan_passed":true,"db_mb":12,"last_error":"dns"}` {
		t.Errorf("health %s", got)
	}
	future := healthJSON(t, `{"last_ping_ok_at":"2026-12-08T00:00:00Z","last_scan_ok_at":"2026-12-07T17:00:00Z","last_error":"none"}`)
	if h := readHealth(future); h == nil || *h.LastPingAge != 0 || *h.LastScanAge != 3600 {
		t.Errorf("health %+v, want ages 0 and 3600", h)
	}
	// Anything else in the file is never sent, and a word for an error that
	// isn't one of the five, which could be an error's text, means no
	// health at all. So does a damaged file.
	for _, content := range []string{
		`{"last_error":"dial tcp 192.168.0.1:53: refused"}`,
		`{"last_error":"none"`,
		`{}`,
	} {
		if h := readHealth(healthJSON(t, content)); h != nil {
			t.Errorf("%s: health %+v, want none", content, h)
		}
	}
	extra := healthJSON(t, `{"last_error":"none","router_ip":"192.168.0.1"}`)
	if got, _ := json.Marshal(readHealth(extra)); strings.Contains(string(got), "192.168") {
		t.Errorf("health %s carries the address", got)
	}
}

// The uptime sent is whole seconds, from 0 to ten years.
func TestCheckInUptime(t *testing.T) {
	url, sent := recording(t, http.StatusNoContent)
	dir := t.TempDir()
	for _, up := range []int{-5, 7200, maxUptime + 1} {
		checkIn(dir, url, "", "v0.1.3", up)
	}
	for i, want := range []int{0, 7200, maxUptime} {
		if len(*sent) != 3 || !strings.Contains((*sent)[i], fmt.Sprintf(`"uptime_s":%d,`, want)) {
			t.Fatalf("sent %q, want uptimes 0, 7200 and %d", *sent, maxUptime)
		}
	}
}

// A box the fleet page hasn't been told to trust yet gets 202, which is no
// failure but no approval either: only 200 and 204 approve a box (and let
// it send its outbox), and a refusal is an error.
func TestCheckInAnswers(t *testing.T) {
	status := 0
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.WriteHeader(status)
	})
	dir := t.TempDir()
	for _, c := range []struct {
		status       int
		ok, approved bool
	}{{204, true, true}, {200, true, true}, {202, true, false}, {403, false, false},
		{400, false, false}, {401, false, false}, {413, false, false}, {500, false, false}} {
		status = c.status
		if _, err := checkIn(dir, url, "", "v0.1.3", 1); (err == nil) != c.ok {
			t.Errorf("%d: error %v", c.status, err)
		}
		if got := CheckIn(dir, url, "", "v0.1.3", 60); got != c.approved {
			t.Errorf("%d: approved %v, want %v", c.status, got, c.approved)
		}
	}
	if CheckIn(dir, "http"+strings.TrimPrefix(url, "https"), "", "v0.1.3", 60) {
		t.Error("approved when the page wasn't reached")
	}
}

// With no address, or a build that isn't a release, nobody is told, no key
// is made, and the box isn't approved.
func TestCheckInTellsNobody(t *testing.T) {
	url := fleet(t, func(http.ResponseWriter, *http.Request) { t.Error("the fleet page was told") })
	dir := t.TempDir()
	if CheckIn(dir, "", "", "v0.1.3", 1234) || CheckIn(dir, url, "", "dev", 1234) {
		t.Error("approved with nobody told")
	}
	if _, err := os.Stat(filepath.Join(dir, "key")); err == nil {
		t.Error("a key was made with nobody to tell")
	}
}

// The fleet page can't have a box send what it signed on to another
// address, and nothing goes over plain HTTP.
func TestCheckInFollowsNoRedirect(t *testing.T) {
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/checkin" {
			t.Errorf("followed a redirect to %s", r.URL.Path)
		}
		http.Redirect(w, r, "/elsewhere", http.StatusTemporaryRedirect)
	})
	if _, err := checkIn(t.TempDir(), url, "", "v0.1.3", 1234); err == nil {
		t.Error("no error from a redirect")
	}
	plain := "http" + strings.TrimPrefix(url, "https")
	if _, err := checkIn(t.TempDir(), plain, "", "v0.1.3", 1234); err == nil || !strings.Contains(err.Error(), "not HTTPS") {
		t.Errorf("error %v, want a refusal of plain HTTP", err)
	}
}

// The version sent is the one the box runs. After the wake that installed
// v0.1.4 that is v0.1.4, though v0.1.3 is the program checking in; a box
// still on the program it came with sends that program's version.
func TestCheckInSendsTheVersionInUse(t *testing.T) {
	url, sent := recording(t, http.StatusNoContent)
	dir := t.TempDir()
	os.Symlink("/usr/lib/big-apple-connect-box/factory", filepath.Join(dir, "stable"))
	CheckIn(dir, url, "", "v0.1.3", 1234)
	os.Remove(filepath.Join(dir, "stable"))
	os.Symlink("versions/v0.1.4", filepath.Join(dir, "stable"))
	CheckIn(dir, url, "", "v0.1.3", 1234)
	if len(*sent) != 2 || !strings.Contains((*sent)[0], `"version":"v0.1.3"`) || !strings.Contains((*sent)[1], `"version":"v0.1.4"`) {
		t.Errorf("sent %q, want versions v0.1.3 then v0.1.4", *sent)
	}
}

// A health file that is a link or a pipe is no health file, and a pipe
// never holds up the wake.
func TestHealthFileBoundary(t *testing.T) {
	real := healthJSON(t, `{"last_error":"none"}`)
	link := filepath.Join(t.TempDir(), "health.json")
	os.Symlink(real, link)
	pipe := filepath.Join(t.TempDir(), "health.json")
	if err := mkfifo(pipe); err != nil {
		t.Skip(err)
	}
	for _, path := range []string{link, pipe} {
		if _, err := readHealthFile(path); !errors.Is(err, errNotRegular) {
			t.Errorf("%s: error %v, want not a regular file", path, err)
		}
		if h := readHealth(path); h != nil {
			t.Errorf("%s: health %+v, want none", path, h)
		}
	}
}

// A state file damaged into saying something else as its last result
// sends "", and a check-in over the fleet page's 2 KiB isn't sent.
func TestCheckInHygiene(t *testing.T) {
	url, sent := recording(t, http.StatusNoContent)
	dir := t.TempDir()
	state{LastResult: "dial tcp 192.168.0.1:443: refused"}.write(dir)
	_, err := checkIn(dir, url, "", "v0.1.3", 1)
	must(t, err)
	for phrase := range results {
		state{LastResult: phrase}.write(dir)
		checkIn(dir, url, "", "v0.1.3", 1)
	}
	if len(*sent) != 1+len(results) || !strings.Contains((*sent)[0], `"last_result":""`) || strings.Contains((*sent)[0], "192.168") {
		t.Errorf("sent %q, want the damaged result as \"\" and every phrase as it is", *sent)
	}
	if _, err := checkIn(dir, url, "", strings.Repeat("v", checkinBodyLimit), 1); err == nil || len(*sent) != 1+len(results) {
		t.Errorf("error %v, %d sent: want an oversized check-in refused unsent", err, len(*sent))
	}
}

// CheckIn reports a box the page knows (200 or 204) as approved, and
// anything else, pending (202) included, as not.
func TestCheckInApproved(t *testing.T) {
	status := 0
	url := fleet(t, func(w http.ResponseWriter, r *http.Request) {
		io.Copy(io.Discard, r.Body)
		w.WriteHeader(status)
	})
	dir := t.TempDir()
	for _, c := range []struct {
		status int
		want   bool
	}{{204, true}, {200, true}, {202, false}, {403, false}, {401, false}, {500, false}} {
		status = c.status
		if got := CheckIn(dir, url, "", "v0.1.3", 60); got != c.want {
			t.Errorf("%d: approved %v, want %v", c.status, got, c.want)
		}
	}
	if CheckIn(dir, "", "", "v0.1.3", 60) || CheckIn(dir, url, "", "dev", 60) {
		t.Error("approved with nobody told")
	}
	if CheckIn(dir, "http"+strings.TrimPrefix(url, "https"), "", "v0.1.3", 60) {
		t.Error("approved when the page wasn't reached")
	}
}
