package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/client"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/health"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/state"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/trial"
	"github.com/malewis5/big-apple-connect-box/apps/fleet-agent/internal/updater"
	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

const (
	DefaultBaseURL         = "https://checkin.bigappleconnect.com"
	DefaultStateDir        = "/var/lib/bac-fleet"
	DefaultLocalGateScript = "/usr/libexec/bac/local-gate-check"

	DefaultCheckinInterval = 5 * time.Minute
	DefaultEnrollRetry     = 30 * time.Second
	DefaultRetiredPoll     = 5 * time.Minute
	DefaultErrorBackoff    = 15 * time.Second
	MaxErrorBackoff        = 5 * time.Minute
)

// Config configures the fleet-agent daemon and allows dependency injection for tests.
type Config struct {
	BaseURL          string
	StateDir         string
	ReleasePath      string
	FloorPath        string
	UpdatingFlagPath string
	UpdateLockPath   string
	TrialFlagPath    string
	TimeSyncPath     string
	LocalGateScript  string
	RugixCtrlBin     string
	Version          string

	DefaultCheckinInterval time.Duration
	EnrollRetryInterval    time.Duration
	RetiredPollInterval    time.Duration
	TrialWindow            time.Duration
	TrialPollInterval      time.Duration
	LockWaitMax            time.Duration
	InstallTimeout         time.Duration

	HTTPClient *http.Client
	Logger     *slog.Logger

	// Optional hooks for testing (default to real OS/Rugix implementations).
	Now                func() time.Time
	Sleep              func(ctx context.Context, d time.Duration) error
	IsTimeSynced       func() bool
	IsTrialActive      func() bool
	DetectSlot         func(ctx context.Context) (fleetprotocol.Slot, bool, error)
	CollectHealth      func(ctx context.Context) (fleetprotocol.HealthSnapshot, error)
	CollectUnits       func(ctx context.Context) ([]fleetprotocol.UnitStatus, error)
	CheckLocalGate     func(ctx context.Context) (trial.GateResult, error)
	Commit             func(ctx context.Context) error
	Reboot             func(ctx context.Context) error
	RunUpdaterCommand  updater.CommandRunner
	WaitUpdateLock     func(ctx context.Context, lockPath string, maxWait time.Duration) error
	WaitSpeedTestIdle  func(ctx context.Context) error
	WaitMeasurementGap func(ctx context.Context) error
}

// Daemon coordinates state, JWS API client, health collection, updates, and trial verification.
type Daemon struct {
	cfg        Config
	store      *state.Store
	client     *client.Client
	log        *slog.Logger
	retiredLog bool
}

