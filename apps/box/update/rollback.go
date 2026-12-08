package update

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

const (
	// confirmWithin is how long a release just switched to has to show a
	// good ping before it is rolled back.
	confirmWithin = 2 * time.Hour
	// confirmWakes is how many wakes after the switch must have seen no
	// such ping too. The update unit wakes about once an hour, so a clock
	// that jumps forward can't use up the two hours in one wake.
	confirmWakes = 2
)

// errNoPrevious marks a box with nothing to go back to.
var errNoPrevious = errors.New("there is no earlier version to go back to")

// Rollback puts the box back on the version it ran before the last update.
// The version it leaves gets the full count of strikes first, so that the
// next wake doesn't install it again.
func Rollback(dir string) error {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if err != nil {
		return err
	}
	s := readState(dir)
	return rollback(dir, &s, filepath.Base(current))
}

// rollback moves stable back to previous, away from release tag, and saves
// that in s. Each step is saved before the next, so that a power cut at
// any point leaves a box that finishes the job: tag's strikes first, so
// that it is never installed again; then the flip; and only once stable is
// seen to lead to previous does the release stop being pending.
func rollback(dir string, s *state, tag string) error {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if err != nil {
		return err
	}
	previous, err := os.Readlink(filepath.Join(dir, "previous"))
	if errors.Is(err, os.ErrNotExist) || (err == nil && previous == current) {
		return errNoPrevious
	}
	if err != nil {
		return err
	}
	s.Strikes[tag] = maxStrikes
	if err := s.write(dir); err != nil {
		return err
	}
	err = link(dir, "stable", previous)
	if !points(dir, "stable", previous) {
		return errors.Join(err, errors.New("stable still leads to "+current))
	}
	s.clearPending()
	s.LastResult = "rolled back"
	if err := s.write(dir); err != nil {
		return err
	}
	fmt.Printf("now on %s; %s won't be installed again\n", previous, tag)
	return nil
}

// confirm settles a pending release, and reports whether the wake should
// stop there. A good ping made by the release confirms it: one in the
// health file at healthPath that is later than the switch, not later than
// now, and not the one the file showed at the switch. With none two hours
// and two wakes after the switch, the box rolls back. A health file the
// update account may not read can't show anything, so the release is
// kept, unwatched. A box that is no longer on the pending release was
// moved off it by the update unit, because the release couldn't even
// start, or by a rollback that was cut off: either way the release failed.
func confirm(dir, healthPath string, s *state) (stop bool, err error) {
	if s.PendingTag == "" {
		return false, nil
	}
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if err != nil {
		return true, fmt.Errorf("can't tell whether %s is in use: %w", s.PendingTag, err)
	}
	if current != filepath.Join("versions", s.PendingTag) {
		fmt.Printf("the box was moved off %s, to %s; it won't be installed again\n", s.PendingTag, current)
		s.Strikes[s.PendingTag] = maxStrikes
		s.LastResult = "rolled back"
		s.clearPending()
		return true, nil
	}
	s.PendingWakes++
	// A switch in the future is a clock that went back: start the wait now.
	if s.PendingSince.After(now()) {
		s.PendingSince = now()
	}
	// A release already struck out is one whose rollback was cut off after
	// saving its strikes. Nothing changes that: the rollback is finished.
	struck := s.Strikes[s.PendingTag] >= maxStrikes
	h, err := readHealthFile(healthPath)
	switch {
	case struck:
	case errors.Is(err, os.ErrPermission):
		log.Printf("can't read the health file (%v), so %s stays without being checked", err, s.PendingTag)
		s.clearPending()
		return false, nil
	case err == nil && pinged(h, s):
		fmt.Printf("%s has pinged since the switch; it stays\n", s.PendingTag)
		s.clearPending()
		return false, nil
	}
	if !struck && (now().Sub(s.PendingSince) < confirmWithin || s.PendingWakes < confirmWakes) {
		return false, nil
	}
	tag := s.PendingTag
	fmt.Printf("%s hasn't pinged in the %s since the switch; going back\n", tag, confirmWithin)
	switch err := rollback(dir, s, tag); {
	case errors.Is(err, errNoPrevious):
		// Asking again each wake would change nothing.
		s.clearPending()
		return true, fmt.Errorf("roll back %s: %w", tag, err)
	case err != nil:
		return true, fmt.Errorf("roll back %s, to be tried again next wake: %w", tag, err)
	}
	return true, nil
}

// pinged reports whether h shows a good ping made since the switch in s.
func pinged(h healthFile, s *state) bool {
	ping, err := time.Parse(time.RFC3339, h.LastPingOKAt)
	return err == nil && h.LastPingOKAt != s.PendingBaseline &&
		ping.After(s.PendingSince) && !ping.After(now())
}
