package updater

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
	"time"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
	"golang.org/x/sys/unix"
)

func intPtr(v int) *int          { return &v }
func strPtr(s string) *string    { return &s }
func utcTime(h, m int) time.Time { return time.Date(2026, 12, 4, h, m, 0, 0, time.UTC) }

func TestIsWithinRebootWindow(t *testing.T) {
	t.Parallel()

	est := time.FixedZone("EST", -5*3600)

	tests := []struct {
		name string
		now  time.Time
		win  *fleetprotocol.RebootWindowUtc
		want bool
	}{
		{
			name: "nil window always allowed",
			now:  utcTime(14, 30),
			win:  nil,
			want: true,
		},
		{
			name: "same-day window inside",
			now:  utcTime(3, 15),
			win:  &fleetprotocol.RebootWindowUtc{Start: "02:00", End: "05:00"},
			want: true,
		},
		{
			name: "same-day window exact start inclusive",
			now:  utcTime(2, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "02:00", End: "05:00"},
			want: true,
		},
		{
			name: "same-day window exact end exclusive",
			now:  utcTime(5, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "02:00", End: "05:00"},
			want: false,
		},
		{
			name: "same-day window outside",
			now:  utcTime(12, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "02:00", End: "05:00"},
			want: false,
		},
		{
			name: "midnight wrap before start",
			now:  utcTime(22, 59),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: false,
		},
		{
			name: "midnight wrap exact start",
			now:  utcTime(23, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: true,
		},
		{
			name: "midnight wrap late night",
			now:  utcTime(23, 59),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: true,
		},
		{
			name: "midnight wrap exact midnight",
			now:  utcTime(0, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: true,
		},
		{
			name: "midnight wrap early morning",
			now:  utcTime(4, 59),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: true,
		},
		{
			name: "midnight wrap exact end exclusive",
			now:  utcTime(5, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: false,
		},
		{
			name: "non-UTC input converted to UTC",
			// 19:30 EST == 00:30 UTC -> inside 23:00-05:00 UTC
			now:  time.Date(2026, 12, 4, 19, 30, 0, 0, est),
			win:  &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
			want: true,
		},
		{
			name: "equal start and end treated as full day",
			now:  utcTime(15, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "03:00", End: "03:00"},
			want: true,
		},
		{
			name: "malformed start fails closed",
			now:  utcTime(3, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "25:00", End: "05:00"},
			want: false,
		},
		{
			name: "malformed end fails closed",
			now:  utcTime(3, 0),
			win:  &fleetprotocol.RebootWindowUtc{Start: "02:00", End: "05:99"},
			want: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := IsWithinRebootWindow(tc.now, tc.win); got != tc.want {
				t.Fatalf("IsWithinRebootWindow(%v, %+v) = %v, want %v", tc.now, tc.win, got, tc.want)
			}
		})
	}
}

func TestWaitForUpdateLockRelease_MissingFile(t *testing.T) {
	t.Parallel()

	missing := filepath.Join(t.TempDir(), "does-not-exist")
	if err := WaitForUpdateLockRelease(context.Background(), missing, time.Second); err != nil {
		t.Fatalf("expected nil for missing lock file, got %v", err)
	}
}

func TestWaitForUpdateLockRelease_WaitsUntilReleased(t *testing.T) {
	t.Parallel()

	lockPath := filepath.Join(t.TempDir(), "update-lock")
	lockFile, err := os.Create(lockPath)
	if err != nil {
		t.Fatalf("create lock file: %v", err)
	}
	defer lockFile.Close()

	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("acquire initial flock: %v", err)
	}

	done := make(chan error, 1)
	go func() {
		done <- WaitForUpdateLockRelease(context.Background(), lockPath, 2*time.Second)
	}()

	select {
	case err := <-done:
		t.Fatalf("WaitForUpdateLockRelease returned early while lock was held: %v", err)
	case <-time.After(80 * time.Millisecond):
	}

	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_UN); err != nil {
		t.Fatalf("release flock: %v", err)
	}

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("expected nil after lock release, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("WaitForUpdateLockRelease did not return after lock was released")
	}
}

