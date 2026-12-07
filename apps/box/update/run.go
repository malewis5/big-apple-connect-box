package update

import (
	"errors"
	"fmt"
	"time"
)

const (
	checkEvery = 24 * time.Hour // how often a box asks GitHub for the latest release
	maxStrikes = 3              // strikes at which a release is left alone
)

// Run is one wake of the updater, in the update folder dir. At most once a
// day it asks for repo's latest release and, when that is newer than
// version, installs it. Whatever goes wrong, the box keeps running the
// version it had.
func Run(dir string, repo Repo, version string) error {
	return wake(dir, repo, version, true)
}

// wake is Run. With test false it installs a release without having it
// test itself first: a release's self-test is such a wake, and must not
// start another.
func wake(dir string, repo Repo, version string, test bool) error {
	s := readState(dir)
	// A last check in the future is a clock that was wrong. It must not
	// put off the next check.
	if since := time.Since(s.LastCheck); since >= 0 && since < checkEvery {
		fmt.Printf("checked %s ago; the next check is a day after that\n", since.Round(time.Second))
		return nil
	}
	tag, newer, err := Check(repo.Name, version)
	switch {
	case err != nil:
		// last_check stays as it was, so the next wake asks again.
		s.LastResult = "check failed"
	case !newer:
		s.LastCheck, s.LastResult = time.Now(), "up to date"
	case s.Strikes[tag] >= maxStrikes:
		s.LastCheck, s.LastResult = time.Now(), "skipped"
	default:
		s.LastResult, err = install(dir, repo, tag, test)
		// A failed install waits a day too, so that a release that can't
		// be installed isn't downloaded every hour. A self-test that showed
		// nothing about the release is the exception: last_check stays as
		// it was, so the next wake tries again.
		if !errors.Is(err, ErrTryAgain) {
			s.LastCheck = time.Now()
		}
		// A release that fails its own test here three times is left alone.
		if s.LastResult == "selftest failed" {
			s.Strikes[tag]++
		}
	}
	if err != nil {
		err = fmt.Errorf("%s: %w", s.LastResult, err)
	} else {
		fmt.Printf("%s (latest release %s)\n", s.LastResult, tag)
	}
	return errors.Join(err, s.write(dir))
}
