package main

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Times are stored as UTC with millisecond precision.
const timeFormat = "2006-01-02T15:04:05.000Z"

// busyTimeout is how long, in ms, a save waits for the database when another
// run of the program is saving to it. A scan and a round of pings can finish
// at the same moment; each takes a few ms to save.
const busyTimeout = "5000"

// One row per scan. Every column after error is M-Lab's summary field of
// the same name (except the box's link columns); NULL where unset.
const schema = `
CREATE TABLE IF NOT EXISTS scans (
	id                     INTEGER PRIMARY KEY,
	started_at             TEXT    NOT NULL,
	completed_at           TEXT    NOT NULL,
	version                TEXT    NOT NULL, -- the build of this program that ran the scan
	passed                 INTEGER NOT NULL CHECK (passed IN (0, 1)),
	error                  TEXT,             -- why the scan failed; NULL when it passed
	ServerFQDN             TEXT,
	ServerIP               TEXT,
	ClientIP               TEXT,
	DownloadUUID           TEXT,
	DownloadThroughput     REAL, -- Mbit/s
	DownloadLatency        REAL, -- ms
	DownloadRetransmission REAL, -- %
	UploadUUID             TEXT,
	UploadThroughput       REAL, -- Mbit/s
	UploadLatency          REAL, -- ms
	interface              TEXT,             -- default-route interface, e.g. eth0 or wlan0
	link_type              TEXT,             -- ethernet, wifi, or Linux DEVTYPE
	link_speed_mbps        INTEGER           -- negotiated Ethernet link speed in Mbit/s
) STRICT;

-- One row per ping: what was pinged and what came back, with the state of
-- the box when the ping's round began. The pings of one round hold the same
-- at, boot_id and uptime. Nothing here is a conclusion: which rounds make an
-- outage, and when the box was off, are worked out from these rows.
CREATE TABLE IF NOT EXISTS pings (
	id                 INTEGER PRIMARY KEY,
	at                 TEXT    NOT NULL, -- the box's clock
	clock_synchronized INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)), -- whether the time service had set that clock since the box started
	boot_id            TEXT    NOT NULL, -- the kernel's id for this start-up
	uptime             REAL    NOT NULL, -- the kernel's seconds since the box started
	version            TEXT    NOT NULL, -- the build of this program
	target             TEXT    NOT NULL, -- the address pinged
	received           INTEGER NOT NULL, -- 1 when a reply came, else 0
	rtt_ms             REAL,             -- the reply's round-trip time
	output             TEXT              -- why there was no reply: no reply, network unreachable, or ping not run: <reason>.
) STRICT;

CREATE INDEX IF NOT EXISTS pings_target_at ON pings(target, at);

-- One row per DNS lookup: what domain was looked up through the box's
-- configured resolver and what came back, sharing at, clock_synchronized,
-- boot_id and uptime with the pings of the same round.
CREATE TABLE IF NOT EXISTS dns_lookups (
	id                 INTEGER PRIMARY KEY,
	at                 TEXT    NOT NULL, -- the box's clock
	clock_synchronized INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)),
	boot_id            TEXT    NOT NULL, -- the kernel's id for this start-up
	uptime             REAL    NOT NULL, -- the kernel's seconds since the box started
	version            TEXT    NOT NULL, -- the build of this program
	nameservers        TEXT,             -- comma-separated nameservers from /etc/resolv.conf
	name               TEXT    NOT NULL, -- the domain name looked up
	resolved           INTEGER NOT NULL CHECK (resolved IN (0, 1)),
	rtt_ms             REAL,             -- lookup duration in ms when it resolved
	error              TEXT              -- why the lookup failed; NULL when it resolved
) STRICT;

-- Create the table and its one random ID atomically, even if two writers
-- open a new (or legacy) shard together. Later opens do not attempt an insert.
CREATE TABLE IF NOT EXISTS shard_generation AS SELECT hex(randomblob(16)) AS id;
`

// A Scan is one run of the M-Lab test.
type Scan struct {
	StartedAt   time.Time
	CompletedAt time.Time
	// Version is the build of this program that ran the scan.
	Version string
	// Passed is true when the download and the upload both started and both
	// ran to completion.
	Passed bool
	// Error is why the scan failed. It is empty when the scan passed.
	Error string
	Summary
	Link
}

// openDB opens the database at path, creating its tables if needed.
func openDB(path string) (*sql.DB, error) {
	// SQLite gives its WAL and shared memory files the database's permissions.
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && info.Mode().Perm() != 0600 {
		err = f.Chmod(0600)
	}
	if err := errors.Join(err, f.Close()); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout("+busyTimeout+")&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)")
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("create tables in %s: %w", path, err)
	}
	return db, nil
}

