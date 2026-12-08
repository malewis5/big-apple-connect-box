package update

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"time"
)

const (
	checkEvery = 24 * time.Hour // how often a box asks GitHub for the latest release
	maxStrikes = 3              // strikes at which a release is left alone
)

// Run is one wake of the updater, in the update folder dir. First it
// settles a release it switched to on an earlier wake: one that the
// measuring account's health file at healthPath shows pinging stays, and
// one that hasn't within two hours is rolled back. Then, at most once a
// day, it asks for repo's latest release and, when that is newer than
// version and this box's turn for it has come, installs it. Whatever goes
// wrong, the box keeps running the version it had. Failures and rollbacks
// are counted in dir's diag.json for the fleet page.
func Run(dir, healthPath string, repo Repo, version string) error {
	pending := readState(dir).PendingTag
	err := wake(dir, healthPath, repo, version, true)
	if s := readState(dir); pending != "" && s.PendingTag == "" && s.LastResult == "rolled back" {
		note(dir, "update", errors.New("rolled back "+pending))
	}
	note(dir, "update", err)
	return err
}

// wake is Run. With test false it is the scratch box of a release's
// self-test: it installs a release without having it test itself first,
// since a self-test must not start another, and it doesn't wait its turn.
func wake(dir, healthPath string, repo Repo, version string, test bool) error {
	s := readState(dir)
	if stop, err := confirm(dir, healthPath, &s); stop || err != nil {
		return errors.Join(err, s.write(dir))
	}
	// Nothing new is installed while a release is still pending: that would
	// make it previous, the version to go back to, before it has shown it
	// works.
	if s.PendingTag != "" {
		fmt.Printf("%s is still pending; no check until it has pinged or been rolled back\n", s.PendingTag)
		return s.write(dir)
	}
	// A last check in the future is a clock that was wrong. It must not
	// put off the next check. A box waiting its turn for a release asks
	// again in the first wake after its turn comes, not a day later.
	since := now().Sub(s.LastCheck)
	if since >= 0 && since < checkEvery && !(s.LastResult == "waiting" && s.turnCome(dir)) {
		fmt.Printf("checked %s ago; the next check is a day after that\n", since.Round(time.Second))
		return s.write(dir)
	}
	tag, newer, err := Check(repo.Name, version)
	switch {
	case err != nil:
		// last_check stays as it was, so the next wake asks again.
		s.LastResult = "check failed"
	case !newer:
		s.LastCheck, s.LastResult = now(), "up to date"
	case s.Strikes[tag] >= maxStrikes:
		s.LastCheck, s.LastResult = now(), "skipped"
	default:
		if test {
			if due, keyErr := s.turn(dir, tag); keyErr != nil || !due {
				s.LastCheck, s.LastResult, err = now(), "waiting", keyErr
				break
			}
		}
		// A failed install waits a day too, whatever went wrong, so that a
		// box downloads a release at most once a day.
		s.LastCheck = now()
		s.LastResult, err = install(dir, healthPath, repo, tag, test, &s)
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

// turn reports whether this box's turn for release tag has come, and
// notes when a release is first seen. A box whose key can't be read can't
// tell its turn, so it keeps waiting: going first would undo the stagger.
func (s *state) turn(dir, tag string) (bool, error) {
	// A first sighting in the future is a clock that was wrong: start again.
	if s.FirstSeenTag != tag || s.FirstSeenAt.After(now()) {
		s.FirstSeenTag, s.FirstSeenAt = tag, now()
	}
	key, err := boxKey(dir)
	if err != nil {
		return false, fmt.Errorf("can't tell this box's turn: %w", err)
	}
	return now().Sub(s.FirstSeenAt) >= staggerDelay(key.Public().(ed25519.PublicKey)), nil
}

// turnCome reports whether the turn of a box waiting for a release has
// come, without changing anything.
func (s state) turnCome(dir string) bool {
	if s.FirstSeenTag == "" {
		return false
	}
	due, err := s.turn(dir, s.FirstSeenTag)
	return err == nil && due
}
