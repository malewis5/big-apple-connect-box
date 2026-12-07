package update

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestMain lets this test binary stand in for a new release. Run as
// "selftest" it does what the file beside it says instead of running the
// tests. It also fails if the updater handed it any environment, or
// didn't start it in the update folder.
func TestMain(m *testing.M) {
	if len(os.Args) != 2 || os.Args[1] != "selftest" {
		os.Exit(m.Run())
	}
	how, _ := os.ReadFile(filepath.Join(filepath.Dir(os.Args[0]), attestedBy))
	switch string(how) {
	case "exit 1":
		os.Exit(1)
	case "exit 75":
		os.Exit(75)
	case "hang":
		time.Sleep(time.Minute)
	case "killed":
		self, _ := os.FindProcess(os.Getpid())
		self.Kill()
		time.Sleep(time.Minute)
	}
	if _, err := os.Stat("versions"); err != nil || len(os.Environ()) != 0 {
		fmt.Fprintln(os.Stderr, "not started in the update folder, or with an environment:", err, os.Environ())
		os.Exit(2)
	}
}

// forget clears the last check, so that the next Run checks again.
func forget(dir string) {
	s := readState(dir)
	s.LastCheck = time.Time{}
	s.write(dir)
}

// The box switches to a release only if its self-test exits 0. A definite
// failure costs the release a strike and its folder. A test that couldn't
// reach GitHub or Sigstore, ran out of time or was killed costs it
// nothing. Either way the box waits a day before it tries again.
func TestSelfTest(t *testing.T) {
	selfTestLimit = 500 * time.Millisecond
	t.Cleanup(func() { selfTestLimit = 12 * time.Minute })
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	for _, c := range []struct {
		how, result, runs string
		strikes           int
		again             bool
	}{
		{"pass", "updated", "v0.1.2", 0, false},
		{"exit 1", "selftest failed", "v0.1.1", 1, false},
		{"exit 75", "fetch failed", "v0.1.1", 0, true},
		{"hang", "fetch failed", "v0.1.1", 0, true},
		{"killed", "fetch failed", "v0.1.1", 0, true},
	} {
		t.Run(c.how, func(t *testing.T) {
			dir := box(t, "v0.1.1")
			release(t, filepath.Join(dir, "versions", "v0.1.2"), c.how)
			err := Run(dir, Repo{Name: repo}, "v0.1.1")
			if (err == nil) != (c.result == "updated") || errors.Is(err, ErrTryAgain) != c.again {
				t.Errorf("error %v", err)
			}
			runs(t, dir, c.runs)
			s := readState(dir)
			if s.LastResult != c.result || s.Strikes["v0.1.2"] != c.strikes || time.Since(s.LastCheck) > time.Minute {
				t.Errorf("state %+v, want %q, %d strikes and a check made now", s, c.result, c.strikes)
			}
			if _, err := os.Stat(filepath.Join(dir, "versions", "v0.1.2")); (err == nil) != (c.strikes == 0) {
				t.Errorf("the release's folder: %v, want it kept unless there was a strike", err)
			}
		})
	}
}

// After three strikes a release is skipped, even one that would now pass.
// A newer release starts with none.
func TestThreeStrikes(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1")
	for strikes := 1; strikes <= maxStrikes; strikes++ {
		release(t, filepath.Join(dir, "versions", "v0.1.2"), "exit 1")
		forget(dir)
		if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err == nil || readState(dir).Strikes["v0.1.2"] != strikes {
			t.Fatalf("error %v, state %+v, want %d strikes", err, readState(dir), strikes)
		}
	}
	release(t, filepath.Join(dir, "versions", "v0.1.2"), "pass")
	forget(dir)
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil || readState(dir).LastResult != "skipped" {
		t.Errorf("error %v, state %+v, want skipped", err, readState(dir))
	}
	runs(t, dir, "v0.1.1")

	github(t, "SITE/owner/box/releases/tag/v0.1.3")
	release(t, filepath.Join(dir, "versions", "v0.1.3"), "pass")
	forget(dir)
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.3")
}

// The new program's side: it passes when a scratch box updates to the
// program's own version. Not getting the release's files, or finding
// that a newer release has come out, is told apart from failing. The
// scratch release would fail a self-test, which shows that none is run
// inside one.
func TestSelfTestScratchBox(t *testing.T) {
	old := trustedRoot
	trustedRoot = savedRoot
	t.Cleanup(func() { trustedRoot = old })
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	for _, c := range []struct {
		name, version string
		fetched       bool
		pass, again   bool
	}{
		{"its own release", "v0.1.2", true, true, false},
		{"a newer release came out meanwhile", "v0.1.1", true, false, true},
		{"the latest release is an older one", "v0.1.3", true, false, false},
		{"the release can't be fetched", "v0.1.2", false, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			scratch := t.TempDir()
			if c.fetched {
				release(t, filepath.Join(scratch, "versions", "v0.1.2"), "exit 1")
			}
			err := SelfTest(scratch, Repo{Name: repo}, c.version)
			if (err == nil) != c.pass || errors.Is(err, ErrTryAgain) != c.again {
				t.Errorf("error %v, want pass %v, try again %v", err, c.pass, c.again)
			}
		})
	}
}
