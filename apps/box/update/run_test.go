package update

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRun(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.1")
	dir := t.TempDir()
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	s := readState(dir)
	if s.LastResult != "up to date" || time.Since(s.LastCheck) > time.Minute {
		t.Errorf("state %+v", s)
	}

	// Within a day of that check, a wake asks nobody anything.
	site = "http://127.0.0.1:1"
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Errorf("a second run: %v", err)
	}
	// A check that fails is an error, and is tried again on the next wake.
	s.LastCheck = time.Now().Add(-25 * time.Hour)
	s.write(dir)
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err == nil {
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
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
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

// A box installs a newer release only once its turn has come, counted from
// the wake that first saw the release. A still newer release starts the
// count again. A first sighting dated in the future starts it again too.
func TestStagger(t *testing.T) {
	trusting(t)
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := box(t, "v0.1.1", "v0.1.2", "v0.1.3")
	keyed(t, dir) // its turn comes 31 hours after a release is first seen
	wakeAt := func(d time.Duration, latest, result string) {
		t.Helper()
		github(t, "SITE/owner/box/releases/tag/"+latest)
		at(t, t0.Add(d))
		forget(dir)
		if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
			t.Fatal(err)
		}
		if got := readState(dir).LastResult; got != result {
			t.Fatalf("at %v: last result %q, want %q", d, got, result)
		}
	}
	wakeAt(0, "v0.1.2", "waiting")
	if s := readState(dir); s.FirstSeenTag != "v0.1.2" || !s.FirstSeenAt.Equal(t0) {
		t.Errorf("state %+v, want v0.1.2 first seen now", s)
	}
	wakeAt(30*time.Hour, "v0.1.2", "waiting")
	runs(t, dir, "v0.1.1")
	wakeAt(40*time.Hour, "v0.1.3", "waiting") // a newer one: the count starts again
	wakeAt(70*time.Hour, "v0.1.3", "waiting")
	if s := readState(dir); s.FirstSeenTag != "v0.1.3" || !s.FirstSeenAt.Equal(t0.Add(40*time.Hour)) {
		t.Errorf("state %+v, want v0.1.3 first seen at 40h", s)
	}
	runs(t, dir, "v0.1.1")

	s := readState(dir)
	s.FirstSeenAt = t0.Add(365 * 24 * time.Hour)
	s.write(dir)
	wakeAt(71*time.Hour, "v0.1.3", "waiting")
	if s := readState(dir); !s.FirstSeenAt.Equal(t0.Add(71 * time.Hour)) {
		t.Errorf("state %+v, want the count started again at 71h", s)
	}
	wakeAt(102*time.Hour, "v0.1.3", "updated")
	runs(t, dir, "v0.1.3")
}

// latestCounting stands in for GitHub with latest as the latest release,
// and counts the times it is asked.
func latestCounting(t *testing.T, latest string) *int {
	t.Helper()
	asked := new(int)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*asked++
		w.Header().Set("Location", "http://"+r.Host+"/"+repo+"/releases/tag/"+latest)
		w.WriteHeader(http.StatusFound)
	}))
	old := site
	site = server.URL
	t.Cleanup(func() { site = old; server.Close() })
	return asked
}

// Waking every hour, as the update unit does, a box installs a release in
// the first wake after its turn comes, not at the next daily check, and
// asks GitHub again only then: once more, to be sure the release is still
// the latest.
func TestStaggerHourly(t *testing.T) {
	trusting(t)
	t0 := time.Date(2026, 12, 7, 18, 0, 0, 0, time.UTC)
	dir := box(t, "v0.1.1", "v0.1.2")
	keyed(t, dir) // its turn comes 31 hours after a release is first seen
	asked := latestCounting(t, "v0.1.2")
	health := filepath.Join(t.TempDir(), "health.json")
	for hour := 0; hour <= 40; hour++ {
		when := t0.Add(time.Duration(hour) * time.Hour)
		at(t, when)
		os.WriteFile(health, []byte(pingAt(when.Add(-time.Minute))), 0o644) // pinging every minute
		if err := Run(dir, health, Repo{Name: repo}, inUse(dir, "v0.1.1")); err != nil {
			t.Fatalf("hour %d: %v", hour, err)
		}
		want := "v0.1.1"
		if hour >= 31 {
			want = "v0.1.2"
		}
		if target, _ := os.Readlink(filepath.Join(dir, "stable")); filepath.Base(target) != want {
			t.Fatalf("hour %d: on %s, want %s", hour, target, want)
		}
	}
	if *asked != 3 { // at 0h and 24h, the daily checks, and at 31h
		t.Errorf("GitHub asked %d times, want 3", *asked)
	}
}

// A box that can't read its key can't tell its turn, so it keeps waiting
// rather than go first, and says why.
func TestStaggerWithoutAKey(t *testing.T) {
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1", "v0.1.2")
	os.Remove(filepath.Join(dir, "key"))
	os.Mkdir(filepath.Join(dir, "key"), 0o700)
	err := Run(dir, "", Repo{Name: repo}, "v0.1.1")
	if err == nil || !strings.Contains(err.Error(), "turn") {
		t.Errorf("error %v, want one about the box's turn", err)
	}
	runs(t, dir, "v0.1.1")
	if s := readState(dir); s.LastResult != "waiting" {
		t.Errorf("state %+v, want waiting", s)
	}
}