// New initializes a Daemon, opening the state store and creating the JWS HTTP client.
func New(cfg Config) (*Daemon, error) {
	if cfg.BaseURL == "" {
		cfg.BaseURL = DefaultBaseURL
	}
	if cfg.StateDir == "" {
		cfg.StateDir = DefaultStateDir
	}
	if cfg.ReleasePath == "" {
		cfg.ReleasePath = health.DefaultReleasePath
	}
	if cfg.FloorPath == "" {
		cfg.FloorPath = health.DefaultFloorPath
	}
	if cfg.UpdatingFlagPath == "" {
		cfg.UpdatingFlagPath = updater.DefaultUpdatingFlagPath
	}
	if cfg.UpdateLockPath == "" {
		cfg.UpdateLockPath = updater.DefaultUpdateLockPath
	}
	if cfg.TrialFlagPath == "" {
		cfg.TrialFlagPath = trial.DefaultTrialFlagPath
	}
	if cfg.TimeSyncPath == "" {
		cfg.TimeSyncPath = trial.DefaultTimeSyncPath
	}
	if cfg.LocalGateScript == "" {
		cfg.LocalGateScript = DefaultLocalGateScript
	}
	if cfg.RugixCtrlBin == "" {
		cfg.RugixCtrlBin = updater.DefaultRugixCtrlBin
	}
	if cfg.DefaultCheckinInterval <= 0 {
		cfg.DefaultCheckinInterval = DefaultCheckinInterval
	}
	if cfg.EnrollRetryInterval <= 0 {
		cfg.EnrollRetryInterval = DefaultEnrollRetry
	}
	if cfg.RetiredPollInterval <= 0 {
		cfg.RetiredPollInterval = DefaultRetiredPoll
	}
	if cfg.TrialWindow <= 0 {
		cfg.TrialWindow = trial.DefaultTrialWindow
	}
	if cfg.TrialPollInterval <= 0 {
		cfg.TrialPollInterval = trial.DefaultPollInterval
	}
	if cfg.LockWaitMax <= 0 {
		cfg.LockWaitMax = updater.DefaultLockWaitMax
	}
	if cfg.InstallTimeout <= 0 {
		cfg.InstallTimeout = updater.DefaultInstallTimeout
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Sleep == nil {
		cfg.Sleep = defaultSleep
	}
	if cfg.IsTimeSynced == nil {
		path := cfg.TimeSyncPath
		cfg.IsTimeSynced = func() bool { return trial.IsTimeSynced(path) }
	}
	if cfg.IsTrialActive == nil {
		path := cfg.TrialFlagPath
		cfg.IsTrialActive = func() bool { return trial.IsTrialActive(path) }
	}
	if cfg.WaitUpdateLock == nil {
		cfg.WaitUpdateLock = updater.WaitForUpdateLockRelease
	}

	store, err := state.Open(cfg.StateDir)
	if err != nil {
		return nil, fmt.Errorf("open state store: %w", err)
	}

	apiClient, err := client.New(client.Config{
		BaseURL:    cfg.BaseURL,
		PrivateKey: store.PrivateKey(),
		Version:    cfg.Version,
		HTTPClient: cfg.HTTPClient,
		Now:        cfg.Now,
	})
	if err != nil {
		return nil, fmt.Errorf("create fleet client: %w", err)
	}

	d := &Daemon{
		cfg:    cfg,
		store:  store,
		client: apiClient,
		log:    cfg.Logger,
	}

	if d.cfg.DetectSlot == nil {
		d.cfg.DetectSlot = d.defaultDetectSlot
	}
	if d.cfg.CollectHealth == nil {
		d.cfg.CollectHealth = func(ctx context.Context) (fleetprotocol.HealthSnapshot, error) {
			return health.CollectHealth(ctx, health.Config{DataDir: d.cfg.StateDir})
		}
	}
	if d.cfg.CollectUnits == nil {
		d.cfg.CollectUnits = func(ctx context.Context) ([]fleetprotocol.UnitStatus, error) {
			return health.CollectUnits(ctx, health.ExecRunner{}, health.DefaultMonitoredUnits)
		}
	}
	if d.cfg.CheckLocalGate == nil {
		d.cfg.CheckLocalGate = d.defaultCheckLocalGate
	}
	if d.cfg.Commit == nil {
		d.cfg.Commit = d.defaultCommit
	}
	if d.cfg.Reboot == nil {
		d.cfg.Reboot = d.defaultReboot
	}

	return d, nil
}

// Store returns the daemon's underlying state store.
func (d *Daemon) Store() *state.Store {
	return d.store
}

// Client returns the daemon's underlying fleet HTTP client.
func (d *Daemon) Client() *client.Client {
	return d.client
}

// Run executes the full fleet-agent daemon lifecycle until ctx is canceled or a
// reboot is triggered.
func (d *Daemon) Run(ctx context.Context) error {
	if err := d.recoverUpdateLock(ctx); err != nil {
		return err
	}

	rel, floor, err := d.readReleaseAndFloor()
	if err != nil {
		return err
	}

	activeSlot, slotCommitted, err := d.cfg.DetectSlot(ctx)
	if err != nil {
		return fmt.Errorf("detect active slot: %w", err)
	}

	// Uncommitted trial boot: run trial verification before entering normal loop.
	if !slotCommitted || d.cfg.IsTrialActive() {
		committed, err := d.runTrialBoot(ctx, rel, floor, activeSlot)
		if err != nil {
			return err
		}
		if !committed {
			// Revert reboot was triggered; exit cleanly while OS reboots.
			return nil
		}
		slotCommitted = true
		if _, newFloor, err := d.readReleaseAndFloor(); err == nil {
			floor = newFloor
		}
	} else {
		// Committed boot: check whether we reverted from a prior uncommitted trial.
		if err := d.handlePostRevertIfNeeded(ctx, rel, floor, activeSlot); err != nil {
			return err
		}
	}

	errBackoff := DefaultErrorBackoff
	for {
		if err := ctx.Err(); err != nil {
			return err
		}

		if !d.cfg.IsTimeSynced() {
			if err := d.cfg.Sleep(ctx, d.cfg.TrialPollInterval); err != nil {
				return err
			}
			continue
		}

		snap := d.store.Snapshot()
		if !snap.Enrolled {
			wait, err := d.stepEnroll(ctx, rel)
			if err != nil {
				return err
			}
			if wait > 0 {
				if err := d.cfg.Sleep(ctx, wait); err != nil {
					return err
				}
			}
			continue
		}

		rebooted, wait, err := d.stepCheckin(ctx, rel, floor, activeSlot, slotCommitted)
		if err != nil {
			d.log.Warn("check-in step failed", "error", err)
			if sleepErr := d.cfg.Sleep(ctx, errBackoff); sleepErr != nil {
				return sleepErr
			}
			errBackoff = minDuration(errBackoff*2, MaxErrorBackoff)
			continue
		}
		errBackoff = DefaultErrorBackoff
		if rebooted {
			return nil
		}
		if wait > 0 {
			if err := d.cfg.Sleep(ctx, wait); err != nil {
				return err
			}
		}
	}
}

func (d *Daemon) recoverUpdateLock(ctx context.Context) error {
	if _, err := os.Stat(d.cfg.UpdatingFlagPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat updating flag: %w", err)
	}
	d.log.Info("recovering stale updating flag; waiting for rugix update-lock release")
	lockErr := d.cfg.WaitUpdateLock(ctx, d.cfg.UpdateLockPath, d.cfg.LockWaitMax)
	if lockErr == nil || errors.Is(lockErr, updater.ErrLockWaitTimeout) {
		if err := os.Remove(d.cfg.UpdatingFlagPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("remove stale updating flag: %w", err)
		}
		return nil
	}
	return lockErr
}

func (d *Daemon) readReleaseAndFloor() (health.ReleaseInfo, int, error) {
	rel, err := health.ReadReleaseInfo(d.cfg.ReleasePath)
	if err != nil {
		return health.ReleaseInfo{}, 0, fmt.Errorf("read release info: %w", err)
	}
	floor, err := health.ReadFloor(d.cfg.FloorPath)
	if err != nil {
		return health.ReleaseInfo{}, 0, fmt.Errorf("read floor: %w", err)
	}
	if rel.Floor > floor {
		floor = rel.Floor
	}
	return rel, floor, nil
}

func (d *Daemon) runTrialBoot(ctx context.Context, rel health.ReleaseInfo, floor int, activeSlot fleetprotocol.Slot) (bool, error) {
	snap := d.store.Snapshot()
	d.log.Info("starting uncommitted trial verification", "build", rel.Build, "attempt_id", snap.TrialAttemptID)

	res, err := trial.RunTrial(ctx, trial.Config{
		Window:         d.cfg.TrialWindow,
		PollInterval:   d.cfg.TrialPollInterval,
		CheckLocalGate: d.cfg.CheckLocalGate,
		IsTimeSynced:   d.cfg.IsTimeSynced,
		Checkin: func(ctx context.Context) error {
			req, err := d.buildCheckinRequest(ctx, rel, floor, activeSlot, false, fleetprotocol.UpdateStateTrial, snap.TrialAttemptID, nil)
			if err != nil {
				return err
			}
			_, err = d.client.Checkin(ctx, req)
			return err
		},
		Commit: d.cfg.Commit,
		OnBeforeReboot: func(ctx context.Context, outcome trial.TrialOutcome) error {
			fk := trial.FailureKindFromOutcome(outcome)
			return d.store.Update(func(st *state.State) {
				st.TrialFailureKind = string(fk)
			})
		},
		Reboot: d.cfg.Reboot,
		Now:    d.cfg.Now,
		Sleep:  d.cfg.Sleep,
	})
	if err != nil {
		return false, err
	}

	if res.Outcome == trial.Committed {
		nowMs := d.cfg.Now().UnixMilli()
		if err := d.store.Update(func(st *state.State) {
			// Update VerifiedSpareBuild = TrialPreBuild ONLY after commit succeeds.
			if st.TrialPreBuild > 0 {
				pre := st.TrialPreBuild
				st.VerifiedSpareBuild = &pre
			}
			if st.TrialAttemptID != "" {
				st.PendingReport = &fleetprotocol.AttemptEvent{
					AttemptId:   st.TrialAttemptID,
					Build:       rel.Build,
					State:       fleetprotocol.AttemptEventStateCommitted,
					TimestampMs: nowMs,
				}
			}
			st.TrialAttemptID = ""
			st.TrialBuild = 0
			st.TrialPreBuild = 0
			st.TrialFailureKind = ""
			st.StagedAttemptID = ""
			st.StagedBuild = 0
			delete(st.InconclusiveCounts, rel.Build)
		}); err != nil {
			return false, fmt.Errorf("persist committed trial state: %w", err)
		}
		d.log.Info("trial committed", "build", rel.Build)
		return true, nil
	}

	d.log.Warn("trial reverted", "outcome", res.Outcome)
	return false, nil
}

func (d *Daemon) handlePostRevertIfNeeded(ctx context.Context, rel health.ReleaseInfo, floor int, activeSlot fleetprotocol.Slot) error {
	snap := d.store.Snapshot()
	if snap.TrialAttemptID == "" || snap.TrialBuild == 0 || snap.TrialBuild == rel.Build {
		return nil
	}

	// Probe whether the old slot can reach the control plane so ClassifyPostRevert
	// can distinguish checkin_failed_on_new from offline inconclusive retries.
	oldSlotCanCheckin := false
	if d.cfg.IsTimeSynced() {
		if req, err := d.buildCheckinRequest(ctx, rel, floor, activeSlot, true, fleetprotocol.UpdateStateIdle, "", nil); err == nil {
			_, err = d.client.Checkin(ctx, req)
			var apiErr *client.APIError
			if err == nil || errors.As(err, &apiErr) {
				oldSlotCanCheckin = true
			}
		}
	}

	decision := trial.ClassifyPostRevert(
		trial.RevertState{
			Failure:                   trial.FailureKind(snap.TrialFailureKind),
			PriorInconclusiveAttempts: snap.InconclusiveCounts[snap.TrialBuild],
		},
		oldSlotCanCheckin,
		trial.DefaultMaxRetries,
	)

	evState := mapAttemptState(decision.EventState)
	var reasonPtr *string
	if decision.Reason != "" {
		r := decision.Reason
		reasonPtr = &r
	}
	ev := &fleetprotocol.AttemptEvent{
		AttemptId:   snap.TrialAttemptID,
		Build:       snap.TrialBuild,
		State:       evState,
		TimestampMs: d.cfg.Now().UnixMilli(),
		Reason:      reasonPtr,
	}

	if err := d.store.Update(func(st *state.State) {
		st.PendingReport = ev
		st.InconclusiveCounts[snap.TrialBuild] = decision.NextInconclusiveAttempts
		st.TrialAttemptID = ""
		st.TrialBuild = 0
		st.TrialPreBuild = 0
		st.TrialFailureKind = ""
		st.StagedAttemptID = ""
		st.StagedBuild = 0
	}); err != nil {
		return fmt.Errorf("persist post-revert state: %w", err)
	}

	d.log.Warn("classified post-revert trial",
		"attempt_id", ev.AttemptId,
		"build", ev.Build,
		"state", ev.State,
		"reason", decision.Reason,
		"should_retry", decision.ShouldRetry,
	)

	if decision.ShouldRetry && decision.Backoff > 0 {
		if err := d.cfg.Sleep(ctx, decision.Backoff); err != nil {
			return err
		}
	}
	return nil
}

func (d *Daemon) stepEnroll(ctx context.Context, rel health.ReleaseInfo) (time.Duration, error) {
	ver := rel.Version
	resp, err := d.client.Enroll(ctx, fleetprotocol.EnrollRequest{
		Board:   rel.Board,
		Build:   rel.Build,
		Version: &ver,
	})
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) {
			switch apiErr.Code {
			case "retired":
				if !d.retiredLog {
					d.log.Info("device is retired; polling quietly")
					d.retiredLog = true
				}
				return d.cfg.RetiredPollInterval, nil
			case "pending", "enrollment_closed", "rejected":
				d.retiredLog = false
				d.log.Info("enrollment not yet active", "code", apiErr.Code)
				if apiErr.RetryAfterS != nil && *apiErr.RetryAfterS > 0 {
					return time.Duration(*apiErr.RetryAfterS) * time.Second, nil
				}
				return d.cfg.EnrollRetryInterval, nil
			}
		}
		d.log.Warn("enroll request failed", "error", err)
		return d.cfg.EnrollRetryInterval, nil
	}

	d.retiredLog = false
	switch resp.Status {
	case fleetprotocol.Active:
		if err := d.store.Update(func(st *state.State) {
			st.Enrolled = true
		}); err != nil {
			return 0, fmt.Errorf("persist enrolled state: %w", err)
		}
		d.log.Info("device enrolled and active", "device_id", resp.DeviceId, "fingerprint", resp.Fingerprint)
		return 0, nil
	case fleetprotocol.Pending:
		if resp.RetryAfterS != nil && *resp.RetryAfterS > 0 {
			return time.Duration(*resp.RetryAfterS) * time.Second, nil
		}
		return d.cfg.EnrollRetryInterval, nil
	case fleetprotocol.Rejected:
		d.log.Info("enrollment rejected; backing off")
		return d.cfg.EnrollRetryInterval, nil
	default:
		return d.cfg.EnrollRetryInterval, nil
	}
}

