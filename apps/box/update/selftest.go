package update

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// TryAgain is the exit code of a self-test that showed nothing about the
// release. selfTest lists what each code means.
const TryAgain = 75

// ErrTryAgain marks a self-test that ended without showing anything about
// the release: it couldn't reach GitHub or Sigstore, found a still newer
// release, ran out of time, or was killed, as when the box shuts down.
var ErrTryAgain = errors.New("try again after the next check")

// selfTestLimit is how long a new release gets to test itself, which
// includes refreshing Sigstore's keys. It is a variable so that the tests
// needn't wait for it.
var selfTestLimit = 12 * time.Minute

// selfTest has the fetched release tag test itself on this box, and
// returns nil only when it exits 0. The new program is run by its full
// path, in the update folder, with an empty environment. A release that
// fails loses its folder; one that is to be tried again keeps it.
func selfTest(dir, tag string) error {
	folder, err := filepath.Abs(filepath.Join(dir, "versions", tag))
	if err != nil {
		return fmt.Errorf("%w: %v", ErrTryAgain, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), selfTestLimit)
	defer cancel()
	cmd := exec.CommandContext(ctx, filepath.Join(folder, program), "selftest")
	cmd.Dir = dir
	cmd.Env = []string{}
	cmd.Stderr = os.Stderr          // why it failed, for the log
	cmd.WaitDelay = 5 * time.Second // don't wait on anything it left running
	err = cmd.Run()

	// The exit codes of a self-test. Every release, old and new, reads or
	// sends them, so they can never change:
	//
	//	0     the release can update a box: switch to it
	//	75    nothing was shown about the release: no strike, try again
	//	else  the release is bad: a strike
	//
	// Running past the limit, or being killed, counts as 75.
	var exit *exec.ExitError
	switch {
	case err == nil:
		return nil
	case ctx.Err() != nil:
		return fmt.Errorf("%w: the self-test of %s ran past %s", ErrTryAgain, tag, selfTestLimit)
	case errors.As(err, &exit) && (exit.ExitCode() == TryAgain || exit.ExitCode() == -1): // -1: ended by a signal
		return fmt.Errorf("%w: the self-test of %s: %v", ErrTryAgain, tag, err)
	}
	os.RemoveAll(folder)
	return fmt.Errorf("the self-test of %s failed: %w", tag, err)
}

// executable returns the path of the program running. It is a variable so
// that the tests can stand a release folder in for the test binary.
var executable = os.Executable

// SelfTest is the part of a release's self-test that shows it can update
// a box in its turn. In the empty folder scratch it sets up a box whose
// version is older than any release, and runs one wake of it: check,
// fetch, verify, flip, state. Only the self-test is left out, since this
// is it. It passes when that box ends up on version, this program's own.
//
// The box has just downloaded this program, so it isn't downloaded again:
// the scratch box takes it, and the attestation beside it, from a server
// of this program's own on 127.0.0.1 that answers as GitHub does, and may
// reach nothing else. It still checks them against Sigstore's record as
// any release is checked.
func SelfTest(scratch string, repo Repo, version string) error {
	if !releaseTag.MatchString(version) {
		return fmt.Errorf("%q is not a release, so no box can update to it", version)
	}
	exe, err := executable()
	if err != nil {
		return err
	}
	stop, err := serveRelease(exe, repo, version)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrTryAgain, err)
	}
	defer stop()

	first := filepath.Join(scratch, "first")
	if err := os.Mkdir(first, 0o755); err != nil {
		return err
	}
	if err := os.Symlink(exe, filepath.Join(first, program)); err != nil {
		return err
	}
	if err := os.Symlink("first", filepath.Join(scratch, "stable")); err != nil {
		return err
	}
	err = wake(scratch, "", repo, "v0.0.0", false)
	switch readState(scratch).LastResult {
	case "check failed", "fetch failed":
		// Most often Sigstore's keys couldn't be had. That is no fault of
		// the release.
		return fmt.Errorf("%w: %v", ErrTryAgain, err)
	}
	if err != nil {
		return err
	}
	if now, _ := os.Readlink(filepath.Join(scratch, "stable")); now != filepath.Join("versions", version) {
		return fmt.Errorf("the scratch box ended on %q, not on %s", now, version)
	}
	return nil
}

// serveRelease answers as GitHub would for release version of repo, from
// 127.0.0.1: its latest release is version, whose program is the file at
// exe and whose attestation is the one beside it. Until stop is called,
// downloads go to it and nowhere else.
func serveRelease(exe string, repo Repo, version string) (stop func(), err error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	local := "http://" + ln.Addr().String()
	releases := "/" + repo.Name + "/releases/"
	file := func(path string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, path) }
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+releases+"latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, local+releases+"tag/"+version, http.StatusFound)
	})
	mux.Handle("GET "+releases+"download/"+version+"/"+asset, file(exe))
	mux.Handle("GET "+releases+"download/"+version+"/"+attestedBy, file(filepath.Join(filepath.Dir(exe), attestedBy)))
	server := &http.Server{Handler: mux}
	go server.Serve(ln)

	oldSite, oldClient := site, client
	site = local
	client = &http.Client{Transport: onlyTo{ln.Addr().String(), &http.Transport{}}}
	return func() {
		site, client = oldSite, oldClient
		server.Close()
	}, nil
}

// onlyTo refuses every request but plain HTTP to host, the self-test's own
// server, whether it is the first one or one a redirect leads to.
type onlyTo struct {
	host string
	http.RoundTripper
}

func (t onlyTo) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "http" || r.URL.Host != t.host {
		return nil, fmt.Errorf("refusing %s: not the self-test's own server", r.URL)
	}
	return t.RoundTripper.RoundTrip(r)
}
