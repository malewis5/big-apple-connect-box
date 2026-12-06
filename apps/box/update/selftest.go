package update

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// selfTestLimit is how long a new release gets to test itself. It is a
// variable so that the tests needn't wait for it.
var selfTestLimit = 2 * time.Minute

// errKilled marks a self-test that something other than its time limit
// stopped, such as the box shutting down. That says nothing about the
// release.
var errKilled = errors.New("the self-test was killed")

// selfTest has the fetched release tag test itself on this box, and
// returns nil only when it exits 0 having printed tag as its version. The
// new program is run by its full path, in the update folder, with an empty
// environment. A release that fails loses its folder; one that was killed
// keeps it for the next wake.
func selfTest(dir, tag string) error {
	folder, err := filepath.Abs(filepath.Join(dir, "versions", tag))
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), selfTestLimit)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(folder, program),
		"selftest", "--attestation", filepath.Join(folder, attestedBy))
	cmd.Dir = dir
	cmd.Env = []string{}
	cmd.Stderr = os.Stderr          // why it failed, for the log
	cmd.WaitDelay = 5 * time.Second // don't wait on anything it left running
	out, err := cmd.Output()

	var exit *exec.ExitError
	printed, _, _ := strings.Cut(string(out), "\n")
	switch {
	case err == nil && printed == tag:
		return nil
	case err == nil:
		err = fmt.Errorf("the self-test of %s printed version %q", tag, printed)
	case ctx.Err() != nil:
		err = fmt.Errorf("the self-test of %s ran past %s", tag, selfTestLimit)
	case errors.As(err, &exit) && exit.ExitCode() == -1: // ended by a signal
		return fmt.Errorf("%w: %v", errKilled, err)
	default:
		err = fmt.Errorf("the self-test of %s failed: %w", tag, err)
	}
	os.RemoveAll(folder)
	return err
}

// VerifySelf is the part of a release's self-test that shows it could
// update a box in its turn: it can ask for the latest release, and the
// file it is running from is the one attestation vouches for. dir is the
// update folder.
func VerifySelf(dir, repo, attestation string) error {
	if _, _, err := Check(repo, ""); err != nil {
		return err
	}
	path, err := os.Executable()
	if err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, f); err != nil {
		return err
	}
	data, err := os.ReadFile(attestation)
	if err != nil {
		return err
	}
	trusted, err := trustedRoot(filepath.Join(dir, "tuf"))
	if err != nil {
		return err
	}
	return checkAttestation(trusted, subject(repo), data, hash.Sum(nil))
}
