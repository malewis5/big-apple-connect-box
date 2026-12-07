// Package update is how a box replaces its own program with a newer
// release. Nobody can reach a box once it is in a home, so every step
// refuses what it can't prove rather than guess.
package update

import (
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"golang.org/x/mod/semver"
)

// site is where releases are published. The tests point it at their own
// server.
var site = "https://github.com"

// releaseTag is the only shape of version that is ever installed, or
// updated from: vX.Y.Z and nothing more.
var releaseTag = regexp.MustCompile(`^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

// Check returns the tag of repo's latest release and whether it is newer
// than version. A version that isn't a release tag, such as "dev" or a
// commit, has nothing newer: that build never updates.
func Check(repo, version string) (tag string, newer bool, err error) {
	// GitHub answers this address with a redirect to the latest release.
	// The redirect is read and never followed, so the answer can only be a
	// tag of this repository.
	client := http.Client{
		Timeout:       30 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	releases := site + "/" + repo + "/releases/"
	resp, err := client.Get(releases + "latest")
	if err != nil {
		return "", false, err
	}
	resp.Body.Close()

	// Read as a browser would, so a redirect that leaves out the host is
	// as good as one that names it.
	var location string
	if to, err := resp.Location(); err == nil {
		location = to.String()
	}
	tag, ok := strings.CutPrefix(location, releases+"tag/")
	if !ok || !releaseTag.MatchString(tag) {
		return "", false, fmt.Errorf("latest release: %s redirected to %q, which is not a release of %s",
			resp.Status, location, repo)
	}
	return tag, releaseTag.MatchString(version) && semver.Compare(tag, version) > 0, nil
}
