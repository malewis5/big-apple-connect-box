package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	cpuTemperaturePath = "/sys/class/thermal/thermal_zone0/temp"
	maxHealthCount     = 10_000
)

// Report only fixed keys and bounded integers. Missing telemetry is -1, not
// zero: in particular, don't mistake an unreadable backlog for an empty one.
func runHealth(dir string, h host, out io.Writer) {
	// Don't use loadUploadStateOrReset: it logs error details and silently
	// treating unreadable cursors as empty would overstate the backlog.
	var state struct {
		uploadState
		Deferred []json.RawMessage `json:"deferred"`
	}
	data, err := os.ReadFile(filepath.Join(dir, uploadStateFile))
	stateOK := errors.Is(err, os.ErrNotExist) || (err == nil && json.Unmarshal(data, &state) == nil)
	now := h.Now()
	var total dbHealth
	unreadable := 0
	entries, dirErr := os.ReadDir(dir)
	months := monthDatabases(entries)
	for _, month := range months {
		part, err := readDBHealth(filepath.Join(dir, month), state.Months[month], now)
		if err != nil {
			unreadable++
			continue
		}
		if part.last.After(total.last) {
			total.last = part.last
		}
		total.scans = min(maxHealthCount, total.scans+part.scans)
		total.rounds = min(maxHealthCount, total.rounds+part.rounds)
	}
	if !stateOK || dirErr != nil || (unreadable > 0 && unreadable == len(months)) {
		total.scans, total.rounds = -1, -1
	}
	if dirErr != nil {
		unreadable = -1
	}
	uploadAge, deferred := -1, -1
	if stateOK {
		uploadAge = ageMinutes(now, state.LastDataUploadAt)
		deferred = min(maxHealthCount, len(state.Deferred))
	}
	synced := 0
	if _, err := h.ReadFile(synchronizedPath); err == nil {
		synced = 1
	}
	temp := -1
	if raw, err := h.ReadFile(cpuTemperaturePath); err == nil {
		if milli, err := strconv.Atoi(strings.TrimSpace(raw)); err == nil && milli >= 0 && milli <= 150_000 {
			temp = milli / 1000
		}
	}
	fmt.Fprintf(out, "bac_measurement_age_min=%d\n", ageMinutes(now, total.last))
	fmt.Fprintf(out, "bac_data_upload_age_min=%d\n", uploadAge)
	fmt.Fprintf(out, "bac_new_scans=%d\nbac_new_rounds=%d\n", total.scans, total.rounds)
	fmt.Fprintf(out, "bac_deferred_batches=%d\n", deferred)
	fmt.Fprintf(out, "bac_unreadable_dbs=%d\n", min(maxHealthCount, unreadable))
	fmt.Fprintf(out, "bac_clock_synchronized=%d\nbac_cpu_temp_c=%d\n", synced, temp)
}

func ageMinutes(now, at time.Time) int {
	if at.IsZero() || at.After(now) {
		return -1
	}
	return min(30*24*60, int(now.Sub(at)/time.Minute))
}

type dbHealth struct {
	last          time.Time
	scans, rounds int
}

// Inspect the newest insertion in each stream, not MAX(time) across a
// year's rows. Count actual rows after the upload cursors, not gaps in IDs.
func readDBHealth(path string, cursor monthCursor, now time.Time) (dbHealth, error) {
	db, err := openReadOnlyDB(path)
	if err != nil {
		return dbHealth{}, err
	}
	defer db.Close()
	// A cursor saved for another generation of this file counts nothing here.
	if generation, err := readShardGeneration(db); err != nil {
		return dbHealth{}, err
	} else if generation != cursor.Generation {
		cursor = monthCursor{}
	}
	var result dbHealth
	for _, stream := range []struct {
		table, timestamp string
		cursor           int64
		count            *int
	}{
		{"scans", "completed_at", cursor.ScanID, &result.scans},
		{"rounds", "at", cursor.RoundID, &result.rounds},
	} {
		after, err := clampCursorToMaxID(db, stream.table, stream.cursor)
		if err != nil {
			return dbHealth{}, err
		}
		var latest sql.NullString
		err = db.QueryRow(`SELECT
			(SELECT `+stream.timestamp+` FROM `+stream.table+` ORDER BY id DESC LIMIT 1),
			(SELECT COUNT(*) FROM (SELECT 1 FROM `+stream.table+` WHERE id > ? LIMIT ?))`,
			after, maxHealthCount).Scan(&latest, stream.count)
		if err != nil {
			return dbHealth{}, err
		}
		if at, err := time.Parse(timeFormat, latest.String); err == nil && !at.After(now) && at.After(result.last) {
			result.last = at
		}
	}
	return result, nil
}