func TestWaitForUpdateLockRelease_Timeout(t *testing.T) {
	t.Parallel()

	lockPath := filepath.Join(t.TempDir(), "update-lock")
	lockFile, err := os.Create(lockPath)
	if err != nil {
		t.Fatalf("create lock file: %v", err)
	}
	defer lockFile.Close()

	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("acquire flock: %v", err)
	}
	defer unix.Flock(int(lockFile.Fd()), unix.LOCK_UN)

	err = WaitForUpdateLockRelease(context.Background(), lockPath, 80*time.Millisecond)
	if !errors.Is(err, ErrLockWaitTimeout) {
		t.Fatalf("expected ErrLockWaitTimeout, got %v", err)
	}
}

func TestDownloadAndStage_FloorRejection(t *testing.T) {
	t.Parallel()

	flagPath := filepath.Join(t.TempDir(), "download", "updating")
	called := false

	offer := Offer{
		AttemptID: "att-1",
		Floor:     10,
		Release: fleetprotocol.ReleaseOffer{
			Build:     9,
			SizeBytes: 1024,
			Url:       "https://blob.example/bundle.rugixb",
			Version:   "0.0.9",
		},
		// Even if spare slot somehow matches, below-floor must be rejected.
		SpareBuild: intPtr(9),
	}

	_, err := DownloadAndStage(context.Background(), offer, DownloadHooks{
		UpdatingFlagPath: flagPath,
		WaitSpeedTestIdle: func(ctx context.Context) error {
			called = true
			return nil
		},
		ClearSpareSlot: func() error {
			called = true
			return nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			called = true
			return nil
		},
	})
	if !errors.Is(err, ErrBelowFloor) {
		t.Fatalf("expected ErrBelowFloor, got %v", err)
	}
	if called {
		t.Fatal("expected no hooks to run when offer is below floor")
	}
	if _, statErr := os.Stat(flagPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected updating flag not to be written, stat err=%v", statErr)
	}
}

func TestDownloadAndStage_OrderingAndArgs(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	flagPath := filepath.Join(tmpDir, "download", "updating")

	var events []string
	var gotBin string
	var gotArgs []string
	var hasDeadline bool
	var recordedBuild int

	offer := Offer{
		AttemptID: "att-2",
		Floor:     10,
		Release: fleetprotocol.ReleaseOffer{
			Build:     12,
			SizeBytes: 2048,
			Url:       "https://blob.example/b12.rugixb?sig=abc",
			Version:   "1.2.0",
		},
	}

	res, err := DownloadAndStage(context.Background(), offer, DownloadHooks{
		UpdatingFlagPath: flagPath,
		UpdateLockPath:   filepath.Join(tmpDir, "update-lock"),
		WaitSpeedTestIdle: func(ctx context.Context) error {
			if _, err := os.Stat(flagPath); err != nil {
				t.Errorf("updating flag must exist before WaitSpeedTestIdle: %v", err)
			}
			events = append(events, "wait_speed_test_idle")
			return nil
		},
		ClearSpareSlot: func() error {
			events = append(events, "clear_spare_slot")
			return nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			events = append(events, "rugix_install")
			gotBin = name
			gotArgs = append([]string(nil), args...)
			_, hasDeadline = ctx.Deadline()
			return nil
		},
		RecordSpareSlot: func(build int) error {
			events = append(events, "record_spare_slot")
			recordedBuild = build
			return nil
		},
	})
	if err != nil {
		t.Fatalf("DownloadAndStage failed: %v", err)
	}
	if res.SkippedDownload || res.Build != 12 || res.AttemptID != "att-2" {
		t.Fatalf("unexpected StageResult: %+v", res)
	}

	wantEvents := []string{"wait_speed_test_idle", "clear_spare_slot", "rugix_install", "record_spare_slot"}
	if !reflect.DeepEqual(events, wantEvents) {
		t.Fatalf("events = %v, want %v", events, wantEvents)
	}

	if gotBin != DefaultRugixCtrlBin {
		t.Fatalf("bin = %q, want %q", gotBin, DefaultRugixCtrlBin)
	}
	wantArgs := []string{
		"update", "install",
		"--reboot", "no",
		"--http-stall-timeout", "60",
		"--http-max-retries", "5",
		offer.Release.Url,
	}
	if !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Fatalf("args = %v, want %v", gotArgs, wantArgs)
	}
	if !hasDeadline {
		t.Fatal("expected install context to carry a deadline")
	}
	if recordedBuild != 12 {
		t.Fatalf("recordedBuild = %d, want 12", recordedBuild)
	}
	if _, err := os.Stat(flagPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected updating flag to be removed on success, stat err=%v", err)
	}
}