// save stores a scan and returns its id.
func save(db *sql.DB, scan Scan) (int64, error) {
	res, err := db.Exec(`
		INSERT INTO scans (
			started_at, completed_at, version, passed, error,
			ServerFQDN, ServerIP, ClientIP,
			DownloadUUID, DownloadThroughput, DownloadLatency, DownloadRetransmission,
			UploadUUID, UploadThroughput, UploadLatency,
			interface, link_type, link_speed_mbps
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		scan.StartedAt.UTC().Format(timeFormat), scan.CompletedAt.UTC().Format(timeFormat),
		scan.Version, scan.Passed, text(scan.Error),
		scan.ServerFQDN, scan.ServerIP, scan.ClientIP,
		scan.DownloadUUID, scan.DownloadThroughput, scan.DownloadLatency, scan.DownloadRetransmission,
		scan.UploadUUID, scan.UploadThroughput, scan.UploadLatency,
		scan.Interface, scan.Type, scan.SpeedMbps,
	)
	if err != nil {
		return 0, fmt.Errorf("save scan: %w", err)
	}
	return res.LastInsertId()
}

// saveRound stores the pings and DNS lookups of one round in a single
// transaction, all of them or none.
func saveRound(db *sql.DB, pings []Ping, lookups []DNSLookup) error {
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	defer tx.Rollback()
	for _, p := range pings {
		_, err := tx.Exec(`
			INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms, output)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			p.At.UTC().Format(timeFormat), p.ClockSynchronized, p.BootID, p.Uptime, p.Version,
			p.Target, p.Received, p.RTT, text(p.Output),
		)
		if err != nil {
			return fmt.Errorf("save pings: %w", err)
		}
	}
	for _, l := range lookups {
		_, err := tx.Exec(`
			INSERT INTO dns_lookups (at, clock_synchronized, boot_id, uptime, version, nameservers, name, resolved, rtt_ms, error)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			l.At.UTC().Format(timeFormat), l.ClockSynchronized, l.BootID, l.Uptime, l.Version,
			text(l.Nameservers), l.Name, l.Resolved, l.RTT, text(l.Error),
		)
		if err != nil {
			return fmt.Errorf("save dns lookups: %w", err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	return nil
}

const monthFormat = "2006-01"

func monthlyPath(dir string, at time.Time) string {
	return filepath.Join(dir, "scans-"+at.UTC().Format(monthFormat)+".db")
}

var monthFile = regexp.MustCompile(`^scans-([0-9]{4}-(?:0[1-9]|1[0-2]))\.db(?:-wal|-shm)?$`)

// ReadDir returns names in order; for YYYY-MM that is also calendar order.
// Sidecars, symlinks and similarly named files are not databases.
func monthDatabases(entries []os.DirEntry) []string {
	var months []string
	for _, e := range entries {
		if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".db") && monthFile.MatchString(e.Name()) {
			months = append(months, e.Name())
		}
	}
	return months
}

func measurementPath(dir string, at time.Time, synchronized bool) (string, error) {
	if !synchronized {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return "", err
		}
		if months := monthDatabases(entries); len(months) > 0 {
			return filepath.Join(dir, months[len(months)-1]), nil
		}
	}
	return monthlyPath(dir, at), nil
}

// Only complete months older than a year can go. A clock that hasn't yet
// been set after boot must never decide which files to delete. Even a
// synchronized clock can jump forward: always spare the newest 13 shards.
func pruneMonths(dir string, now time.Time, synchronized bool) error {
	if !synchronized {
		return nil
	}
	t := now.UTC()
	cutoff := time.Date(t.Year()-1, t.Month(), 1, 0, 0, 0, 0, time.UTC).Format(monthFormat)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	months := monthDatabases(entries)
	keep := months[max(0, len(months)-13):]
	for _, e := range entries {
		m := monthFile.FindStringSubmatch(e.Name())
		if !e.Type().IsRegular() || m == nil || m[1] >= cutoff || slices.Contains(keep, "scans-"+m[1]+".db") {
			continue
		}
		if err := os.Remove(filepath.Join(dir, e.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

// Fail before starting a measurement if this month cannot accept writes.
func checkDatabase(dir string, at time.Time, synchronized bool) (string, error) {
	path, err := measurementPath(dir, at, synchronized)
	if err != nil {
		return "", err
	}
	db, err := openDB(path)
	if err != nil {
		return "", err
	}
	return path, db.Close()
}

// record saves rows to the monthly database at path and prunes expired shards.
func record(dir, path string, at time.Time, synchronized bool, saveRows func(*sql.DB) error) error {
	db, err := openDB(path)
	if err != nil {
		return err
	}
	if err := errors.Join(saveRows(db), db.Close()); err != nil {
		return err
	}
	return pruneMonths(dir, at, synchronized)
}
