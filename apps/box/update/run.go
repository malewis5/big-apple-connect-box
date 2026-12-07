package update

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"log"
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
// wrong, the box keeps running the version it had.
func Run(dir, healthPath string, repo Repo, version string) error {
	return wake(dir, healthPath, repo, version, true)
}

// wake is Run. With test false it is the scratch box of a release's
// self-test: it installs a release without having it test itself first,
// since a self-test must not start another, and it doesn't wait its turn.
func wake(dir, healthPath string, repo Repo, version string, test bool) error {
	s := readState(dir)
	if rolledBack, err := confirm(dir, healthPath, &s); rolledBack || err != nil {
		return errors.Join(err, s.write(dir))
	}
	// A last check in the future is a clock that was wrong. It must not
	// put off the next check.
	if since := now().Sub(s.LastCheck); since >= 0 && since < checkEvery {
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
	case test && !s.turn(dir, tag):
		s.LastCheck, s.LastResult = now(), "waiting"
	default:
		// A failed install waits a day too, whatever went wrong, so that a
		// box downloads a release at most once a day.
		s.LastCheck = now()
		s.LastResult, err = install(dir, repo, tag, test)
		switch s.LastResult {
		case "updated":
			s.PendingTag, s.PendingSince = tag, now()
		case "selftest failed":
			// A release that fails its own test here three times is left alone.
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

// turn reports whether this box's turn for release tag has come: whether
// its stagger delay has passed since the release was first seen. It notes
// when a release is first seen. A box whose key can't be read waits no
// turn, so that it never stops updating over it.
func (s *state) turn(dir, tag string) bool {
	// A first sighting in the future is a clock that was wrong: start again.
	if s.FirstSeenTag != tag || s.FirstSeenAt.After(now()) {
		s.FirstSeenTag, s.FirstSeenAt = tag, now()
	}
	key, err := boxKey(dir)
	if err != nil {
		log.Printf("no key, so no turn to wait: %v", err)
		return true
	}
	return now().Sub(s.FirstSeenAt) >= staggerDelay(key.Public().(ed25519.PublicKey))
}
