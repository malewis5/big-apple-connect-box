package main

import (
	"context"
	"database/sql"
	"fmt"
)

// Append only. Entry i is migration i+1. Older v1 programs must still be
// able to read and write their tables after every addition.
var migrations = []string{
	httpsSchema,
}

// migrateDB is called only on writable opens. A current month needs no DDL
// or write lock; creation and all pending steps commit together otherwise.
func migrateDB(db *sql.DB, steps []string) error {
	ctx := context.Background()
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer conn.Close()

	_, applied, err := migrationState(ctx, conn, len(steps))
	if err != nil {
		return err
	}
	// WAL persists in the file. Don't enable it on a database we refuse.
	if _, err := conn.ExecContext(ctx, `PRAGMA journal_mode = WAL`); err != nil {
		return err
	}
	if applied == len(steps) {
		return nil
	}

	// Two timers can open the same month. Take the writer lock before
	// deciding what is still missing, on the same connection throughout.
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()
	version, applied, err := migrationState(ctx, conn, len(steps))
	if err != nil {
		return err
	}
	if version == 0 {
		if _, err := conn.ExecContext(ctx, schema); err != nil {
			return fmt.Errorf("create tables: %w", err)
		}
		if _, err := conn.ExecContext(ctx, fmt.Sprintf(`PRAGMA user_version = %d`, schemaVersion)); err != nil {
			return fmt.Errorf("set database version: %w", err)
		}
	}
	if applied == 0 {
		if _, err := conn.ExecContext(ctx, `CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY) STRICT`); err != nil {
			return fmt.Errorf("create migration journal: %w", err)
		}
	}
	for i := applied; i < len(steps); i++ {
		if _, err := conn.ExecContext(ctx, steps[i]); err != nil {
			return fmt.Errorf("apply migration %d: %w", i+1, err)
		}
		if _, err := conn.ExecContext(ctx, `INSERT INTO schema_migrations (version) VALUES (?)`, i+1); err != nil {
			return fmt.Errorf("record migration %d: %w", i+1, err)
		}
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("commit migrations: %w", err)
	}
	committed = true
	return nil
}

// Only a truly empty file may start at version zero. Recognize the required
// v1 tables before adopting a database without a migration journal.
func migrationState(ctx context.Context, conn *sql.Conn, latest int) (version, applied int, err error) {
	var empty, baseline bool
	var journal, https string
	err = conn.QueryRowContext(ctx, `SELECT user_version,
		NOT EXISTS (SELECT 1 FROM sqlite_schema),
		(SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN (
			'rounds','pings','dns_lookups','scans','scan_phases','scan_samples',
			'latency_probes','network_state','device_health','shard_generation')) = 10,
		coalesce((SELECT type FROM sqlite_schema WHERE name='schema_migrations'), ''),
		coalesce((SELECT type FROM sqlite_schema WHERE name='https_checks'), '')
		FROM pragma_user_version`).Scan(&version, &empty, &baseline, &journal, &https)
	if err != nil {
		return 0, 0, err
	}
	switch {
	case version == 0 && empty:
		return 0, 0, nil
	case version == 0:
		return 0, 0, errEarlierSchema
	case version != schemaVersion:
		return 0, 0, fmt.Errorf("%w: user_version %d, want %d", errOtherSchema, version, schemaVersion)
	case !baseline:
		return 0, 0, fmt.Errorf("%w: missing v1 tables", errOtherSchema)
	case journal != "" && journal != "table":
		return 0, 0, fmt.Errorf("%w: schema_migrations is a %s", errOtherSchema, journal)
	case https != "" && https != "table":
		return 0, 0, fmt.Errorf("%w: https_checks is a %s", errOtherSchema, https)
	}
	if journal == "" {
		if https != "" {
			// IF NOT EXISTS alone would silently adopt an unrelated table.
			if _, err := conn.ExecContext(ctx, `SELECT round_id, target, offset_us, duration_us, dns_us,
				tcp_us, tls_us, ttfb_us, status, failure_stage, timed_out FROM https_checks LIMIT 0`); err != nil {
				return 0, 0, fmt.Errorf("%w: https_checks: %w", errOtherSchema, err)
			}
		}
		return version, 0, nil
	}
	// The primary key is unique. A committed journal is a nonempty,
	// contiguous prefix of the migrations known to this build.
	var first, last int
	err = conn.QueryRowContext(ctx, `SELECT count(*), coalesce(min(version),0), coalesce(max(version),0) FROM schema_migrations`).Scan(&applied, &first, &last)
	if err != nil {
		return 0, 0, err
	}
	if first != 1 || last != applied || last > latest {
		return 0, 0, fmt.Errorf("%w: invalid or unsupported migration journal (latest %d, this build supports through %d)", errOtherSchema, last, latest)
	}
	if https == "" {
		return 0, 0, fmt.Errorf("%w: migration 1 recorded but https_checks missing", errOtherSchema)
	}
	return version, applied, nil
}
