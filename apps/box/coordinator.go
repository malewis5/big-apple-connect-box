package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"time"
)

const (
	scheduleFile = "scan-schedule.json"
	minScanGap   = 36 * time.Minute
	uploadEvery  = 5 * time.Minute
)

// A schedule remembers that this identity has started testing, never that
// it may upload. The upload command still checks permission on every run.
type scanSchedule struct {
	Identity string    `json:"identity"`
	Next     time.Time `json:"next_scan_at"`
}

type coordinator struct {
	dir    string
	client *http.Client
	host   host
	scan   func() error

	started  time.Time
	schedule scanSchedule
}

// The single managed systemd service serializes scans and uploads. Pings
// stay in their own timer, including during a scan or a network outage.
func coordinate(dir string, client *http.Client, h host, scan func() error) error {
	c := coordinator{dir: dir, client: uploadClient(client), host: h, scan: scan, started: time.Now()}
	for {
		cfg, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
		if err != nil || !ok {
			return err
		}
		identity := fmt.Sprintf("%x", sha256.Sum256([]byte(cfg.Endpoint+"\x00"+cfg.IngestToken)))
		if identity != c.schedule.Identity {
			if err := c.loadSchedule(identity); err != nil {
				return err
			}
		}
		// Keep the old oneshots' protection against a hung client. A crash
		// restarts this service, not the independent connectivity checks.
		watchdog := time.AfterFunc(5*time.Minute, func() { log.Fatal("coordinator stalled") })
		delay, err := c.step(cfg)
		watchdog.Stop()
		if err != nil {
			log.Printf("coordinator: %v", err)
		}
		time.Sleep(delay)
	}
}

func (c *coordinator) loadSchedule(identity string) error {
	var saved scanSchedule
	data, err := os.ReadFile(filepath.Join(c.dir, scheduleFile))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if json.Unmarshal(data, &saved) != nil || saved.Identity != identity {
		// New card or damaged file: require live consent before recovering
		// from local scan history. Never infer activation from a DB alone.
		saved = scanSchedule{Identity: identity}
	}
	c.schedule = saved
	return nil
}

func (c *coordinator) scheduleAt(next time.Time) error {
	s := scanSchedule{Identity: c.schedule.Identity, Next: next.UTC()}
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	if err := writePrivateFile(filepath.Join(c.dir, scheduleFile), data); err != nil {
		return err
	}
	// Persist the rename too, so a power cut can't lose the reservation.
	dir, err := os.Open(c.dir)
	if err != nil {
		return err
	}
	if err := errors.Join(dir.Sync(), dir.Close()); err != nil {
		return err
	}
	c.schedule.Next = next // retain the monotonic deadline until a reboot
	return nil
}

func scanInterval() time.Duration {
	// Same distribution as the standalone timer: 36m–11h24m, mean 6h.
	return minScanGap + rand.N(10*time.Hour+48*time.Minute)
}

func (c *coordinator) step(cfg uploadConfig) (time.Duration, error) {
	if c.schedule.Next.IsZero() {
		poll := time.Minute
		if time.Since(c.started) < 10*time.Minute {
			poll = 15 * time.Second
		}
		ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
		defer cancel()
		current, since, err := fetchUploadPolicy(ctx, c.dir, c.client)
		if err != nil || since == "" || current != cfg {
			return poll, err
		}
		if _, err := c.host.ReadFile(synchronizedPath); err != nil || time.Now().UTC().Format(timeFormat) < since {
			return poll, nil
		}
		// An upgrade may already have measurements. Don't run another
		// welcome test or violate the minimum gap after a pre-claim test.
		next, err := recoverNextScan(c.dir, since)
		if err != nil {
			// An unreadable historical month cannot prove a test is safe
			// now, but it mustn't disable every future speed test either.
			log.Printf("cannot recover last scan; waiting a full cooldown: %v", err)
			next = time.Now().Add(minScanGap)
		}
		if next.After(time.Now()) {
			if err := c.scheduleAt(next); err != nil {
				return poll, err
			}
		} else {
			// Let the resident see the box online before the test completes.
			if err := sendIngest(ctx, c.client, cfg, wireBatch{Schema: wireSchema, AppVersion: version}); err != nil {
				log.Printf("initial heartbeat: %v", err)
			}
		}
	}

	var scanErr error
	_, syncErr := c.host.ReadFile(synchronizedPath)
	if syncErr == nil && !time.Now().Before(c.schedule.Next) {
		// Reserve before spending bandwidth. If interrupted mid-test, wait
		// through the scan timeout and minimum gap rather than replaying it.
		if err := c.scheduleAt(time.Now().Add(minScanGap + 3*time.Minute)); err != nil {
			return time.Minute, errors.Join(err, runUpload(c.dir, c.client))
		}
		scanErr = c.scan()
		scanErr = errors.Join(scanErr, c.scheduleAt(time.Now().Add(scanInterval())))
	}
	// A failed test can have a saved row. Never reuse the permission from
	// before a scan, even for the first upload.
	err := runUpload(c.dir, c.client)
	delay := uploadEvery
	if syncErr == nil {
		delay = min(delay, time.Until(c.schedule.Next))
	}
	return delay, errors.Join(scanErr, err)
}

// Only needed when adopting an existing installation or recovering lost
// scheduling state. Scan rows are sparse; include previous monthly shards.
func recoverNextScan(dir, since string) (time.Time, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return time.Time{}, err
	}
	var last, started string
	for _, month := range monthDatabases(entries) {
		db, err := openReadOnlyDB(filepath.Join(dir, month))
		if err != nil {
			return time.Time{}, err
		}
		var start, end string
		err = db.QueryRow(`SELECT started_at, completed_at FROM scans WHERE clock_synchronized = 1 ORDER BY completed_at DESC LIMIT 1`).Scan(&start, &end)
		db.Close()
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return time.Time{}, err
		}
		if end > last {
			last, started = end, start
		}
	}
	if last == "" {
		return time.Time{}, nil
	}
	end, err := time.Parse(timeFormat, last)
	if err != nil {
		return time.Time{}, err
	}
	if started >= since {
		return end.Add(scanInterval()), nil
	}
	return end.Add(minScanGap), nil
}
