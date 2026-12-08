package update

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

// checkinLimit is how long a check-in, or one upload, may take.
const checkinLimit = 10 * time.Second

// maxUptime is the largest uptime a check-in sends: ten years, in seconds.
const maxUptime = 315360000

// checkinBodyLimit is the largest check-in the fleet page takes, in bytes.
const checkinBodyLimit = 2 << 10

// results are the only phrases a check-in sends for how the last wake
// ended. A state file that says anything else, being damaged, sends "".
var results = map[string]bool{
	"": true, "up to date": true, "updated": true, "check failed": true, "fetch failed": true,
	"verify failed": true, "selftest failed": true, "install failed": true, "skipped": true,
	"rolled back": true, "waiting": true,
}

// CheckIn tells the fleet page at url that this box is alive: the version
// it runs, how many seconds it has been up, how its last update wake
// ended, and the measuring account's health file at healthPath, cut down
// to counts and ages. The request is signed with the box's key, which is
// how the page tells boxes apart. Nothing in it says whose box it is or
// where. The fleet page is only told: a check-in that fails is logged, and
// that is all. With no address, or a version that isn't a release, nobody
// is told. It reports whether the page knows this box (200 or 204): only
// then is the outbox worth sending.
func CheckIn(dir, url, healthPath, version string, uptime int) (approved bool) {
	if url == "" || !releaseTag.MatchString(version) {
		return false
	}
	status, err := checkIn(dir, url, healthPath, inUse(dir, version), uptime)
	if err != nil {
		log.Printf("check-in failed: %v", err)
		return false
	}
	return status == http.StatusOK || status == http.StatusNoContent
}

// inUse returns the version the box runs: the release that stable points
// at, or version when it points at the program the box came with. They
// differ in the wake that installs a release: the old program is still the
// one checking in, and the fleet page should hear of the new one.
func inUse(dir, version string) string {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if in := filepath.Base(current); err == nil && releaseTag.MatchString(in) {
		return in
	}
	return version
}

func checkIn(dir, url, healthPath, version string, uptime int) (int, error) {
	result := readState(dir).LastResult
	if !results[result] {
		result = ""
	}
	body, _ := json.Marshal(struct { // never fails
		Version    string  `json:"version"`
		Uptime     int     `json:"uptime_s"`
		LastResult string  `json:"last_result"`
		Health     *health `json:"health"`
	}{version, min(max(uptime, 0), maxUptime), result, readHealth(healthPath)})
	if len(body) > checkinBodyLimit {
		return 0, fmt.Errorf("a check-in of %d bytes is over the fleet page's %d", len(body), checkinBodyLimit)
	}
	return post(dir, url, "application/json", body)
}

// post sends body to url, signed with the box's key, and returns the
// status the fleet page answered with: 204 or 200 for a box it knows, 202
// for one it has not been told to trust yet. Any other answer is an
// error.
func post(dir, url, contentType string, body []byte) (int, error) {
	key, err := boxKey(dir)
	if err != nil {
		return 0, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), checkinLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", contentType)
	sign(req, key, body)
	// Like the downloads, this goes over HTTPS or not at all. Unlike them
	// it follows no redirect, so the fleet page can't have a box send what
	// it signed anywhere else.
	fleet := http.Client{
		Transport:     client.Transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := fleet.Do(req)
	if err != nil {
		return 0, err
	}
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusOK, http.StatusNoContent, http.StatusAccepted:
		return resp.StatusCode, nil
	}
	return resp.StatusCode, fmt.Errorf("%s answered %s", req.URL.Path, resp.Status)
}

// health is what a check-in says of the measuring account's health file:
// counts, ages and a word, never an address or an error's text. An age is
// null until the first success.
type health struct {
	Pings24h       int    `json:"pings_24h"`
	LastPingAge    *int64 `json:"last_ping_age_s"`
	LastScanAge    *int64 `json:"last_scan_age_s"`
	LastScanPassed bool   `json:"last_scan_passed"`
	DBMB           int    `json:"db_mb"`
	LastError      string `json:"last_error"`
}

// healthFile is health.json, as the measuring account writes it.
type healthFile struct {
	UpdatedAt      string `json:"updated_at"`
	LastPingOKAt   string `json:"last_ping_ok_at"`
	LastScanOKAt   string `json:"last_scan_ok_at"`
	LastScanPassed bool   `json:"last_scan_passed"`
	Pings24h       int    `json:"pings_24h"`
	DBMB           int    `json:"db_mb"`
	LastError      string `json:"last_error"`
}

// lastErrors are the only words health.json may give for what last went
// wrong.
var lastErrors = map[string]bool{"none": true, "db": true, "network": true, "dns": true, "scan": true}

// errDamaged marks a health file that is there but can't be used.
var errDamaged = errors.New("damaged")

// readHealthFile reads health.json at path. A file that is missing, not a
// plain file, too large, damaged, or holds a word for an error that isn't
// one of the five is no file at all, and the error says which. One the
// update account may not read, as on a box whose image keeps the measuring
// account's folder to itself, is os.ErrPermission.
func readHealthFile(path string) (healthFile, error) {
	var h healthFile
	if path == "" {
		return h, os.ErrNotExist
	}
	f, _, err := openRegular(path)
	if err != nil {
		return h, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 4<<10))
	if err != nil {
		return h, err
	}
	if json.Unmarshal(data, &h) != nil || !lastErrors[h.LastError] {
		return healthFile{}, fmt.Errorf("%s: %w", path, errDamaged)
	}
	return h, nil
}

// readHealth returns what a check-in says of the health file at path, or
// nil when there is none yet.
func readHealth(path string) *health {
	h, err := readHealthFile(path)
	if err != nil {
		return nil
	}
	return &health{
		Pings24h:       max(h.Pings24h, 0),
		LastPingAge:    age(h.LastPingOKAt),
		LastScanAge:    age(h.LastScanOKAt),
		LastScanPassed: h.LastScanPassed,
		DBMB:           max(h.DBMB, 0),
		LastError:      h.LastError,
	}
}

// age returns how many seconds ago at was, or nil when at is empty or not a
// time. A time in the future, from a clock that was wrong, is 0 seconds
// ago.
func age(at string) *int64 {
	t, err := time.Parse(time.RFC3339, at)
	if err != nil {
		return nil
	}
	s := max(int64(now().Sub(t)/time.Second), 0)
	return &s
}
