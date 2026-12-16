package main

import (
	"errors"
	"net/http"
	"path/filepath"
)

// Keep only the SQLite ranges, not a second copy of any measurements.
// IDs need not be consecutive. Each range is at most one original batch.
type deferredBatch struct {
	Month string   `json:"month"`
	Scans rowRange `json:"scans"`
	Pings rowRange `json:"pings"`
	DNS   rowRange `json:"dns"`
}

type rowRange struct {
	First int64 `json:"first"`
	Last  int64 `json:"last"`
}

func deferBatch(month string, b ingestPayload) deferredBatch {
	d := deferredBatch{Month: month}
	if n := len(b.Scans); n > 0 {
		d.Scans = rowRange{b.Scans[0].id, b.Scans[n-1].id}
	}
	if n := len(b.Pings); n > 0 {
		d.Pings = rowRange{b.Pings[0].id, b.Pings[n-1].id}
	}
	if n := len(b.DNSLookups); n > 0 {
		d.DNS = rowRange{b.DNSLookups[0].id, b.DNSLookups[n-1].id}
	}
	return d
}

func (d deferredBatch) read(dir string) (ingestPayload, error) {
	db, err := openReadOnlyDB(filepath.Join(dir, d.Month))
	if err != nil {
		return ingestPayload{}, err
	}
	defer db.Close()
	b := ingestPayload{AppVersion: version}
	if d.Scans.First > 0 {
		b.Scans, _, err = queryUploadScans(db, d.Scans.First-1, d.Scans.Last, maxScansPerBatch)
		if err != nil {
			return ingestPayload{}, err
		}
	}
	if d.Pings.First > 0 {
		b.Pings, _, err = queryUploadPings(db, d.Pings.First-1, d.Pings.Last, maxPingsPerBatch)
		if err != nil {
			return ingestPayload{}, err
		}
	}
	if d.DNS.First > 0 {
		b.DNSLookups, _, err = queryUploadDNS(db, d.DNS.First-1, d.DNS.Last, maxDNSPerBatch)
		if err != nil {
			return ingestPayload{}, err
		}
	}
	return b, nil
}

// Each split costs two requests. Eleven splits can isolate one bad row in
// the largest possible batch (1025 rows), even with a long offline backlog.
const maxSplitsPerRun = 11
const maxRetriesPerRun = 4

type batchSender struct {
	send                            func(ingestPayload) error
	splits, sent, scans, pings, dns int
	rejected                        int
}

// Only request-specific errors warrant splitting. If a connection drops or
// authentication fails, replay from the last checkpoint as usual. The ingest
// API deduplicates any parts already accepted before an interruption.
func (u *batchSender) deliver(month string, b ingestPayload) ([]deferredBatch, error) {
	n := len(b.Scans) + len(b.Pings) + len(b.DNSLookups)
	if n == 0 {
		return nil, nil
	}
	err := u.send(b)
	if err == nil {
		u.sent++
		u.scans += len(b.Scans)
		u.pings += len(b.Pings)
		u.dns += len(b.DNSLookups)
		return nil, nil
	}
	var rejection *uploadHTTPError
	if !errors.As(err, &rejection) {
		return nil, err
	}
	switch rejection.statusCode {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		u.rejected = rejection.statusCode
	default:
		return nil, err
	}
	if n == 1 || u.splits >= maxSplitsPerRun {
		return []deferredBatch{deferBatch(month, b)}, nil
	}
	u.splits++
	// Treat the three ordered slices as one sequence split at its midpoint.
	i := min(n/2, len(b.Scans))
	j := min(n/2-i, len(b.Pings))
	k := n/2 - i - j
	left, right := b, b
	left.Scans, right.Scans = b.Scans[:i], b.Scans[i:]
	left.Pings, right.Pings = b.Pings[:j], b.Pings[j:]
	left.DNSLookups, right.DNSLookups = b.DNSLookups[:k], b.DNSLookups[k:]
	before := u.sent
	pendingLeft, err := u.deliver(month, left)
	if err != nil {
		return nil, err
	}
	pendingRight, err := u.deliver(month, right)
	if err != nil {
		return nil, err
	}
	// Coalesce fully rejected ranges. If the budget stopped us early,
	// keep the smaller ranges so the next run can make further progress.
	if u.sent == before && u.splits < maxSplitsPerRun {
		return []deferredBatch{deferBatch(month, b)}, nil
	}
	return append(pendingLeft, pendingRight...), nil
}
