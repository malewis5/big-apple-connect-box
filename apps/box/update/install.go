package update

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/mod/semver"
)

const (
	checkEvery = 24 * time.Hour
	maxStrikes = 3
)

// Run is one wake of the updater, in the update folder dir. It checks in
// with the fleet page at checkinURL, unless that is empty, giving the
// box's uptime in seconds. Then, at most once a day, it asks for the
// latest release and, when that is newer than version, installs it.
// Whatever goes wrong, the box keeps running the version it had.
func Run(dir, repo, version, checkinURL string, uptime int) error {
	s := readState(dir)
	if checkinURL != "" {
		// The fleet page is only told. The update never waits on it.
		if err := checkIn(dir, checkinURL, version, uptime, s.LastResult); err != nil {
			log.Printf("check-in failed: %v", err)
		}
	}
	// A last check in the future is a clock that was wrong. It must not
	// put off the next check.
	if since := time.Since(s.LastCheck); since >= 0 && since < checkEvery {
		fmt.Printf("checked %s ago; the next check is a day after that\n", since.Round(time.Second))
		return nil
	}
	tag, newer, err := Check(repo, version)
	switch {
	case err != nil:
		// last_check stays as it was, so the next wake asks again.
		s.LastResult = "check failed"
	case !newer:
		s.LastCheck, s.LastResult = time.Now(), "up to date"
	case s.Strikes[tag] >= maxStrikes:
		s.LastCheck, s.LastResult = time.Now(), "skipped"
	default:
		// A failed install waits a day too, so that a release that can't
		// be installed isn't downloaded every hour.
		s.LastCheck = time.Now()
		s.LastResult, err = install(dir, repo, tag)
		// A release that fails its own test here three times is left
		// alone. A test that was killed isn't the release's doing.
		if s.LastResult == "selftest failed" && !errors.Is(err, errKilled) {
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

// install fetches release tag, has it test itself, and makes it the
// version the box runs. The version it replaces is kept, as previous, for
// Rollback. It returns the
// phrase for how it ended, and the error for the log.
func install(dir, repo, tag string) (string, error) {
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if in := filepath.Base(current); err == nil && releaseTag.MatchString(in) && semver.Compare(tag, in) <= 0 {
		err = fmt.Errorf("%s is not newer than %s, the version in use", tag, in)
	}
	if err != nil {
		return "install failed", err
	}
	switch err := Fetch(dir, repo, tag); {
	case errors.Is(err, errUnverified):
		return "verify failed", err
	case err != nil:
		return "fetch failed", err
	}
	if err := selfTest(dir, tag); err != nil {
		return "selftest failed", err
	}
	err = link(dir, "previous", current)
	if err == nil {
		err = link(dir, "stable", filepath.Join("versions", tag))
	}
	if err != nil {
		return "install failed", err
	}
	return "updated", prune(dir)
}

// link makes dir/name a link to target, in one step: a new link is renamed
// over the old one, so name always leads somewhere, before and after a
// power cut. It refuses a target that holds no program.
func link(dir, name, target string) error {
	tmp := filepath.Join(dir, name+".new")
	os.Remove(tmp) // left by a run that was cut off
	if err := os.Symlink(target, tmp); err != nil {
		return err
	}
	if _, err := os.Stat(filepath.Join(tmp, program)); err != nil {
		return fmt.Errorf("%s holds no program: %w", target, err)
	}
	if err := os.Rename(tmp, filepath.Join(dir, name)); err != nil {
		return err
	}
	return syncDir(dir)
}

// prune deletes every folder in versions but the one in use and the one
// before it. It deletes nothing unless it can read both links.
func prune(dir string) error {
	keep := map[string]bool{}
	for _, name := range []string{"stable", "previous"} {
		target, err := os.Readlink(filepath.Join(dir, name))
		if err != nil {
			return err
		}
		keep[filepath.Base(target)] = true
	}
	versions := filepath.Join(dir, "versions")
	entries, err := os.ReadDir(versions)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !keep[e.Name()] {
			if err := os.RemoveAll(filepath.Join(versions, e.Name())); err != nil {
				return err
			}
		}
	}
	return nil
}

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
