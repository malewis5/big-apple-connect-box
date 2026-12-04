package main

import (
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
//
// It is a variable so tests can point it at a temporary directory.
var updateFlagDir = "/run/bac"

// updateInProgress reports whether an OTA trial boot or an active update
// download is in progress at now.
func updateInProgress(h host, dir string, now time.Time) bool {
	if _, err := h.ModTime(filepath.Join(dir, "trial")); err == nil {
		return true
	}
	modTime, err := h.ModTime(filepath.Join(dir, "download", "updating"))
	if err != nil {
		return false
	}
	return now.Sub(modTime) <= downloadFlagMaxAge
}
