// Package trial implements uncommitted OTA trial boot verification, local-gate
// polling, the 30-minute commit/revert window, inconclusive retry backoff, and
// post-revert rollback reason classification.
package trial

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"
)

// Exact protocol attempt event states returned by ClassifyPostRevert.
type AttemptState string

const (
	StateRolledBack   AttemptState = "rolled_back"
	StateInconclusive AttemptState = "inconclusive"
)

// Exact protocol rollback reason codes matching docs/ota-plan.md and the
// control-plane rollout evaluator (^[a-z0-9_]{1,64}$).
const (
	ReasonLocalCheckFailed             = "local_check_failed"
	ReasonCheckinFailedOnNew           = "checkin_failed_on_new"
	ReasonCheckinUnreachableMaxRetries = "checkin_unreachable_max_retries"
	ReasonTrialAbortedMaxRetries       = "trial_aborted_max_retries"
)

// Runtime paths and default timings from docs/ota-plan.md.
const (
	DefaultTimeSyncPath     = "/run/systemd/timesync/synchronized"
	DefaultTrialFlagPath    = "/run/bac/trial"
	DefaultTrialWindow      = 30 * time.Minute
	DefaultPollInterval     = 15 * time.Second
	DefaultMaxRetries       = 3
	DefaultRetryBaseBackoff = 5 * time.Minute
	DefaultRetryMaxBackoff  = 1 * time.Hour
)

// Sentinel errors returned by Config.Commit to distinguish transient pre-commit
// gate refusals from hard local-gate failures.
var (
	// ErrCommitWaiting indicates rugix-ctrl system commit was refused by the
	// root pre-commit hook because a local gate is transiently waiting (e.g. a
	// ping round is mid-run). RunTrial retries Commit within the trial window.
	ErrCommitWaiting = errors.New("trial: pre-commit gate waiting")

	// ErrGateFailed indicates the root pre-commit hook reported a hard local
	// gate failure. RunTrial triggers an immediate reboot.
	ErrGateFailed = errors.New("trial: local gate hard failure")
)

// GateResult classifies the result of polling the local-gate check script.
type GateResult int

const (
	// GateWaiting means local gates have not finished yet (first ping round not
	// completed or ping currently mid-run) and polling should continue within
	// the 30-minute trial window.
	GateWaiting GateResult = iota
	// GatePassed means all local gates succeeded.
	GatePassed
	// GateFailed means a hard failure occurred (self-check failed, build below
	// floor, timers inactive, or data partition not mounted).
	GateFailed
)

// String returns a human-readable label for a GateResult.
func (g GateResult) String() string {
	switch g {
	case GateWaiting:
		return "waiting"
	case GatePassed:
		return "passed"
	case GateFailed:
		return "failed"
	default:
		return fmt.Sprintf("GateResult(%d)", int(g))
	}
}

// TrialOutcome is the terminal outcome of RunTrial on an uncommitted trial boot.
type TrialOutcome string

const (
	// Committed means local gates passed, one signed check-in succeeded, and
	// rugix-ctrl system commit succeeded within the 30-minute trial window.
	Committed TrialOutcome = "committed"

	// LocalCheckFailed means a hard local-gate failure triggered an immediate
	// reboot back into the old slot.
	LocalCheckFailed TrialOutcome = "local_check_failed"

	// TrialTimedOutUnreachable means the 30-minute trial window expired without
	// committing (including when NTP sync never completed or check-in failed),
	// triggering a reboot back into the old slot.
	TrialTimedOutUnreachable TrialOutcome = "trial_timed_out_unreachable"
)

// FailureKind records why a trial ended before booting back into the old slot.
type FailureKind string

const (
	// FailureUnexpectedAbort indicates no terminal failure was recorded before
	// reverting (agent crash, boot hang, power cut, 45-min timer, or watchdog).
	FailureUnexpectedAbort FailureKind = ""

	// FailureLocalCheck indicates a hard local-gate failure during the trial.
	FailureLocalCheck FailureKind = "local_check_failed"

	// FailureTimedOutUnreachable indicates the 30-minute trial window expired
	// without a successful signed check-in (including NTP blocked).
	FailureTimedOutUnreachable FailureKind = "timed_out_unreachable"
)

// FailureKindFromOutcome maps a non-committed TrialOutcome to the FailureKind
// persisted for post-revert classification in the old slot.
func FailureKindFromOutcome(outcome TrialOutcome) FailureKind {
	switch outcome {
	case LocalCheckFailed:
		return FailureLocalCheck
	case TrialTimedOutUnreachable:
		return FailureTimedOutUnreachable
	default:
		return FailureUnexpectedAbort
	}
}

