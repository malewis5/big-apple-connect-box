package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// The HTTP fixture records order as well as payloads. No real M-Lab call,
// system clock change or external network is involved.
type bench struct {
	coordinator
	cfg    uploadConfig
	policy string
	calls  []string
}

func newBench(t *testing.T) *bench {
	t.Helper()
	b := &bench{cfg: uploadConfig{Endpoint: "https://unit.invalid" + ingestPath, IngestToken: "private-token"}, policy: policyDisabled}
	b.dir, b.started, b.host = t.TempDir(), time.Now(), piHost()
	writeUploadConfig(t, b.dir, b.cfg.Endpoint, b.cfg.IngestToken)
	must(t, b.loadSchedule("test-identity"))
	b.scan = func() error {
		b.calls = append(b.calls, "scan")
		return nil
	}
	b.client = &http.Client{Transport: httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
		switch r.URL.Path {
		case uploadPolicyPath:
			b.calls = append(b.calls, "policy")
			if b.policy == "" {
				return nil, errors.New("offline")
			}
			return policyResponse(200, b.policy), nil
		case ingestPath:
			var batch wireBatch
			must(t, json.NewDecoder(r.Body).Decode(&batch))
			if len(batch.Scans)+len(batch.Rounds) == 0 {
				b.calls = append(b.calls, "heartbeat")
			} else {
				b.calls = append(b.calls, fmt.Sprintf("%d scans", len(batch.Scans)))
			}
			return policyResponse(200, ackZero), nil
		default:
			t.Fatal("unexpected endpoint")
			return nil, nil
		}
	})}
	return b
}

func (b *bench) check(t *testing.T, delay time.Duration, wantErr bool, calls ...string) {
	t.Helper()
	b.calls = nil
	got, err := b.step(b.cfg)
	if got != delay || (err != nil) != wantErr || !slices.Equal(b.calls, calls) {
		t.Fatalf("delay %s, error %v, calls %v; want %s, error=%t, %v", got, err, b.calls, delay, wantErr, calls)
	}
}

func TestCoordinatorLateClaim(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		b := newBench(t)
		b.check(t, 15*time.Second, false, "policy")
		b.policy = ""
		b.check(t, 15*time.Second, true, "policy")
		time.Sleep(24 * time.Hour)
		b.policy = policyDisabled
		b.check(t, time.Minute, false, "policy")
		b.policy = fmt.Sprintf(`{"upload_since":%q}`, time.Now().UTC().Add(time.Second).Format(timeFormat))
		b.check(t, time.Minute, false, "policy") // server clock ahead
		time.Sleep(time.Minute)
		h := b.host.(*fakeHost)
		delete(h.files, synchronizedPath)
		b.check(t, time.Minute, false, "policy")
		if _, err := os.Stat(filepath.Join(b.dir, scheduleFile)); !os.IsNotExist(err) {
			t.Fatal("scheduled before sync")
		}
		h.files[synchronizedPath] = ""
		b.check(t, uploadEvery, false, "policy", "heartbeat", "scan", "policy", "heartbeat")
		gap := time.Until(b.schedule.Next)
		if gap < minScanGap || gap > 11*time.Hour+24*time.Minute {
			t.Fatalf("next scan in %s", gap)
		}
		b.check(t, uploadEvery, false, "policy", "heartbeat")
		time.Sleep(gap - 10*time.Second)
		b.check(t, 10*time.Second, false, "policy", "heartbeat")
		time.Sleep(10 * time.Second)
		b.policy = ""
		b.check(t, uploadEvery, true, "scan", "policy") // offline local testing continues
		b.policy = policyDisabled
		b.check(t, uploadEvery, false, "policy")
		b.policy = fmt.Sprintf(`{"upload_since":%q}`, time.Now().UTC().Format(timeFormat))
		b.check(t, uploadEvery, false, "policy", "heartbeat") // resume is not activation
	})
}

func TestCoordinatorChecksAgainAfterScan(t *testing.T) {
	for _, pause := range []bool{false, true} {
		b := newBench(t)
		b.policy = fmt.Sprintf(`{"upload_since":%q}`, testUploadSince)
		b.scan = func() error {
			b.calls = append(b.calls, "scan")
			// Simulate power loss: a durable reservation must already exist.
			other := coordinator{dir: b.dir}
			must(t, other.loadSchedule("test-identity"))
			if time.Until(other.schedule.Next) < minScanGap {
				t.Fatal("no crash protection")
			}
			at := time.Now().UTC()
			_, err := save(testDB(t, monthlyPath(b.dir, at)), Scan{StartedAt: at, CompletedAt: at, Version: "dev", ScanEvidence: ScanEvidence{ClockSynchronized: true, BootID: testBootID}})
			must(t, err)
			if pause {
				b.policy = policyDisabled
			}
			return errors.New("failed scan, saved")
		}
		want := []string{"policy", "heartbeat", "scan", "policy"}
		if !pause {
			want = append(want, "1 scans")
		}
		b.check(t, uploadEvery, true, want...)
		before := b.schedule.Next
		must(t, b.loadSchedule("test-identity"))
		if !b.schedule.Next.Equal(before) {
			t.Fatal("restart changed schedule")
		}
		b.policy = policyDisabled
		b.check(t, uploadEvery, false, "policy")
		must(t, b.loadSchedule("different-card"))
		if !b.schedule.Next.IsZero() {
			t.Fatal("new identity inherited activation")
		}
		path := filepath.Join(b.dir, scheduleFile)
		data, err := os.ReadFile(path)
		must(t, err)
		info, err := os.Stat(path)
		must(t, err)
		if info.Mode().Perm() != 0600 || strings.Contains(string(data), b.cfg.IngestToken) || strings.Contains(string(data), "upload_since") {
			t.Fatal("schedule not private or persisted permission")
		}
	}
}

func TestCoordinatorDamagedHistory(t *testing.T) {
	b := newBench(t)
	b.policy = fmt.Sprintf(`{"upload_since":%q}`, testUploadSince)
	must(t, os.WriteFile(monthlyPath(b.dir, time.Now().AddDate(0, -2, 0)), []byte("not a database"), 0600))
	before := time.Now()
	b.check(t, uploadEvery, true, "policy", "policy", "heartbeat")
	if b.schedule.Next.Before(before.Add(minScanGap)) || b.schedule.Next.After(time.Now().Add(minScanGap)) {
		t.Fatal("unreadable month must defer, not prevent, testing")
	}
}

func TestCoordinatorUpgradeAndStateLoss(t *testing.T) {
	b := newBench(t)
	b.policy = fmt.Sprintf(`{"upload_since":%q}`, testUploadSince)
	at := time.Now().UTC().Add(-time.Minute)
	_, err := save(testDB(t, monthlyPath(b.dir, at)), Scan{StartedAt: at, CompletedAt: at, Version: "dev", ScanEvidence: ScanEvidence{ClockSynchronized: true, BootID: testBootID}})
	must(t, err)
	must(t, os.WriteFile(filepath.Join(b.dir, scheduleFile), []byte("bad state"), 0600))
	must(t, b.loadSchedule("test-identity"))
	b.check(t, uploadEvery, false, "policy", "policy", "1 scans")
	if b.schedule.Next.Before(at.Add(minScanGap - time.Millisecond)) {
		t.Fatal("replayed recent scan after upgrade")
	}
	next, err := recoverNextScan(b.dir, time.Now().UTC().Format(timeFormat))
	must(t, err)
	if !next.Equal(at.Truncate(time.Millisecond).Add(minScanGap)) {
		t.Fatalf("pre-claim cooldown %v", next)
	}
}
