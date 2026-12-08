package update

import (
	"errors"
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
// t0, by a wake of its own, with the health file at health (which may not
// exist), and returns its folder.
func switched(t *testing.T, t0 time.Time, health string) string {
	t.Helper()
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	at(t, t0)
	dir := box(t, "factory", "v0.1.2")
	if err := Run(dir, health, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "v0.1.2" || !s.PendingSince.Equal(t0) || s.PendingWakes != 0 {
		t.Fatalf("state %+v, want v0.1.2 pending since the switch", s)
	}
	return dir
}

// wakeAt runs one wake at when, by the program in use: the release stable
// leads to, or else the factory program, v0.1.1.
func wakeAt(t *testing.T, dir, health string, when time.Time) error {
	t.Helper()
	at(t, when)
	return Run(dir, health, Repo{Name: repo}, inUse(dir, "v0.1.1"))
}

// pingAt is a health file whose last good ping was at when.
func pingAt(when time.Time) string {
	return `{"last_ping_ok_at":"` + when.Format(time.RFC3339) + `","last_error":"none"}`
}

// struckOut checks that the box went back to the factory program, that
// v0.1.2 has every strike and isn't pending, and that a later check skips
// it.
func struckOut(t *testing.T, dir, health string, later time.Time) {
	t.Helper()
	runs(t, dir, "factory")
	if s := readState(dir); s.Strikes["v0.1.2"] != maxStrikes || s.PendingTag != "" || s.LastResult != "rolled back" {
		t.Errorf("state %+v, want v0.1.2 struck out, nothing pending, rolled back", s)
	}
	if err := wakeAt(t, dir, health, later); err != nil || readState(dir).LastResult != "skipped" {
		t.Errorf("error %v, state %+v, want skipped", err, readState(dir))
	}
	runs(t, dir, "factory")
}

// A release just switched to stays once the measuring account shows a good
// ping made after the switch. Without one it is rolled back on the first
// wake that is both two hours and two wakes after the switch, gets every
// strike, and is not installed again.
func TestAutoRollback(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	h := time.Hour
	for _, c := range []struct {
		name   string
		health string // "" for no file
		wakes  []time.Duration
		back   bool
	}{
		{"a ping after the switch", pingAt(t0.Add(time.Minute)), []time.Duration{h, 2 * h, 3 * h}, false},
		{"a late ping, before the rollback", pingAt(t0.Add(119 * time.Minute)), []time.Duration{h, 3 * h}, false},
		{"one wake only, however late", pingAt(t0.Add(-time.Minute)), []time.Duration{3 * h}, false},
		{"two wakes, too soon", pingAt(t0.Add(-time.Minute)), []time.Duration{h, 119 * time.Minute}, false},
		{"a ping at the switch is not after it", pingAt(t0), []time.Duration{h, 2 * h}, true},
		{"only a ping from before the switch", pingAt(t0.Add(-time.Minute)), []time.Duration{h, 2 * h}, true},
		{"no health file yet", "", []time.Duration{h, 2 * h}, true},
		{"a damaged health file", `{"last_ping_ok_at":`, []time.Duration{h, 2 * h}, true},
		{"a ping that isn't a time", `{"last_ping_ok_at":"soon","last_error":"none"}`, []time.Duration{h, 2 * h}, true},
		{"a ping from the future", pingAt(t0.Add(24 * h)), []time.Duration{h, 2 * h}, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			health := filepath.Join(t.TempDir(), "health.json")
			dir := switched(t, t0, health)
			if c.health != "" {
				os.WriteFile(health, []byte(c.health), 0o644)
			}
			for _, d := range c.wakes {
				if err := wakeAt(t, dir, health, t0.Add(d)); err != nil {
					t.Fatal(err)
				}
			}
			if c.back {
				struckOut(t, dir, health, t0.Add(48*h))
				return
			}
			runs(t, dir, "v0.1.2")
			if s := readState(dir); s.Strikes["v0.1.2"] != 0 || s.LastResult != "updated" {
				t.Errorf("state %+v, want v0.1.2 kept", s)
			}
		})
	}
}

// The last good ping the health file showed at the switch doesn't count,
// even when the clock makes it look later: the version before made it.
func TestAutoRollbackBaseline(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	health := filepath.Join(t.TempDir(), "health.json")
	os.WriteFile(health, []byte(pingAt(t0.Add(30*time.Second))), 0o644)
	dir := switched(t, t0, health)
	if s := readState(dir); s.PendingBaseline != t0.Add(30*time.Second).Format(time.RFC3339) {
		t.Errorf("baseline %q, want the ping at the switch", s.PendingBaseline)
	}
	wakeAt(t, dir, health, t0.Add(time.Hour))
	wakeAt(t, dir, health, t0.Add(2*time.Hour))
	struckOut(t, dir, health, t0.Add(48*time.Hour))
}

// A clock that jumps forward can't roll a good release back within one
// wake. One that jumps back can't have it confirmed by a ping the version
// before made at the later time; the two hours start again, and a fresh
// ping still confirms it.
func TestAutoRollbackClockJumps(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	health := filepath.Join(t.TempDir(), "health.json")
	dir := switched(t, t0, health)
	wakeAt(t, dir, health, t0.Add(30*24*time.Hour))
	runs(t, dir, "v0.1.2")
	os.WriteFile(health, []byte(pingAt(t0.Add(30*24*time.Hour+time.Minute))), 0o644)
	wakeAt(t, dir, health, t0.Add(30*24*time.Hour+time.Hour))
	if s := readState(dir); s.PendingTag != "" || s.Strikes["v0.1.2"] != 0 {
		t.Errorf("state %+v, want v0.1.2 confirmed by the ping in the second wake", s)
	}
	runs(t, dir, "v0.1.2")

	// Back: the box switched at t0 by a clock that was 5 hours ahead.
	dir = switched(t, t0, health)
	back := t0.Add(-5 * time.Hour)
	os.WriteFile(health, []byte(pingAt(t0.Add(time.Minute))), 0o644) // made before the jump, by the old clock
	wakeAt(t, dir, health, back.Add(time.Hour))
	if s := readState(dir); s.PendingTag != "v0.1.2" || !s.PendingSince.Equal(back.Add(time.Hour)) {
		t.Errorf("state %+v, want v0.1.2 still pending, since the jump", s)
	}
	wakeAt(t, dir, health, back.Add(2*time.Hour))
	if s := readState(dir); s.PendingTag != "v0.1.2" {
		t.Errorf("state %+v, want v0.1.2 still pending", s)
	}
	os.WriteFile(health, []byte(pingAt(back.Add(2*time.Hour+time.Minute))), 0o644)
	wakeAt(t, dir, health, back.Add(3*time.Hour))
	if s := readState(dir); s.PendingTag != "" || s.Strikes["v0.1.2"] != 0 {
		t.Errorf("state %+v, want v0.1.2 confirmed by a fresh ping", s)
	}

	// Back, with no fresh ping: rolled back two hours and two wakes after
	// the jump, not before.
	dir = switched(t, t0, health)
	os.WriteFile(health, []byte(pingAt(t0.Add(time.Minute))), 0o644)
	wakeAt(t, dir, health, back)
	wakeAt(t, dir, health, back.Add(time.Hour))
	runs(t, dir, "v0.1.2")
	wakeAt(t, dir, health, back.Add(2*time.Hour))
	struckOut(t, dir, health, back.Add(48*time.Hour))
}

// The update unit puts back the factory program when the program in use
// can't even print its version. A box found off its pending release that
// way strikes it out, so it isn't installed again the next day. So does a
// rollback that was cut off after its flip.
func TestAutoRollbackAfterFactoryFallback(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0, "")
	os.Remove(filepath.Join(dir, "stable"))
	os.Symlink(filepath.Join(dir, "factory"), filepath.Join(dir, "stable")) // as ExecStartPre does
	if err := wakeAt(t, dir, "", t0.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	struckOut(t, dir, "", t0.Add(48*time.Hour))

	// A stable that can't be read is an error, and forgets nothing.
	dir = switched(t, t0, "")
	os.Remove(filepath.Join(dir, "stable"))
	if err := wakeAt(t, dir, "", t0.Add(time.Hour)); err == nil {
		t.Error("no error with no stable")
	}
	if s := readState(dir); s.PendingTag != "v0.1.2" {
		t.Errorf("state %+v, want v0.1.2 still pending", s)
	}
}

// A rollback whose flip fails keeps the release pending, with its strikes
// already saved, and the next wake finishes it.
func TestAutoRollbackRetries(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0, "")
	wakeAt(t, dir, "", t0.Add(time.Hour))
	block := filepath.Join(dir, "stable.new", "x")
	os.MkdirAll(block, 0o755)
	if err := wakeAt(t, dir, "", t0.Add(2*time.Hour)); err == nil {
		t.Error("no error from a rollback that failed")
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "v0.1.2" || s.Strikes["v0.1.2"] != maxStrikes || s.LastResult == "rolled back" {
		t.Errorf("state %+v, want v0.1.2 still pending, struck, not yet rolled back", s)
	}
	os.RemoveAll(filepath.Dir(block))
	if err := wakeAt(t, dir, "", t0.Add(3*time.Hour)); err != nil {
		t.Fatal(err)
	}
	struckOut(t, dir, "", t0.Add(48*time.Hour))
}

// A pending release with nothing to go back to is an error once and then
// left alone. A rollback by hand settles the pending release too.
func TestAutoRollbackNothingToDo(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0, "")
	if err := Rollback(dir); err != nil {
		t.Fatal(err)
	}
	if s := readState(dir); s.PendingTag != "" || s.Strikes["v0.1.2"] != maxStrikes {
		t.Errorf("state %+v, want nothing pending after a rollback by hand", s)
	}

	dir = switched(t, t0, "")
	os.Remove(filepath.Join(dir, "previous"))
	wakeAt(t, dir, "", t0.Add(time.Hour))
	if err := wakeAt(t, dir, "", t0.Add(2*time.Hour)); err == nil {
		t.Error("no error with nothing to go back to")
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "" {
		t.Errorf("state %+v, want the pending release given up on", s)
	}
	if err := wakeAt(t, dir, "", t0.Add(3*time.Hour)); err != nil {
		t.Errorf("a third wake: %v", err)
	}
}

// On a box whose image keeps the measuring account's folder to itself, the
// update account can't read the health file. It can't tell a healthy
// release from a broken one, so it keeps the release rather than roll back
// one that may be fine.
func TestAutoRollbackHealthUnreadable(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads everything")
	}
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	private := filepath.Join(t.TempDir(), "big-apple-connect-box")
	os.Mkdir(private, 0o755)
	health := filepath.Join(private, "health.json")
	os.WriteFile(health, []byte(pingAt(t0.Add(-time.Minute))), 0o644)
	os.Chmod(private, 0o700&^0o100) // as an older image's 0700 folder is to another account
	t.Cleanup(func() { os.Chmod(private, 0o755) })
	if _, err := readHealthFile(health); !errors.Is(err, os.ErrPermission) {
		t.Fatalf("error %v, want a permission error", err)
	}
	dir := switched(t, t0, health)
	for _, d := range []time.Duration{time.Hour, 2 * time.Hour, 3 * time.Hour} {
		if err := wakeAt(t, dir, health, t0.Add(d)); err != nil {
			t.Fatal(err)
		}
	}
	runs(t, dir, "v0.1.2")
	if s := readState(dir); s.PendingTag != "" || s.Strikes["v0.1.2"] != 0 || s.LastResult != "updated" {
		t.Errorf("state %+v, want v0.1.2 kept and nothing pending", s)
	}
}

