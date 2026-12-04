package updater

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

const (
	// DefaultUpdatingFlagPath is the flag file written while a bundle download is
	// in progress so speed tests skip cleanly.
	DefaultUpdatingFlagPath = "/run/bac/download/updating"

	// DefaultUpdateLockPath is the flock file held by rugix-ctrl-daemon during an
	// active update install.
	DefaultUpdateLockPath = "/run/rugix/update-lock"

	// DefaultInstallTimeout is the client-side timeout for rugix-ctrl update install.
	DefaultInstallTimeout = 2 * time.Hour

	// DefaultLockWaitMax bounds waiting on /run/rugix/update-lock after an install
	// timeout or error (matching the 3-hour updating flag expiry).
	DefaultLockWaitMax = 3 * time.Hour

	// DefaultRugixCtrlBin is the default rugix-ctrl executable name.
	DefaultRugixCtrlBin = "rugix-ctrl"

	httpStallTimeoutSec = "60"
	httpMaxRetries      = "5"
)

var (
	// ErrBelowFloor is returned when an offered or staged build is below the
	// device's committed rollback floor.
	ErrBelowFloor = errors.New("updater: build is below committed floor")

	// ErrInvalidOffer is returned when an update offer is missing required fields.
	ErrInvalidOffer = errors.New("updater: invalid release offer")

	// ErrOutsideRebootWindow is returned when ExecuteReboot is called outside the
	// configured UTC reboot window.
	ErrOutsideRebootWindow = errors.New("updater: current time is outside reboot window")

	// ErrReconfirmDropped is returned when the pre-reboot check-in no longer offers
	// the staged attempt (e.g. directive is none or a different attempt_id).
	ErrReconfirmDropped = errors.New("updater: server no longer offers staged attempt")

	// ErrSpareSlotMismatch is returned when the verified spare-slot build does not
	// match the staged build prior to reboot --spare.
	ErrSpareSlotMismatch = errors.New("updater: spare slot build does not match staged build")

	// ErrLockWaitTimeout is returned when WaitForUpdateLockRelease exceeds maxWait.
	ErrLockWaitTimeout = errors.New("updater: timed out waiting for update lock release")
)

// CommandRunner runs an external command with context.
type CommandRunner func(ctx context.Context, name string, args ...string) error

// Offer describes an update or rollback offer to download and stage.
type Offer struct {
	AttemptID string
	Release   fleetprotocol.ReleaseOffer
	Floor     int
	// SpareBuild is the locally recorded verified spare-slot build, if any.
	SpareBuild *int
}

// StageResult reports the outcome of DownloadAndStage.
type StageResult struct {
	AttemptID       string
	Build           int
	SkippedDownload bool
}

// DownloadHooks supplies dependencies and configurable paths/timeouts for
// DownloadAndStage.
type DownloadHooks struct {
	// UpdatingFlagPath overrides DefaultUpdatingFlagPath.
	UpdatingFlagPath string
	// UpdateLockPath overrides DefaultUpdateLockPath.
	UpdateLockPath string
	// InstallTimeout overrides DefaultInstallTimeout.
	InstallTimeout time.Duration
	// LockWaitMax overrides DefaultLockWaitMax.
	LockWaitMax time.Duration
	// RugixCtrlBin overrides DefaultRugixCtrlBin.
	RugixCtrlBin string

	// WaitSpeedTestIdle waits for any active speed test to finish after the
	// updating flag has been written.
	WaitSpeedTestIdle func(ctx context.Context) error
	// ClearSpareSlot clears any locally recorded spare-slot build before invoking
	// rugix-ctrl update install.
	ClearSpareSlot func() error
	// RecordSpareSlot optionally records the newly staged build after install succeeds.
	RecordSpareSlot func(build int) error
	// RunCommand executes rugix-ctrl (defaults to exec.CommandContext).
	RunCommand CommandRunner
	// WaitUpdateLock overrides WaitForUpdateLockRelease (primarily for tests).
	WaitUpdateLock func(ctx context.Context, lockPath string, maxWait time.Duration) error
}

// StagedUpdate describes a staged update ready for reboot evaluation.
type StagedUpdate struct {
	AttemptID       string
	Build           int
	Floor           int
	SpareBuild      *int
	RebootWindowUtc *fleetprotocol.RebootWindowUtc
}

// RebootHooks supplies dependencies for ExecuteReboot.
type RebootHooks struct {
	// Now returns the current time (defaults to time.Now).
	Now func() time.Time
	// WaitMeasurementGap waits for a safe measurement gap (right after a ping
	// round and away from the next speed test).
	WaitMeasurementGap func(ctx context.Context) error
	// Reconfirm performs a fresh check-in and returns the server's current directive.
	Reconfirm func(ctx context.Context, attemptID string) (fleetprotocol.Directive, error)
	// OnDrop is invoked when Reconfirm returns none or a different attempt so the
	// caller can drop local staged state.
	OnDrop func() error
	// RugixCtrlBin overrides DefaultRugixCtrlBin.
	RugixCtrlBin string
	// RunCommand executes rugix-ctrl (defaults to exec.CommandContext).
	RunCommand CommandRunner
}

