package main

import (
	"errors"
	"io/fs"
	"log"
	"path/filepath"
	"time"
)

// downloadFlagMaxAge is how long /run/bac/download/updating is treated as
// active before being ignored as stale (exceeding the 2-hour download timeout
// cap).
const downloadFlagMaxAge = 3 * time.Hour

// updateFlagDir holds the OTA update-in-progress flag files:
//   - <dir>/trial: written at boot while the system is running uncommitted
//     (active whenever present, regardless of mtime).
//   - <dir>/download/updating: written by fleet-agent while a bundle download
//     is active (ignored once its mtime is older than downloadFlagMaxAge).
const updateFlagDir = "/run/bac"

// updateInProgress reports whether an OTA trial boot or an active update
// download is in progress at now. Only regular files count as flags. Any stat
// error other than fs.ErrNotExist logs a warning and fails closed (returns
// true) so unreadable flag paths do not silently spoil measurements.
func updateInProgress(h host, dir string, now time.Time) bool {
	trialPath := filepath.Join(dir, "trial")
	if info, err := h.Lstat(trialPath); err == nil {
		if info.Mode().IsRegular() {
			return true
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		log.Printf("update flag %s: %v; assuming update in progress", trialPath, err)
		return true
	}

	dlPath := filepath.Join(dir, "download", "updating")
	info, err := h.Lstat(dlPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false
		}
		log.Printf("update flag %s: %v; assuming update in progress", dlPath, err)
		return true
	}
	if !info.Mode().IsRegular() {
		return false
	}
	return now.Sub(info.ModTime()) <= downloadFlagMaxAge
}