func (d *Daemon) stepCheckin(ctx context.Context, rel health.ReleaseInfo, floor int, activeSlot fleetprotocol.Slot, slotCommitted bool) (bool, time.Duration, error) {
	snap := d.store.Snapshot()
	updateState := fleetprotocol.UpdateStateIdle
	attemptID := ""
	if snap.StagedAttemptID != "" {
		updateState = fleetprotocol.UpdateStateStaged
		attemptID = snap.StagedAttemptID
	}

	req, err := d.buildCheckinRequest(ctx, rel, floor, activeSlot, slotCommitted, updateState, attemptID, snap.PendingReport)
	if err != nil {
		return false, 0, err
	}

	resp, err := d.client.Checkin(ctx, req)
	if err != nil {
		var apiErr *client.APIError
		if errors.As(err, &apiErr) {
			switch apiErr.Code {
			case "retired":
				// Retired boxes stay quiet and keep polling without re-enrolling so Reactivate can revive them.
				if !d.retiredLog {
					d.log.Info("device is retired; polling quietly")
					d.retiredLog = true
				}
				return false, d.cfg.RetiredPollInterval, nil
			case "rejected", "pending":
				d.retiredLog = false
				if err := d.store.Update(func(st *state.State) {
					st.Enrolled = false
				}); err != nil {
					return false, 0, err
				}
				wait := d.cfg.EnrollRetryInterval
				if apiErr.RetryAfterS != nil && *apiErr.RetryAfterS > 0 {
					wait = time.Duration(*apiErr.RetryAfterS) * time.Second
				}
				return false, wait, nil
			}
		}
		return false, 0, err
	}

	d.retiredLog = false
	interval := time.Duration(resp.CheckinIntervalS) * time.Second
	if interval <= 0 {
		interval = d.cfg.DefaultCheckinInterval
	}

	if err := d.store.Update(func(st *state.State) {
		st.PendingReport = nil
		st.CheckinIntervalS = resp.CheckinIntervalS
		if resp.Directive.Action == fleetprotocol.None {
			st.StagedAttemptID = ""
			st.StagedBuild = 0
		}
	}); err != nil {
		return false, 0, fmt.Errorf("persist checkin state: %w", err)
	}

	if resp.Directive.Action == fleetprotocol.Update || resp.Directive.Action == fleetprotocol.Rollback {
		rebooted, err := d.handleDirective(ctx, resp.Directive, rel, floor, activeSlot, slotCommitted)
		if err != nil {
			return false, interval, err
		}
		if rebooted {
			return true, 0, nil
		}
	}

	return false, interval, nil
}

