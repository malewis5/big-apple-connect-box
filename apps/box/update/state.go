package update

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// state is what a box remembers between wakes, in state.json. LastResult
// is sent with every check-in, so it is only ever one of a few fixed
// phrases, never an error's text: that could carry an address.
type state struct {
	LastCheck  time.Time      `json:"last_check"`  // when GitHub last answered
	LastResult string         `json:"last_result"` // how the last wake that did something ended
	Strikes    map[string]int `json:"strikes,omitempty"`

	// A release just switched to is pending until the measuring account
	// shows a good ping made by it. One still pending two hours after the
	// switch is rolled back.
	// PendingWakes counts the wakes since the switch, and PendingBaseline
	// is the last good ping the health file showed just before it: a clock
	// that jumps can't then roll a release back within one wake, or have
	// it confirmed by a ping the version before it made.
	PendingTag      string    `json:"pending_tag,omitempty"`
	PendingSince    time.Time `json:"pending_since,omitzero"`
	PendingWakes    int       `json:"pending_wakes,omitempty"`
	PendingBaseline string    `json:"pending_baseline,omitempty"`

	// When the newest release was first seen. A box waits its turn, from
	// then, before it installs it.
	FirstSeenTag string    `json:"first_seen_tag,omitempty"`
	FirstSeenAt  time.Time `json:"first_seen_at,omitzero"`
}

// readState returns the saved state. A file that is missing or damaged
// gives an empty state, because a box must never stop updating over it.
func readState(dir string) state {
	var s state
	data, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil || json.Unmarshal(data, &s) != nil {
		s = state{}
	}
	if s.Strikes == nil {
		s.Strikes = map[string]int{}
	}
	return s
}

// clearPending forgets the release that was pending.
func (s *state) clearPending() {
	s.PendingTag, s.PendingSince, s.PendingWakes, s.PendingBaseline = "", time.Time{}, 0, ""
}

func (s state) write(dir string) error {
	data, _ := json.Marshal(s) // never fails
	return writeFile(filepath.Join(dir, "state.json"), data, 0o644)
}

// writeFile replaces the file at path so that a power cut leaves the old
// file or the new one, never a part of either: it writes a temporary file,
// puts it on disk, and renames it into place.
func writeFile(path string, data []byte, mode os.FileMode) error {
	tmp := path + ".new"
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// errNotRegular marks a path that is something other than a plain file:
// a link, a pipe, a device or a folder.
var errNotRegular = errors.New("not a regular file")

// openRegular opens the plain file at path for reading. It refuses a link,
// whether it is there when it looks or when it opens, and a pipe or device,
// which could hold a wake up for good. Another account can write in the
// folders it reads from, so it trusts nothing it hasn't checked.
func openRegular(path string) (*os.File, os.FileInfo, error) {
	before, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if !before.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%s: %w", path, errNotRegular)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	opened, err := f.Stat()
	if err == nil && !os.SameFile(before, opened) {
		err = fmt.Errorf("%s: %w: it was replaced while being opened", path, errNotRegular)
	}
	if err != nil {
		f.Close()
		return nil, nil, err
	}
	return f, opened, nil
}
