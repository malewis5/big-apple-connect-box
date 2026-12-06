package update

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// downloads stands in for GitHub's release downloads over HTTPS, serving
// each file of release v1.2.3 with the handler under its name, and for
// Sigstore's keys, with the saved copy.
func downloads(t *testing.T, files map[string]http.HandlerFunc) {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name, ok := strings.CutPrefix(r.URL.Path, "/"+repo+"/releases/download/v1.2.3/")
		if !ok || files[name] == nil {
			http.NotFound(w, r)
			return
		}
		files[name](w, r)
	}))
	oldSite, oldTransport, oldRoot := site, client.Transport, trustedRoot
	site, client.Transport, trustedRoot = server.URL, httpsOnly{server.Client().Transport}, savedRoot
	t.Cleanup(func() {
		site, client.Transport, trustedRoot = oldSite, oldTransport, oldRoot
		server.Close()
	})
}

func text(s string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { w.Write([]byte(s)) }
}

// Whatever goes wrong, Fetch leaves no folder behind: not a temporary one,
// and above all not one with the tag's name.
func TestFetchRefuses(t *testing.T) {
	binary := program + "_linux_" + runtime.GOARCH
	attestation, err := os.ReadFile("testdata/attestation.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name  string
		files map[string]http.HandlerFunc
		want  string
	}{
		{"a program that wasn't attested",
			map[string]http.HandlerFunc{binary: text("changed"), attestedBy: text(string(attestation))},
			"does not match any digest"},
		{"no attestation", map[string]http.HandlerFunc{binary: text("program")}, "404"},
		{"an attestation that is too large",
			map[string]http.HandlerFunc{binary: text("program"), attestedBy: text(strings.Repeat("x", attestLimit+1))},
			"larger than"},
		{"a redirect away from HTTPS",
			map[string]http.HandlerFunc{binary: http.RedirectHandler("http://example.com/program", http.StatusFound).ServeHTTP},
			"not HTTPS"},
	} {
		t.Run(c.name, func(t *testing.T) {
			downloads(t, c.files)
			dir := t.TempDir()
			err := Fetch(dir, repo, "v1.2.3")
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Errorf("error %v, want one about %q", err, c.want)
			}
			if left, _ := os.ReadDir(filepath.Join(dir, "versions")); len(left) != 0 {
				t.Errorf("left behind: %v", left)
			}
		})
	}
}

// A run that was cut off leaves a temporary folder, which the next run
// deletes. A folder with the tag's name is complete, so it is kept and
// nothing is downloaded.
func TestFetchLeftovers(t *testing.T) {
	downloads(t, nil)
	dir := t.TempDir()
	for _, path := range []string{"versions/tmp-123", "versions/v1.2.3"} {
		if err := os.MkdirAll(filepath.Join(dir, path), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := Fetch(dir, repo, "v1.2.3"); err != nil {
		t.Fatal(err)
	}
	left, _ := os.ReadDir(filepath.Join(dir, "versions"))
	if len(left) != 1 || left[0].Name() != "v1.2.3" {
		t.Errorf("versions holds %v, want only v1.2.3", left)
	}
}

// The measuring account runs what the update account installs, so anyone
// must be able to enter the folder and run the program.
func TestInstalledModes(t *testing.T) {
	downloads(t, map[string]http.HandlerFunc{program: text("program")})
	versions := t.TempDir()
	tmp, err := os.MkdirTemp(versions, "tmp-")
	if err != nil {
		t.Fatal(err)
	}
	from := site + "/" + repo + "/releases/download/v1.2.3/" + program
	if _, err := download(context.Background(), from, filepath.Join(tmp, program), 0o755, programLimit); err != nil {
		t.Fatal(err)
	}
	final := filepath.Join(versions, "v1.2.3")
	if err := publish(tmp, final); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{final, filepath.Join(final, program)} {
		if info, err := os.Stat(path); err != nil {
			t.Error(err)
		} else if info.Mode().Perm() != 0o755 {
			t.Errorf("%s: mode %v, want 0755", path, info.Mode().Perm())
		}
	}
}
