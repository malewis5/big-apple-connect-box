package update

import (
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

// state is what a box remembers between wakes, in state.json.
type state struct {
	LastCheck  time.Time      `json:"last_check"`  // when GitHub last answered
	LastResult string         `json:"last_result"` // how the last wake that did something ended
	Strikes    map[string]int `json:"strikes,omitempty"`
}

// readState returns the saved state. A file that is missing or damaged
// gives an empty state, because a box must never stop updating over it.
func readState(dir string) state {
	var s state
	data, err := os.ReadFile(filepath.Join(dir, "state.json"))
	if err != nil || json.Unmarshal(data, &s) != nil {
		return state{}
	}
	return s
}

// write saves the state. last_result is cut to the 100 characters a
// check-in may carry.
func (s state) write(dir string) error {
	if len(s.LastResult) > 100 {
		s.LastResult = s.LastResult[:100]
	}
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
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
