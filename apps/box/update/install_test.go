package update

import (
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/sigstore/sigstore-go/pkg/root"
)

// box makes an update folder that runs old, an earlier version. An old
// that is a tag is a fetched version; any other name is a folder outside
// versions, as the factory program is. It also holds each of the fetched
// versions, as fetch leaves them, so installing one downloads nothing.
// Its key is one whose turn for a release comes at once.
func box(t *testing.T, old string, fetched ...string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "key"), []byte(noWait), 0o600); err != nil {
		t.Fatal(err)
	}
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
// test binary, and the file beside it holds how: what a test that runs the
// program wants it to do.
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

// trusting has fetch take the tests' own releases for real ones, which
// Sigstore knows nothing of. Their folders are still read as real ones are.
func trusting(t *testing.T) {
	t.Helper()
	oldRoot, oldCheck := trustedRoot, checkAttestation
	trustedRoot = savedRoot
	checkAttestation = func(root.TrustedMaterial, Repo, []byte, []byte, string) error { return nil }
	t.Cleanup(func() { trustedRoot, checkAttestation = oldRoot, oldCheck })
}

// runs checks that stable leads to a program, in the folder named want.
func runs(t *testing.T, dir, want string) {
	t.Helper()
	target, _ := os.Readlink(filepath.Join(dir, "stable"))
	if _, err := os.Stat(filepath.Join(dir, "stable", program)); err != nil || filepath.Base(target) != want {
		t.Errorf("stable leads to %q (%v), want a program in %s", target, err, want)
	}
}

func TestInstall(t *testing.T) {
	trusting(t)
	github(t, "SITE/owner/box/releases/tag/v0.1.2")
	dir := box(t, "v0.1.1", "v0.1.2", "v0.1.0", "tmp-123")
	if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err != nil {
		t.Fatal(err)
	}
	runs(t, dir, "v0.1.2")
	if left, _ := os.ReadDir(filepath.Join(dir, "versions")); len(left) != 2 || left[0].Name() != "v0.1.1" || left[1].Name() != "v0.1.2" {
		t.Errorf("versions holds %v, want the one in use and the one before", left)
	}
	if got := readState(dir); got.LastResult != "updated" || got.PendingTag != "v0.1.2" || got.PendingWakes != 0 {
		t.Errorf("state %+v, want updated, v0.1.2 pending", got)
	}
}

func TestInstallRefusesOlder(t *testing.T) {
	dir := box(t, "v0.1.2", "v0.1.1")
	for _, tag := range []string{"v0.1.2", "v0.1.1"} {
		if result, err := install(dir, "", Repo{Name: repo}, tag, true, ptr(readState(dir))); result != "install failed" || !strings.Contains(err.Error(), "not newer") {
			t.Errorf("%s: %q, error %v: want a refusal", tag, result, err)
		}
	}
	runs(t, dir, "v0.1.2")
}

// An install that fails at any step leaves stable leading to a complete
// version, and the next install still works. Each case blocks one step by
// putting a folder where that step writes. The switch is saved as pending
// before stable moves, so a box that can't save it doesn't switch: no
// release is ever in use unwatched.
func TestInstallCutOff(t *testing.T) {
	for _, c := range []struct{ step, block, runs, result string }{
		{"fetch", "", "v0.1.1", "fetch failed"},
		{"remember the version in use", "previous.new", "v0.1.1", "install failed"},
		{"flip", "stable.new", "v0.1.1", "install failed"},
		{"save the pending switch", "state.json.new", "v0.1.1", ""},
	} {
		t.Run(c.step, func(t *testing.T) {
			trusting(t)
			github(t, "SITE/owner/box/releases/tag/v0.1.2")
			dir := box(t, "v0.1.1", "v0.1.2")
			block := filepath.Join(dir, c.block)
			if c.block == "" { // nothing fetched, and nowhere to fetch from
				block = filepath.Join(dir, "versions", "v0.1.2")
				os.RemoveAll(block)
			} else if err := os.MkdirAll(filepath.Join(block, "x"), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := Run(dir, "", Repo{Name: repo}, "v0.1.1"); err == nil {
				t.Fatal("no error")
			}
			runs(t, dir, c.runs)
			if got := readState(dir); got.LastResult != c.result || got.PendingTag != "" {
				t.Errorf("state %+v, want %q and nothing pending", got, c.result)
			}

			os.RemoveAll(block)
			release(t, filepath.Join(dir, "versions", "v0.1.3"), "v0.1.3")
			if result, err := install(dir, "", Repo{Name: repo}, "v0.1.3", true, ptr(readState(dir))); result != "updated" || err != nil {
				t.Fatal(result, err)
			}
			runs(t, dir, "v0.1.3")
		})
	}
}

// A folder with the right tag's name is not taken on trust: something
// other than this program may have put it there. Here it holds a program
// that would pass the self-test, beside a real attestation that is for
// another file. It is deleted, not run, and stable never leads to it.
func TestInstallWrongProgram(t *testing.T) {
	downloads(t, nil) // and the true release can't be fetched in its place
	dir := box(t, "v0.1.1")
	found := filepath.Join(dir, "versions", "v1.2.3")
	release(t, found, string(attestation))
	if result, err := install(dir, "", Repo{Name: repo}, "v1.2.3", true, ptr(readState(dir))); result != "fetch failed" {
		t.Errorf("%q, error %v: want fetch failed", result, err)
	}
	runs(t, dir, "v0.1.1")
	if _, err := os.Stat(found); err == nil {
		t.Error("the wrong program is still there")
	}
}

// A download that arrives but isn't vouched for is told apart from one that
// doesn't arrive.
func TestInstallUnverified(t *testing.T) {
	downloads(t, map[string]http.HandlerFunc{
		program + "_linux_" + runtime.GOARCH: text("changed"),
		attestedBy:                           text(string(attestation)),
	})
	dir := box(t, "v0.1.1")
	if result, err := install(dir, "", Repo{repo, "1", "1"}, "v1.2.3", true, ptr(readState(dir))); result != "verify failed" || err == nil {
		t.Errorf("%q, error %v: want verify failed", result, err)
	}
	runs(t, dir, "v0.1.1")
}

func ptr[T any](v T) *T { return &v }
