package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"modernc.org/sqlite"
)

// Times are stored as UTC with millisecond precision.
const timeFormat = "2006-01-02T15:04:05.000Z"

// busyTimeout is how long, in ms, a save waits for the database when another
// run of the program is saving to it. A scan and a round of pings can finish
// at the same moment; each takes a few ms to save.
const busyTimeout = "5000"

const (
	busyWait   = 5 * time.Second // busyTimeout, as a duration
	sqliteBusy = 5               // SQLITE_BUSY; its extended codes share the low byte
)

// The tables of a monthly database. A round and a scan are parents; every
// other table holds their children, keyed by the parent's id, which means
// nothing outside this file. A parent is found again elsewhere by boot_id
// and uptime_us.
//
// A column ending in _us is microseconds. An offset is from its parent's
// start on the monotonic clock. NULL is a value that was not observed; a
// status column beside it says which kind of missing. Nothing here is a
// conclusion.
const schema = `
-- One row per round: the state of the box when the round began, and the
-- burst schedule it used.
CREATE TABLE rounds (
	id                 INTEGER PRIMARY KEY,
	at                 TEXT    NOT NULL, -- the box's clock
	clock_synchronized INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)), -- whether the time service had set that clock since the box started
	boot_id            TEXT    NOT NULL, -- the kernel's id for this start-up
	uptime_us          INTEGER NOT NULL, -- since the box started
	version            TEXT    NOT NULL, -- the build of this program
	duration_us        INTEGER NOT NULL, -- to the round's last observation
	probe_count        INTEGER NOT NULL, -- packets planned per target
	probe_interval_us  INTEGER NOT NULL, -- planned gap between a target's packets
	probe_timeout_us   INTEGER NOT NULL  -- how long each packet waited
) STRICT;

-- One row per packet. send_error and socket_error are packets that never
-- left the box: they are not loss.
CREATE TABLE pings (
	round_id  INTEGER NOT NULL REFERENCES rounds(id),
	role      TEXT    NOT NULL CHECK (role IN ('router', '1.1.1.1', '8.8.8.8')),
	seq       INTEGER NOT NULL CHECK (seq >= 1), -- per role within the round
	target    TEXT    NOT NULL, -- the address pinged
	offset_us INTEGER NOT NULL, -- when the send was attempted
	outcome   TEXT    NOT NULL CHECK (outcome IN ('reply', 'timeout', 'send_error', 'socket_error', 'unknown')),
	error     TEXT    CHECK (error IN ('network_unreachable', 'host_unreachable', 'permission', 'other')),
	rtt_us    INTEGER CHECK (rtt_us IS NULL OR outcome = 'reply'),
	detail    TEXT,   -- the error's text
	PRIMARY KEY (round_id, role, seq)
) STRICT, WITHOUT ROWID;

-- One row per name lookup through the box's configured resolver.
CREATE TABLE dns_lookups (
	round_id      INTEGER NOT NULL REFERENCES rounds(id),
	name          TEXT    NOT NULL,
	offset_us     INTEGER NOT NULL, -- when the lookup started
	duration_us   INTEGER NOT NULL, -- whether or not it resolved
	outcome       TEXT    NOT NULL CHECK (outcome IN ('resolved', 'no_addresses', 'not_found', 'timeout', 'temporary', 'error', 'unknown')),
	address_count INTEGER, -- NULL when the lookup failed
	nameservers   TEXT,    -- comma-separated, from /etc/resolv.conf
	detail        TEXT,    -- the error's text
	PRIMARY KEY (round_id, name)
) STRICT, WITHOUT ROWID;

-- One row per scan. The columns in M-Lab's capitals are its summary fields
-- of the same name; NULL where unset. Both latencies are the minimum TCP
-- round-trip time of the test, not latency under load.
CREATE TABLE scans (
	id                     INTEGER PRIMARY KEY,
	started_at             TEXT    NOT NULL,
	completed_at           TEXT    NOT NULL,
	clock_synchronized     INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)),
	boot_id                TEXT    NOT NULL,
	uptime_us              INTEGER NOT NULL, -- at started_at
	duration_us            INTEGER NOT NULL, -- on the monotonic clock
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
	link_speed_mbps        INTEGER,          -- negotiated Ethernet link speed in Mbit/s
	-- Planned latency probe schedule; actual send times are in latency_probes.
	latency_interval_us    INTEGER,
	latency_timeout_us     INTEGER,
	latency_before_us      INTEGER,
	latency_after_us       INTEGER
) STRICT;

-- One row per half of a scan, kept even when the other half failed.
CREATE TABLE scan_phases (
	scan_id         INTEGER NOT NULL REFERENCES scans(id),
	direction       TEXT    NOT NULL CHECK (direction IN ('download', 'upload')),
	outcome         TEXT    NOT NULL CHECK (outcome IN ('complete', 'short', 'start_error', 'not_started', 'unknown')),
	start_offset_us INTEGER NOT NULL, -- when the start was attempted
	setup_end_offset_us INTEGER, -- when Start returned, even on failure; NULL if skipped
	stream_start_offset_us INTEGER, -- after discovery and setup; NULL if no stream
	end_offset_us   INTEGER,          -- when its stream ended
	elapsed_us      INTEGER,          -- download: client AppInfo; upload: server TCPInfo
	bytes           INTEGER,          -- the bytes that counter goes with
	sample_count    INTEGER NOT NULL, -- samples seen, kept or not
	truncated       INTEGER NOT NULL CHECK (truncated IN (0, 1)), -- samples past the bound were dropped
	detail          TEXT,             -- the error's text
	PRIMARY KEY (scan_id, direction)
) STRICT, WITHOUT ROWID;

-- One row per NDT7 measurement kept: its numbers, in the kernel's units.
CREATE TABLE scan_samples (
	scan_id        INTEGER NOT NULL REFERENCES scans(id),
	direction      TEXT    NOT NULL CHECK (direction IN ('download', 'upload')),
	seq            INTEGER NOT NULL CHECK (seq >= 1), -- per direction
	source         TEXT    NOT NULL CHECK (source IN ('client', 'server')), -- which side reported it
	offset_us      INTEGER NOT NULL, -- when the box received it
	elapsed_us     INTEGER, -- AppInfo when present, except server upload prefers TCPInfo
	num_bytes      INTEGER,
	rtt_us         INTEGER,
	min_rtt_us     INTEGER,
	rtt_var_us     INTEGER,
	bytes_sent     INTEGER,
	bytes_received INTEGER,
	bytes_acked    INTEGER,
	bytes_retrans  INTEGER,
	PRIMARY KEY (scan_id, direction, seq)
) STRICT, WITHOUT ROWID;

-- One row per packet sent around or during a scan. These are never counted
-- with a round's pings.
CREATE TABLE latency_probes (
	scan_id   INTEGER NOT NULL REFERENCES scans(id),
	role      TEXT    NOT NULL CHECK (role IN ('router', '1.1.1.1', '8.8.8.8')),
	seq       INTEGER NOT NULL CHECK (seq >= 1), -- per role across the scan
	phase     TEXT    NOT NULL CHECK (phase IN ('before', 'download', 'between', 'upload', 'after')),
	target    TEXT    NOT NULL,
	offset_us INTEGER NOT NULL,
	outcome   TEXT    NOT NULL CHECK (outcome IN ('reply', 'timeout', 'send_error', 'socket_error', 'unknown')),
	error     TEXT    CHECK (error IN ('network_unreachable', 'host_unreachable', 'permission', 'other')),
	rtt_us    INTEGER CHECK (rtt_us IS NULL OR outcome = 'reply'),
	detail    TEXT,
	PRIMARY KEY (scan_id, role, seq)
) STRICT, WITHOUT ROWID;

-- One reading of the wired interface, the address and the default route,
-- belonging to a round or to a scan. Counters are cumulative, as the kernel
-- reported them: they reset, and are not rates.
CREATE TABLE network_state (
	id               INTEGER PRIMARY KEY,
	round_id         INTEGER UNIQUE REFERENCES rounds(id),
	scan_id          INTEGER UNIQUE REFERENCES scans(id),
	offset_us        INTEGER NOT NULL,
	interface_status TEXT    NOT NULL CHECK (interface_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	interface        TEXT,
	link_status      TEXT    NOT NULL CHECK (link_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	carrier          INTEGER CHECK (carrier IN (0, 1)),
	oper_state       TEXT,
	speed_mbps       INTEGER,
	duplex           TEXT,
	carrier_changes  INTEGER,
	mtu              INTEGER,
	counters_status  TEXT    NOT NULL CHECK (counters_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	rx_errors        INTEGER,
	tx_errors        INTEGER,
	rx_dropped       INTEGER,
	tx_dropped       INTEGER,
	rx_crc_errors    INTEGER,
	rx_bytes         INTEGER,
	tx_bytes         INTEGER,
	rx_packets       INTEGER,
	tx_packets       INTEGER,
	address_status   TEXT    NOT NULL CHECK (address_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	ipv4             TEXT,
	prefix_len       INTEGER,
	route_status     TEXT    NOT NULL CHECK (route_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	route_interface  TEXT,
	route_on_wired   INTEGER CHECK (route_on_wired IN (0, 1)),
	has_gateway      INTEGER CHECK (has_gateway IN (0, 1)),
	gateway          TEXT,
	CHECK ((round_id IS NULL) <> (scan_id IS NULL))
) STRICT;

-- One reading of the box itself per round. It is never uploaded.
CREATE TABLE device_health (
	round_id         INTEGER PRIMARY KEY REFERENCES rounds(id),
	offset_us        INTEGER NOT NULL,
	temp_status      TEXT    NOT NULL CHECK (temp_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	cpu_temp_milli_c INTEGER,
	load_status      TEXT    NOT NULL CHECK (load_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	load1            REAL,    -- one-minute load average; not CPU use
	memory_status    TEXT    NOT NULL CHECK (memory_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	mem_available_kb INTEGER,
	power_status     TEXT    NOT NULL CHECK (power_status IN ('ok', 'absent', 'unavailable', 'read_error', 'ambiguous')),
	power_source     TEXT,    -- what power_value is; an alarm bit is not a throttling mask
	power_value      INTEGER
) STRICT;

-- One random id for this file, which tells it from a file that later
-- replaces it under the same name.
CREATE TABLE shard_generation AS SELECT hex(randomblob(16)) AS id;
` + httpsSchema