func TestDownloadAndStage_TimeoutWaitsOnHeldFlockBeforeClearingFlag(t *testing.T) {
	t.Parallel()

	tmpDir := t.TempDir()
	flagPath := filepath.Join(tmpDir, "download", "updating")
	lockPath := filepath.Join(tmpDir, "update-lock")

	lockFile, err := os.Create(lockPath)
	if err != nil {
		t.Fatalf("create lock file: %v", err)
	}
	defer lockFile.Close()

	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		t.Fatalf("acquire flock: %v", err)
	}

	installTimedOut := make(chan struct{})
	done := make(chan error, 1)

	offer := Offer{
		AttemptID: "att-timeout",
		Floor:     5,
		Release: fleetprotocol.ReleaseOffer{
			Build:     6,
			SizeBytes: 4096,
			Url:       "https://blob.example/b6.rugixb",
			Version:   "0.0.6",
		},
	}

	go func() {
		_, err := DownloadAndStage(context.Background(), offer, DownloadHooks{
			UpdatingFlagPath: flagPath,
			UpdateLockPath:   lockPath,
			InstallTimeout:   50 * time.Millisecond,
			LockWaitMax:      2 * time.Second,
			RunCommand: func(ctx context.Context, name string, args ...string) error {
				<-ctx.Done()
				close(installTimedOut)
				return ctx.Err()
			},
		})
		done <- err
	}()

	select {
	case <-installTimedOut:
	case <-time.After(time.Second):
		t.Fatal("install did not time out as expected")
	}

	// Give DownloadAndStage time to enter WaitForUpdateLockRelease; flag MUST
	// remain present while flock is still held.
	time.Sleep(100 * time.Millisecond)

	if _, err := os.Stat(flagPath); err != nil {
		t.Fatalf("expected updating flag to remain while flock is held, stat err=%v", err)
	}
	select {
	case err := <-done:
		t.Fatalf("DownloadAndStage returned before flock was released: %v", err)
	default:
	}

	// Release flock; DownloadAndStage should now clear the flag and return the timeout error.
	if err := unix.Flock(int(lockFile.Fd()), unix.LOCK_UN); err != nil {
		t.Fatalf("release flock: %v", err)
	}

	select {
	case err := <-done:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded error, got %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("DownloadAndStage did not finish after flock release")
	}

	if _, err := os.Stat(flagPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected updating flag to be removed after flock release, stat err=%v", err)
	}
}

