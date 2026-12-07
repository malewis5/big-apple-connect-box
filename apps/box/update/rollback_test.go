package update

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Rollback goes back to what ran before, here the factory program, and the
// version it left is not installed again.
func TestRollback(t *testing.T) {
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "factory", "v0.1.2")
	if err := Rollback(dir); err == nil {
		t.Error("rolled back before any update")
	}
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if err := Rollback(dir); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if err := Rollback(dir); err == nil {
		t.Error("rolled back twice")
	}

	forget(dir)
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if got := readState(dir).LastResult; got != "skipped" {
		t.Errorf("last result %q, want skipped", got)
	}
}

// switched makes a box that switched from the factory program to v0.1.2 at
// t0, by a wake of its own, and returns its folder.
func switched(t *testing.T, t0 time.Time) string {
	t.Helper()
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	at(t, t0)
	dir := box(t, "factory", "v0.1.2")
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "v0.1.2" || !s.PendingSince.Equal(t0) {
		t.Fatalf("state %+v, want v0.1.2 pending since the switch", s)
	}
	return dir
}

// A release just switched to stays once the measuring account shows a good
// ping made after the switch. Without one it is rolled back on the first
// wake two hours after the switch, gets every strike, and is not installed
// again.
func TestAutoRollback(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	ping := func(at time.Time) string {
		return `{"last_ping_ok_at":"` + at.Format(time.RFC3339) + `","last_error":"none"}`
	}
	for _, c := range []struct {
		name    string
		health  string // "" for no file
		wake    time.Duration
		runs    string
		pending bool
		result  string
	}{
		{"a ping after the switch", ping(t0.Add(time.Minute)), 5 * time.Minute, "v0.1.2", false, "updated"},
		{"a late ping, before the rollback", ping(t0.Add(119 * time.Minute)), 3 * time.Hour, "v0.1.2", false, "updated"},
		{"only a ping from before the switch, early", ping(t0.Add(-time.Minute)), 119 * time.Minute, "v0.1.2", true, "updated"},
		{"a ping at the switch is not after it", ping(t0), 2 * time.Hour, "factory", false, "rolled back"},
		{"only a ping from before the switch", ping(t0.Add(-time.Minute)), 2 * time.Hour, "factory", false, "rolled back"},
		{"no health file yet", "", 2 * time.Hour, "factory", false, "rolled back"},
		{"a damaged health file", `{"last_ping_ok_at":`, 3 * time.Hour, "factory", false, "rolled back"},
		{"a ping that isn't a time", `{"last_ping_ok_at":"soon","last_error":"none"}`, 2 * time.Hour, "factory", false, "rolled back"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := switched(t, t0)
			health := filepath.Join(dir, "health.json")
			if c.health != "" {
				os.WriteFile(health, []byte(c.health), 0o644)
			}
			at(t, t0.Add(c.wake))
			if err := Run(dir, health, Repo{Name: repo}, "v0.1.1"); err != nil {
				t.Fatal(err)
			}
			runs(t, dir, c.runs)
			s := readState(dir)
			if (s.PendingTag != "") != c.pending || s.LastResult != c.result {
				t.Errorf("state %+v, want pending %v and %q", s, c.pending, c.result)
			}
			if c.result != "rolled back" {
				return
			}
			if s.Strikes["v0.1.2"] != maxStrikes || !s.PendingSince.IsZero() {
				t.Errorf("state %+v, want v0.1.2 struck out and nothing pending", s)
			}
			// The release is not installed again.
			at(t, t0.Add(48*time.Hour))
			if err := Run(dir, health, Repo{Name: repo}, "v0.1.1"); err != nil || readState(dir).LastResult != "skipped" {
				t.Errorf("error %v, state %+v, want skipped", err, readState(dir))
			}
			runs(t, dir, "factory")
		})
	}
}

// A box no longer on the pending release, rolled back by hand, has nothing
// to settle. A pending release with nothing to go back to is an error once
// and then left alone.
func TestAutoRollbackNothingToDo(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0)
	if err := Rollback(dir); err != nil {
		t.Fatal(err)
	}
	if s := readState(dir); s.PendingTag != "" {
		t.Errorf("state %+v, want nothing pending after a rollback by hand", s)
	}

	dir = switched(t, t0)
	os.Remove(filepath.Join(dir, "previous"))
	at(t, t0.Add(2*time.Hour))
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err == nil {
		t.Error("no error with nothing to go back to")
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "" {
		t.Errorf("state %+v, want the pending release given up on", s)
	}
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Errorf("a second wake: %v", err)
	}
}

// A switch dated in the future is a clock that was wrong. The two hours
// start again from the first wake that sees it, rather than never ending
// or ending at once.
func TestAutoRollbackAfterAWrongClock(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0.Add(30*24*time.Hour))
	s := readState(dir)
	s.LastCheck = t0 // so that these wakes check nothing
	s.write(dir)
	at(t, t0)
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	if s := readState(dir); s.PendingTag != "v0.1.2" || !s.PendingSince.Equal(t0) {
		t.Errorf("state %+v, want v0.1.2 pending since now", s)
	}
	at(t, t0.Add(2*time.Hour))
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
}
