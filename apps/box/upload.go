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

	// A batch is whole parents: rounds and scans, each with its children. It
	// is cut by its encoded size, well below the API's 512 KiB, 500-round and
	// 50-scan limits, so uploads stay small and fast even on slow connections.
	// A round is about 2.5 KiB encoded, so 20 batches carry over a day of them.
	maxBatchBytes     = 256 << 10
	maxRoundsPerBatch = 120
	maxScansPerBatch  = 25
	maxBatchesPerRun  = 20
	maxLinkSpeedMbps  = 1_000_000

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
	RoundID    int64  `json:"round_id"`
	ScanID     int64  `json:"scan_id"`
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
func (state *uploadState) postIngest(ctx context.Context, client *http.Client, cfg uploadConfig, batch wireBatch) error {
	if err := sendIngest(ctx, client, cfg, batch); err != nil {
		return err
	}
	if len(batch.Rounds)+len(batch.Scans) > 0 {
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
	u := batchSender{send: func(batch wireBatch) error { return postIngest(runCtx, client, cfg, batch) }}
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
		if err := postIngest(runCtx, client, cfg, wireBatch{Schema: wireSchema, AppVersion: version}); err != nil {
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
		fmt.Printf("uploaded %d rounds, %d scans in %d batch(es)\n", u.rounds, u.scans, u.sent)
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

// readShardGeneration returns the random id a monthly database was given
// when it was created, which tells a file from one that replaced it under
// the same name. It never creates the id: uploads only read.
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

// readUploadBatch reads the next batch after cursor from one monthly
// database: scans first, then rounds, each parent whole, until the batch
// would pass maxBatchBytes encoded. It always takes at least one parent
// when there is one, and returns the cursor that follows what it took.
func readUploadBatch(dbPath string, cursor monthCursor) (wireBatch, monthCursor, bool, error) {
	db, err := openReadOnlyDB(dbPath)
	if err != nil {
		return wireBatch{}, cursor, false, err
	}
	defer db.Close()

	generation, err := readShardGeneration(db)
	if err != nil {
		return wireBatch{}, cursor, false, fmt.Errorf("read shard generation: %w", err)
	}
	// A replacement can already have reached or passed every old ID, so a
	// cursor belongs to one generation of the file. Against any other it
	// starts again from the first row: the server keeps one copy of a parent.
	if cursor.Generation != generation {
		cursor = monthCursor{Generation: generation}
	}
	if cursor.ScanID, err = clampCursorToMaxID(db, "scans", cursor.ScanID); err != nil {
		return wireBatch{}, cursor, false, err
	}
	if cursor.RoundID, err = clampCursorToMaxID(db, "rounds", cursor.RoundID); err != nil {
		return wireBatch{}, cursor, false, err
	}

	next := cursor
	batch := wireBatch{Schema: wireSchema, AppVersion: version}
	size := 0
	// fits reports whether a parent of n encoded bytes joins the batch.
	fits := func(n int) bool {
		if size+n > maxBatchBytes && len(batch.Scans)+len(batch.Rounds) > 0 {
			return false
		}
		size += n
		return true
	}

	scans, err := loadScans(db, cursor.ScanID, math.MaxInt64, maxScansPerBatch, false)
	if err != nil {
		return wireBatch{}, cursor, false, err
	}
	for _, s := range scans {
		w := wireScanOf(s)
		n, err := encodedSize(w)
		if err != nil {
			return wireBatch{}, cursor, false, err
		}
		if !fits(n) {
			break
		}
		batch.Scans = append(batch.Scans, w)
		next.ScanID = s.ID
	}

	rounds, err := loadRounds(db, cursor.RoundID, math.MaxInt64, maxRoundsPerBatch)
	if err != nil {
		return wireBatch{}, cursor, false, err
	}
	for _, r := range rounds {
		w := wireStoredRoundOf(r)
		n, err := encodedSize(w)
		if err != nil {
			return wireBatch{}, cursor, false, err
		}
		if !fits(n) {
			break
		}
		batch.Rounds = append(batch.Rounds, w)
		next.RoundID = r.ID
	}

	return batch, next, len(batch.Scans)+len(batch.Rounds) > 0, nil
}

// encodedSize is how many bytes a parent adds to a batch's body.
func encodedSize(parent any) (int, error) {
	body, err := json.Marshal(parent)
	if err != nil {
		return 0, fmt.Errorf("encode measurement: %w", err)
	}
	return len(body) + 1, nil // and the comma before it
}

func sendIngest(parent context.Context, client *http.Client, cfg uploadConfig, payload wireBatch) error {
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
