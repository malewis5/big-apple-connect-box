package update

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// checkinLimit is how long a check-in may take. It is a variable so that
// the tests needn't wait for it.
var checkinLimit = 10 * time.Second

var validID = regexp.MustCompile(`^[0-9a-f]{32}$`)

// checkIn tells the fleet page at url that this box is alive, in four
// facts and no more: its id, its version, how long it has been up, and how
// its last update wake ended. Nothing in them says whose box it is or
// where. Like the downloads, it goes over HTTPS or not at all.
func checkIn(dir, url, version string, uptime int, lastResult string) error {
	id, err := boxID(dir)
	if err != nil {
		return err
	}
	body, err := json.Marshal(struct {
		ID         string `json:"id"`
		Version    string `json:"version"`
		Uptime     int    `json:"uptime_s"`
		LastResult string `json:"last_result"`
	}{id, version, uptime, lastResult})
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), checkinLimit)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := client.Do(req)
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