// An optional child, not a change to the required v1 tables. The first
// round with HTTPS data also creates it in an existing monthly database.
const httpsSchema = `
CREATE TABLE IF NOT EXISTS https_checks (
	round_id      INTEGER NOT NULL REFERENCES rounds(id),
	target        TEXT NOT NULL CHECK (target IN ('cloudflare', 'google')),
	offset_us     INTEGER NOT NULL CHECK (offset_us >= 0),
	duration_us   INTEGER NOT NULL CHECK (duration_us >= 0),
	dns_us        INTEGER CHECK (dns_us BETWEEN 0 AND duration_us),
	tcp_us        INTEGER CHECK (tcp_us BETWEEN 0 AND duration_us),
	tls_us        INTEGER CHECK (tls_us BETWEEN 0 AND duration_us),
	ttfb_us       INTEGER CHECK (ttfb_us BETWEEN 0 AND duration_us),
	status        INTEGER CHECK (status BETWEEN 100 AND 599),
	failure_stage TEXT CHECK (failure_stage IN ('dns', 'tcp', 'tls', 'http', 'status')),
	timed_out     INTEGER NOT NULL CHECK (timed_out IN (0, 1)),
	PRIMARY KEY (round_id, target)
) STRICT, WITHOUT ROWID;
`

// errEarlierSchema is a monthly database written before rounds were stored
// whole. There is no migration: it is left exactly as it is.
var errEarlierSchema = errors.New("written by an earlier schema; move it out of the data directory to start a new one")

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
	ScanEvidence
}