func (d *Daemon) handleDirective(ctx context.Context, dir fleetprotocol.Directive, rel health.ReleaseInfo, floor int, activeSlot fleetprotocol.Slot, slotCommitted bool) (bool, error) {
	if dir.AttemptId == nil || *dir.AttemptId == "" || dir.Release == nil {
		return false, nil
	}
	attemptID := *dir.AttemptId
	snap := d.store.Snapshot()

	// Download and stage unless already staged for this exact attempt and spare build matches.
	if snap.StagedAttemptID != attemptID || !updater.SpareSlotMatches(snap.VerifiedSpareBuild, dir.Release.Build, floor) {
		offer := updater.Offer{
			AttemptID:  attemptID,
			Release:    *dir.Release,
			Floor:      floor,
			SpareBuild: snap.VerifiedSpareBuild,
		}
		stageRes, err := updater.DownloadAndStage(ctx, offer, updater.DownloadHooks{
			UpdatingFlagPath:  d.cfg.UpdatingFlagPath,
			UpdateLockPath:    d.cfg.UpdateLockPath,
			InstallTimeout:    d.cfg.InstallTimeout,
			LockWaitMax:       d.cfg.LockWaitMax,
			RugixCtrlBin:      d.cfg.RugixCtrlBin,
			WaitSpeedTestIdle: d.cfg.WaitSpeedTestIdle,
			ClearSpareSlot:    d.store.ClearSpareBuild,
			RecordSpareSlot: func(build int) error {
				return d.store.Update(func(st *state.State) {
					b := build
					st.VerifiedSpareBuild = &b
				})
			},
			RunCommand:     d.cfg.RunUpdaterCommand,
			WaitUpdateLock: d.cfg.WaitUpdateLock,
		})
		if err != nil {
			reason := classifyDownloadErrorReason(err)
			_ = d.store.Update(func(st *state.State) {
				st.PendingReport = &fleetprotocol.AttemptEvent{
					AttemptId:   attemptID,
					Build:       dir.Release.Build,
					State:       fleetprotocol.AttemptEventStateFailed,
					TimestampMs: d.cfg.Now().UnixMilli(),
					Reason:      &reason,
				}
			})
			return false, err
		}

		if err := d.store.Update(func(st *state.State) {
			st.StagedAttemptID = stageRes.AttemptID
			st.StagedBuild = stageRes.Build
		}); err != nil {
			return false, fmt.Errorf("persist staged state: %w", err)
		}
	}

	snap = d.store.Snapshot()
	staged := updater.StagedUpdate{
		AttemptID:       attemptID,
		Build:           dir.Release.Build,
		Floor:           floor,
		SpareBuild:      snap.VerifiedSpareBuild,
		RebootWindowUtc: dir.RebootWindowUtc,
	}

	err := updater.ExecuteReboot(ctx, staged, updater.RebootHooks{
		Now:                d.cfg.Now,
		WaitMeasurementGap: d.cfg.WaitMeasurementGap,
		Reconfirm: func(ctx context.Context, attID string) (fleetprotocol.Directive, error) {
			stagedEv := &fleetprotocol.AttemptEvent{
				AttemptId:   attID,
				Build:       dir.Release.Build,
				State:       fleetprotocol.AttemptEventStateStaged,
				TimestampMs: d.cfg.Now().UnixMilli(),
			}
			req, err := d.buildCheckinRequest(ctx, rel, floor, activeSlot, slotCommitted, fleetprotocol.UpdateStateStaged, attID, stagedEv)
			if err != nil {
				return fleetprotocol.Directive{}, err
			}
			resp, err := d.client.Checkin(ctx, req)
			if err != nil {
				return fleetprotocol.Directive{}, err
			}
			return resp.Directive, nil
		},
		OnDrop: func() error {
			return d.store.Update(func(st *state.State) {
				st.StagedAttemptID = ""
				st.StagedBuild = 0
			})
		},
		RugixCtrlBin: d.cfg.RugixCtrlBin,
		RunCommand: func(ctx context.Context, name string, args ...string) error {
			// Persist trial metadata right before invoking rugix-ctrl system reboot --spare.
			if err := d.store.Update(func(st *state.State) {
				st.TrialAttemptID = attemptID
				st.TrialBuild = dir.Release.Build
				st.TrialPreBuild = rel.Build
				st.TrialFailureKind = ""
			}); err != nil {
				return fmt.Errorf("persist pre-reboot trial state: %w", err)
			}
			if d.cfg.RunUpdaterCommand != nil {
				return d.cfg.RunUpdaterCommand(ctx, name, args...)
			}
			return defaultRunCommand(ctx, name, args...)
		},
	})
	if err != nil {
		if errors.Is(err, updater.ErrOutsideRebootWindow) || errors.Is(err, updater.ErrReconfirmDropped) {
			return false, nil
		}
		return false, err
	}
	return true, nil
}

