package diag

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	lockWait  = 15 * time.Second
	staleLock = 10 * time.Second
)

// Record counts e in the file at path, keyed by (Code, Site), as of the
// hour of at. Its message is scrubbed; a missing or damaged file starts over.
func Record(path string, at time.Time, e Entry) error {
	e.Count = max(e.Count, 1)
	e.LastHour = at.UTC().Truncate(time.Hour).Format(time.RFC3339)
	return locked(path, func() error { return write(path, Merge(Read(path), []Entry{e})) })
}

// Read returns the valid entries in the file at path, or none.
func Read(path string) []Entry {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var list []Entry
	if json.Unmarshal(data, &list) != nil {
		return nil
	}
	return Merge(nil, list)
}

// Merge adds b's counts to a's per (Code, Site) and keeps the
// MaxEntries most recent, newest first. Invalid entries are dropped.
func Merge(a, b []Entry) []Entry {
	type key struct{ code, site string }
	var out []Entry
	at := map[key]int{}
	for _, e := range slices.Concat(a, b) {
		e.Message, e.Site = Scrub(e.Message), clip(e.Site, MaxSite)
		if !validCode.MatchString(e.Code) || e.Count < 1 {
			continue
		}
		e.Count = min(e.Count, MaxCount)
		k := key{e.Code, e.Site}
		i, ok := at[k]
		if !ok {
			at[k] = len(out)
			out = append(out, e)
			continue
		}
		old := out[i]
		if e.LastHour < old.LastHour {
			e.Message, e.Subsystem, e.HTTPStatus, e.ExitCode, e.LastHour = old.Message, old.Subsystem, old.HTTPStatus, old.ExitCode, old.LastHour
		}
		e.Count = min(old.Count+e.Count, MaxCount)
		out[i] = e
	}
	slices.SortStableFunc(out, func(x, y Entry) int { return strings.Compare(y.LastHour, x.LastHour) })
	return out[:min(len(out), MaxEntries)]
}

// Clear removes the file at path once its entries are delivered.
func Clear(path string) error {
	return locked(path, func() error {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	})
}

// The box allows flock only in health.go, and the measuring and updater
// accounts share this file, so a lock file serializes them instead. One left
// by a killed holder is broken once stale, or once from the future after the
// clock steps back.
func locked(path string, fn func() error) error {
	lock := path + ".lock"
	deadline := time.Now().Add(lockWait)
	for {
		f, err := os.OpenFile(lock, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0660)
		if err == nil {
			defer os.Remove(lock)
			if err := f.Close(); err != nil {
				return err
			}
			return fn()
		}
		if !errors.Is(err, os.ErrExist) {
			return err
		}
		if info, err := os.Stat(lock); err == nil {
			if age := time.Since(info.ModTime()); age > staleLock || age < -staleLock {
				os.Remove(lock)
				continue
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("%s: %w", lock, os.ErrDeadlineExceeded)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// write replaces path atomically. The temporary name is unpredictable, so the
// other account can't swap it mid-write.
func write(path string, list []Entry) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".diag-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(list)
	if err == nil {
		err = f.Chmod(0660)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err := os.Rename(f.Name(), path); err != nil {
		return err
	}
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	return errors.Join(dir.Sync(), dir.Close())
}
