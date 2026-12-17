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

func validateIngestAck(r io.Reader, sent wireBatch) error {
	// Read one byte past the limit so a valid JSON prefix cannot hide a longer response.
	body, err := io.ReadAll(io.LimitReader(r, maxIngestAckBytes+1))
	if err != nil {
		return fmt.Errorf("read ingest acknowledgement: %w", err)
	}
	if len(body) > maxIngestAckBytes {
		return errors.New("ingest acknowledgement too large")
	}

	var ack wireAck
	if err := json.Unmarshal(body, &ack); err != nil || !ingestBoxID.MatchString(ack.BoxID) {
		return errors.New("invalid ingest acknowledgement")
	}
	// A server that speaks another schema, or none, may have kept nothing
	// of what this one carries: its answer does not acknowledge the batch.
	if ack.Schema != wireSchema {
		return errors.New("ingest acknowledgement is not for this schema")
	}

	// Only new parents count. A retry can legitimately return all zeros, but
	// a missing or null count must not be mistaken for an explicit zero.
	valid := func(count *int, n int) bool { return count != nil && *count >= 0 && *count <= n }
	if !valid(ack.Accepted.Rounds, len(sent.Rounds)) || !valid(ack.Accepted.Scans, len(sent.Scans)) {
		return errors.New("invalid accepted counts in ingest acknowledgement")
	}
	return nil
}
