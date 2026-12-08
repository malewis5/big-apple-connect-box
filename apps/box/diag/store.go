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
	lockPoll  = 5 * time.Millisecond
	staleLock = 10 * time.Second
)

// Record counts e in the file at path, keyed by (Code, Site), as of the
// hour of at. Its message is scrubbed; a missing or damaged file starts over,
// but one that can't be read is an error, never wiped.
func Record(path string, at time.Time, e Entry) error {
	e.Count = max(e.Count, 1)
	e.LastHour = at.UTC().Truncate(time.Hour).Format(time.RFC3339)
	return locked(path, func() error {
		list, err := load(path)
		if err != nil {
			return err
		}
		return write(path, Merge(list, []Entry{e}))
	})
}

// Read returns the valid entries in the file at path, or none.
func Read(path string) []Entry {
	list, _ := load(path)
	return list
}

// load returns the valid entries in the file at path: none when it is
// missing or damaged, and an error only when it can't be read.
func load(path string) ([]Entry, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var list []Entry
	if json.Unmarshal(data, &list) != nil {
		return nil, nil
	}
	return Merge(nil, list), nil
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

// Ack takes the delivered counts in sent off the entries read finds in the
// file at path. Faults counted since, or never sent, stay; the file goes once
// none do.
func Ack(path string, sent []Entry, read func(string) []Entry) error {
	if len(sent) == 0 {
		return nil
	}
	type key struct{ code, site string }
	done := map[key]int{}
	for _, e := range sent {
		done[key{e.Code, e.Site}] += e.Count
	}
	return locked(path, func() error {
		var left []Entry
		for _, e := range read(path) {
			if e.Count -= done[key{e.Code, e.Site}]; e.Count > 0 {
				left = append(left, e)
			}
		}
		if len(left) > 0 {
			return write(path, left)
		}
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
		if info, err := os.Lstat(lock); err == nil {
			if age := time.Since(info.ModTime()); age > staleLock || age < -staleLock {
				// Another waiter may have broken it first; any other failure
				// (a folder, a read-only card) won't clear by waiting.
				if err := os.Remove(lock); err != nil && !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("%s: %w", lock, os.ErrDeadlineExceeded)
		}
		time.Sleep(lockPoll)
	}
}

// write replaces path atomically. The temporary name is unpredictable, so the
// other account can't swap it mid-write. It is world readable so whichever
// account wrote it last, the other can still read it: only the two can reach
// the 0770 outbox, and entries are scrubbed. Each replaces it by rename, so
// neither needs to write to the file itself.
func write(path string, list []Entry) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".diag-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(list)
	if err == nil {
		err = f.Chmod(0644)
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
