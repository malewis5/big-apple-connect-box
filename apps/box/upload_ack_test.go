package main

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestValidateIngestAck(t *testing.T) {
	sent := wireBatch{Rounds: make([]wireRound, 2), Scans: make([]wireScan, 1)}
	const full = `{"box_id":"bac_test","schema":1,"accepted":{"rounds":2,"scans":1}}`
	const zero = ackZero
	for _, tc := range []struct {
		name  string
		body  string
		valid bool
	}{
		{"all new", full, true},
		{"exact retry", zero, true},
		{"partial duplicates", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":1,"scans":0}}`, true},
		{"empty", "", false},
		{"portal", `<html>Sign in</html>`, false},
		{"truncated JSON", full[:len(full)-1], false},
		{"trailing junk", full + "!", false},
		{"multiple responses", full + zero, false},
		{"missing box", `{"schema":1,"accepted":{"rounds":0,"scans":0}}`, false},
		{"blank box", strings.Replace(zero, "bac_test", "    ", 1), false},
		{"invalid box ID", strings.Replace(zero, "bac_test", "bac.test", 1), false},
		{"short box ID", strings.Replace(zero, "bac_test", "bac", 1), false},
		{"long box ID", strings.Replace(zero, "bac_test", strings.Repeat("a", 65), 1), false},
		// A server from before schema 1 answers 200 and keeps none of this.
		{"earlier server", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`, false},
		{"missing schema", `{"box_id":"bac_test","accepted":{"rounds":0,"scans":0}}`, false},
		{"another schema", strings.Replace(zero, `"schema":1`, `"schema":2`, 1), false},
		{"schema as text", strings.Replace(zero, `"schema":1`, `"schema":"1"`, 1), false},
		{"missing accepted", `{"box_id":"bac_test","schema":1}`, false},
		{"null accepted", `{"box_id":"bac_test","schema":1,"accepted":null}`, false},
		{"missing scans", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":0}}`, false},
		{"missing rounds", `{"box_id":"bac_test","schema":1,"accepted":{"scans":0}}`, false},
		{"null", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":null,"scans":0}}`, false},
		{"fraction", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":0.5,"scans":0}}`, false},
		{"string", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":0,"scans":"0"}}`, false},
		{"negative", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":-1,"scans":0}}`, false},
		{"too many scans", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":0,"scans":2}}`, false},
		{"too many rounds", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":3,"scans":0}}`, false},
		{"duplicate key", `{"box_id":"bac_test","schema":1,"accepted":{"rounds":3,"rounds":0,"scans":0}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := validateIngestAck(strings.NewReader(tc.body), sent)
			if (err == nil) != tc.valid {
				t.Fatalf("validateIngestAck() = %v, want valid=%t", err, tc.valid)
			}
		})
	}
}

func TestIngestAckSizeLimit(t *testing.T) {
	const ack = ackZero
	atLimit := ack + strings.Repeat(" ", maxIngestAckBytes-len(ack))
	must(t, validateIngestAck(strings.NewReader(atLimit), wireBatch{}))
	r := strings.NewReader(atLimit + "  ")
	if err := validateIngestAck(r, wireBatch{}); err == nil {
		t.Fatal("accepted oversized response with valid prefix")
	}
	if r.Len() != 1 {
		t.Fatalf("got %d unread bytes, want 1 after checking for overflow", r.Len())
	}
}

func TestRunUploadRetriesUntilAcknowledged(t *testing.T) {
	root, dir := uploadTestDirs(t)
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	db := testDB(t, path)
	must(t, saveRound(db, roundAt(at, "b-retry")))

	const oneRound = `{"box_id":"bac_test","schema":1,"accepted":{"rounds":1,"scans":0}}`
	const zero = ackZero
	statePath := filepath.Join(dir, uploadStateFile)
	for _, step := range []struct {
		name, body string
		truncated  bool
		wantRounds int
		wantCursor int64
		wantError  bool
	}{
		{"portal", `<html>Sign in</html>`, false, 1, 0, true},
		{"a server from before schema 1", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`, false, 1, 0, true},
		{"valid JSON but short HTTP body", oneRound, true, 1, 0, true},
		{"duplicate retry", zero, false, 1, 1, false},
		{"impossible heartbeat counts", oneRound, false, 0, 1, true},
		{"valid heartbeat", zero, false, 0, 1, false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var payload wireBatch
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("%s: decode request: %v", step.name, err)
			}
			if len(payload.Rounds) != step.wantRounds {
				t.Errorf("%s: sent %d rounds, want %d", step.name, len(payload.Rounds), step.wantRounds)
			}
			if step.truncated {
				w.Header().Set("Content-Length", strconv.Itoa(len(step.body)+1))
			}
			_, _ = io.WriteString(w, step.body)
		}))
		writeActiveConfig(t, root, srv.URL, "test-token")
		err := runUpload(root, srv.Client())
		srv.Close()
		if (err != nil) != step.wantError {
			t.Fatalf("%s: runUpload() = %v, want error=%t", step.name, err, step.wantError)
		}
		if step.truncated && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("%s: got %v, want unexpected EOF", step.name, err)
		}
		if got := loadUploadStateOrReset(statePath).Months[filepath.Base(path)].RoundID; got != step.wantCursor {
			t.Fatalf("%s: round cursor = %d, want %d", step.name, got, step.wantCursor)
		}
	}
}
