CREATE TABLE IF NOT EXISTS scans (
	id                     INTEGER PRIMARY KEY,
	started_at             TEXT    NOT NULL,
	completed_at           TEXT    NOT NULL,
	version                TEXT    NOT NULL,
	passed                 INTEGER NOT NULL CHECK (passed IN (0, 1)),
	error                  TEXT,
	ServerFQDN             TEXT,
	ServerIP               TEXT,
	ClientIP               TEXT,
	DownloadUUID           TEXT,
	DownloadThroughput     REAL,
	DownloadLatency        REAL,
	DownloadRetransmission REAL,
	UploadUUID             TEXT,
	UploadThroughput       REAL,
	UploadLatency          REAL,
	interface              TEXT,
	link_type              TEXT,
	link_speed_mbps        INTEGER
) STRICT;

CREATE TABLE IF NOT EXISTS pings (
	id                 INTEGER PRIMARY KEY,
	at                 TEXT    NOT NULL,
	clock_synchronized INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)),
	boot_id            TEXT    NOT NULL,
	uptime             REAL    NOT NULL,
	version            TEXT    NOT NULL,
	target             TEXT    NOT NULL,
	received           INTEGER NOT NULL,
	rtt_ms             REAL,
	output             TEXT,
	update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS dns_lookups (
	id                 INTEGER PRIMARY KEY,
	at                 TEXT    NOT NULL,
	clock_synchronized INTEGER NOT NULL CHECK (clock_synchronized IN (0, 1)),
	boot_id            TEXT    NOT NULL,
	uptime             REAL    NOT NULL,
	version            TEXT    NOT NULL,
	nameservers        TEXT,
	name               TEXT    NOT NULL,
	resolved           INTEGER NOT NULL CHECK (resolved IN (0, 1)),
	rtt_ms             REAL,
	error              TEXT,
	update_in_progress INTEGER NOT NULL DEFAULT 0 CHECK (update_in_progress IN (0, 1))
) STRICT;
