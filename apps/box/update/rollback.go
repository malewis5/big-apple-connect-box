package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// confirmWithin is how long a release just switched to has to show a good
// ping before it is rolled back.
const confirmWithin = 2 * time.Hour

// Rollback puts the box back on the version it ran before the last update.
// The version it leaves gets the full count of strikes first, so that the
// next wake doesn't install it again.
func Rollback(dir string) error {
	s := readState(dir)
	if err := rollback(dir, &s); err != nil {
		return err
	}
	return s.write(dir)
}

// rollback flips stable back to previous and records that in s, which the
// caller saves. The version left gets its strikes in the saved state
// before the flip, so a power cut between the two never leaves a box that
// would install it again.
func rollback(dir string, s *state) error {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if err != nil {
		return err
	}
	previous, err := os.Readlink(filepath.Join(dir, "previous"))
	if err != nil || previous == current {
		return errors.New("there is no earlier version to go back to")
	}
	s.Strikes[filepath.Base(current)] = maxStrikes
	s.LastResult = "rolled back"
	s.PendingTag, s.PendingSince = "", time.Time{}
	if err := s.write(dir); err != nil {
		return err
	}
	if err := link(dir, "stable", previous); err != nil {
		return err
	}
	fmt.Printf("now on %s; %s won't be installed again\n", previous, filepath.Base(current))
	return nil
}

// confirm settles a pending release. A good ping after the switch, in the
// health file at healthPath, confirms it. With none two hours after the
// switch the box rolls back on its own, and confirm reports true. A box
// no longer on the pending release has nothing to settle.
func confirm(dir, healthPath string, s *state) (rolledBack bool, err error) {
	if s.PendingTag == "" {
		return false, nil
	}
	current, _ := os.Readlink(filepath.Join(dir, "stable"))
	if current != filepath.Join("versions", s.PendingTag) {
		s.PendingTag, s.PendingSince = "", time.Time{}
		return false, nil
	}
	// A switch in the future is a clock that was wrong: start the wait now.
	if s.PendingSince.After(now()) {
		s.PendingSince = now()
	}
	if h, ok := readHealthFile(healthPath); ok {
		if ping, err := time.Parse(time.RFC3339, h.LastPingOKAt); err == nil && ping.After(s.PendingSince) {
			fmt.Printf("%s has pinged since the switch; it stays\n", s.PendingTag)
			s.PendingTag, s.PendingSince = "", time.Time{}
			return false, nil
		}
	}
	if now().Sub(s.PendingSince) < confirmWithin {
		return false, nil
	}
	fmt.Printf("%s hasn't pinged in the %s since the switch; going back\n", s.PendingTag, confirmWithin)
	if err := rollback(dir, s); err != nil {
		// Asking again each wake would change nothing.
		tag := s.PendingTag
		s.PendingTag, s.PendingSince = "", time.Time{}
		return false, fmt.Errorf("roll back %s: %w", tag, err)
	}
	return true, nil
}
