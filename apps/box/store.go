package main

import (
	"context"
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
	received           INTEGER NOT NULL, -- replies ping counted; 0 too when it printed no count
	rtt_ms             REAL,             -- the reply's round-trip time
	output             TEXT,             -- what ping printed, or why it couldn't be run, when there was no reply time to read
	update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1)) -- whether an OTA download or uncommitted trial boot was active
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
	error              TEXT,             -- why the lookup failed; NULL when it resolved
	update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1)) -- whether an OTA download or uncommitted trial boot was active
) STRICT;
`

// tables are the tables in scans.db that this build reads and writes.
var tables = []string{"scans", "pings", "dns_lookups"}

type migration struct {
	table  string
	column string
	ddl    string
}

// migrations adds columns introduced after a table's initial schema to
// databases created by older builds. Every migration must be strictly additive
// and safe for the previous release to keep writing against after a rollback:
// new NOT NULL columns must carry a DEFAULT.
var migrations = []migration{
	{"scans", "interface", "ALTER TABLE scans ADD COLUMN interface TEXT"},
	{"scans", "link_type", "ALTER TABLE scans ADD COLUMN link_type TEXT"},
	{"scans", "link_speed_mbps", "ALTER TABLE scans ADD COLUMN link_speed_mbps INTEGER"},
	{"pings", "update_in_progress", "ALTER TABLE pings ADD COLUMN update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1))"},
	{"dns_lookups", "update_in_progress", "ALTER TABLE dns_lookups ADD COLUMN update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1))"},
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
	if err := migrate(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate %s: %w", path, err)
	}
	return db, nil
}

type sqlQuerier interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func migrate(db *sql.DB) error {
	ctx := context.Background()
	pending, err := pendingMigrations(ctx, db)
	if err != nil || len(pending) == 0 {
		return err
	}

	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(ctx, "ROLLBACK")
		}
	}()

	pending, err = pendingMigrations(ctx, conn)
	if err != nil {
		return err
	}
	for _, m := range pending {
		if _, err := conn.ExecContext(ctx, m.ddl); err != nil {
			return err
		}
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return err
	}
	committed = true
	return nil
}

func pendingMigrations(ctx context.Context, q sqlQuerier) ([]migration, error) {
	columnsByTable := map[string]map[string]bool{}
	var pending []migration
	for _, m := range migrations {
		have, ok := columnsByTable[m.table]
		if !ok {
			var err error
			have, err = tableColumns(ctx, q, m.table)
			if err != nil {
				return nil, err
			}
			columnsByTable[m.table] = have
		}
		if !have[m.column] {
			pending = append(pending, m)
			have[m.column] = true
		}
	}
	return pending, nil
}

func tableColumns(ctx context.Context, q sqlQuerier, table string) (map[string]bool, error) {
	rows, err := q.QueryContext(ctx, "PRAGMA table_info("+table+")")
	if err != nil {
		return nil, err
	}
	have := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, colType string
		var notNull, pk int
		var dflt sql.NullString
		if err := rows.Scan(&cid, &name, &colType, &notNull, &dflt, &pk); err != nil {
			rows.Close()
			return nil, err
		}
		have[name] = true
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return have, nil
}

// selfCheck opens the database at path the same way a scan does, applies any
// migrations, reads up to one row from each table, and verifies that the
// database is writable. It exits cleanly on an empty database as well as a
// populated one.
func selfCheck(path string) error {
	db, err := openDB(path)
	if err != nil {
		return err
	}
	defer db.Close()

	for _, table := range tables {
		if err := readOneRow(db, table); err != nil {
			return fmt.Errorf("self-check %s: %w", table, err)
		}
	}
	if err := checkWritable(db); err != nil {
		return fmt.Errorf("self-check writable: %w", err)
	}
	return nil
}

func checkWritable(db *sql.DB) error {
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	rolledBack := false
	defer func() {
		if !rolledBack {
			_, _ = conn.ExecContext(ctx, "ROLLBACK")
		}
	}()
	// BEGIN IMMEDIATE alone can succeed when SQLite falls back to opening a
	// read-only file; writing inside the rolled-back transaction forces SQLite
	// to verify write access to both the database file and its journal.
	if _, err := conn.ExecContext(ctx, "PRAGMA user_version = 0"); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, "ROLLBACK"); err != nil {
		return err
	}
	rolledBack = true
	return nil
}

func readOneRow(db *sql.DB, table string) error {
	rows, err := db.Query("SELECT * FROM " + table + " LIMIT 1")
	if err != nil {
		return err
	}
	defer rows.Close()

	cols, err := rows.Columns()
	if err != nil {
		return err
	}
	if rows.Next() {
		values := make([]any, len(cols))
		pointers := make([]any, len(cols))
		for i := range values {
			pointers[i] = &values[i]
		}
		if err := rows.Scan(pointers...); err != nil {
			return err
		}
	}
	return rows.Err()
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
	return saveRound(db, pings, nil)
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
			INSERT INTO pings (at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms, output, update_in_progress)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			p.At.UTC().Format(timeFormat), p.ClockSynchronized, p.BootID, p.Uptime, p.Version,
			p.Target, p.Received, p.RTT, text(p.Output), p.UpdateInProgress,
		)
		if err != nil {
			return fmt.Errorf("save pings: %w", err)
		}
	}
	for _, l := range lookups {
		_, err := tx.Exec(`
			INSERT INTO dns_lookups (at, clock_synchronized, boot_id, uptime, version, nameservers, name, resolved, rtt_ms, error, update_in_progress)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			l.At.UTC().Format(timeFormat), l.ClockSynchronized, l.BootID, l.Uptime, l.Version,
			text(l.Nameservers), l.Name, l.Resolved, l.RTT, text(l.Error), l.UpdateInProgress,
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
