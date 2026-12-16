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
	sent := ingestPayload{
		Scans:      make([]uploadScan, 1),
		Pings:      make([]uploadPing, 2),
		DNSLookups: make([]uploadDNSLookup, 3),
	}
	const full = `{"box_id":"bac_test","accepted":{"scans":1,"pings":2,"dns_lookups":3}}`
	const zero = `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`
	for _, tc := range []struct {
		name  string
		body  string
		valid bool
	}{
		{"all new", full, true},
		{"exact retry", zero, true},
		{"partial duplicates", `{"box_id":"bac_test","accepted":{"scans":0,"pings":1,"dns_lookups":2}}`, true},
		{"empty", "", false},
		{"portal", `<html>Sign in</html>`, false},
		{"truncated JSON", full[:len(full)-1], false},
		{"trailing junk", full + "!", false},
		{"multiple responses", full + zero, false},
		{"missing box", `{"accepted":{"scans":0,"pings":0,"dns_lookups":0}}`, false},
		{"blank box", strings.Replace(zero, "bac_test", "    ", 1), false},
		{"invalid box ID", strings.Replace(zero, "bac_test", "bac.test", 1), false},
		{"short box ID", strings.Replace(zero, "bac_test", "bac", 1), false},
		{"long box ID", strings.Replace(zero, "bac_test", strings.Repeat("a", 65), 1), false},
		{"missing accepted", `{"box_id":"bac_test"}`, false},
		{"null accepted", `{"box_id":"bac_test","accepted":null}`, false},
		{"missing scans", `{"box_id":"bac_test","accepted":{"pings":0,"dns_lookups":0}}`, false},
		{"missing pings", `{"box_id":"bac_test","accepted":{"scans":0,"dns_lookups":0}}`, false},
		{"missing DNS", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0}}`, false},
		{"null", `{"box_id":"bac_test","accepted":{"scans":null,"pings":0,"dns_lookups":0}}`, false},
		{"fraction", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0.5,"dns_lookups":0}}`, false},
		{"string", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":"0"}}`, false},
		{"negative", `{"box_id":"bac_test","accepted":{"scans":-1,"pings":0,"dns_lookups":0}}`, false},
		{"too many scans", `{"box_id":"bac_test","accepted":{"scans":2,"pings":0,"dns_lookups":0}}`, false},
		{"too many pings", `{"box_id":"bac_test","accepted":{"scans":0,"pings":3,"dns_lookups":0}}`, false},
		{"too many DNS", `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":4}}`, false},
		{"duplicate key", `{"box_id":"bac_test","accepted":{"scans":2,"scans":0,"pings":0,"dns_lookups":0}}`, false},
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
	const ack = `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`
	atLimit := ack + strings.Repeat(" ", maxIngestAckBytes-len(ack))
	must(t, validateIngestAck(strings.NewReader(atLimit), ingestPayload{}))
	r := strings.NewReader(atLimit + "  ")
	if err := validateIngestAck(r, ingestPayload{}); err == nil {
		t.Fatal("accepted oversized response with valid prefix")
	}
	if r.Len() != 1 {
		t.Fatalf("got %d unread bytes, want 1 after checking for overflow", r.Len())
	}
}

func TestRunUploadRetriesUntilAcknowledged(t *testing.T) {
	dir := t.TempDir()
	at := time.Date(2026, 12, 10, 14, 0, 0, 0, time.UTC)
	path := monthlyPath(dir, at)
	db := testDB(t, path)
	must(t, saveRound(db, []Ping{{At: at, BootID: "b-retry", Version: "0.2.3", Target: "1.1.1.1"}}, nil))

	const onePing = `{"box_id":"bac_test","accepted":{"scans":0,"pings":1,"dns_lookups":0}}`
	const zero = `{"box_id":"bac_test","accepted":{"scans":0,"pings":0,"dns_lookups":0}}`
	statePath := filepath.Join(dir, uploadStateFile)
	for _, step := range []struct {
		name, body string
		truncated  bool
		wantPings  int
		wantCursor int64
		wantError  bool
	}{
		{"portal", `<html>Sign in</html>`, false, 1, 0, true},
		{"valid JSON but short HTTP body", onePing, true, 1, 0, true},
		{"duplicate retry", zero, false, 1, 1, false},
		{"impossible heartbeat counts", onePing, false, 0, 1, true},
		{"valid heartbeat", zero, false, 0, 1, false},
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var payload ingestPayload
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("%s: decode request: %v", step.name, err)
			}
			if len(payload.Pings) != step.wantPings {
				t.Errorf("%s: sent %d pings, want %d", step.name, len(payload.Pings), step.wantPings)
			}
			if step.truncated {
				w.Header().Set("Content-Length", strconv.Itoa(len(step.body)+1))
			}
			_, _ = io.WriteString(w, step.body)
		}))
		writeUploadConfig(t, dir, srv.URL, "test-token")
		err := runUpload(dir, srv.Client())
		srv.Close()
		if (err != nil) != step.wantError {
			t.Fatalf("%s: runUpload() = %v, want error=%t", step.name, err, step.wantError)
		}
		if step.truncated && !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("%s: got %v, want unexpected EOF", step.name, err)
		}
		if got := loadUploadStateOrReset(statePath).Months[filepath.Base(path)].PingID; got != step.wantCursor {
			t.Fatalf("%s: ping cursor = %d, want %d", step.name, got, step.wantCursor)
		}
	}
}
