package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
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

	uploadTimeout = 30 * time.Second
)

// uploadConfig lives in WorkingDirectory (/data/big-apple-connect-box/upload.json).
// When absent, the box runs locally without uploading.
type uploadConfig struct {
	Endpoint    string `json:"endpoint"`
	IngestToken string `json:"ingest_token"`
}

// uploadState tracks the highest SQLite row id uploaded per monthly database.
type uploadState struct {
	Months map[string]monthCursor `json:"months"`
}

type monthCursor struct {
	ScanID int64 `json:"scan_id"`
	PingID int64 `json:"ping_id"`
	DNSID  int64 `json:"dns_id"`
}

// Wire structs matching apps/web/db/API.md (POST /api/v1/ingest).
// Notice ClientIP, DownloadUUID, UploadUUID, and DNS nameservers are
// intentionally absent so they can never be marshaled onto the wire.
type ingestPayload struct {
	AppVersion string            `json:"app_version"`
	Scans      []uploadScan      `json:"scans,omitempty"`
	Pings      []uploadPing      `json:"pings,omitempty"`
	DNSLookups []uploadDNSLookup `json:"dns_lookups,omitempty"`
}

type uploadScan struct {
	StartedAt              string   `json:"started_at"`
	CompletedAt            string   `json:"completed_at"`
	Version                string   `json:"version"`
	Passed                 bool     `json:"passed"`
	Error                  *string  `json:"error"`
	ServerFQDN             *string  `json:"server_fqdn"`
	ServerIP               *string  `json:"server_ip"`
	DownloadThroughput     *float64 `json:"download_throughput"`
	DownloadLatency        *float64 `json:"download_latency"`
	DownloadRetransmission *float64 `json:"download_retransmission"`
	UploadThroughput       *float64 `json:"upload_throughput"`
	UploadLatency          *float64 `json:"upload_latency"`
	Interface              *string  `json:"interface"`
	LinkType               *string  `json:"link_type"`
	LinkSpeedMbps          *int     `json:"link_speed_mbps"`
}

type uploadPing struct {
	At                string   `json:"at"`
	ClockSynchronized bool     `json:"clock_synchronized"`
	BootID            string   `json:"boot_id"`
	Uptime            float64  `json:"uptime"`
	Version           string   `json:"version"`
	Target            string   `json:"target"`
	Received          bool     `json:"received"`
	RTTMs             *float64 `json:"rtt_ms"`
	Output            *string  `json:"output"`
}

type uploadDNSLookup struct {
	At                string   `json:"at"`
	ClockSynchronized bool     `json:"clock_synchronized"`
	BootID            string   `json:"boot_id"`
	Uptime            float64  `json:"uptime"`
	Version           string   `json:"version"`
	Name              string   `json:"name"`
	Resolved          bool     `json:"resolved"`
	RTTMs             *float64 `json:"rtt_ms"`
	Error             *string  `json:"error"`
}

func runUpload(dir string, client *http.Client) error {
	cfg, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}

	if client == nil {
		client = defaultUploadClient()
	}

	statePath := filepath.Join(dir, uploadStateFile)
	state, err := loadUploadState(statePath)
	if err != nil {
		return err
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		return fmt.Errorf("read data directory: %w", err)
	}
	months := monthDatabases(entries)

	// Drop cursors for monthly databases that have been pruned from disk.
	existing := make(map[string]bool, len(months))
	for _, m := range months {
		existing[m] = true
	}
	statePruned := false
	for m := range state.Months {
		if !existing[m] {
			delete(state.Months, m)
			statePruned = true
		}
	}

	batchesSent := 0
	totalScans, totalPings, totalDNS := 0, 0, 0

	for _, month := range months {
		if batchesSent >= maxBatchesPerRun {
			break
		}
		dbPath := filepath.Join(dir, month)
		cursor := state.Months[month]

		for batchesSent < maxBatchesPerRun {
			batch, nextCursor, hasRows, err := readUploadBatch(dbPath, cursor)
			if err != nil {
				return fmt.Errorf("read %s: %w", month, err)
			}
			if !hasRows {
				break
			}
			if err := postIngest(client, cfg, batch); err != nil {
				return err
			}
			cursor = nextCursor
			state.Months[month] = cursor
			if err := saveUploadState(statePath, state); err != nil {
				return err
			}
			statePruned = false
			batchesSent++
			totalScans += len(batch.Scans)
			totalPings += len(batch.Pings)
			totalDNS += len(batch.DNSLookups)
		}
	}

	// Always send a lightweight heartbeat when there were no new rows so
	// newly booted boxes flip from "waiting" to "online" right away.
	if batchesSent == 0 {
		if err := postIngest(client, cfg, ingestPayload{AppVersion: version}); err != nil {
			return err
		}
		if statePruned {
			if err := saveUploadState(statePath, state); err != nil {
				return err
			}
		}
		fmt.Println("upload heartbeat ok")
		return nil
	}

	fmt.Printf("uploaded %d scans, %d pings, %d dns lookups in %d batch(es)\n",
		totalScans, totalPings, totalDNS, batchesSent)
	return nil
}

