package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

const (
	uploadConfigFile = "upload.json"
	uploadStateFile  = "upload-state.json"

	// Conservative batch caps well below the API's 512 KiB / 50-scan / 1500-ping /
	// 1000-DNS limits so uploads stay small and fast even on slow connections.
	maxScansPerBatch = 25
	maxPingsPerBatch = 600
	maxDNSPerBatch   = 400
	maxBatchesPerRun = 20
	maxLinkSpeedMbps = 1_000_000

	uploadRunTimeout     = 90 * time.Second
	uploadRequestTimeout = 25 * time.Second
)

// uploadConfig lives in WorkingDirectory (/data/big-apple-connect-box/upload.json).
// When absent, the box runs locally without uploading.
type uploadConfig struct {
	Endpoint    string `json:"endpoint"`
	IngestToken string `json:"ingest_token"`
}

// Keep the high-water marks and outstanding retries in the same atomic file.
type uploadState struct {
	Deferred []deferredBatch `json:"deferred,omitempty"`

	Months map[string]monthCursor `json:"months"`

	LastDataUploadAt time.Time `json:"last_data_upload_at,omitzero"`
}

type monthCursor struct {
	Generation string `json:"generation,omitempty"`
	ScanID     int64  `json:"scan_id"`
	PingID     int64  `json:"ping_id"`
	DNSID      int64  `json:"dns_id"`
}

// Wire structs matching POST /api/v1/ingest.
// Local-only and free-text columns (ClientIP, DownloadUUID, UploadUUID,
// ServerIP, ServerFQDN, interface, nameservers, scans.error, pings.output,
// dns_lookups.error) are intentionally omitted so they can never be marshaled
// onto the wire.
type ingestPayload struct {
	AppVersion string            `json:"app_version"`
	Scans      []uploadScan      `json:"scans,omitempty"`
	Pings      []uploadPing      `json:"pings,omitempty"`
	DNSLookups []uploadDNSLookup `json:"dns_lookups,omitempty"`
}

type uploadScan struct {
	id                     int64    // local SQLite row ID; never marshaled
	StartedAt              string   `json:"started_at"`
	CompletedAt            string   `json:"completed_at"`
	Version                string   `json:"version"`
	Passed                 bool     `json:"passed"`
	DownloadThroughput     *float64 `json:"download_throughput"`
	DownloadLatency        *float64 `json:"download_latency"`
	DownloadRetransmission *float64 `json:"download_retransmission"`
	UploadThroughput       *float64 `json:"upload_throughput"`
	UploadLatency          *float64 `json:"upload_latency"`
	LinkType               *string  `json:"link_type"`
	LinkSpeedMbps          *int     `json:"link_speed_mbps"`
}

type uploadPing struct {
	id                int64    // local SQLite row ID; never marshaled
	At                string   `json:"at"`
	ClockSynchronized bool     `json:"clock_synchronized"`
	BootID            string   `json:"boot_id"`
	Uptime            float64  `json:"uptime"`
	Version           string   `json:"version"`
	Target            string   `json:"target"`
	Received          bool     `json:"received"`
	RTTMs             *float64 `json:"rtt_ms"`
	Ran               bool     `json:"ran"`
}

type uploadDNSLookup struct {
	id                int64    // local SQLite row ID; never marshaled
	At                string   `json:"at"`
	ClockSynchronized bool     `json:"clock_synchronized"`
	BootID            string   `json:"boot_id"`
	Uptime            float64  `json:"uptime"`
	Version           string   `json:"version"`
	Name              string   `json:"name"`
	Resolved          bool     `json:"resolved"`
	RTTMs             *float64 `json:"rtt_ms"`
}

type uploadHTTPError struct {
	statusCode int
	body       string
}

func (e *uploadHTTPError) Error() string {
	if e.body != "" {
		return fmt.Errorf("upload rejected (HTTP %d): %s", e.statusCode, e.body).Error()
	}
	return fmt.Sprintf("upload rejected (HTTP %d)", e.statusCode)
}

// A successful heartbeat must never make a stalled uploader look current.
func (state *uploadState) postIngest(ctx context.Context, client *http.Client, cfg uploadConfig, batch ingestPayload) error {
	if err := sendIngest(ctx, client, cfg, batch); err != nil {
		return err
	}
	if len(batch.Scans)+len(batch.Pings)+len(batch.DNSLookups) > 0 {
		state.LastDataUploadAt = time.Now().UTC()
	}
	return nil
}