// While a release is pending the box asks GitHub nothing and installs
// nothing, even past the daily check with a newer release out: previous
// must stay the version to go back to.
func TestNoUpdateWhilePending(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := switched(t, t0, "")
	release(t, filepath.Join(dir, "versions", "v0.1.3"), "v0.1.3")
	asked := latestCounting(t, "v0.1.3")
	if err := wakeAt(t, dir, "", t0.Add(25*time.Hour)); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if previous, _ := os.Readlink(filepath.Join(dir, "previous")); filepath.Base(previous) != "factory" {
		t.Errorf("previous leads to %q, want factory", previous)
	}
	if s := readState(dir); *asked != 0 || s.PendingTag != "v0.1.2" || s.LastResult != "updated" {
		t.Errorf("GitHub asked %d times, state %+v: want nothing asked and v0.1.2 still pending", *asked, s)
	}
	// Rolled back on the next wake, still with nothing newer installed.
	if err := wakeAt(t, dir, "", t0.Add(26*time.Hour)); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if *asked != 0 {
		t.Errorf("GitHub asked %d times during the rollback wake", *asked)
	}
}

// Once a rollback has saved its strikes, it is finished on a later wake,
// at once, whatever the health file says then: a fresh ping, or none the
// update account may read, doesn't undo it.
func TestStruckPendingFinishesRollback(t *testing.T) {
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	for _, c := range []struct {
		name  string
		after func(t *testing.T, health string, when time.Time)
	}{
		{"a fresh ping", func(t *testing.T, health string, when time.Time) {
			os.WriteFile(health, []byte(pingAt(when.Add(-time.Minute))), 0o644)
		}},
		{"a health file it may not read", func(t *testing.T, health string, _ time.Time) {
			if os.Getuid() == 0 {
				t.Skip("root reads everything")
			}
			os.Chmod(filepath.Dir(health), 0o600)
			t.Cleanup(func() { os.Chmod(filepath.Dir(health), 0o755) })
			if _, err := readHealthFile(health); !errors.Is(err, os.ErrPermission) {
				t.Fatalf("error %v, want a permission error", err)
			}
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			health := filepath.Join(t.TempDir(), "health.json")
			dir := switched(t, t0, health)
			wakeAt(t, dir, health, t0.Add(time.Hour))
			block := filepath.Join(dir, "stable.new", "x")
			os.MkdirAll(block, 0o755)
			if err := wakeAt(t, dir, health, t0.Add(2*time.Hour)); err == nil {
				t.Fatal("no error from a rollback that failed")
			}
			if s := readState(dir); s.PendingTag != "v0.1.2" || s.Strikes["v0.1.2"] != maxStrikes {
				t.Fatalf("state %+v, want v0.1.2 struck and still pending", s)
			}
			os.RemoveAll(filepath.Dir(block))
			c.after(t, health, t0.Add(2*time.Hour+time.Minute))
			if err := wakeAt(t, dir, health, t0.Add(2*time.Hour+time.Minute)); err != nil {
				t.Fatal(err)
			}
			runs(t, dir, "factory")
			if s := readState(dir); s.PendingTag != "" || s.LastResult != "rolled back" {
				t.Errorf("state %+v, want the rollback finished", s)
			}
		})
	}
}
