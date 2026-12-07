package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

// Only these fields cross from the measuring account to the updater.
type health struct {
	UpdatedAt      string `json:"updated_at"`
	LastPingOKAt   string `json:"last_ping_ok_at"`
	LastScanOKAt   string `json:"last_scan_ok_at"`
	LastScanPassed bool   `json:"last_scan_passed"`
	Pings24h       int    `json:"pings_24h"`
	DBMB           int64  `json:"db_mb"`
	LastError      string `json:"last_error"`
}

// The scan and ping timers run in separate processes. Lock the state folder
// while saving, not while measuring: neither can prune an open shard or lose
// the other's health update. Closing the descriptor also releases the lock
// if one of them is killed.
func withState(dir string, fn func() error) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	for {
		err = unix.Flock(int(f.Fd()), unix.LOCK_EX)
		if err != unix.EINTR {
			break
		}
	}
	if err != nil {
		return err
	}
	return fn()
}

// Fail before starting a measurement if this month cannot accept writes.
func checkDatabase(dir string, at time.Time, synchronized bool) (string, error) {
	var path string
	err := withState(dir, func() error {
		var err error
		path, err = measurementPath(dir, at, synchronized)
		if err != nil {
			return errors.Join(err, updateHealth(dir, at, nil, "db"))
		}
		db, err := openDB(path)
		if err != nil {
			return errors.Join(err, updateHealth(dir, at, nil, "db"))
		}
		return db.Close()
	})
	return path, err
}

func recordFailure(dir string, at time.Time, kind string) error {
	return withState(dir, func() error { return updateHealth(dir, at, nil, kind) })
}

func record(dir, path string, at time.Time, synchronized bool, b batch, saveRows func(*sql.DB) error) error {
	return withState(dir, func() error {
		db, err := openDB(path)
		if err == nil {
			err = errors.Join(saveRows(db), db.Close())
		}
		if err != nil {
			return errors.Join(err, updateHealth(dir, at, nil, "db"))
		}
		pruneErr := pruneMonths(dir, at, synchronized)
		kind := b.errorKind()
		if pruneErr != nil {
			kind = "db"
		}
		return errors.Join(pruneErr, updateHealth(dir, at, b, kind), enqueue(dir, at, b))
	})
}

func updateHealth(dir string, at time.Time, b batch, kind string) error {
	path := filepath.Join(dir, "health.json")
	var h health
	data, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		// A damaged summary is replaceable. Never copy arbitrary text out of it.
		if json.Unmarshal(data, &h) != nil {
			h = health{}
		}
		for _, ts := range []*string{&h.LastPingOKAt, &h.LastScanOKAt} {
			t, err := time.Parse(time.RFC3339Nano, *ts)
			if err != nil {
				*ts = ""
			} else {
				*ts = t.UTC().Format(timeFormat)
			}
		}
	}
	h.UpdatedAt = at.UTC().Format(timeFormat)
	h.LastError = kind
	switch v := b.(type) {
	case sharedScan:
		h.LastScanPassed = v.Passed
		if v.Passed {
			h.LastScanOKAt = v.CompletedAt
		}
	case sharedPings:
		if v.InternetOK && v.ClockSynchronized {
			h.LastPingOKAt = v.At
		}
	}
	var statsErr error
	if kind != "db" {
		var n int
		var bytes int64
		n, bytes, statsErr = storageStats(dir, at)
		if statsErr == nil {
			h.Pings24h = n
			h.DBMB = bytes / (1024 * 1024)
		} else {
			h.LastError = "db"
		}
	}
	return errors.Join(statsErr, atomicFile(dir, path, 0644, func(w io.Writer) error { return json.NewEncoder(w).Encode(h) }))
}

func storageStats(dir string, now time.Time) (int, int64, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return 0, 0, err
	}
	var bytes int64
	var rounds int
	since := now.Add(-24 * time.Hour)
	for _, e := range entries {
		if !monthFile.MatchString(e.Name()) || !e.Type().IsRegular() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			return 0, 0, err
		}
		bytes += info.Size()
		path := filepath.Join(dir, e.Name())
		if path != monthlyPath(dir, now) && path != monthlyPath(dir, since) {
			continue
		}
		db, err := sql.Open("sqlite", path+"?mode=ro&_pragma=busy_timeout("+busyTimeout+")")
		if err != nil {
			return 0, 0, err
		}
		// Each round includes the first internet target, even when
		// no router is configured or no replies came back. Count the round
		// once even if the router has the same address.
		var n int
		err = db.QueryRow(`SELECT count(*) FROM (
 SELECT 1 FROM pings WHERE target=? AND at>? AND at<=? GROUP BY at, boot_id, uptime
 )`, internetTargets[0], since.UTC().Format(timeFormat), now.UTC().Format(timeFormat)).Scan(&n)
		closeErr := db.Close()
		if err != nil || closeErr != nil {
			return 0, 0, errors.Join(err, closeErr)
		}
		rounds += n
	}
	return rounds, bytes, nil
}

// Both writers hold the state lock. Keep the temporary file in that private
// folder, not in the outbox where the updater could replace it mid-write.
// A power cut leaves at most one unfinished file, discarded on the next write.
func atomicFile(dir, path string, mode os.FileMode, write func(io.Writer) error) error {
	tmp := filepath.Join(dir, ".handoff.tmp")
	if err := os.Remove(tmp); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	err = write(f)
	if err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	// Persist the new name too, not just the bytes behind it.
	parent, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	return errors.Join(parent.Sync(), parent.Close())
}
