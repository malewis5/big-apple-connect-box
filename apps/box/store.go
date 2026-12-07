package main

import (
	"database/sql"
	"fmt"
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
	output             TEXT              -- why there was no reply: no reply, network unreachable, or ping not run: <reason>. Rows from builds that ran the system's ping hold what it printed
) STRICT;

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
`

// scanMigrations adds columns introduced after the initial scans table to
// databases created by older builds.
var scanMigrations = []struct {
	column string
	ddl    string
}{
	{"interface", "ALTER TABLE scans ADD COLUMN interface TEXT"},
	{"link_type", "ALTER TABLE scans ADD COLUMN link_type TEXT"},
	{"link_speed_mbps", "ALTER TABLE scans ADD COLUMN link_speed_mbps INTEGER"},
}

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

// openDB opens the database at path, creating its tables and applying any
// backwards-compatible column additions if needed.
func openDB(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout("+busyTimeout+")")
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	if _, err := db.Exec(schema); err != nil {
		db.Close()
		return nil, fmt.Errorf("create tables in %s: %w", path, err)
	}
	if err := migrateScans(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate %s: %w", path, err)
	}
	return db, nil
}

func migrateScans(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(scans)`)
	if err != nil {
		return err
	}
	have := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			rows.Close()
			return err
		}
		have[name] = true
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for _, m := range scanMigrations {
		if !have[m.column] {
			if _, err := db.Exec(m.ddl); err != nil {
				return err
			}
		}
	}
	return nil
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

// savePings stores the pings of one round, all of them or none.
func savePings(db *sql.DB, pings []Ping) error {
	return saveRound(db, pings, nil, time.Time{})
}

// saveRound stores the pings and DNS lookups of one round in a single
// transaction, all of them or none, and deletes the oldest rounds from
// before old.
func saveRound(db *sql.DB, pings []Ping, lookups []DNSLookup, old time.Time) error {
	tx, err := db.Begin()
	if err != nil {
		return fmt.Errorf("save round: %w", err)
	}
	defer tx.Rollback()
	// Deleted first, so that this round's rows go where the old ones were
	// and the file stops growing. Only the oldest rows are looked at, so
	// the table is never read through, and a round takes out at most twice
	// what it puts in: enough to catch up after a year switched off, and
	// little enough that a clock set a year ahead costs a few old rounds
	// for each round it stays wrong, not everything the box ever saved.
	// Reading one row past the limit lets us leave any round that crosses
	// it whole, so a 2-row round without a router never slices a 3-row
	// round in half.
	if !old.IsZero() {
		cutoff := old.UTC().Format(timeFormat)
		for _, t := range []struct {
			table string
			rows  int
		}{{"pings", len(pings)}, {"dns_lookups", len(lookups)}} {
			if t.rows == 0 {
				continue
			}
			limit := 2 * t.rows
			_, err := tx.Exec(`WITH oldest AS (
					SELECT id, at, boot_id, uptime,
					       ROW_NUMBER() OVER (ORDER BY id) AS n,
					       MAX(at) OVER (ORDER BY id) AS newest
					FROM `+t.table+` ORDER BY id LIMIT ?
				)
				DELETE FROM `+t.table+` WHERE id IN (
					SELECT id FROM oldest
					WHERE n <= ? AND newest < ?
					  AND NOT EXISTS (
						SELECT 1 FROM oldest next
						WHERE next.n > ? AND next.at = oldest.at
						  AND next.boot_id = oldest.boot_id AND next.uptime = oldest.uptime
					  )
				)`, limit+1, limit, cutoff, limit)
			if err != nil {
				return fmt.Errorf("delete old rounds: %w", err)
			}
		}
	}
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
