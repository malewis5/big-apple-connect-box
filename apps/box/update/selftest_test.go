package update

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestMain lets this test binary stand in for a new release. Run as
// "selftest --attestation <file>" it does what that file says instead of
// running the tests. It also fails if the updater handed it any
// environment.
func TestMain(m *testing.M) {
	if len(os.Args) != 4 || os.Args[1] != "selftest" {
		os.Exit(m.Run())
	}
	how, _ := os.ReadFile(os.Args[3])
	switch string(how) {
	case "exit 1":
		os.Exit(1)
	case "hang":
		time.Sleep(time.Minute)
	case "killed":
		self, _ := os.FindProcess(os.Getpid())
		self.Kill()
		time.Sleep(time.Minute)
	}
	if len(os.Environ()) != 0 {
		fmt.Fprintln(os.Stderr, "environment:", os.Environ())
		os.Exit(2)
	}
	fmt.Println(string(how))
}

// forget clears the last check, so that the next Run checks again.
func forget(dir string) {
	s := readState(dir)
	s.LastCheck = time.Time{}
	s.write(dir)
}

// The box switches to a release only if its self-test exits 0 and prints
// the release's own tag. Any other end costs the release a strike and its
// folder, except being killed, which isn't the release's doing.
func TestSelfTest(t *testing.T) {
	selfTestLimit = 500 * time.Millisecond
	t.Cleanup(func() { selfTestLimit = 2 * time.Minute })
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	for _, c := range []struct {
		how, result, runs string
		strikes           int
		kept              bool
	}{
		{"v0.1.2", "updated", "v0.1.2", 0, true},
		{"exit 1", "selftest failed", "v0.1.1", 1, false},
		{"hang", "selftest failed", "v0.1.1", 1, false},
		{"v9.9.9", "selftest failed", "v0.1.1", 1, false},
		{"killed", "selftest failed", "v0.1.1", 0, true},
	} {
		t.Run(c.how, func(t *testing.T) {
			dir := box(t, "v0.1.1")
			release(t, filepath.Join(dir, "versions", "v0.1.2"), c.how)
			if err := Run(dir, repo, "v0.1.1", "", 0); (err == nil) != (c.result == "updated") {
				t.Errorf("error %v", err)
			}
			runs(t, dir, c.runs)
			if s := readState(dir); s.LastResult != c.result || s.Strikes["v0.1.2"] != c.strikes {
				t.Errorf("state %+v, want %q and %d strikes", s, c.result, c.strikes)
			}
			if _, err := os.Stat(filepath.Join(dir, "versions", "v0.1.2")); (err == nil) != c.kept {
				t.Errorf("the release's folder: %v, want kept %v", err, c.kept)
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
		if err := Run(dir, repo, "v0.1.1", "", 0); err == nil || readState(dir).Strikes["v0.1.2"] != strikes {
			t.Fatalf("error %v, state %+v, want %d strikes", err, readState(dir), strikes)
		}
	}
	release(t, filepath.Join(dir, "versions", "v0.1.2"), "v0.1.2")
	forget(dir)
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil || readState(dir).LastResult != "skipped" {
		t.Errorf("error %v, state %+v, want skipped", err, readState(dir))
	}
	runs(t, dir, "v0.1.1")

	github(t, "SITE/owner/box/releases/tag/v0.1.3")
	release(t, filepath.Join(dir, "versions", "v0.1.3"), "v0.1.3")
	forget(dir)
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.3")
}
