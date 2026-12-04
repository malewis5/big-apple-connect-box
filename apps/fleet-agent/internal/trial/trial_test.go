package trial

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

type fakeClock struct {
	now    time.Time
	sleeps []time.Duration
}

func newFakeClock() *fakeClock {
	return &fakeClock{now: time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)}
}

func (c *fakeClock) Now() time.Time { return c.now }

func (c *fakeClock) Sleep(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	c.sleeps = append(c.sleeps, d)
	c.now = c.now.Add(d)
	return nil
}

func TestReasonCodesMatchProtocolSchema(t *testing.T) {
	re := regexp.MustCompile(`^[a-z0-9_]{1,64}$`)
	codes := []struct {
		got  string
		want string
	}{
		{ReasonLocalCheckFailed, "local_check_failed"},
		{ReasonCheckinFailedOnNew, "checkin_failed_on_new"},
		{ReasonCheckinUnreachableMaxRetries, "checkin_unreachable_max_retries"},
		{ReasonTrialAbortedMaxRetries, "trial_aborted_max_retries"},
	}
	for _, tc := range codes {
		if tc.got != tc.want {
			t.Fatalf("reason constant = %q, want %q", tc.got, tc.want)
		}
		if !re.MatchString(tc.got) {
			t.Fatalf("reason %q does not match protocol regex", tc.got)
		}
	}
}

func TestGateResultString(t *testing.T) {
	if got := GateWaiting.String(); got != "waiting" {
		t.Fatalf("GateWaiting.String() = %q", got)
	}
	if got := GatePassed.String(); got != "passed" {
		t.Fatalf("GatePassed.String() = %q", got)
	}
	if got := GateFailed.String(); got != "failed" {
		t.Fatalf("GateFailed.String() = %q", got)
	}
}

func TestFileFlagHelpers(t *testing.T) {
	dir := t.TempDir()
	syncFile := filepath.Join(dir, "synchronized")
	trialFile := filepath.Join(dir, "trial")

	if IsTimeSynced(syncFile) {
		t.Fatalf("expected IsTimeSynced false before file creation")
	}
	if IsTrialActive(trialFile) {
		t.Fatalf("expected IsTrialActive false before file creation")
	}

	if err := os.WriteFile(syncFile, nil, 0o644); err != nil {
		t.Fatalf("write syncFile: %v", err)
	}
	if err := os.WriteFile(trialFile, nil, 0o644); err != nil {
		t.Fatalf("write trialFile: %v", err)
	}

	if !IsTimeSynced(syncFile) {
		t.Fatalf("expected IsTimeSynced true after file creation")
	}
	if !IsTrialActive(trialFile) {
		t.Fatalf("expected IsTrialActive true after file creation")
	}
}

