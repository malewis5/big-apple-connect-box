package update

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRun(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.1")
	dir := t.TempDir()
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	s := readState(dir)
	if s.LastResult != "up to date" || time.Since(s.LastCheck) > time.Minute {
		t.Errorf("state %+v", s)
	}

	// Within a day of that check, a wake asks nobody anything.
	site = "http://127.0.0.1:1"
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Errorf("a second run: %v", err)
	}
	// A check that fails is an error, and is tried again on the next wake.
	s.LastCheck = time.Now().Add(-25 * time.Hour)
	s.write(dir)
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err == nil {
		t.Error("no error from a check that failed")
	}
	if got := readState(dir); !got.LastCheck.Equal(s.LastCheck) || got.LastResult != "check failed" {
		t.Errorf("state after a failed check: %+v", got)
	}
}

// A clock that was wrong can leave a last check in the future. The box
// checks anyway, rather than wait for that day.
func TestRunAfterAWrongClock(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.1")
	dir := t.TempDir()
	state{LastCheck: time.Now().Add(30 * 24 * time.Hour)}.write(dir)
	if err := Run(dir, Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	if s := readState(dir); s.LastResult != "up to date" || time.Until(s.LastCheck) > 0 {
		t.Errorf("state %+v, want a check made now", s)
	}
}

func TestStateSurvivesDamage(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "state.json"), []byte(`{"last_check":"2026-12-0`), 0o644)
	if s := readState(dir); !s.LastCheck.IsZero() || s.LastResult != "" {
		t.Errorf("state %+v, want empty", s)
	}
}
