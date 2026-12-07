package update

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// checkinLimit is how long a check-in may take.
const checkinLimit = 10 * time.Second

var validID = regexp.MustCompile(`^[0-9a-f]{32}$`)

// CheckIn tells the fleet page at url that this box is alive, in four
// facts and no more: its id, the version it runs, how many seconds it has been
// up, and how its last update wake ended. Nothing in them says whose box
// it is or where. The fleet page is only told: a check-in that fails is
// logged, and that is all. With no address, or a version that isn't a
// release, nobody is told.
func CheckIn(dir, url, version string, uptime int) {
	if url == "" || !releaseTag.MatchString(version) {
		return
	}
	if err := checkIn(dir, url, inUse(dir, version), uptime); err != nil {
		log.Printf("check-in failed: %v", err)
	}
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

func checkIn(dir, url, version string, uptime int) error {
	id, err := boxID(dir)
	if err != nil {
		return err
	}
	body, _ := json.Marshal(struct { // never fails
		ID         string `json:"id"`
		Version    string `json:"version"`
		Uptime     int    `json:"uptime_s"`
		LastResult string `json:"last_result"`
	}{id, version, uptime, readState(dir).LastResult})
	ctx, cancel := context.WithTimeout(context.Background(), checkinLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	// Like the downloads, this goes over HTTPS or not at all. Unlike them
	// it follows no redirect, so the fleet page can't have a box send its
	// id anywhere else.
	fleet := http.Client{
		Transport:     client.Transport,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	resp, err := fleet.Do(req)
	if err != nil {
		return err
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("the fleet page answered %s", resp.Status)
	}
	return nil
}

// boxID returns this box's id: 16 random bytes, in hex, made the first
// time it is needed and kept in the file id, which only the update account
// can read. It is all that tells the fleet page one box from another, so
// it is the box's only secret. An id file that is damaged is replaced.
func boxID(dir string) (string, error) {
	path := filepath.Join(dir, "id")
	if saved, err := os.ReadFile(path); err == nil && validID.Match(saved) {
		return string(saved), nil
	}
	random := make([]byte, 16)
	rand.Read(random) // never fails
	id := hex.EncodeToString(random)
	return id, writeFile(path, []byte(id), 0o600)
}