func TestRunTrial_WaitingThenPassThenCommit(t *testing.T) {
	clk := newFakeClock()
	gateCalls := 0
	syncChecks := 0
	checkinCalls := 0
	commitCalls := 0
	rebootCalls := 0

	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 1 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			gateCalls++
			if gateCalls < 3 {
				return GateWaiting, nil
			}
			return GatePassed, nil
		},
		IsTimeSynced: func() bool {
			syncChecks++
			// Unsynced on first check after gate passes, synced thereafter.
			return syncChecks >= 2
		},
		Checkin: func(ctx context.Context) error {
			checkinCalls++
			if checkinCalls == 1 {
				return errors.New("transient network error")
			}
			return nil
		},
		Commit: func(ctx context.Context) error {
			commitCalls++
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != Committed {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, Committed)
	}
	if res.RebootTriggered || rebootCalls != 0 {
		t.Fatalf("expected no reboot on commit, got rebootTriggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
	if !res.GatePassed || !res.CheckinPassed {
		t.Fatalf("expected GatePassed and CheckinPassed true, got %+v", res)
	}
	if gateCalls != 3 || syncChecks != 3 || checkinCalls != 2 || commitCalls != 1 {
		t.Fatalf("unexpected call counts: gate=%d sync=%d checkin=%d commit=%d",
			gateCalls, syncChecks, checkinCalls, commitCalls)
	}
}

func TestRunTrial_PreCommitTransientRetry(t *testing.T) {
	clk := newFakeClock()
	commitCalls := 0
	checkinCalls := 0
	rebootCalls := 0

	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 30 * time.Second,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GatePassed, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin: func(ctx context.Context) error {
			checkinCalls++
			return nil
		},
		Commit: func(ctx context.Context) error {
			commitCalls++
			if commitCalls < 3 {
				return fmt.Errorf("ping mid-run: %w", ErrCommitWaiting)
			}
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != Committed {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, Committed)
	}
	if commitCalls != 3 || res.CommitAttempts != 3 {
		t.Fatalf("commitCalls = %d (res=%d), want 3", commitCalls, res.CommitAttempts)
	}
	if checkinCalls != 1 {
		t.Fatalf("expected signed check-in to run once before commit retries, got %d", checkinCalls)
	}
	if rebootCalls != 0 {
		t.Fatalf("expected no reboot, got %d", rebootCalls)
	}
}

func TestRunTrial_HardLocalFailureImmediateReboot(t *testing.T) {
	clk := newFakeClock()
	gateCalls := 0
	checkinCalls := 0
	commitCalls := 0
	rebootCalls := 0
	var persistedOutcome TrialOutcome

	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 1 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			gateCalls++
			if gateCalls == 1 {
				return GateWaiting, nil
			}
			return GateFailed, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin: func(ctx context.Context) error {
			checkinCalls++
			return nil
		},
		Commit: func(ctx context.Context) error {
			commitCalls++
			return nil
		},
		OnBeforeReboot: func(ctx context.Context, outcome TrialOutcome) error {
			persistedOutcome = outcome
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != LocalCheckFailed {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, LocalCheckFailed)
	}
	if persistedOutcome != LocalCheckFailed {
		t.Fatalf("OnBeforeReboot outcome = %q, want %q", persistedOutcome, LocalCheckFailed)
	}
	if !res.RebootTriggered || rebootCalls != 1 {
		t.Fatalf("expected immediate reboot, got triggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
	if checkinCalls != 0 || commitCalls != 0 {
		t.Fatalf("expected 0 check-ins and 0 commits on hard failure, got checkin=%d commit=%d", checkinCalls, commitCalls)
	}
	if len(clk.sleeps) != 1 {
		t.Fatalf("expected only 1 sleep (after initial GateWaiting), got %d", len(clk.sleeps))
	}
}

func TestRunTrial_PreCommitHardFailureImmediateReboot(t *testing.T) {
	clk := newFakeClock()
	rebootCalls := 0
	var persistedOutcome TrialOutcome

	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 1 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GatePassed, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin:      func(ctx context.Context) error { return nil },
		Commit: func(ctx context.Context) error {
			return fmt.Errorf("pre-commit self-check failed: %w", ErrGateFailed)
		},
		OnBeforeReboot: func(ctx context.Context, outcome TrialOutcome) error {
			persistedOutcome = outcome
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != LocalCheckFailed || persistedOutcome != LocalCheckFailed {
		t.Fatalf("outcome = %q, persisted = %q, want %q", res.Outcome, persistedOutcome, LocalCheckFailed)
	}
	if !res.RebootTriggered || rebootCalls != 1 {
		t.Fatalf("expected immediate reboot, got triggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
}

func TestRunTrial_NTPBlockedTimeout(t *testing.T) {
	clk := newFakeClock()
	checkinCalls := 0
	commitCalls := 0
	rebootCalls := 0
	var persistedOutcome TrialOutcome

	start := clk.Now()
	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 5 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GatePassed, nil
		},
		IsTimeSynced: func() bool { return false },
		Checkin: func(ctx context.Context) error {
			checkinCalls++
			return nil
		},
		Commit: func(ctx context.Context) error {
			commitCalls++
			return nil
		},
		OnBeforeReboot: func(ctx context.Context, outcome TrialOutcome) error {
			persistedOutcome = outcome
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != TrialTimedOutUnreachable {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, TrialTimedOutUnreachable)
	}
	if persistedOutcome != TrialTimedOutUnreachable {
		t.Fatalf("persisted outcome = %q, want %q", persistedOutcome, TrialTimedOutUnreachable)
	}
	if !res.RebootTriggered || rebootCalls != 1 {
		t.Fatalf("expected reboot on NTP-blocked timeout, got triggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
	if checkinCalls != 0 {
		t.Fatalf("expected 0 check-in calls while NTP unsynced, got %d", checkinCalls)
	}
	if commitCalls != 0 {
		t.Fatalf("expected 0 commit calls, got %d", commitCalls)
	}
	if elapsed := clk.Now().Sub(start); elapsed != 30*time.Minute {
		t.Fatalf("elapsed = %v, want 30m", elapsed)
	}
}

func TestRunTrial_CheckinUnreachableTimeout(t *testing.T) {
	clk := newFakeClock()
	checkinCalls := 0
	rebootCalls := 0

	start := clk.Now()
	res, err := RunTrial(context.Background(), Config{
		Window:       30 * time.Minute,
		PollInterval: 10 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GatePassed, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin: func(ctx context.Context) error {
			checkinCalls++
			return errors.New("dial tcp: network unreachable")
		},
		Commit: func(ctx context.Context) error {
			t.Fatalf("Commit should not be called when check-in fails")
			return nil
		},
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != TrialTimedOutUnreachable {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, TrialTimedOutUnreachable)
	}
	if !res.RebootTriggered || rebootCalls != 1 {
		t.Fatalf("expected reboot on unreachable timeout, got triggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
	if checkinCalls != 4 {
		t.Fatalf("checkinCalls = %d, want 4 (t=0,10m,20m,30m)", checkinCalls)
	}
	if elapsed := clk.Now().Sub(start); elapsed != 30*time.Minute {
		t.Fatalf("elapsed = %v, want 30m", elapsed)
	}
}

func TestRunTrial_PreCommitWaitingExpiresWindow(t *testing.T) {
	clk := newFakeClock()
	rebootCalls := 0

	res, err := RunTrial(context.Background(), Config{
		Window:       5 * time.Minute,
		PollInterval: 2 * time.Minute,
		Now:          clk.Now,
		Sleep:        clk.Sleep,
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GatePassed, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin:      func(ctx context.Context) error { return nil },
		Commit:       func(ctx context.Context) error { return ErrCommitWaiting },
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RunTrial returned error: %v", err)
	}
	if res.Outcome != TrialTimedOutUnreachable {
		t.Fatalf("Outcome = %q, want %q", res.Outcome, TrialTimedOutUnreachable)
	}
	if !res.RebootTriggered || rebootCalls != 1 {
		t.Fatalf("expected reboot on commit-waiting timeout, got triggered=%v calls=%d", res.RebootTriggered, rebootCalls)
	}
	// Verify final sleep clamped to remaining 1m (2m + 2m + 1m = 5m).
	if len(clk.sleeps) != 3 || clk.sleeps[2] != 1*time.Minute {
		t.Fatalf("sleeps = %v, want [2m 2m 1m]", clk.sleeps)
	}
}

func TestRunTrial_ContextCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	clk := newFakeClock()
	rebootCalls := 0

	_, err := RunTrial(ctx, Config{
		Window:       30 * time.Minute,
		PollInterval: 1 * time.Minute,
		Now:          clk.Now,
		Sleep: func(ctx context.Context, d time.Duration) error {
			cancel()
			return ctx.Err()
		},
		CheckLocalGate: func(ctx context.Context) (GateResult, error) {
			return GateWaiting, nil
		},
		IsTimeSynced: func() bool { return true },
		Checkin:      func(ctx context.Context) error { return nil },
		Commit:       func(ctx context.Context) error { return nil },
		Reboot: func(ctx context.Context) error {
			rebootCalls++
			return nil
		},
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if rebootCalls != 0 {
		t.Fatalf("expected no reboot on context cancel, got %d", rebootCalls)
	}
}

func TestRunTrial_ConfigValidation(t *testing.T) {
	noopGate := func(context.Context) (GateResult, error) { return GatePassed, nil }
	noopErr := func(context.Context) error { return nil }

	cases := []struct {
		name string
		cfg  Config
	}{
		{"missing CheckLocalGate", Config{Checkin: noopErr, Commit: noopErr, Reboot: noopErr}},
		{"missing Checkin", Config{CheckLocalGate: noopGate, Commit: noopErr, Reboot: noopErr}},
		{"missing Commit", Config{CheckLocalGate: noopGate, Checkin: noopErr, Reboot: noopErr}},
		{"missing Reboot", Config{CheckLocalGate: noopGate, Checkin: noopErr, Commit: noopErr}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := RunTrial(context.Background(), tc.cfg); err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}
}

func TestClassifyPostRevert_HardLocalFailureNeverRetries(t *testing.T) {
	for _, online := range []bool{true, false} {
		for _, prior := range []int{0, 1, 2} {
			got := ClassifyPostRevert(RevertState{
				Failure:                   FailureLocalCheck,
				PriorInconclusiveAttempts: prior,
			}, online, DefaultMaxRetries)

			if got.EventState != StateRolledBack {
				t.Fatalf("online=%v prior=%d: state = %q, want rolled_back", online, prior, got.EventState)
			}
			if got.Reason != ReasonLocalCheckFailed {
				t.Fatalf("online=%v prior=%d: reason = %q, want %q", online, prior, got.Reason, ReasonLocalCheckFailed)
			}
			if got.ShouldRetry {
				t.Fatalf("online=%v prior=%d: expected ShouldRetry=false", online, prior)
			}
		}
	}
}

func TestClassifyPostRevert_UnreachableOldSlotOnline(t *testing.T) {
	got := ClassifyPostRevert(RevertState{
		Failure:                   FailureTimedOutUnreachable,
		PriorInconclusiveAttempts: 0,
	}, true, DefaultMaxRetries)

	if got.EventState != StateRolledBack {
		t.Fatalf("state = %q, want rolled_back", got.EventState)
	}
	if got.Reason != ReasonCheckinFailedOnNew {
		t.Fatalf("reason = %q, want %q", got.Reason, ReasonCheckinFailedOnNew)
	}
	if got.ShouldRetry {
		t.Fatalf("expected ShouldRetry=false when old slot can check in")
	}
}

func TestClassifyPostRevert_UnreachableOldSlotOffline_ThreeRetryCap(t *testing.T) {
	// Failure 1 -> inconclusive, retry #1
	d1 := ClassifyPostRevert(RevertState{
		Failure:                   FailureTimedOutUnreachable,
		PriorInconclusiveAttempts: 0,
	}, false, 3)
	if d1.EventState != StateInconclusive || !d1.ShouldRetry || d1.NextInconclusiveAttempts != 1 || d1.Reason != "" {
		t.Fatalf("attempt 1 unexpected: %+v", d1)
	}
	if d1.Backoff != DefaultRetryBaseBackoff {
		t.Fatalf("attempt 1 backoff = %v, want %v", d1.Backoff, DefaultRetryBaseBackoff)
	}

	// Failure 2 -> inconclusive, retry #2 with doubled backoff
	d2 := ClassifyPostRevert(RevertState{
		Failure:                   FailureTimedOutUnreachable,
		PriorInconclusiveAttempts: d1.NextInconclusiveAttempts,
	}, false, 3)
	if d2.EventState != StateInconclusive || !d2.ShouldRetry || d2.NextInconclusiveAttempts != 2 || d2.Reason != "" {
		t.Fatalf("attempt 2 unexpected: %+v", d2)
	}
	if d2.Backoff != 2*DefaultRetryBaseBackoff {
		t.Fatalf("attempt 2 backoff = %v, want %v", d2.Backoff, 2*DefaultRetryBaseBackoff)
	}

	// Failure 3 -> rolled_back (checkin_unreachable_max_retries), stop retrying
	d3 := ClassifyPostRevert(RevertState{
		Failure:                   FailureTimedOutUnreachable,
		PriorInconclusiveAttempts: d2.NextInconclusiveAttempts,
	}, false, 3)
	if d3.EventState != StateRolledBack {
		t.Fatalf("attempt 3 state = %q, want rolled_back", d3.EventState)
	}
	if d3.Reason != ReasonCheckinUnreachableMaxRetries {
		t.Fatalf("attempt 3 reason = %q, want %q", d3.Reason, ReasonCheckinUnreachableMaxRetries)
	}
	if d3.ShouldRetry || d3.NextInconclusiveAttempts != 3 || d3.Backoff != 0 {
		t.Fatalf("attempt 3 unexpected: %+v", d3)
	}
}

func TestClassifyPostRevert_UnexpectedAbort_ThreeRetryCap(t *testing.T) {
	// Test both online=true and online=false: unexpected aborts always get
	// inconclusive up to maxRetries, then trial_aborted_max_retries.
	for _, online := range []bool{true, false} {
		// Pass maxRetries=0 to verify default of 3.
		d1 := ClassifyPostRevert(RevertState{
			Failure:                   FailureUnexpectedAbort,
			PriorInconclusiveAttempts: 0,
		}, online, 0)
		if d1.EventState != StateInconclusive || !d1.ShouldRetry || d1.NextInconclusiveAttempts != 1 {
			t.Fatalf("online=%v attempt 1 unexpected: %+v", online, d1)
		}

		d2 := ClassifyPostRevert(RevertState{
			Failure:                   FailureUnexpectedAbort,
			PriorInconclusiveAttempts: d1.NextInconclusiveAttempts,
		}, online, 0)
		if d2.EventState != StateInconclusive || !d2.ShouldRetry || d2.NextInconclusiveAttempts != 2 {
			t.Fatalf("online=%v attempt 2 unexpected: %+v", online, d2)
		}

		d3 := ClassifyPostRevert(RevertState{
			Failure:                   FailureUnexpectedAbort,
			PriorInconclusiveAttempts: d2.NextInconclusiveAttempts,
		}, online, 0)
		if d3.EventState != StateRolledBack {
			t.Fatalf("online=%v attempt 3 state = %q, want rolled_back", online, d3.EventState)
		}
		if d3.Reason != ReasonTrialAbortedMaxRetries {
			t.Fatalf("online=%v attempt 3 reason = %q, want %q", online, d3.Reason, ReasonTrialAbortedMaxRetries)
		}
		if d3.ShouldRetry || d3.NextInconclusiveAttempts != 3 {
			t.Fatalf("online=%v attempt 3 unexpected: %+v", online, d3)
		}
	}
}

func TestFailureKindFromOutcome(t *testing.T) {
	if got := FailureKindFromOutcome(LocalCheckFailed); got != FailureLocalCheck {
		t.Fatalf("got %q, want %q", got, FailureLocalCheck)
	}
	if got := FailureKindFromOutcome(TrialTimedOutUnreachable); got != FailureTimedOutUnreachable {
		t.Fatalf("got %q, want %q", got, FailureTimedOutUnreachable)
	}
	if got := FailureKindFromOutcome(Committed); got != FailureUnexpectedAbort {
		t.Fatalf("got %q, want %q", got, FailureUnexpectedAbort)
	}
}

func TestRetryBackoff(t *testing.T) {
	if got := RetryBackoff(0); got != 0 {
		t.Fatalf("RetryBackoff(0) = %v, want 0", got)
	}
	if got := RetryBackoff(1); got != 5*time.Minute {
		t.Fatalf("RetryBackoff(1) = %v, want 5m", got)
	}
	if got := RetryBackoff(2); got != 10*time.Minute {
		t.Fatalf("RetryBackoff(2) = %v, want 10m", got)
	}
	if got := RetryBackoff(3); got != 20*time.Minute {
		t.Fatalf("RetryBackoff(3) = %v, want 20m", got)
	}
	if got := RetryBackoff(100); got != DefaultRetryMaxBackoff {
		t.Fatalf("RetryBackoff(100) = %v, want %v", got, DefaultRetryMaxBackoff)
	}
}
