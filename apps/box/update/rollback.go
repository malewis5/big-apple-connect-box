package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// Rollback puts the box back on the version it ran before the last update.
// The version it leaves gets the full count of strikes first, so that the
// next wake doesn't install it again.
func Rollback(dir string) error {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if err != nil {
		return err
	}
	previous, err := os.Readlink(filepath.Join(dir, "previous"))
	if err != nil || previous == current {
		return errors.New("there is no earlier version to go back to")
	}
	s := readState(dir)
	s.Strikes[filepath.Base(current)] = maxStrikes
	s.LastResult = "rolled back"
	if err := s.write(dir); err != nil {
		return err
	}
	if err := link(dir, "stable", previous); err != nil {
		return err
	}
	fmt.Printf("now on %s; %s won't be installed again\n", previous, filepath.Base(current))
	return nil
}
