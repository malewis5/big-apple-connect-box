package main

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"regexp"
)

const maxIngestAckBytes = 4096

// Match the box_id constraint in apps/web/db/schema.sql.
var ingestBoxID = regexp.MustCompile(`^[A-Za-z0-9_-]{4,64}$`)

func validateIngestAck(r io.Reader, sent ingestPayload) error {
	// Read one byte past the limit so a valid JSON prefix cannot hide a longer response.
	body, err := io.ReadAll(io.LimitReader(r, maxIngestAckBytes+1))
	if err != nil {
		return fmt.Errorf("read ingest acknowledgement: %w", err)
	}
	if len(body) > maxIngestAckBytes {
		return errors.New("ingest acknowledgement too large")
	}

	var ack struct {
		BoxID    string `json:"box_id"`
		Accepted struct {
			Scans      *int `json:"scans"`
			Pings      *int `json:"pings"`
			DNSLookups *int `json:"dns_lookups"`
		} `json:"accepted"`
	}
	if err := json.Unmarshal(body, &ack); err != nil || !ingestBoxID.MatchString(ack.BoxID) {
		return errors.New("invalid ingest acknowledgement")
	}

	// Only new rows count. A retry can legitimately return all zeros, but
	// missing or null counts must not be mistaken for an explicit zero.
	valid := func(count *int, n int) bool { return count != nil && *count >= 0 && *count <= n }
	if !valid(ack.Accepted.Scans, len(sent.Scans)) ||
		!valid(ack.Accepted.Pings, len(sent.Pings)) ||
		!valid(ack.Accepted.DNSLookups, len(sent.DNSLookups)) {
		return errors.New("invalid accepted counts in ingest acknowledgement")
	}
	return nil
}
