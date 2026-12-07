package update

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const repo = "owner/box"

// github stands in for GitHub: it answers the latest-release address with a
// redirect to location, in which SITE is the server's own address. Any
// other request fails the test, so a followed redirect is caught.
func github(t *testing.T, location string) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/"+repo+"/releases/latest" {
			t.Errorf("asked for %s", r.URL.Path)
		}
		if location != "" {
			w.Header().Set("Location", strings.ReplaceAll(location, "SITE", "http://"+r.Host))
		}
		w.WriteHeader(http.StatusFound)
	}))
	old := site
	site = server.URL
	t.Cleanup(func() {
		site = old
		server.Close()
	})
}

func TestCheck(t *testing.T) {
	github(t, "SITE/owner/box/releases/tag/v0.1.10")
	for _, c := range []struct {
		name, version string
		newer         bool
	}{
		{"newer", "v0.1.2", true},
		{"newer by number, not by text", "v0.1.9", true},
		{"same", "v0.1.10", false},
		{"older", "v0.2.0", false},
		{"not a release", "dev", false},
		{"a commit", "5d607fc5af54", false},
		{"a pre-release", "v0.1.2-rc.1", false},
	} {
		tag, newer, err := Check(repo, c.version)
		if err != nil || tag != "v0.1.10" || newer != c.newer {
			t.Errorf("%s: got %q, newer %v, error %v: want v0.1.10, newer %v", c.name, tag, newer, err, c.newer)
		}
	}

	// A redirect may leave out the host.
	github(t, "/owner/box/releases/tag/v0.1.11")
	if tag, newer, err := Check(repo, "v0.1.10"); err != nil || tag != "v0.1.11" || !newer {
		t.Errorf("a redirect without a host: got %q, newer %v, error %v", tag, newer, err)
	}
}

// A redirect that isn't exactly a release tag of this repository is
// refused, whatever it looks like.
func TestCheckRefuses(t *testing.T) {
	for name, location := range map[string]string{
		"no redirect":        "",
		"no releases":        "SITE/owner/box/releases",
		"short tag":          "SITE/owner/box/releases/tag/v1.2",
		"pre-release":        "SITE/owner/box/releases/tag/v1.2.3-rc.1",
		"no v":               "SITE/owner/box/releases/tag/1.2.3",
		"leading zero":       "SITE/owner/box/releases/tag/v1.02.3",
		"more after the tag": "SITE/owner/box/releases/tag/v1.2.3/assets",
		"a climb out":        "SITE/owner/box/releases/tag/../../../../other/box/releases/tag/v1.2.3",
		"a query":            "SITE/owner/box/releases/tag/v1.2.3?x=1",
		"another host":       "https://example.com/owner/box/releases/tag/v1.2.3",
		"a longer host":      "SITE.example.com/owner/box/releases/tag/v1.2.3",
		"another repository": "SITE/other/box/releases/tag/v1.2.3",
		"no host, another":   "/other/box/releases/tag/v1.2.3",
	} {
		t.Run(name, func(t *testing.T) {
			github(t, location)
			if tag, newer, err := Check(repo, "v0.0.1"); err == nil || tag != "" || newer {
				t.Errorf("got %q, newer %v, error %v: want an error and nothing else", tag, newer, err)
			}
		})
	}
}

// A server that can't be reached is an error, not "nothing newer".
func TestCheckUnreachable(t *testing.T) {
	github(t, "")
	site = "http://127.0.0.1:1"
	if _, _, err := Check(repo, "v0.0.1"); err == nil {
		t.Error("no error")
	}
}