func runUpload(dir string, client *http.Client) error {
	absDir, err := filepath.Abs(dir)
	if err != nil {
		return fmt.Errorf("resolve data directory: %w", err)
	}
	cfg, ok, err := loadUploadConfig(filepath.Join(absDir, uploadConfigFile))
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}

	if client == nil {
		client = defaultUploadClient()
	}

	runCtx, cancel := context.WithTimeout(context.Background(), uploadRunTimeout)
	defer cancel()

	statePath := filepath.Join(absDir, uploadStateFile)
	state := loadUploadStateOrReset(statePath)
	postIngest := state.postIngest

	entries, err := os.ReadDir(absDir)
	if err != nil {
		return fmt.Errorf("read data directory: %w", err)
	}
	months := monthDatabases(entries)

	// Drop cursors for monthly databases that have been pruned from disk.
	existing := make(map[string]bool, len(months))
	for _, m := range months {
		existing[m] = true
	}
	stateDirty := false
	for m := range state.Months {
		if !existing[m] {
			delete(state.Months, m)
			stateDirty = true
		}
	}

	before := len(state.Deferred)
	state.Deferred = slices.DeleteFunc(state.Deferred, func(d deferredBatch) bool { return !existing[d.Month] })
	stateDirty = stateDirty || before != len(state.Deferred)
	// Give new measurements priority. Only retry ranges from previous runs.
	retries := min(len(state.Deferred), maxRetriesPerRun)
	u := batchSender{send: func(batch ingestPayload) error { return postIngest(runCtx, client, cfg, batch) }}
	var shardErrs []error
	processed := 0

	for _, month := range months {
		if processed >= maxBatchesPerRun || runCtx.Err() != nil {
			break
		}
		dbPath := filepath.Join(absDir, month)
		cursor := state.Months[month]

		for processed < maxBatchesPerRun && runCtx.Err() == nil {
			batch, nextCursor, hasRows, err := readUploadBatch(dbPath, cursor)
			if err != nil {
				// Skip an unreadable or racing-pruned shard so newer months
				// still upload, and record the error so systemd surfaces it.
				fmt.Fprintf(os.Stderr, "upload: skipping %s: %v\n", month, err)
				shardErrs = append(shardErrs, fmt.Errorf("%s: %w", month, err))
				break
			}
			if !hasRows {
				if nextCursor != cursor {
					cursor = nextCursor
					state.Months[month] = cursor
					stateDirty = true
				}
				break
			}

			processed++
			deferred, err := u.deliver(month, batch)
			if err != nil {
				return err
			}
			// A rejected row is never marked complete: save its retry range
			// together with the cursor, or replay both on the next run.
			state.Deferred = append(state.Deferred, deferred...)
			cursor = nextCursor
			state.Months[month] = cursor
			if err := saveUploadState(statePath, state); err != nil {
				return err
			}
			stateDirty = false
		}
	}

	for i := 0; i < retries && runCtx.Err() == nil; i++ {
		d := state.Deferred[0]
		batch, err := d.read(absDir)
		if err != nil {
			shardErrs = append(shardErrs, fmt.Errorf("retry %s: %w", d.Month, err))
			state.Deferred = append(state.Deferred[1:], d)
			stateDirty = true
			continue
		}
		deferred, err := u.deliver(d.Month, batch)
		if err != nil {
			return err
		}
		state.Deferred = append(state.Deferred[1:], deferred...)
		stateDirty = true
	}
	if len(state.Deferred) > 0 {
		shardErrs = append(shardErrs, fmt.Errorf("%d measurement ranges pending retry", len(state.Deferred)))
		if u.rejected != 0 {
			shardErrs = append(shardErrs, &uploadHTTPError{statusCode: u.rejected})
		}
	}

	// Send a lightweight heartbeat when no batch was sent so newly booted boxes
	// turn online quickly and idle boxes stay online.
	if u.sent == 0 && runCtx.Err() == nil {
		if err := postIngest(runCtx, client, cfg, ingestPayload{AppVersion: version}); err != nil {
			return err
		}
		if stateDirty {
			if err := saveUploadState(statePath, state); err != nil {
				return err
			}
		}
		fmt.Println("upload heartbeat ok")
		return errors.Join(shardErrs...)
	}

	if stateDirty {
		if err := saveUploadState(statePath, state); err != nil {
			return err
		}
	}

	if u.sent > 0 {
		fmt.Printf("uploaded %d scans, %d pings, %d dns lookups in %d batch(es)\n",
			u.scans, u.pings, u.dns, u.sent)
	}
	return errors.Join(shardErrs...)
}