// Config configures RunTrial for an uncommitted trial boot.
type Config struct {
	// Window is the maximum duration to wait for local gates, signed check-in,
	// and commit before reverting. Defaults to DefaultTrialWindow (30m).
	Window time.Duration

	// PollInterval is the delay between polling iterations. Defaults to
	// DefaultPollInterval (15s).
	PollInterval time.Duration

	// CheckLocalGate polls the shared local-gate check script in dry-run mode.
	// Required.
	CheckLocalGate func(ctx context.Context) (GateResult, error)

	// IsTimeSynced reports whether the system clock is synchronized (by default
	// whether /run/systemd/timesync/synchronized exists). Outbound signed
	// check-ins are gated on this returning true.
	IsTimeSynced func() bool

	// Checkin performs one signed outbound check-in to the control plane.
	// Required.
	Checkin func(ctx context.Context) error

	// Commit runs `rugix-ctrl system commit`. Return ErrCommitWaiting on a
	// transient pre-commit waiting refusal so RunTrial retries within the
	// trial window, or ErrGateFailed on a hard pre-commit failure. Required.
	Commit func(ctx context.Context) error

	// OnBeforeReboot is an optional hook invoked immediately before Reboot so
	// the caller can persist the trial failure outcome before reverting to the
	// old slot.
	OnBeforeReboot func(ctx context.Context, outcome TrialOutcome) error

	// Reboot triggers a reboot back into the old (committed) slot. Required.
	Reboot func(ctx context.Context) error

	// Now returns the current time. Defaults to time.Now.
	Now func() time.Time

	// Sleep waits for d or until ctx is canceled. Defaults to a context-aware
	// time.NewTimer wait.
	Sleep func(ctx context.Context, d time.Duration) error
}

// Result summarizes a completed RunTrial execution.
type Result struct {
	Outcome         TrialOutcome
	RebootTriggered bool
	GatePassed      bool
	CheckinPassed   bool
	GateChecks      int
	CheckinAttempts int
	CommitAttempts  int
}

// IsTimeSynced reports whether the systemd-timesyncd synchronization flag file
// exists. If path is empty, DefaultTimeSyncPath is used.
func IsTimeSynced(path string) bool {
	if path == "" {
		path = DefaultTimeSyncPath
	}
	_, err := os.Stat(path)
	return err == nil
}

// IsTrialActive reports whether the trial boot flag file exists. If path is
// empty, DefaultTrialFlagPath is used.
func IsTrialActive(path string) bool {
	if path == "" {
		path = DefaultTrialFlagPath
	}
	_, err := os.Stat(path)
	return err == nil
}