func (d *Daemon) buildCheckinRequest(
	ctx context.Context,
	rel health.ReleaseInfo,
	floor int,
	activeSlot fleetprotocol.Slot,
	slotCommitted bool,
	updateState fleetprotocol.UpdateState,
	attemptID string,
	event *fleetprotocol.AttemptEvent,
) (fleetprotocol.CheckinRequest, error) {
	hSnap, err := d.cfg.CollectHealth(ctx)
	if err != nil {
		return fleetprotocol.CheckinRequest{}, fmt.Errorf("collect health: %w", err)
	}
	units, err := d.cfg.CollectUnits(ctx)
	if err != nil {
		return fleetprotocol.CheckinRequest{}, fmt.Errorf("collect units: %w", err)
	}
	snap := d.store.Snapshot()

	var attemptPtr *string
	if attemptID != "" {
		a := attemptID
		attemptPtr = &a
	}

	return fleetprotocol.CheckinRequest{
		Board:          rel.Board,
		Build:          rel.Build,
		Version:        rel.Version,
		ActiveSlot:     activeSlot,
		SlotCommitted:  slotCommitted,
		CommittedFloor: floor,
		UpdateState:    updateState,
		AttemptId:      attemptPtr,
		SpareBuild:     snap.VerifiedSpareBuild,
		Health:         hSnap,
		Units:          units,
		AttemptEvent:   event,
	}, nil
}