// whileBusy tries again for as long as busyTimeout while the database is
// locked. SQLite waits that long by itself for most locks, but not while
// another run is turning a new file's write-ahead log on: that refuses at
// once, and lasts a few ms.
func whileBusy(try func() error) error {
	deadline := time.Now().Add(busyWait)
	for {
		err := try()
		var locked *sqlite.Error
		if err == nil || !errors.As(err, &locked) || locked.Code()&0xff != sqliteBusy || time.Now().After(deadline) {
			return err
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// schemaVersion is the PRAGMA user_version of a monthly database this build
// writes. It changes when the required tables do. There is no migration: a
// database of any other version is refused and left as it is.
const schemaVersion = 1

// errOtherSchema is a monthly database written by a build with other tables.
var errOtherSchema = errors.New("written by another schema version; move it out of the data directory to start a new one")

// openDB opens the database at path, creating its tables if it is new.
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
	db, err := sql.Open("sqlite", path+"?_pragma=busy_timeout("+busyTimeout+")&_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=foreign_keys(1)")
	if err != nil {
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	if err := createTables(db); err != nil {
		db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return db, nil
}

// createTables gives a new database its tables and its version, and does
// nothing to one that has them: an open every minute reads one number, runs
// no DDL and takes no write lock.
//
// A new database is created whole or not at all. The tables and the version
// are written in one transaction, so a run that is stopped partway leaves
// an empty file, which the next run creates again. Two runs that open a new
// month together take turns: the second finds the first's version and
// creates nothing.
func createTables(db *sql.DB) error {
	var version int
	err := whileBusy(func() error { return db.QueryRow(`PRAGMA user_version`).Scan(&version) })
	if err != nil {
		return err
	}
	if version == schemaVersion {
		return nil
	}
	if version != 0 {
		return fmt.Errorf("%w (it is version %d; this build writes %d)", errOtherSchema, version, schemaVersion)
	}

	// The transaction has to stay on one connection.
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()
	// Take the write lock before looking again, waiting for a run that is
	// creating the tables now.
	err = whileBusy(func() error {
		_, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`)
		return err
	})
	if err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()
	var tables int
	if err := conn.QueryRowContext(ctx, `SELECT (SELECT user_version FROM pragma_user_version), (SELECT count(*) FROM sqlite_schema)`).Scan(&version, &tables); err != nil {
		return err
	}
	switch {
	case version == schemaVersion:
		return nil
	case version != 0:
		return fmt.Errorf("%w (it is version %d; this build writes %d)", errOtherSchema, version, schemaVersion)
	case tables > 0:
		// Tables and no version: written before versions were. Nothing is
		// added to it.
		return errEarlierSchema
	}
	if _, err := conn.ExecContext(ctx, schema); err != nil {
		return fmt.Errorf("create tables: %w", err)
	}
	if _, err := conn.ExecContext(ctx, fmt.Sprintf(`PRAGMA user_version = %d`, schemaVersion)); err != nil {
		return fmt.Errorf("create tables: %w", err)
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("create tables: %w", err)
	}
	committed = true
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
