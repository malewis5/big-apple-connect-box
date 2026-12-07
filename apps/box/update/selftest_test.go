package update

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sigstore/sigstore-go/pkg/root"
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
	trusting(t)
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
			err := Run(dir, "", Repo{Name: repo}, "v0.1.1")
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
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1")
	for strikes := 1; strikes <= maxStrikes; strikes++ {
		release(t, filepath.Join(dir, "versions", "v0.1.2"), "exit 1")
		forget(dir)
		if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err == nil || readState(dir).Strikes["v0.1.2"] != strikes {
			t.Fatalf("error %v, state %+v, want %d strikes", err, readState(dir), strikes)
		}
	}
	release(t, filepath.Join(dir, "versions", "v0.1.2"), "pass")
	forget(dir)
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil || readState(dir).LastResult != "skipped" {
		t.Errorf("error %v, state %+v, want skipped", err, readState(dir))
	}
	runs(t, dir, "v0.1.1")

	github(t, "SITE/owner/box/releases/tag/v0.1.3")
	release(t, filepath.Join(dir, "versions", "v0.1.3"), "pass")
	forget(dir)
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.3")
}

// standIn has the self-test run as the program of release tag, fetched
// into a box's versions folder with an attestation that says how. It
// returns that folder.
func standIn(t *testing.T, tag, how string) string {
	t.Helper()
	folder := filepath.Join(t.TempDir(), "versions", tag)
	release(t, folder, how)
	old := executable
	executable = func() (string, error) { return filepath.Join(folder, program), nil }
	t.Cleanup(func() { executable = old })
	return folder
}

// The new program's side: a scratch box updates to the program's own
// version, served from 127.0.0.1 and never fetched from GitHub. What it
// installs is a copy of this very program and its attestation, checked as
// any release is. Not being able to check it is told apart from failing.
// The scratch release would fail a self-test, which shows that none is
// run inside one.
func TestSelfTestScratchBox(t *testing.T) {
	exe, _ := os.Executable()
	self, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.Sum256(self)
	attests := func(root.TrustedMaterial, Repo, []byte, []byte, string) error { return nil }
	checked := func(_ root.TrustedMaterial, _ Repo, attestation, got []byte, name string) error {
		if string(attestation) != "exit 1" || !bytes.Equal(got, digest[:]) || name != asset {
			return fmt.Errorf("attestation %q, digest %x, name %s: not this program", attestation, got, name)
		}
		return nil
	}
	refuses := func(root.TrustedMaterial, Repo, []byte, []byte, string) error { return errors.New("not attested") }
	noKeys := func(string) (root.TrustedMaterial, error) { return nil, errors.New("Sigstore is unreachable") }
	for _, c := range []struct {
		name, version string
		check         func(root.TrustedMaterial, Repo, []byte, []byte, string) error
		keys          func(string) (root.TrustedMaterial, error)
		pass, again   bool
	}{
		{"its own release", "v0.1.2", checked, savedRoot, true, false},
		{"an attestation that doesn't vouch for it", "v0.1.2", refuses, savedRoot, false, false},
		{"no Sigstore keys", "v0.1.2", attests, noKeys, false, true},
		{"a build that isn't a release", "dev", attests, savedRoot, false, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			oldRoot, oldCheck, oldSite, oldClient := trustedRoot, checkAttestation, site, client
			trustedRoot, checkAttestation, site = c.keys, c.check, "https://github.invalid"
			t.Cleanup(func() { trustedRoot, checkAttestation, site = oldRoot, oldCheck, oldSite })
			standIn(t, "v0.1.2", "exit 1")
			scratch := t.TempDir()
			err := SelfTest(scratch, Repo{Name: repo}, c.version)
			if (err == nil) != c.pass || errors.Is(err, ErrTryAgain) != c.again {
				t.Errorf("error %v, want pass %v, try again %v", err, c.pass, c.again)
			}
			if site != "https://github.invalid" || client != oldClient {
				t.Error("the self-test left downloads pointed at its own server")
			}
			if !c.pass {
				return
			}
			runs(t, scratch, "v0.1.2")
			got, err := os.ReadFile(filepath.Join(scratch, "versions", "v0.1.2", program))
			if info, _ := os.Lstat(filepath.Join(scratch, "versions", "v0.1.2", program)); err != nil || !bytes.Equal(got, self) || !info.Mode().IsRegular() {
				t.Errorf("installed program: %v, want a copy of this one", err)
			}
		})
	}
}

// While the self-test's server runs, downloads reach it and nothing else:
// not GitHub, not another address, not over HTTPS. It answers for the
// one release only.
func TestSelfTestServer(t *testing.T) {
	folder := standIn(t, "v0.1.2", "the attestation")
	oldClient := client
	stop, err := serveRelease(filepath.Join(folder, program), Repo{Name: repo}, "v0.1.2")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	if !strings.HasPrefix(site, "http://127.0.0.1:") {
		t.Errorf("site %q, want this machine", site)
	}
	tag, newer, err := Check(repo, "v0.1.1")
	if err != nil || tag != "v0.1.2" || !newer {
		t.Errorf("latest %q, newer %v, error %v: want v0.1.2", tag, newer, err)
	}
	get := func(url string) (string, error) {
		resp, err := client.Get(url)
		if err != nil {
			return "", err
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK {
			return "", errors.New(resp.Status)
		}
		return string(body), nil
	}
	from := site + "/" + repo + "/releases/download/"
	if got, err := get(from + "v0.1.2/" + attestedBy); got != "the attestation" {
		t.Errorf("attestation %q, error %v", got, err)
	}
	for _, url := range []string{
		from + "v0.1.1/" + attestedBy,
		from + "v0.1.2/other",
		"https://github.com/" + repo + "/releases/latest",
		"http://example.com/",
		strings.Replace(site, "http://", "https://", 1) + "/",
	} {
		if _, err := get(url); err == nil {
			t.Errorf("%s: answered", url)
		}
	}
	stop()
	if client != oldClient {
		t.Error("the client was not put back")
	}
}