func mapAttemptState(s trial.AttemptState) fleetprotocol.AttemptEventState {
	switch s {
	case trial.StateRolledBack:
		return fleetprotocol.AttemptEventStateRolledBack
	case trial.StateInconclusive:
		return fleetprotocol.AttemptEventStateInconclusive
	default:
		return fleetprotocol.AttemptEventStateRolledBack
	}
}

func classifyDownloadErrorReason(err error) string {
	if errors.Is(err, updater.ErrBelowFloor) {
		return "below_floor"
	}
	return "download_failed"
}

func (d *Daemon) defaultDetectSlot(ctx context.Context) (fleetprotocol.Slot, bool, error) {
	out, err := exec.CommandContext(ctx, d.cfg.RugixCtrlBin, "system", "info", "--json").Output()
	if err != nil {
		// Fallback when rugix-ctrl is unavailable (e.g. non-Rugix dev environment).
		return fleetprotocol.A, !d.cfg.IsTrialActive(), nil
	}
	var parsed struct {
		Boot struct {
			ActiveGroup  string `json:"activeGroup"`
			DefaultGroup string `json:"defaultGroup"`
		} `json:"boot"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		return fleetprotocol.A, !d.cfg.IsTrialActive(), nil
	}
	slot := fleetprotocol.A
	if strings.EqualFold(parsed.Boot.ActiveGroup, "b") {
		slot = fleetprotocol.B
	}
	committed := !d.cfg.IsTrialActive()
	if parsed.Boot.ActiveGroup != "" && parsed.Boot.DefaultGroup != "" {
		committed = strings.EqualFold(parsed.Boot.ActiveGroup, parsed.Boot.DefaultGroup) && !d.cfg.IsTrialActive()
	}
	return slot, committed, nil
}

func (d *Daemon) defaultCheckLocalGate(ctx context.Context) (trial.GateResult, error) {
	cmd := exec.CommandContext(ctx, d.cfg.LocalGateScript, "--dry-run")
	err := cmd.Run()
	if err == nil {
		return trial.GatePassed, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) && exitErr.ExitCode() == 2 {
		return trial.GateWaiting, nil
	}
	return trial.GateFailed, err
}

func (d *Daemon) defaultCommit(ctx context.Context) error {
	cmd := exec.CommandContext(ctx, d.cfg.RugixCtrlBin, "system", "commit")
	out, err := cmd.CombinedOutput()
	if err == nil {
		return nil
	}
	msg := strings.ToLower(string(out))
	if strings.Contains(msg, "waiting") {
		return fmt.Errorf("%w: %s", trial.ErrCommitWaiting, strings.TrimSpace(string(out)))
	}
	return fmt.Errorf("%w: %s", trial.ErrGateFailed, strings.TrimSpace(string(out)))
}

func (d *Daemon) defaultReboot(ctx context.Context) error {
	return defaultRunCommand(ctx, d.cfg.RugixCtrlBin, "system", "reboot")
}

func defaultRunCommand(ctx context.Context, name string, args ...string) error {
	cmd := exec.CommandContext(ctx, name, args...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w (%s)", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func defaultSleep(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}
