package main

import (
	"errors"
	"net/http"
	"path/filepath"
)

// Keep only the SQLite ranges, not a second copy of any measurements.
// IDs need not be consecutive. Each range is at most one original batch.
type deferredBatch struct {
	Month  string   `json:"month"`
	Rounds rowRange `json:"rounds"`
	Scans  rowRange `json:"scans"`
}

type rowRange struct {
	First int64 `json:"first"`
	Last  int64 `json:"last"`
}

func deferBatch(month string, b wireBatch) deferredBatch {
	d := deferredBatch{Month: month}
	if n := len(b.Rounds); n > 0 {
		d.Rounds = rowRange{b.Rounds[0].id, b.Rounds[n-1].id}
	}
	if n := len(b.Scans); n > 0 {
		d.Scans = rowRange{b.Scans[0].id, b.Scans[n-1].id}
	}
	return d
}

func (d deferredBatch) read(dir string) (wireBatch, error) {
	db, err := openReadOnlyDB(filepath.Join(dir, d.Month))
	if err != nil {
		return wireBatch{}, err
	}
	defer db.Close()
	b := wireBatch{Schema: wireSchema, AppVersion: version}
	if d.Scans.First > 0 {
		scans, err := loadScans(db, d.Scans.First-1, d.Scans.Last, maxScansPerBatch, false)
		if err != nil {
			return wireBatch{}, err
		}
		for _, s := range scans {
			b.Scans = append(b.Scans, wireScanOf(s))
		}
	}
	if d.Rounds.First > 0 {
		rounds, err := loadRounds(db, d.Rounds.First-1, d.Rounds.Last, maxRoundsPerBatch)
		if err != nil {
			return wireBatch{}, err
		}
		for _, r := range rounds {
			b.Rounds = append(b.Rounds, wireStoredRoundOf(r))
		}
	}
	return b, nil
}

// Each split costs two requests. Eight splits isolate one bad parent in the
// largest possible batch (145 parents); eleven leave room for a second.
const maxSplitsPerRun = 11
const maxRetriesPerRun = 4

type batchSender struct {
	send                        func(wireBatch) error
	splits, sent, scans, rounds int
	rejected                    int
}

// Only request-specific errors warrant splitting. If a connection drops or
// authentication fails, replay from the last checkpoint as usual. The ingest
// API deduplicates any parts already accepted before an interruption.
func (u *batchSender) deliver(month string, b wireBatch) ([]deferredBatch, error) {
	n := len(b.Scans) + len(b.Rounds)
	if n == 0 {
		return nil, nil
	}
	err := u.send(b)
	if err == nil {
		u.sent++
		u.scans += len(b.Scans)
		u.rounds += len(b.Rounds)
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
	// Treat the two ordered slices as one sequence split at its midpoint. A
	// parent is never divided: its children travel with it.
	i := min(n/2, len(b.Scans))
	j := n/2 - i
	left, right := b, b
	left.Scans, right.Scans = b.Scans[:i], b.Scans[i:]
	left.Rounds, right.Rounds = b.Rounds[:j], b.Rounds[j:]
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
