package update

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"golang.org/x/mod/semver"
)

// TryAgain is the exit code of a self-test that showed nothing about the
// release. selfTest lists what each code means.
const TryAgain = 75

// ErrTryAgain marks a self-test that ended without showing anything about
// the release: it couldn't reach GitHub or Sigstore, found a still newer
// release, ran out of time, or was killed, as when the box shuts down.
var ErrTryAgain = errors.New("try again after the next check")

// selfTestLimit is how long a new release gets to test itself, which
// takes a second download of it. It is a variable so that the tests
// needn't wait for it.
var selfTestLimit = 12 * time.Minute

// selfTest has the fetched release tag test itself on this box, and
// returns nil only when it exits 0. The new program is run by its full
// path, in the update folder, with an empty environment. A release that
// fails loses its folder; one that is to be tried again keeps it.
func selfTest(dir, tag string) error {
	folder, err := filepath.Abs(filepath.Join(dir, "versions", tag))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrTryAgain, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), selfTestLimit)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(folder, program), "selftest")
	cmd.Dir = dir
	cmd.Env = []string{}
	cmd.Stderr = os.Stderr          // why it failed, for the log
	cmd.WaitDelay = 5 * time.Second // don't wait on anything it left running
	err = cmd.Run()

	// The exit codes of a self-test. Every release, old and new, reads or
	// sends them, so they can never change:
	//
	//	0     the release can update a box: switch to it
	//	75    nothing was shown about the release: no strike, try again
	//	else  the release is bad: a strike
	//
	// Running past the limit, or being killed, counts as 75.
	var exit *exec.ExitError
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return fmt.Errorf("%w: the self-test of %s ran past %s", ErrTryAgain, tag, selfTestLimit)
	case errors.As(err, &exit) && (exit.ExitCode() == TryAgain || exit.ExitCode() == -1): // -1: ended by a signal
		return fmt.Errorf("%w: the self-test of %s: %v", ErrTryAgain, tag, err)
	}
	os.RemoveAll(folder)
	return fmt.Errorf("the self-test of %s failed: %w", tag, err)
}

// SelfTest is the part of a release's self-test that shows it can update
// a box in its turn. In the empty folder scratch it sets up a box whose
// version is older than any release, and runs one wake of it against the
// real release: check, fetch, verify, flip, state. Only the self-test is
// left out, since this is it. It passes when that box ends up on version,
// this program's own.
func SelfTest(scratch string, repo Repo, version string) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	first := filepath.Join(scratch, "first")
	if err := os.Mkdir(first, 0o755); err != nil {
		return err
	}
	if err := os.Symlink(exe, filepath.Join(first, program)); err != nil {
		return err
	}
	if err := os.Symlink("first", filepath.Join(scratch, "stable")); err != nil {
		return err
	}
	err = wake(scratch, repo, "v0.0.0", false)
	switch readState(scratch).LastResult {
	case "check failed", "fetch failed":
		return fmt.Errorf("%w: %v", ErrTryAgain, err)
	}
	if err != nil {
		return err
	}
	now, _ := os.Readlink(filepath.Join(scratch, "stable"))
	switch latest := filepath.Base(now); {
	case now == filepath.Join("versions", version):
		return nil
	case releaseTag.MatchString(version) && semver.Compare(latest, version) > 0:
		// A release newer than this one came out while this one was being
		// tested. That is no fault of this one, and the box will take the
		// newer one.
		return fmt.Errorf("%w: %s has been released since %s", ErrTryAgain, latest, version)
	}
	return fmt.Errorf("the scratch box ended on %q, not on %s", now, version)
}