// SpareSlotMatches reports whether the locally recorded verified spare-slot
// build matches targetBuild and satisfies the committed floor.
func SpareSlotMatches(spareBuild *int, targetBuild, floor int) bool {
	return spareBuild != nil && *spareBuild == targetBuild && targetBuild >= floor
}

// IsWithinRebootWindow reports whether now (evaluated in UTC) falls within win.
// A nil window means rebooting is always allowed. Midnight-wrapping windows
// (e.g. 23:00 to 05:00) are supported using half-open [start, end) semantics.
// Malformed HH:MM strings return false.
func IsWithinRebootWindow(now time.Time, win *fleetprotocol.RebootWindowUtc) bool {
	if win == nil {
		return true
	}
	startMin, ok := parseHHMM(win.Start)
	if !ok {
		return false
	}
	endMin, ok := parseHHMM(win.End)
	if !ok {
		return false
	}
	if startMin == endMin {
		return true
	}

	utc := now.UTC()
	curMin := utc.Hour()*60 + utc.Minute()
	if startMin < endMin {
		return curMin >= startMin && curMin < endMin
	}
	// Midnight wrap-around (e.g. 23:00-05:00).
	return curMin >= startMin || curMin < endMin
}

func parseHHMM(s string) (int, bool) {
	if len(s) != 5 || s[2] != ':' {
		return 0, false
	}
	hour, err := strconv.Atoi(s[:2])
	if err != nil || hour < 0 || hour > 23 {
		return 0, false
	}
	minute, err := strconv.Atoi(s[3:])
	if err != nil || minute < 0 || minute > 59 {
		return 0, false
	}
	return hour*60 + minute, true
}

// DownloadAndStage validates the offer against the floor, takes the verified
// spare-slot shortcut when applicable, or downloads and stages the bundle via
// rugix-ctrl.
//
// Ordering invariants:
//  1. Reject offers below offer.Floor before any side effects.
//  2. If the verified spare slot already holds offer.Release.Build (>= floor),
//     skip download completely.
//  3. Write /run/bac/download/updating BEFORE calling WaitSpeedTestIdle.
//  4. Call ClearSpareSlot BEFORE invoking rugix-ctrl update install.
//  5. On install timeout or error, wait for /run/rugix/update-lock release
//     (bounded by LockWaitMax) before removing /run/bac/download/updating.
func DownloadAndStage(ctx context.Context, offer Offer, hooks DownloadHooks) (StageResult, error) {
	if offer.AttemptID == "" || offer.Release.Build <= 0 {
		return StageResult{}, ErrInvalidOffer
	}
	if offer.Release.Build < offer.Floor {
		return StageResult{}, fmt.Errorf("%w: offered build %d < floor %d", ErrBelowFloor, offer.Release.Build, offer.Floor)
	}

	if SpareSlotMatches(offer.SpareBuild, offer.Release.Build, offer.Floor) {
		return StageResult{
			AttemptID:       offer.AttemptID,
			Build:           offer.Release.Build,
			SkippedDownload: true,
		}, nil
	}

	if strings.TrimSpace(offer.Release.Url) == "" {
		return StageResult{}, fmt.Errorf("%w: empty download url", ErrInvalidOffer)
	}

	flagPath := hooks.UpdatingFlagPath
	if flagPath == "" {
		flagPath = DefaultUpdatingFlagPath
	}
	lockPath := hooks.UpdateLockPath
	if lockPath == "" {
		lockPath = DefaultUpdateLockPath
	}
	installTimeout := hooks.InstallTimeout
	if installTimeout <= 0 {
		installTimeout = DefaultInstallTimeout
	}
	lockWaitMax := hooks.LockWaitMax
	if lockWaitMax <= 0 {
		lockWaitMax = DefaultLockWaitMax
	}
	bin := hooks.RugixCtrlBin
	if bin == "" {
		bin = DefaultRugixCtrlBin
	}
	runCmd := hooks.RunCommand
	if runCmd == nil {
		runCmd = defaultRunCommand
	}
	waitLock := hooks.WaitUpdateLock
	if waitLock == nil {
		waitLock = WaitForUpdateLockRelease
	}

	if err := writeUpdatingFlag(flagPath, offer.AttemptID); err != nil {
		return StageResult{}, err
	}

	if hooks.WaitSpeedTestIdle != nil {
		if err := hooks.WaitSpeedTestIdle(ctx); err != nil {
			_ = removeUpdatingFlag(flagPath)
			return StageResult{}, fmt.Errorf("wait for speed test idle: %w", err)
		}
	}

	if hooks.ClearSpareSlot != nil {
		if err := hooks.ClearSpareSlot(); err != nil {
			_ = removeUpdatingFlag(flagPath)
			return StageResult{}, fmt.Errorf("clear spare slot: %w", err)
		}
	}

	installCtx, cancel := context.WithTimeout(ctx, installTimeout)
	defer cancel()

	installErr := runCmd(
		installCtx,
		bin,
		"update", "install",
		"--reboot", "no",
		"--http-stall-timeout", httpStallTimeoutSec,
		"--http-max-retries", httpMaxRetries,
		offer.Release.Url,
	)
	if installErr != nil {
		lockErr := waitLock(ctx, lockPath, lockWaitMax)
		// Remove the flag once the lock is released or after the 3h flag-expiry
		// bound. If the parent context was canceled early, leave the flag in place
		// so a restarted agent or the 3h mtime expiry keeps speed tests paused.
		if lockErr == nil || errors.Is(lockErr, ErrLockWaitTimeout) {
			_ = removeUpdatingFlag(flagPath)
		}
		return StageResult{}, fmt.Errorf("rugix-ctrl update install: %w", installErr)
	}

	if err := removeUpdatingFlag(flagPath); err != nil {
		return StageResult{}, err
	}

	if hooks.RecordSpareSlot != nil {
		if err := hooks.RecordSpareSlot(offer.Release.Build); err != nil {
			return StageResult{}, fmt.Errorf("record spare slot: %w", err)
		}
	}

	return StageResult{
		AttemptID:       offer.AttemptID,
		Build:           offer.Release.Build,
		SkippedDownload: false,
	}, nil
}

