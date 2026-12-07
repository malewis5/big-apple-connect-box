package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/mod/semver"
)

// install fetches release tag, has it test itself if test is true, and
// makes it the version the box runs. The version it replaces is kept, as
// previous. It returns the phrase for how it ended, and the error for the
// log.
func install(dir string, repo Repo, tag string, test bool) (string, error) {
	// The program asking may not be the one in use. Never go back from
	// the one in use, or install it over itself.
	current, err := os.Readlink(filepath.Join(dir, "stable"))
	if in := filepath.Base(current); err == nil && releaseTag.MatchString(in) && semver.Compare(tag, in) <= 0 {
		err = fmt.Errorf("%s is not newer than %s, the version in use", tag, in)
	}
	if err != nil {
		return "install failed", err
	}
	switch err := fetch(dir, repo, tag); {
	case errors.Is(err, errUnverified):
		return "verify failed", err
	case err != nil:
		return "fetch failed", err
	}
	if test {
		switch err := selfTest(dir, tag); {
		case errors.Is(err, ErrTryAgain):
			// Most often the new program couldn't fetch what this one just
			// did. Whatever it was, it is no failure of the release.
			return "fetch failed", err
		case err != nil:
			return "selftest failed", err
		}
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