func defaultUploadClient() *http.Client {
	return &http.Client{
		// Never follow redirects on POST so Authorization is never forwarded.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func loadUploadConfig(path string) (uploadConfig, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return uploadConfig{}, false, nil
		}
		return uploadConfig{}, false, fmt.Errorf("read %s: %w", path, err)
	}
	var cfg uploadConfig
	if err := json.Unmarshal(data, &cfg); err != nil {
		return uploadConfig{}, false, fmt.Errorf("parse %s: %w", path, err)
	}
	cfg.Endpoint = strings.TrimSpace(cfg.Endpoint)
	cfg.IngestToken = strings.TrimSpace(cfg.IngestToken)
	if cfg.Endpoint == "" {
		return uploadConfig{}, false, fmt.Errorf("%s: endpoint is required", path)
	}
	if cfg.IngestToken == "" {
		return uploadConfig{}, false, fmt.Errorf("%s: ingest_token is required", path)
	}
	if err := validateUploadEndpoint(cfg.Endpoint); err != nil {
		return uploadConfig{}, false, fmt.Errorf("%s: %w", path, err)
	}
	return cfg, true, nil
}

func validateUploadEndpoint(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return errors.New("endpoint must be a valid URL")
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		host := u.Hostname()
		if host == "localhost" || host == "127.0.0.1" || host == "::1" {
			return nil
		}
		return errors.New("endpoint must use https (http is only allowed for localhost)")
	default:
		return errors.New("endpoint must use https")
	}
}

func loadUploadStateOrReset(path string) uploadState {
	state := uploadState{Months: map[string]monthCursor{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			fmt.Fprintf(os.Stderr, "upload: resetting unreadable state file: %v\n", err)
		}
		return state
	}
	if err := json.Unmarshal(data, &state); err != nil {
		fmt.Fprintf(os.Stderr, "upload: resetting corrupt state file: %v\n", err)
		return uploadState{Months: map[string]monthCursor{}}
	}
	if state.Months == nil {
		state.Months = map[string]monthCursor{}
	}
	return state
}

func saveUploadState(path string, state uploadState) error {
	data, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return fmt.Errorf("encode upload state: %w", err)
	}
	data = append(data, '\n')

	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("write %s: %w", tmp, err)
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(tmp)
		return fmt.Errorf("write %s: %w", tmp, err)
	}
	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmp)
		return fmt.Errorf("sync %s: %w", tmp, err)
	}
	if err := f.Close(); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("close %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return fmt.Errorf("replace %s: %w", path, err)
	}
	return nil
}

func openReadOnlyDB(path string) (*sql.DB, error) {
	absPath, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	u := url.URL{
		Scheme:   "file",
		OmitHost: true,
		Path:     filepath.ToSlash(absPath),
		RawQuery: "mode=ro&_pragma=busy_timeout(" + busyTimeout + ")&_pragma=query_only(ON)",
	}
	return sql.Open("sqlite", u.String())
}

// Only a missing table denotes a legacy shard. Never create it on upload or
// mistake unreadable generation metadata for a legacy database.
func readShardGeneration(db *sql.DB) (string, error) {
	var exists bool
	err := db.QueryRow(`SELECT EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'shard_generation')`).Scan(&exists)
	if err != nil || !exists {
		return "", err
	}
	var count int
	var id string
	if err := db.QueryRow(`SELECT count(*), coalesce(min(id), '') FROM shard_generation`).Scan(&count, &id); err != nil {
		return "", err
	}
	if count != 1 || len(id) != 32 {
		return "", errors.New("invalid shard generation")
	}
	return id, nil
}

func clampCursorToMaxID(db *sql.DB, table string, cursor int64) (int64, error) {
	if cursor <= 0 {
		return 0, nil
	}
	var maxID sql.NullInt64
	if err := db.QueryRow("SELECT MAX(id) FROM " + table).Scan(&maxID); err != nil {
		return cursor, err
	}
	if !maxID.Valid || cursor > maxID.Int64 {
		// Shard was recreated with smaller IDs; replay safely (server deduplicates).
		return 0, nil
	}
	return cursor, nil
}