func TestDownloadAndStage_SpareSlotShortcut(t *testing.T) {
	t.Parallel()

	flagPath := filepath.Join(t.TempDir(), "download", "updating")
	invoked := false

	offer := Offer{
		AttemptID:  "att-spare",
		Floor:      10,
		SpareBuild: intPtr(15),
		Release: fleetprotocol.ReleaseOffer{
			Build:     15,
			SizeBytes: 1024,
			Url:       "", // even without URL, spare-slot shortcut skips download
			Version:   "1.5.0",
		},
	}

	res, err := DownloadAndStage(context.Background(), offer, DownloadHooks{
		UpdatingFlagPath: flagPath,
		WaitSpeedTestIdle: func(ctx context.Context) error {
			invoked = true
			return nil
		},
		ClearSpareSlot: func() error {
			invoked = true
			return nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			invoked = true
			return nil
		},
	})
	if err != nil {
		t.Fatalf("expected spare-slot shortcut to succeed, got %v", err)
	}
	if !res.SkippedDownload || res.Build != 15 || res.AttemptID != "att-spare" {
		t.Fatalf("unexpected StageResult: %+v", res)
	}
	if invoked {
		t.Fatal("expected download hooks not to be called when spare-slot shortcut triggers")
	}
	if _, err := os.Stat(flagPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected updating flag not to be written on spare-slot shortcut, stat err=%v", err)
	}
}

func TestExecuteReboot_OutsideWindow(t *testing.T) {
	t.Parallel()

	called := false
	err := ExecuteReboot(context.Background(), StagedUpdate{
		AttemptID:       "att-win",
		Build:           12,
		Floor:           10,
		SpareBuild:      intPtr(12),
		RebootWindowUtc: &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
	}, RebootHooks{
		Now: func() time.Time { return utcTime(12, 0) },
		WaitMeasurementGap: func(ctx context.Context) error {
			called = true
			return nil
		},
		Reconfirm: func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error) {
			called = true
			return fleetprotocol.Directive{Action: fleetprotocol.Update, AttemptId: strPtr(attemptID)}, nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			called = true
			return nil
		},
	})
	if !errors.Is(err, ErrOutsideRebootWindow) {
		t.Fatalf("expected ErrOutsideRebootWindow, got %v", err)
	}
	if called {
		t.Fatal("expected no hooks to run outside reboot window")
	}
}

func TestExecuteReboot_ReconfirmReturnsNoneDropsAttempt(t *testing.T) {
	t.Parallel()

	dropped := false
	rebooted := false

	err := ExecuteReboot(context.Background(), StagedUpdate{
		AttemptID:       "att-drop",
		Build:           12,
		Floor:           10,
		SpareBuild:      intPtr(12),
		RebootWindowUtc: &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
	}, RebootHooks{
		Now:                func() time.Time { return utcTime(1, 30) },
		WaitMeasurementGap: func(ctx context.Context) error { return nil },
		Reconfirm: func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error) {
			if attemptID != "att-drop" {
				t.Errorf("unexpected attemptID %q", attemptID)
			}
			return fleetprotocol.Directive{Action: fleetprotocol.None}, nil
		},
		OnDrop: func() error {
			dropped = true
			return nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			rebooted = true
			return nil
		},
	})
	if !errors.Is(err, ErrReconfirmDropped) {
		t.Fatalf("expected ErrReconfirmDropped, got %v", err)
	}
	if !dropped {
		t.Fatal("expected OnDrop to be called when server returns none")
	}
	if rebooted {
		t.Fatal("must not reboot when reconfirm returns none")
	}
}

func TestExecuteReboot_ReconfirmDifferentAttemptDropsAttempt(t *testing.T) {
	t.Parallel()

	dropped := false
	rebooted := false

	err := ExecuteReboot(context.Background(), StagedUpdate{
		AttemptID:  "att-old",
		Build:      12,
		Floor:      10,
		SpareBuild: intPtr(12),
	}, RebootHooks{
		Now: func() time.Time { return utcTime(2, 0) },
		Reconfirm: func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error) {
			return fleetprotocol.Directive{
				Action:    fleetprotocol.Update,
				AttemptId: strPtr("att-new"),
			}, nil
		},
		OnDrop: func() error {
			dropped = true
			return nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			rebooted = true
			return nil
		},
	})
	if !errors.Is(err, ErrReconfirmDropped) {
		t.Fatalf("expected ErrReconfirmDropped, got %v", err)
	}
	if !dropped {
		t.Fatal("expected OnDrop to be called when attempt_id changed")
	}
	if rebooted {
		t.Fatal("must not reboot when attempt_id changed")
	}
}