// ExecuteReboot enforces the UTC reboot window, waits for a safe measurement
// gap, re-confirms with the server that the same attempt is still offered,
// verifies the spare-slot build and floor, and invokes `rugix-ctrl system reboot --spare`.
func ExecuteReboot(ctx context.Context, staged StagedUpdate, hooks RebootHooks) error {
	nowFn := hooks.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	if !IsWithinRebootWindow(nowFn(), staged.RebootWindowUtc) {
		return ErrOutsideRebootWindow
	}

	if hooks.WaitMeasurementGap != nil {
		if err := hooks.WaitMeasurementGap(ctx); err != nil {
			return fmt.Errorf("wait for measurement gap: %w", err)
		}
	}

	if !IsWithinRebootWindow(nowFn(), staged.RebootWindowUtc) {
		return ErrOutsideRebootWindow
	}

	if hooks.Reconfirm == nil {
		return errors.New("updater: Reconfirm hook is required")
	}
	directive, err := hooks.Reconfirm(ctx, staged.AttemptID)
	if err != nil {
		return fmt.Errorf("pre-reboot reconfirm: %w", err)
	}

	if !directiveMatchesAttempt(directive, staged.AttemptID, staged.Build) {
		if hooks.OnDrop != nil {
			if dropErr := hooks.OnDrop(); dropErr != nil {
				return fmt.Errorf("%w (drop failed: %v)", ErrReconfirmDropped, dropErr)
			}
		}
		return ErrReconfirmDropped
	}

	if staged.Build < staged.Floor {
		return fmt.Errorf("%w: staged build %d < floor %d", ErrBelowFloor, staged.Build, staged.Floor)
	}
	if !SpareSlotMatches(staged.SpareBuild, staged.Build, staged.Floor) {
		return fmt.Errorf("%w: staged build %d", ErrSpareSlotMismatch, staged.Build)
	}

	bin := hooks.RugixCtrlBin
	if bin == "" {
		bin = DefaultRugixCtrlBin
	}
	runCmd := hooks.RunCommand
	if runCmd == nil {
		runCmd = defaultRunCommand
	}

	if err := runCmd(ctx, bin, "system", "reboot", "--spare"); err != nil {
		return fmt.Errorf("rugix-ctrl system reboot --spare: %w", err)
	}
	return nil
}

func directiveMatchesAttempt(d fleetprotocol.Directive, attemptID string, build int) bool {
	if d.Action != fleetprotocol.Update && d.Action != fleetprotocol.Rollback {
		return false
	}
	if d.AttemptId == nil || *d.AttemptId != attemptID {
		return false
	}
	if d.Release != nil && d.Release.Build != build {
		return false
	}
	return true
}

func writeUpdatingFlag(path, attemptID string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("create updating flag dir: %w", err)
	}
	if err := os.WriteFile(path, []byte(attemptID+"\n"), 0o644); err != nil {
		return fmt.Errorf("write updating flag %s: %w", path, err)
	}
	return nil
}

func removeUpdatingFlag(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove updating flag %s: %w", path, err)
	}
	return nil
}

func defaultRunCommand(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		trimmed := strings.TrimSpace(string(out))
		if trimmed != "" {
			return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, trimmed)
		}
		return fmt.Errorf("%s %s: %w", name, strings.Join(args, " "), err)
	}
	return nil
}