func defaultUploadClient() *http.Client {
	return &http.Client{
		Timeout: uploadTimeout,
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

func loadUploadState(path string) (uploadState, error) {
	state := uploadState{Months: map[string]monthCursor{}}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return state, nil
		}
		return state, fmt.Errorf("read %s: %w", path, err)
	}
	if err := json.Unmarshal(data, &state); err != nil {
		return uploadState{}, fmt.Errorf("parse %s: %w", path, err)
	}
	if state.Months == nil {
		state.Months = map[string]monthCursor{}
	}
	return state, nil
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
	dsn := path + "?_pragma=busy_timeout(" + busyTimeout + ")&_pragma=query_only(ON)"
	return sql.Open("sqlite", dsn)
}

func readUploadBatch(dbPath string, cursor monthCursor) (ingestPayload, monthCursor, bool, error) {
	db, err := openReadOnlyDB(dbPath)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	defer db.Close()

	next := cursor
	payload := ingestPayload{AppVersion: version}

	scans, maxScanID, err := queryUploadScans(db, cursor.ScanID, maxScansPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.Scans = scans
	next.ScanID = maxScanID

	pings, maxPingID, err := queryUploadPings(db, cursor.PingID, maxPingsPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.Pings = pings
	next.PingID = maxPingID

	dnsLookups, maxDNSID, err := queryUploadDNS(db, cursor.DNSID, maxDNSPerBatch)
	if err != nil {
		return ingestPayload{}, cursor, false, err
	}
	payload.DNSLookups = dnsLookups
	next.DNSID = maxDNSID

	hasRows := len(scans) > 0 || len(pings) > 0 || len(dnsLookups) > 0
	return payload, next, hasRows, nil
}

func queryUploadScans(db *sql.DB, afterID int64, limit int) ([]uploadScan, int64, error) {
	rows, err := db.Query(`
		SELECT id, started_at, completed_at, version, passed, error,
		       ServerFQDN, ServerIP,
		       DownloadThroughput, DownloadLatency, DownloadRetransmission,
		       UploadThroughput, UploadLatency,
		       interface, link_type, link_speed_mbps
		  FROM scans
		 WHERE id > ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, limit)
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
			errStr        sql.NullString
			serverFQDN    sql.NullString
			serverIP      sql.NullString
			dlThroughput  sql.NullFloat64
			dlLatency     sql.NullFloat64
			dlRetrans     sql.NullFloat64
			ulThroughput  sql.NullFloat64
			ulLatency     sql.NullFloat64
			iface         sql.NullString
			linkType      sql.NullString
			linkSpeedMbps sql.NullInt64
			s             uploadScan
		)
		if err := rows.Scan(
			&id, &s.StartedAt, &s.CompletedAt, &s.Version, &passed, &errStr,
			&serverFQDN, &serverIP,
			&dlThroughput, &dlLatency, &dlRetrans,
			&ulThroughput, &ulLatency,
			&iface, &linkType, &linkSpeedMbps,
		); err != nil {
			return nil, afterID, fmt.Errorf("scan row: %w", err)
		}
		// Guard against a backward clock step during a scan wedging the cursor.
		if st, err1 := time.Parse(time.RFC3339Nano, s.StartedAt); err1 == nil {
			if ct, err2 := time.Parse(time.RFC3339Nano, s.CompletedAt); err2 == nil && ct.Before(st) {
				s.CompletedAt = s.StartedAt
			}
		}
		s.Passed = passed != 0
		s.Error = nullStringPtr(errStr)
		s.ServerFQDN = nullStringPtr(serverFQDN)
		s.ServerIP = nullStringPtr(serverIP)
		s.DownloadThroughput = nullNonNegFloatPtr(dlThroughput)
		s.DownloadLatency = nullNonNegFloatPtr(dlLatency)
		s.DownloadRetransmission = nullNonNegFloatPtr(dlRetrans)
		s.UploadThroughput = nullNonNegFloatPtr(ulThroughput)
		s.UploadLatency = nullNonNegFloatPtr(ulLatency)
		s.Interface = nullStringPtr(iface)
		s.LinkType = nullStringPtr(linkType)
		s.LinkSpeedMbps = nullNonNegIntPtr(linkSpeedMbps)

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

func queryUploadPings(db *sql.DB, afterID int64, limit int) ([]uploadPing, int64, error) {
	rows, err := db.Query(`
		SELECT id, at, clock_synchronized, boot_id, uptime, version, target, received, rtt_ms, output
		  FROM pings
		 WHERE id > ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, limit)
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
		if p.Uptime < 0 {
			p.Uptime = 0
		}
		p.ClockSynchronized = synced != 0
		p.Target = normalizePingTarget(target)
		p.Received = received != 0
		p.RTTMs = nullNonNegFloatPtr(rtt)
		p.Output = nullStringPtr(output)

		out = append(out, p)
		if id > maxID {
			maxID = id
		}
	}
	return out, maxID, rows.Err()
}

func queryUploadDNS(db *sql.DB, afterID int64, limit int) ([]uploadDNSLookup, int64, error) {
	rows, err := db.Query(`
		SELECT id, at, clock_synchronized, boot_id, uptime, version, name, resolved, rtt_ms, error
		  FROM dns_lookups
		 WHERE id > ?
		 ORDER BY id ASC
		 LIMIT ?`, afterID, limit)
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
			errStr   sql.NullString
			d        uploadDNSLookup
		)
		if err := rows.Scan(
			&id, &d.At, &synced, &d.BootID, &d.Uptime, &d.Version,
			&d.Name, &resolved, &rtt, &errStr,
		); err != nil {
			return nil, afterID, fmt.Errorf("dns row: %w", err)
		}
		if d.Uptime < 0 {
			d.Uptime = 0
		}
		d.ClockSynchronized = synced != 0
		d.Resolved = resolved != 0
		d.RTTMs = nullNonNegFloatPtr(rtt)
		d.Error = nullStringPtr(errStr)

		out = append(out, d)
		if id > maxID {
			maxID = id
		}
	}
	return out, maxID, rows.Err()
}

func postIngest(client *http.Client, cfg uploadConfig, payload ingestPayload) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("marshal ingest payload: %w", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), uploadTimeout)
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

	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if resp.StatusCode != http.StatusOK {
		msg := strings.TrimSpace(string(respBody))
		if msg != "" {
			return fmt.Errorf("upload rejected (HTTP %d): %s", resp.StatusCode, msg)
		}
		return fmt.Errorf("upload rejected (HTTP %d)", resp.StatusCode)
	}
	return nil
}

func nullStringPtr(v sql.NullString) *string {
	if !v.Valid || v.String == "" {
		return nil
	}
	s := v.String
	return &s
}

func nullNonNegFloatPtr(v sql.NullFloat64) *float64 {
	if !v.Valid || v.Float64 < 0 {
		return nil
	}
	f := v.Float64
	return &f
}

func nullNonNegIntPtr(v sql.NullInt64) *int {
	if !v.Valid || v.Int64 < 0 {
		return nil
	}
	n := int(v.Int64)
	return &n
}