// RunTrial executes the trial verification state machine on an uncommitted boot:
//  1. Polls CheckLocalGate within the 30-minute trial window. On GateFailed,
//     triggers an immediate reboot and returns LocalCheckFailed.
//  2. Once GatePassed, gates outbound signed Checkin on IsTimeSynced().
//  3. Once GatePassed and one signed Checkin succeeds within the window, calls
//     Commit (retrying on transient ErrCommitWaiting refusals) and returns
//     Committed.
//  4. If the 30-minute window expires without committing (including when NTP
//     is blocked or check-in is unreachable), triggers a reboot and returns
//     TrialTimedOutUnreachable.
func RunTrial(ctx context.Context, cfg Config) (Result, error) {
	if cfg.CheckLocalGate == nil {
		return Result{}, errors.New("trial: CheckLocalGate is required")
	}
	if cfg.Checkin == nil {
		return Result{}, errors.New("trial: Checkin is required")
	}
	if cfg.Commit == nil {
		return Result{}, errors.New("trial: Commit is required")
	}
	if cfg.Reboot == nil {
		return Result{}, errors.New("trial: Reboot is required")
	}

	window := cfg.Window
	if window <= 0 {
		window = DefaultTrialWindow
	}
	pollInterval := cfg.PollInterval
	if pollInterval <= 0 {
		pollInterval = DefaultPollInterval
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	isTimeSynced := cfg.IsTimeSynced
	if isTimeSynced == nil {
		isTimeSynced = func() bool { return IsTimeSynced(DefaultTimeSyncPath) }
	}
	sleepFn := cfg.Sleep
	if sleepFn == nil {
		sleepFn = defaultSleep
	}

	deadline := nowFn().Add(window)
	var res Result

	triggerRevert := func(outcome TrialOutcome) (Result, error) {
		res.Outcome = outcome
		var hookErr error
		if cfg.OnBeforeReboot != nil {
			hookErr = cfg.OnBeforeReboot(ctx, outcome)
		}
		rebootErr := cfg.Reboot(ctx)
		res.RebootTriggered = rebootErr == nil
		return res, errors.Join(hookErr, rebootErr)
	}

	for {
		if err := ctx.Err(); err != nil {
			return res, err
		}

		if !res.GatePassed {
			res.GateChecks++
			gate, err := cfg.CheckLocalGate(ctx)
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			switch gate {
			case GateFailed:
				return triggerRevert(LocalCheckFailed)
			case GatePassed:
				if err == nil {
					res.GatePassed = true
				}
			case GateWaiting:
				// Keep polling within the 30-minute window.
			}
		}

		if res.GatePassed && !res.CheckinPassed {
			if isTimeSynced() {
				res.CheckinAttempts++
				err := cfg.Checkin(ctx)
				if ctx.Err() != nil {
					return res, ctx.Err()
				}
				if err == nil {
					res.CheckinPassed = true
				}
			}
		}

		if res.GatePassed && res.CheckinPassed {
			res.CommitAttempts++
			err := cfg.Commit(ctx)
			if ctx.Err() != nil {
				return res, ctx.Err()
			}
			if err == nil {
				res.Outcome = Committed
				return res, nil
			}
			if errors.Is(err, ErrGateFailed) {
				return triggerRevert(LocalCheckFailed)
			}
			if !errors.Is(err, ErrCommitWaiting) {
				return res, err
			}
		}

		remaining := deadline.Sub(nowFn())
		if remaining <= 0 {
			return triggerRevert(TrialTimedOutUnreachable)
		}

		wait := pollInterval
		if remaining < wait {
			wait = remaining
		}
		if err := sleepFn(ctx, wait); err != nil {
			return res, err
		}
	}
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

// RevertState describes the persisted trial state observed after booting back
// into the old slot following a failed or aborted trial.
type RevertState struct {
	// Failure is the recorded failure kind from the trial boot, or
	// FailureUnexpectedAbort if the trial ended unexpectedly.
	Failure FailureKind

	// PriorInconclusiveAttempts is the number of prior inconclusive attempts
	// already recorded for this release before this revert.
	PriorInconclusiveAttempts int
}

// PostRevertDecision is the classification returned by ClassifyPostRevert.
type PostRevertDecision struct {
	// EventState is StateRolledBack ("rolled_back") or StateInconclusive ("inconclusive").
	EventState AttemptState

	// Reason is the exact protocol reason code when EventState is rolled_back,
	// or empty when EventState is inconclusive.
	Reason string

	// ShouldRetry is true when the agent should retry the release after Backoff.
	ShouldRetry bool

	// NextInconclusiveAttempts is the updated attempt counter to persist.
	NextInconclusiveAttempts int

	// Backoff is the wait duration before the next retry when ShouldRetry is true.
	Backoff time.Duration
}

// ClassifyPostRevert implements the post-revert classification rules when
// booted back into the old slot after a failed or aborted trial:
//   - Hard local failure -> rolled_back (local_check_failed), never retry.
//   - 30-min unreachable + old slot CAN check in -> rolled_back (checkin_failed_on_new).
//   - 30-min unreachable + old slot ALSO offline -> inconclusive up to maxRetries
//     total failed trials (default 3), then rolled_back (checkin_unreachable_max_retries).
//   - Unexpected abort (crash/hang/power cut/watchdog) -> inconclusive up to
//     maxRetries total failed trials (default 3), then rolled_back (trial_aborted_max_retries).
func ClassifyPostRevert(state RevertState, oldSlotCanCheckin bool, maxRetries int) PostRevertDecision {
	if maxRetries <= 0 {
		maxRetries = DefaultMaxRetries
	}
	prior := state.PriorInconclusiveAttempts
	if prior < 0 {
		prior = 0
	}

	switch state.Failure {
	case FailureLocalCheck:
		return PostRevertDecision{
			EventState:               StateRolledBack,
			Reason:                   ReasonLocalCheckFailed,
			ShouldRetry:              false,
			NextInconclusiveAttempts: prior,
		}

	case FailureTimedOutUnreachable:
		if oldSlotCanCheckin {
			return PostRevertDecision{
				EventState:               StateRolledBack,
				Reason:                   ReasonCheckinFailedOnNew,
				ShouldRetry:              false,
				NextInconclusiveAttempts: prior,
			}
		}
		return classifyRetryable(prior, maxRetries, ReasonCheckinUnreachableMaxRetries)

	default:
		// Unexpected abort: crash, boot hang, power cut, 45-min timer, or watchdog.
		return classifyRetryable(prior, maxRetries, ReasonTrialAbortedMaxRetries)
	}
}

func classifyRetryable(prior, maxRetries int, maxRetriesReason string) PostRevertDecision {
	nextCount := prior + 1
	if nextCount >= maxRetries {
		return PostRevertDecision{
			EventState:               StateRolledBack,
			Reason:                   maxRetriesReason,
			ShouldRetry:              false,
			NextInconclusiveAttempts: nextCount,
		}
	}
	return PostRevertDecision{
		EventState:               StateInconclusive,
		ShouldRetry:              true,
		NextInconclusiveAttempts: nextCount,
		Backoff:                  RetryBackoff(nextCount),
	}
}

// RetryBackoff returns the exponential backoff duration for the given 1-based
// inconclusive attempt count, capped at DefaultRetryMaxBackoff.
func RetryBackoff(attempt int) time.Duration {
	if attempt <= 0 {
		return 0
	}
	d := DefaultRetryBaseBackoff
	for i := 1; i < attempt; i++ {
		if d >= DefaultRetryMaxBackoff/2 {
			return DefaultRetryMaxBackoff
		}
		d *= 2
	}
	if d > DefaultRetryMaxBackoff {
		return DefaultRetryMaxBackoff
	}
	return d
}