func readUploadBatch(dbPath string, cursor monthCursor) (ingestPayload, monthCursor, bool, error) {
	db, err := openReadOnlyDB(dbPath)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	defer db.Close()

	generation, err := readShardGeneration(db)
	if err != nil {
		return ingestPayload{}, cursor, false, fmt.Errorf("read shard generation: %w", err)
	}
	// A replacement can already have reached or passed every old ID. Replay
	// once even when only one side has a generation (upgrade or restore):
	// the server deduplicates. Two legacy sides retain the MAX(id) fallback.
	if cursor.Generation != generation {
		cursor = monthCursor{Generation: generation}
	}
	if cursor.ScanID, err = clampCursorToMaxID(db, "scans", cursor.ScanID); err != nil {
		return ingestPayload{}, cursor, false, err
	}
	if cursor.PingID, err = clampCursorToMaxID(db, "pings", cursor.PingID); err != nil {
		return ingestPayload{}, cursor, false, err
	}
	if cursor.DNSID, err = clampCursorToMaxID(db, "dns_lookups", cursor.DNSID); err != nil {
		return ingestPayload{}, cursor, false, err
	}

	next := cursor
	payload := ingestPayload{AppVersion: version}

	scans, maxScanID, err := queryUploadScans(db, cursor.ScanID, math.MaxInt64, maxScansPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.Scans = scans
	next.ScanID = maxScanID

	pings, maxPingID, err := queryUploadPings(db, cursor.PingID, math.MaxInt64, maxPingsPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.Pings = pings
	next.PingID = maxPingID

	dnsLookups, maxDNSID, err := queryUploadDNS(db, cursor.DNSID, math.MaxInt64, maxDNSPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.DNSLookups = dnsLookups
	next.DNSID = maxDNSID

	hasRows := len(scans) > 0 || len(pings) > 0 || len(dnsLookups) > 0
	return payload, next, hasRows, nil
}

func normalizeLinkType(v sql.NullString) *string {
	if !v.Valid || v.String == "" {
		return nil
	}
	var out string
	switch strings.ToLower(strings.TrimSpace(v.String)) {
	case "ethernet":
		out = "ethernet"
	case "wifi", "wlan":
		out = "wifi"
	default:
		out = "other"
	}
	return &out
}

func queryUploadScans(db *sql.DB, afterID, throughID int64, limit int) ([]uploadScan, int64, error) {
	rows, err := db.Query(`
		SELECT id, started_at, completed_at, version, passed,
		       DownloadThroughput, DownloadLatency, DownloadRetransmission,
		       UploadThroughput, UploadLatency,
		       link_type, link_speed_mbps
		  FROM scans
		 WHERE id > ? AND id <= ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, throughID, limit)
	if err != nil {
		return nil, afterID, fmt.Errorf("query scans: %w", err)
	}
	defer rows.Close()

	var out []uploadScan
	maxID := afterID
	for rows.Next() {
		var (
			id            int64
			passed        int
			dlThroughput  sql.NullFloat64
			dlLatency     sql.NullFloat64
			dlRetrans     sql.NullFloat64
			ulThroughput  sql.NullFloat64
			ulLatency     sql.NullFloat64
			linkType      sql.NullString
			linkSpeedMbps sql.NullInt64
			s             uploadScan
		)
		if err := rows.Scan(
			&id, &s.StartedAt, &s.CompletedAt, &s.Version, &passed,
			&dlThroughput, &dlLatency, &dlRetrans,
			&ulThroughput, &ulLatency,
			&linkType, &linkSpeedMbps,
		); err != nil {
			return nil, afterID, fmt.Errorf("scan row: %w", err)
		}
		// Guard against a backward clock step during a scan.
		if st, err1 := time.Parse(time.RFC3339Nano, s.StartedAt); err1 == nil {
			if ct, err2 := time.Parse(time.RFC3339Nano, s.CompletedAt); err2 == nil && ct.Before(st) {
				s.CompletedAt = s.StartedAt
			}
		}
		s.Passed = passed != 0
		s.DownloadThroughput = nullNonNegFloatPtr(dlThroughput)
		s.DownloadLatency = nullNonNegFloatPtr(dlLatency)
		s.DownloadRetransmission = nullNonNegFloatPtr(dlRetrans)
		s.UploadThroughput = nullNonNegFloatPtr(ulThroughput)
		s.UploadLatency = nullNonNegFloatPtr(ulLatency)
		s.LinkType = normalizeLinkType(linkType)
		s.LinkSpeedMbps = nullBoundedIntPtr(linkSpeedMbps, maxLinkSpeedMbps)

		s.id = id
		out = append(out, s)
		if id > maxID {
			maxID = id
		}
	}
	return out, maxID, rows.Err()
}

func normalizePingTarget(target string) string {
	switch target {
	case "1.1.1.1", "8.8.8.8":
		return target
	default:
		return "router"
	}
}

// pingDidRun matches apps/box/reason_test.go so the server needs only a
// boolean rather than free-text error output.
func pingDidRun(received bool, output sql.NullString) bool {
	if received || !output.Valid || output.String == "" {
		return true
	}
	out := strings.ToLower(output.String)
	return out == "no reply" ||
		strings.Contains(out, "unreachable") ||
		strings.Contains(out, "packets transmitted")
}

func queryUploadPings(db *sql.DB, afterID, throughID int64, limit int) ([]uploadPing, int64, error) {
	rows, err := db.Query(`
		SELECT id, at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms, output
		  FROM pings
		 WHERE id > ? AND id <= ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, throughID, limit)
	if err != nil {
		return nil, afterID, fmt.Errorf("query pings: %w", err)
	}
	defer rows.Close()

	var out []uploadPing
	maxID := afterID
	for rows.Next() {
		var (
			id       int64
			synced   int
			received int
			target   string
			rtt      sql.NullFloat64
			output   sql.NullString
			p        uploadPing
		)
		if err := rows.Scan(
			&id, &p.At, &synced, &p.BootID, &p.Uptime, &p.Version,
			&target, &received, &rtt, &output,
		); err != nil {
			return nil, afterID, fmt.Errorf("ping row: %w", err)
		}
		if math.IsNaN(p.Uptime) || math.IsInf(p.Uptime, 0) || p.Uptime < 0 {
			p.Uptime = 0
		}
		p.ClockSynchronized = synced != 0
		p.Target = normalizePingTarget(target)
		p.Received = received != 0
		p.RTTMs = nullNonNegFloatPtr(rtt)
		p.Ran = pingDidRun(p.Received, output)

		p.id = id
		out = append(out, p)
		if id > maxID {
			maxID = id
		}
	}
	return out, maxID, rows.Err()
}

func queryUploadDNS(db *sql.DB, afterID, throughID int64, limit int) ([]uploadDNSLookup, int64, error) {
	rows, err := db.Query(`
		SELECT id, at, clock_synchronized, boot_id, uptime, version, name, resolved, rtt_ms
		  FROM dns_lookups
		 WHERE id > ? AND id <= ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, throughID, limit)
	if err != nil {
		return nil, afterID, fmt.Errorf("query dns_lookups: %w", err)
	}
	defer rows.Close()

	var out []uploadDNSLookup
	maxID := afterID
	for rows.Next() {
		var (
			id       int64
			synced   int
			resolved int
			rtt      sql.NullFloat64
			d        uploadDNSLookup
		)
		if err := rows.Scan(
			&id, &d.At, &synced, &d.BootID, &d.Uptime, &d.Version,
			&d.Name, &resolved, &rtt,
		); err != nil {
			return nil, afterID, fmt.Errorf("dns row: %w", err)
		}
		if id > maxID {
			maxID = id
		}
		if d.Name != "cloudflare.com" && d.Name != "google.com" {
			continue
		}
		if math.IsNaN(d.Uptime) || math.IsInf(d.Uptime, 0) || d.Uptime < 0 {
			d.Uptime = 0
		}
		d.ClockSynchronized = synced != 0
		d.Resolved = resolved != 0
		d.RTTMs = nullNonNegFloatPtr(rtt)

		d.id = id
		out = append(out, d)
	}
	return out, maxID, rows.Err()
}

func sendIngest(parent context.Context, client *http.Client, cfg uploadConfig, payload ingestPayload) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal ingest payload: %w", err)
	}

	ctx, cancel := context.WithTimeout(parent, uploadRequestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build upload request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+cfg.IngestToken)
	req.Header.Set("User-Agent", clientName+"/"+version)

	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("upload request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return &uploadHTTPError{
			statusCode: resp.StatusCode,
			body:       strings.TrimSpace(string(respBody)),
		}
	}
	return validateIngestAck(resp.Body, payload)
}

func nullNonNegFloatPtr(v sql.NullFloat64) *float64 {
	if !v.Valid || math.IsNaN(v.Float64) || math.IsInf(v.Float64, 0) || v.Float64 < 0 {
		return nil
	}
	f := v.Float64
	return &f
}

func nullBoundedIntPtr(v sql.NullInt64, maxVal int) *int {
	if !v.Valid || v.Int64 < 0 || v.Int64 > int64(maxVal) {
		return nil
	}
	n := int(v.Int64)
	return &n
}