func TestExecuteReboot_SpareSlotShortcutRebootsSpare(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	var steps []string
	var gotBin string
	var gotArgs []string

	// End-to-end spare-slot shortcut: DownloadAndStage skips download, then
	// ExecuteReboot verifies window, gap, reconfirm, floor, and invokes reboot --spare.
	offer := Offer{
		AttemptID:  "att-shortcut",
		Floor:      10,
		SpareBuild: intPtr(14),
		Release: fleetprotocol.ReleaseOffer{
			Build:     14,
			SizeBytes: 1024,
			Version:   "1.4.0",
		},
	}

	stageRes, err := DownloadAndStage(context.Background(), offer, DownloadHooks{
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			t.Fatal("unexpected download when spare slot already matches")
			return nil
		},
	})
	if err != nil {
		t.Fatalf("DownloadAndStage failed: %v", err)
	}
	if !stageRes.SkippedDownload {
		t.Fatal("expected SkippedDownload=true")
	}

	err = ExecuteReboot(context.Background(), StagedUpdate{
		AttemptID:       stageRes.AttemptID,
		Build:           stageRes.Build,
		Floor:           offer.Floor,
		SpareBuild:      offer.SpareBuild,
		RebootWindowUtc: &fleetprotocol.RebootWindowUtc{Start: "23:00", End: "05:00"},
	}, RebootHooks{
		Now: func() time.Time { return utcTime(23, 30) },
		WaitMeasurementGap: func(ctx context.Context) error {
			mu.Lock()
			steps = append(steps, "wait_gap")
			mu.Unlock()
			return nil
		},
		Reconfirm: func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error) {
			mu.Lock()
			steps = append(steps, "reconfirm")
			mu.Unlock()
			return fleetprotocol.Directive{
				Action:    fleetprotocol.Rollback,
				AttemptId: strPtr(attemptID),
				Release: &fleetprotocol.ReleaseOffer{
					Build:   14,
					Version: "1.4.0",
				},
			}, nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			mu.Lock()
			steps = append(steps, "reboot")
			gotBin = name
			gotArgs = append([]string(nil), args...)
			mu.Unlock()
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ExecuteReboot failed: %v", err)
	}

	wantSteps := []string{"wait_gap", "reconfirm", "reboot"}
	if !reflect.DeepEqual(steps, wantSteps) {
		t.Fatalf("steps = %v, want %v", steps, wantSteps)
	}
	if gotBin != DefaultRugixCtrlBin {
		t.Fatalf("bin = %q, want %q", gotBin, DefaultRugixCtrlBin)
	}
	wantArgs := []string{"system", "reboot", "--spare"}
	if !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Fatalf("args = %v, want %v", gotArgs, wantArgs)
	}
}

func TestExecuteReboot_RejectsUnverifiedSpareSlot(t *testing.T) {
	t.Parallel()

	rebooted := false
	err := ExecuteReboot(context.Background(), StagedUpdate{
		AttemptID:  "att-mismatch",
		Build:      14,
		Floor:      10,
		SpareBuild: intPtr(13),
	}, RebootHooks{
		Now: func() time.Time { return utcTime(2, 0) },
		Reconfirm: func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error) {
			return fleetprotocol.Directive{
				Action:    fleetprotocol.Update,
				AttemptId: strPtr(attemptID),
			}, nil
		},
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			rebooted = true
			return nil
		},
	})
	if !errors.Is(err, ErrSpareSlotMismatch) {
		t.Fatalf("expected ErrSpareSlotMismatch, got %v", err)
	}
	if rebooted {
		t.Fatal("must not reboot when spare slot does not match staged build")
	}
}
