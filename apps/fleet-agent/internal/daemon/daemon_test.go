package daemon

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/state"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/trial"
	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

func writeReleaseFile(t *testing.T, path, board string, build int, version string, floor int) {
	t.Helper()
	content := "BOARD=" + board + "\n" +
		"BUILD=" + itoa(build) + "\n" +
		"VERSION=" + version + "\n" +
		"FLOOR=" + itoa(floor) + "\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write release file: %v", err)
	}
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

func TestEndToEndEnrollUpdateDownloadReconfirmRebootTrialCommit(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	releasePath := filepath.Join(tmp, "bac-release")
	floorPath := filepath.Join(tmp, "floor")
	updatingFlag := filepath.Join(tmp, "run", "updating")
	updateLock := filepath.Join(tmp, "run", "update-lock")

	writeReleaseFile(t, releasePath, "pi4", 10, "v0.1.0+b10", 1)
	if err := os.WriteFile(floorPath, []byte("1\n"), 0o644); err != nil {
		t.Fatalf("write floor: %v", err)
	}

	var mu sync.Mutex
	var enrolledPub ed25519.PublicKey
	enrollCalls := 0
	checkinCalls := 0
	var events []fleetprotocol.AttemptEvent
	committedReceived := make(chan struct{}, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if got := r.Header.Get("Content-Type"); got != fleetprotocol.ContentTypeJOSE {
			t.Errorf("Content-Type = %q, want %q", got, fleetprotocol.ContentTypeJOSE)
		}
		if got := r.Header.Get("User-Agent"); !strings.HasPrefix(got, "bac-fleet-agent/") {
			t.Errorf("User-Agent = %q, want bac-fleet-agent/*", got)
		}

		w.Header().Set("Content-Type", "application/json")
		mu.Lock()
		defer mu.Unlock()

		switch r.URL.Path {
		case fleetprotocol.PathEnroll:
			enrollCalls++
			// Extract public key from JWS payload on first call, then verify JWS signature.
			parts := strings.Split(string(raw), ".")
			if len(parts) != 3 {
				t.Errorf("invalid JWS compact serialization")
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
			if err != nil {
				t.Errorf("decode payload: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			var req fleetprotocol.EnrollRequest
			if err := json.Unmarshal(payloadBytes, &req); err != nil {
				t.Errorf("unmarshal enroll: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			pubRaw, err := base64.StdEncoding.DecodeString(req.PublicKey)
			if err != nil {
				t.Errorf("decode pubkey: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			enrolledPub = ed25519.PublicKey(pubRaw)
			if _, _, err := fleetprotocol.VerifyJWS(string(raw), enrolledPub); err != nil {
				t.Errorf("VerifyJWS(enroll): %v", err)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			devID, _ := fleetprotocol.DeviceID(enrolledPub)
			if enrollCalls == 1 {
				retry := 1
				_ = json.NewEncoder(w).Encode(fleetprotocol.EnrollResponse{
					DeviceId:    devID,
					Fingerprint: fleetprotocol.Fingerprint(devID),
					Status:      fleetprotocol.Pending,
					RetryAfterS: &retry,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(fleetprotocol.EnrollResponse{
				DeviceId:    devID,
				Fingerprint: fleetprotocol.Fingerprint(devID),
				Status:      fleetprotocol.Active,
			})

		case fleetprotocol.PathCheckin:
			checkinCalls++
			hdr, payload, err := fleetprotocol.VerifyJWS(string(raw), enrolledPub)
			if err != nil {
				t.Errorf("VerifyJWS(checkin): %v", err)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if hdr.Path != fleetprotocol.PathCheckin {
				t.Errorf("hdr.Path = %q, want %q", hdr.Path, fleetprotocol.PathCheckin)
			}
			var req fleetprotocol.CheckinRequest
			if err := json.Unmarshal(payload, &req); err != nil {
				t.Errorf("unmarshal checkin: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if req.AttemptEvent != nil {
				events = append(events, *req.AttemptEvent)
				if req.AttemptEvent.State == fleetprotocol.AttemptEventStateCommitted {
					select {
					case committedReceived <- struct{}{}:
					default:
					}
				}
			}

			attID := "att-11"
			if req.Build == 10 {
				// Offer build 11 on both initial check-in and pre-reboot reconfirm.
				_ = json.NewEncoder(w).Encode(fleetprotocol.CheckinResponse{
					CheckinIntervalS: 60,
					Directive: fleetprotocol.Directive{
						Action:    fleetprotocol.Update,
						AttemptId: &attID,
						Release: &fleetprotocol.ReleaseOffer{
							Build:     11,
							Version:   "v0.1.0+b11",
							Url:       "https://blob.example/11.rugixb",
							SizeBytes: 1024,
						},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(fleetprotocol.CheckinResponse{
				CheckinIntervalS: 60,
				Directive:        fleetprotocol.Directive{Action: fleetprotocol.None},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// Phase 1: Old slot A (build 10) -> enroll -> active -> update -> download -> reconfirm -> reboot --spare.
	var cmds [][]string
	d1, err := New(Config{
		BaseURL:          srv.URL,
		StateDir:         stateDir,
		ReleasePath:      releasePath,
		FloorPath:        floorPath,
		UpdatingFlagPath: updatingFlag,
		UpdateLockPath:   updateLock,
		Version:          "v0.1.0+b10",
		HTTPClient:       srv.Client(),
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Sleep:            func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
		IsTimeSynced:     func() bool { return true },
		IsTrialActive:    func() bool { return false },
		DetectSlot:       func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.A, true, nil },
		CollectHealth: func(context.Context) (fleetprotocol.HealthSnapshot, error) {
			return fleetprotocol.HealthSnapshot{UptimeS: 100, DataFreeBytes: 1000, MemAvailableBytes: 2000}, nil
		},
		CollectUnits: func(context.Context) ([]fleetprotocol.UnitStatus, error) {
			return []fleetprotocol.UnitStatus{{Name: "big-apple-connect-box-self-check.service", ActiveState: "active"}}, nil
		},
		RunUpdaterCommand: func(_ context.Context, name string, args ...string) error {
			cmds = append(cmds, append([]string{name}, args...))
			return nil
		},
	})
	if err != nil {
		t.Fatalf("New(phase1): %v", err)
	}

	if err := d1.Run(context.Background()); err != nil {
		t.Fatalf("phase1 Run: %v", err)
	}

	if len(cmds) != 2 {
		t.Fatalf("expected 2 rugix-ctrl commands (install + reboot --spare), got %d: %v", len(cmds), cmds)
	}
	if strings.Join(cmds[0][1:3], " ") != "update install" {
		t.Fatalf("cmd[0] = %v, want update install", cmds[0])
	}
	if strings.Join(cmds[1][1:], " ") != "system reboot --spare" {
		t.Fatalf("cmd[1] = %v, want system reboot --spare", cmds[1])
	}

	snap1 := d1.Store().Snapshot()
	if !snap1.Enrolled {
		t.Fatal("expected Enrolled=true after phase 1")
	}
	if snap1.TrialAttemptID != "att-11" || snap1.TrialBuild != 11 || snap1.TrialPreBuild != 10 {
		t.Fatalf("unexpected pre-reboot trial state: %+v", snap1)
	}

	// Phase 2: Rebooted into uncommitted slot B (build 11) -> trial -> commit -> report committed.
	writeReleaseFile(t, releasePath, "pi4", 11, "v0.1.0+b11", 1)

	gateCalls := 0
	commitCalled := false
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()

	d2, err := New(Config{
		BaseURL:          srv.URL,
		StateDir:         stateDir,
		ReleasePath:      releasePath,
		FloorPath:        floorPath,
		UpdatingFlagPath: updatingFlag,
		UpdateLockPath:   updateLock,
		Version:          "v0.1.0+b11",
		HTTPClient:       srv.Client(),
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Sleep: func(ctx context.Context, _ time.Duration) error {
			select {
			case <-committedReceived:
				cancel2()
				return context.Canceled
			default:
				return ctx.Err()
			}
		},
		IsTimeSynced:  func() bool { return true },
		IsTrialActive: func() bool { return true },
		DetectSlot:    func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.B, false, nil },
		CollectHealth: func(context.Context) (fleetprotocol.HealthSnapshot, error) {
			return fleetprotocol.HealthSnapshot{UptimeS: 20, DataFreeBytes: 1000, MemAvailableBytes: 2000}, nil
		},
		CollectUnits: func(context.Context) ([]fleetprotocol.UnitStatus, error) {
			return []fleetprotocol.UnitStatus{{Name: "big-apple-connect-box-self-check.service", ActiveState: "active"}}, nil
		},
		CheckLocalGate: func(context.Context) (trial.GateResult, error) {
			gateCalls++
			if gateCalls == 1 {
				return trial.GateWaiting, nil
			}
			return trial.GatePassed, nil
		},
		Commit: func(context.Context) error {
			commitCalled = true
			return nil
		},
		Reboot: func(context.Context) error {
			t.Fatal("unexpected revert reboot during successful trial")
			return nil
		},
	})
	if err != nil {
		t.Fatalf("New(phase2): %v", err)
	}

	err = d2.Run(ctx2)
	if err != nil && err != context.Canceled {
		t.Fatalf("phase2 Run: %v", err)
	}
	if !commitCalled {
		t.Fatal("expected rugix-ctrl system commit to be called")
	}

	snap2 := d2.Store().Snapshot()
	if snap2.VerifiedSpareBuild == nil || *snap2.VerifiedSpareBuild != 10 {
		t.Fatalf("VerifiedSpareBuild = %v, want 10 (TrialPreBuild after commit)", snap2.VerifiedSpareBuild)
	}
	if snap2.TrialAttemptID != "" || snap2.TrialBuild != 0 || snap2.TrialPreBuild != 0 {
		t.Fatalf("expected trial fields cleared after commit, got %+v", snap2)
	}
	if snap2.PendingReport != nil {
		t.Fatalf("expected PendingReport delivered and cleared, got %+v", snap2.PendingReport)
	}

	mu.Lock()
	defer mu.Unlock()
	if enrollCalls != 2 {
		t.Fatalf("enrollCalls = %d, want 2 (pending -> active)", enrollCalls)
	}
	var sawStaged, sawCommitted bool
	for _, ev := range events {
		if ev.State == fleetprotocol.AttemptEventStateStaged && ev.AttemptId == "att-11" {
			sawStaged = true
		}
		if ev.State == fleetprotocol.AttemptEventStateCommitted && ev.AttemptId == "att-11" && ev.Build == 11 {
			sawCommitted = true
		}
	}
	if !sawStaged || !sawCommitted {
		t.Fatalf("expected staged and committed AttemptEvents, got %+v", events)
	}
}

func TestPostRevertLocalCheckFailedClassification(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	releasePath := filepath.Join(tmp, "bac-release")
	floorPath := filepath.Join(tmp, "floor")

	writeReleaseFile(t, releasePath, "pi4", 11, "v0.1.0+b11", 1)
	if err := os.WriteFile(floorPath, []byte("1\n"), 0o644); err != nil {
		t.Fatalf("write floor: %v", err)
	}

	// Pre-populate state as enrolled with active trial for build 11 from pre-build 10.
	stStore, err := state.Open(stateDir)
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	if err := stStore.Update(func(st *state.State) {
		st.Enrolled = true
		st.TrialAttemptID = "att-11"
		st.TrialBuild = 11
		st.TrialPreBuild = 10
	}); err != nil {
		t.Fatalf("seed state: %v", err)
	}

	var mu sync.Mutex
	var reported *fleetprotocol.AttemptEvent
	reportedCh := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_, payload, err := fleetprotocol.VerifyJWS(string(raw), stStore.PublicKey())
		if err != nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		var req fleetprotocol.CheckinRequest
		_ = json.Unmarshal(payload, &req)
		if req.AttemptEvent != nil {
			mu.Lock()
			ev := *req.AttemptEvent
			reported = &ev
			mu.Unlock()
			select {
			case reportedCh <- struct{}{}:
			default:
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"checkin_interval_s":60,"directive":{"action":"none"}}`))
	}))
	defer srv.Close()

	// Boot 1: trial fails local gate -> persists TrialFailureKind and reboots.
	rebooted := false
	d1, err := New(Config{
		BaseURL:       srv.URL,
		StateDir:      stateDir,
		ReleasePath:   releasePath,
		FloorPath:     floorPath,
		HTTPClient:    srv.Client(),
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		IsTimeSynced:  func() bool { return true },
		IsTrialActive: func() bool { return true },
		DetectSlot:    func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.B, false, nil },
		CollectHealth: func(context.Context) (fleetprotocol.HealthSnapshot, error) {
			return fleetprotocol.HealthSnapshot{}, nil
		},
		CollectUnits: func(context.Context) ([]fleetprotocol.UnitStatus, error) { return nil, nil },
		CheckLocalGate: func(context.Context) (trial.GateResult, error) {
			return trial.GateFailed, nil
		},
		Commit: func(context.Context) error { return nil },
		Reboot: func(context.Context) error {
			rebooted = true
			return nil
		},
	})
	if err != nil {
		t.Fatalf("New(trial): %v", err)
	}
	if err := d1.Run(context.Background()); err != nil {
		t.Fatalf("trial Run: %v", err)
	}
	if !rebooted {
		t.Fatal("expected revert reboot on GateFailed")
	}
	if got := d1.Store().Snapshot().TrialFailureKind; got != string(trial.FailureLocalCheck) {
		t.Fatalf("TrialFailureKind = %q, want %q", got, trial.FailureLocalCheck)
	}

	// Boot 2: back on committed old slot (build 10) -> classifies and reports rolled_back / local_check_failed.
	writeReleaseFile(t, releasePath, "pi4", 10, "v0.1.0+b10", 1)
	ctx2, cancel2 := context.WithCancel(context.Background())
	defer cancel2()

	d2, err := New(Config{
		BaseURL:       srv.URL,
		StateDir:      stateDir,
		ReleasePath:   releasePath,
		FloorPath:     floorPath,
		HTTPClient:    srv.Client(),
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		IsTimeSynced:  func() bool { return true },
		IsTrialActive: func() bool { return false },
		DetectSlot:    func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.A, true, nil },
		CollectHealth: func(context.Context) (fleetprotocol.HealthSnapshot, error) {
			return fleetprotocol.HealthSnapshot{}, nil
		},
		CollectUnits: func(context.Context) ([]fleetprotocol.UnitStatus, error) { return nil, nil },
		Sleep: func(ctx context.Context, _ time.Duration) error {
			select {
			case <-reportedCh:
				cancel2()
				return context.Canceled
			default:
				return ctx.Err()
			}
		},
	})
	if err != nil {
		t.Fatalf("New(post-revert): %v", err)
	}
	if err := d2.Run(ctx2); err != nil && err != context.Canceled {
		t.Fatalf("post-revert Run: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if reported == nil {
		t.Fatal("expected rolled_back AttemptEvent to be reported")
	}
	if reported.State != fleetprotocol.AttemptEventStateRolledBack {
		t.Fatalf("reported.State = %q, want %q", reported.State, fleetprotocol.AttemptEventStateRolledBack)
	}
	if reported.Reason == nil || *reported.Reason != trial.ReasonLocalCheckFailed {
		t.Fatalf("reported.Reason = %v, want %q", reported.Reason, trial.ReasonLocalCheckFailed)
	}
}

func TestRetiredDeviceStaysQuietAndDoesNotReenroll(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	releasePath := filepath.Join(tmp, "bac-release")
	writeReleaseFile(t, releasePath, "pi4", 10, "v0.1.0+b10", 1)

	stStore, err := state.Open(stateDir)
	if err != nil {
		t.Fatalf("state.Open: %v", err)
	}
	if err := stStore.Update(func(st *state.State) { st.Enrolled = true }); err != nil {
		t.Fatalf("seed enrolled: %v", err)
	}

	var mu sync.Mutex
	enrollCalls := 0
	checkinCalls := 0
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == fleetprotocol.PathEnroll {
			enrollCalls++
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"retired"}`))
			return
		}
		checkinCalls++
		if checkinCalls <= 2 {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"error":"retired"}`))
			return
		}
		_, _ = w.Write([]byte(`{"checkin_interval_s":60,"directive":{"action":"none"}}`))
		cancel()
	}))
	defer srv.Close()

	d, err := New(Config{
		BaseURL:       srv.URL,
		StateDir:      stateDir,
		ReleasePath:   releasePath,
		HTTPClient:    srv.Client(),
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		IsTimeSynced:  func() bool { return true },
		IsTrialActive: func() bool { return false },
		DetectSlot:    func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.A, true, nil },
		CollectHealth: func(context.Context) (fleetprotocol.HealthSnapshot, error) {
			return fleetprotocol.HealthSnapshot{}, nil
		},
		CollectUnits: func(context.Context) ([]fleetprotocol.UnitStatus, error) { return nil, nil },
		Sleep:        func(ctx context.Context, _ time.Duration) error { return ctx.Err() },
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := d.Run(ctx); err != nil && err != context.Canceled {
		t.Fatalf("Run: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if enrollCalls != 0 {
		t.Fatalf("retired device must not re-enroll, got %d enroll calls", enrollCalls)
	}
	if checkinCalls != 3 {
		t.Fatalf("expected 3 checkin polls (2 retired + 1 reactivated), got %d", checkinCalls)
	}
}

func TestStartupLockRecoveryRemovesStaleUpdatingFlag(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	releasePath := filepath.Join(tmp, "bac-release")
	updatingFlag := filepath.Join(tmp, "updating")
	writeReleaseFile(t, releasePath, "pi4", 10, "v0.1.0+b10", 1)
	if err := os.WriteFile(updatingFlag, []byte("att-stale\n"), 0o644); err != nil {
		t.Fatalf("write updating flag: %v", err)
	}

	waitCalled := false
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // Cancel immediately after startup recovery.

	d, err := New(Config{
		BaseURL:          "http://127.0.0.1:1",
		StateDir:         stateDir,
		ReleasePath:      releasePath,
		UpdatingFlagPath: updatingFlag,
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		IsTrialActive:    func() bool { return false },
		DetectSlot:       func(context.Context) (fleetprotocol.Slot, bool, error) { return fleetprotocol.A, true, nil },
		WaitUpdateLock: func(_ context.Context, _ string, _ time.Duration) error {
			waitCalled = true
			return nil
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	_ = d.Run(ctx)
	if !waitCalled {
		t.Fatal("expected WaitUpdateLock to be called on stale updating flag")
	}
	if _, err := os.Stat(updatingFlag); !os.IsNotExist(err) {
		t.Fatalf("expected stale updating flag to be removed, stat err = %v", err)
	}
}

func TestZeroSQLiteDependencies(t *testing.T) {
	cmd := exec.Command("go", "list", "-deps", "./...")
	cmd.Dir = filepath.Join("..", "..")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go list -deps ./... failed: %v\n%s", err, string(out))
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(strings.ToLower(line), "sqlite") {
			t.Fatalf("forbidden SQLite dependency found in fleet-agent: %s", line)
		}
	}
}
