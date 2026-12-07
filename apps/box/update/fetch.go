package update

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/sigstore/sigstore-go/pkg/root"
)

const (
	program      = "big-apple-connect-box"
	asset        = program + "_linux_" + runtime.GOARCH // this machine's program among a release's files
	attestedBy   = "attestation.json"
	programLimit = 64 << 20 // bytes; a release is about 20 MB
	attestLimit  = 1 << 20
	fetchLimit   = 10 * time.Minute
)

// errUnverified marks a download that arrived but that Sigstore's record
// doesn't vouch for. Having no keys to check with is not that: it is
// trouble reaching Sigstore, and says nothing against the release.
var errUnverified = errors.New("not verified")

// client makes every download. It refuses an address that isn't HTTPS,
// whether it is the first one or one a redirect leads to.
var client = &http.Client{Transport: httpsOnly{http.DefaultTransport}}

type httpsOnly struct{ http.RoundTripper }

func (t httpsOnly) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.URL.Scheme != "https" {
		return nil, fmt.Errorf("refusing %s: not HTTPS", r.URL)
	}
	return t.RoundTripper.RoundTrip(r)
}

// fetch downloads release tag of repo for this machine and leaves it in
// dir/versions/<tag>, but only once Sigstore has confirmed that repo's
// release workflow built it. The folder appears under that name in one
// step, by a rename, so a folder with a tag's name is always complete. A
// failure leaves nothing behind.
func fetch(dir string, repo Repo, tag string) error {
	versions := filepath.Join(dir, "versions")
	final := filepath.Join(versions, tag)

	// A run that was cut off leaves its temporary folder. Clear those first.
	leftovers, _ := filepath.Glob(filepath.Join(versions, "tmp-*"))
	for _, path := range leftovers {
		os.RemoveAll(path)
	}
	// The keys come first: without them nothing can be verified, so there
	// is no use downloading a program only to throw it away.
	trusted, err := trustedRoot(filepath.Join(dir, "tuf"))
	if err != nil {
		return fmt.Errorf("no Sigstore keys to verify with: %w", err)
	}
	// A folder that is already here is checked as a download is, every
	// time: something other than this program may have put it there, or
	// changed it since. One that fails is deleted and fetched again.
	if attested(trusted, repo, final) == nil {
		return nil
	}
	if err := os.RemoveAll(final); err != nil {
		return err
	}
	if err := os.MkdirAll(versions, 0o755); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(versions, "tmp-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp) // does nothing once tmp has been renamed

	ctx, cancel := context.WithTimeout(context.Background(), fetchLimit)
	defer cancel()
	from := site + "/" + repo.Name + "/releases/download/" + tag + "/"
	if err := download(ctx, from+asset, filepath.Join(tmp, program), 0o755, programLimit); err != nil {
		return err
	}
	if err := download(ctx, from+attestedBy, filepath.Join(tmp, attestedBy), 0o644, attestLimit); err != nil {
		return err
	}
	if err := attested(trusted, repo, tmp); err != nil {
		return fmt.Errorf("%w: %s is not a release of %s: %v", errUnverified, tag, repo.Name, err)
	}

	return publish(tmp, final)
}

// attested returns nil only when the program in folder is the file that the
// attestation beside it vouches for. It reads the program as it is on
// disk, so what it checks is what would be run.
func attested(trusted root.TrustedMaterial, repo Repo, folder string) error {
	f, err := os.Open(filepath.Join(folder, program))
	if err != nil {
		return err
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, f); err != nil {
		return err
	}
	attestation, err := os.ReadFile(filepath.Join(folder, attestedBy))
	if err != nil {
		return err
	}
	return checkAttestation(trusted, repo, attestation, hash.Sum(nil), asset)
}

// publish gives the finished folder tmp its name, final. The measuring
// account runs the program, so the folder is opened to it first: one made
// by MkdirTemp is closed to all but its owner. Everything is on disk
// before the folder gets its name.
func publish(tmp, final string) error {
	if err := os.Chmod(tmp, 0o755); err != nil {
		return err
	}
	if err := syncDir(tmp); err != nil {
		return err
	}
	if err := os.Rename(tmp, final); err != nil {
		return err
	}
	return syncDir(filepath.Dir(final))
}

// download saves what is at url to a new file at path, with the given
// mode. It refuses more than limit bytes. The file is on disk when
// download returns.
func download(ctx context.Context, url, path string, mode os.FileMode, limit int64) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("%s: %s", url, resp.Status)
	}

	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := io.Copy(f, io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return fmt.Errorf("%s: %w", url, err)
	}
	if n > limit {
		return fmt.Errorf("%s: larger than %d bytes", url, limit)
	}
	// Set the mode outright: the mode given at creation is cut down by
	// the umask.
	if err := f.Chmod(mode); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	return f.Close()
}

// syncDir puts a folder's list of names on disk, so that a file created in
// it or renamed into it survives a power cut.
func syncDir(path string) error {
	d, err := os.Open(path)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
