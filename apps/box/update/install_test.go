package update

import (
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// box makes an update folder that runs old, an earlier version. An old
// that is a tag is a fetched version; any other name is a folder outside
// versions, as the factory program is. It also holds each of the fetched
// versions, as Fetch leaves them, so installing one downloads nothing.
func box(t *testing.T, old string, fetched ...string) string {
	t.Helper()
	dir := t.TempDir()
	target := filepath.Join(dir, old)
	if releaseTag.MatchString(old) {
		target = filepath.Join("versions", old)
		fetched = append(fetched, old)
	} else {
		release(t, target, old)
	}
	for _, tag := range fetched {
		release(t, filepath.Join(dir, "versions", tag), tag)
	}
	if err := os.Symlink(target, filepath.Join(dir, "stable")); err != nil {
		t.Fatal(err)
	}
	return dir
}

// release makes folder look like a fetched release. Its program is this
// test binary, which TestMain has do what the attestation file says: print
// that as its version, or fail in the way it names.
func release(t *testing.T, folder, how string) {
	t.Helper()
	exe, err := os.Executable()
	if err == nil {
		err = os.MkdirAll(folder, 0o755)
	}
	if err == nil {
		err = os.Symlink(exe, filepath.Join(folder, program))
	}
	if err == nil {
		err = os.WriteFile(filepath.Join(folder, attestedBy), []byte(how), 0o644)
	}
	if err != nil {
		t.Fatal(err)
	}
}

// runs checks that stable leads to a program, in the folder named want.
func runs(t *testing.T, dir, want string) {
	t.Helper()
	target, _ := os.Readlink(filepath.Join(dir, "stable"))
	if _, err := os.Stat(filepath.Join(dir, "stable", program)); err != nil || filepath.Base(target) != want {
		t.Errorf("stable leads to %q (%v), want a program in %s", target, err, want)
	}
}

func versions(t *testing.T, dir string) string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(dir, "versions"))
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return strings.Join(names, " ")
}

func TestRun(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1", "v0.1.2", "v0.1.0", "tmp-123")
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if got := versions(t, dir); got != "v0.1.1 v0.1.2" {
		t.Errorf("versions holds %q, want the one in use and the one before", got)
	}
	s := readState(dir)
	if s.LastResult != "updated" || time.Since(s.LastCheck) > time.Minute {
		t.Errorf("state %+v", s)
	}

	// Within a day of that check, a wake asks nobody anything.
	site = "http://127.0.0.1:1"
	if err := Run(dir, repo, "v0.1.2", "", 0); err != nil {
		t.Errorf("a second run: %v", err)
	}
	// A check that fails is an error, and is tried again on the next wake.
	s.LastCheck = time.Now().Add(-25 * time.Hour)
	s.write(dir)
	if err := Run(dir, repo, "v0.1.2", "", 0); err == nil {
		t.Error("no error from a check that failed")
	}
	if got := readState(dir); !got.LastCheck.Equal(s.LastCheck) || got.LastResult != "check failed" {
		t.Errorf("state after a failed check: %+v", got)
	}
}

// A clock that was wrong can leave a last check in the future. The box
// checks anyway, rather than wait for that day.
func TestRunAfterAWrongClock(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1", "v0.1.2")
	state{LastCheck: time.Now().Add(30 * 24 * time.Hour)}.write(dir)
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
}

func TestInstallRefusesOlder(t *testing.T) {
	dir := box(t, "v0.1.2", "v0.1.1")
	for _, tag := range []string{"v0.1.2", "v0.1.1"} {
		if result, err := install(dir, repo, tag); result != "install failed" || !strings.Contains(err.Error(), "not newer") {
			t.Errorf("%s: %q, error %v: want a refusal", tag, result, err)
		}
	}
	runs(t, dir, "v0.1.2")
}

// Rollback goes back to what ran before, here the factory program, and the
// version it left is not installed again.
func TestRollback(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "factory", "v0.1.2")
	if err := Rollback(dir); err == nil {
		t.Error("rolled back before any update")
	}
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil {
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

	s := readState(dir)
	s.LastCheck = time.Time{}
	s.write(dir)
	if err := Run(dir, repo, "v0.1.1", "", 0); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "factory")
	if got := readState(dir).LastResult; got != "skipped" {
		t.Errorf("last result %q, want skipped", got)
	}
}

// An install that fails at any step leaves stable leading to a complete
// version, and the next install still works. Each case blocks one step by
// putting a folder where that step writes.
func TestInstallCutOff(t *testing.T) {
	for _, c := range []struct{ step, block, runs, result string }{
		{"fetch", "", "v0.1.1", "fetch failed"},
		{"remember the version in use", "previous.new", "v0.1.1", "install failed"},
		{"flip", "stable.new", "v0.1.1", "install failed"},
		{"save the state", "state.json.new", "v0.1.2", ""},
	} {
		t.Run(c.step, func(t *testing.T) {
			github(t, "SITE/owner/box/releases/tag/v0.1.2")
			dir := box(t, "v0.1.1", "v0.1.2")
			block := filepath.Join(dir, c.block)
			if c.block == "" { // nothing fetched, and nowhere to fetch from
				block = filepath.Join(dir, "versions", "v0.1.2")
				os.RemoveAll(block)
			} else if err := os.MkdirAll(filepath.Join(block, "x"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := Run(dir, repo, "v0.1.1", "", 0); err == nil {
				t.Fatal("no error")
			}
			runs(t, dir, c.runs)
			if got := readState(dir).LastResult; got != c.result {
				t.Errorf("last result %q, want %q", got, c.result)
			}

			os.RemoveAll(block)
			release(t, filepath.Join(dir, "versions", "v0.1.3"), "v0.1.3")
			if result, err := install(dir, repo, "v0.1.3"); result != "updated" || err != nil {
				t.Fatal(result, err)
			}
			runs(t, dir, "v0.1.3")
		})
	}
}

// A download that arrives but isn't vouched for is told apart from one that
// doesn't arrive.
func TestInstallUnverified(t *testing.T) {
	attestation, err := os.ReadFile("testdata/attestation.json")
	if err != nil {
		t.Fatal(err)
	}
	downloads(t, map[string]http.HandlerFunc{
		program + "_linux_" + runtime.GOARCH: text("changed"),
		attestedBy:                           text(string(attestation)),
	})
	dir := box(t, "v0.1.1")
	if result, err := install(dir, repo, "v1.2.3"); result != "verify failed" || err == nil {
		t.Errorf("%q, error %v: want verify failed", result, err)
	}
	runs(t, dir, "v0.1.1")
}

func TestStateSurvivesDamage(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, "state.json"), []byte(`{"last_check":"2026-12-0`), 0o644)
	if s := readState(dir); !s.LastCheck.IsZero() || s.LastResult != "" {
		t.Errorf("state %+v, want empty", s)
	}
}
