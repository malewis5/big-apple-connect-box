package update

import (
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"time"

	"github.com/sigstore/sigstore-go/pkg/bundle"
	"github.com/sigstore/sigstore-go/pkg/fulcio/certificate"
	"github.com/sigstore/sigstore-go/pkg/root"
	"github.com/sigstore/sigstore-go/pkg/tuf"
	"github.com/sigstore/sigstore-go/pkg/verify"
)

// A Repo is the GitHub repository a box takes its releases from. Its name
// can pass to someone else if the repository is ever renamed or deleted;
// the two ids GitHub gave it never do, so a release must carry all three.
type Repo struct {
	Name    string // owner/name
	ID      string // GitHub's number for the repository
	OwnerID string // GitHub's number for its owner
}

// issuer is who vouches for a GitHub Actions run's identity.
const issuer = "https://token.actions.githubusercontent.com"

// refreshLimit is how long Sigstore's key server gets to answer.
const refreshLimit = 30 * time.Second

// trustedRoot returns Sigstore's current keys. It refreshes them into the
// folder cache; when that fails or takes too long it uses what an earlier
// run saved there, for as long as Sigstore said that stays good. A cache
// that can't be used either is deleted and fetched once more: one damaged
// file in it would otherwise stop every update for good. It is a variable
// so that the tests can use a saved copy.
var trustedRoot = func(cache string) (root.TrustedMaterial, error) {
	trusted, err := sigstoreKeys(cache, false)
	if err != nil {
		trusted, err = sigstoreKeys(cache, true)
	}
	if err != nil {
		os.RemoveAll(cache)
		trusted, err = sigstoreKeys(cache, false)
	}
	return trusted, err
}

// sigstoreKeys reads Sigstore's keys through the folder cache: from the
// cache alone when saved is true and it holds them, and otherwise from
// Sigstore's key server, within refreshLimit.
func sigstoreKeys(cache string, saved bool) (root.TrustedMaterial, error) {
	opts := tuf.DefaultOptions().WithCachePath(cache)
	opts.ForceCache = saved
	type result struct {
		trusted *root.TrustedRoot
		err     error
	}
	// The library takes no time limit, so it runs to one side. A buffered
	// channel lets it finish and be forgotten if nobody is waiting.
	done := make(chan result, 1)
	go func() {
		trusted, err := root.FetchTrustedRootWithOptions(opts)
		done <- result{trusted, err}
	}()
	select {
	case r := <-done:
		if r.err != nil {
			return nil, r.err
		}
		return r.trusted, nil
	case <-time.After(refreshLimit):
		return nil, fmt.Errorf("Sigstore's keys didn't arrive within %s", refreshLimit)
	}
}

// checkAttestation returns nil only when attestation is Sigstore's record
// that repo's release workflow, run from the main branch, built a file
// called name with this SHA-256 digest: signed with a certificate issued
// to that workflow in that repository, and entered in the public log. It
// is a variable so that the tests can install releases of their own.
var checkAttestation = func(trusted root.TrustedMaterial, repo Repo, attestation, digest []byte, name string) error {
	// The verifier below doesn't compare an id it is given empty. A build
	// that lost one would then trust the name alone, so it trusts nothing.
	if repo.Name == "" || repo.ID == "" || repo.OwnerID == "" {
		return fmt.Errorf("this build doesn't know its repository's name and both ids (name %q, id %q, owner id %q), so it can verify no release",
			repo.Name, repo.ID, repo.OwnerID)
	}
	var b bundle.Bundle
	if err := b.UnmarshalJSON(attestation); err != nil {
		return err
	}
	verifier, err := verify.NewVerifier(trusted,
		verify.WithSignedCertificateTimestamps(1),
		verify.WithTransparencyLog(1),
		verify.WithObserverTimestamps(1))
	if err != nil {
		return err
	}
	// The matchers fail only on a bad pattern, and none is given.
	workflow, _ := verify.NewSANMatcher("https://github.com/"+repo.Name+"/.github/workflows/release.yml@refs/heads/main", "")
	issuedBy, _ := verify.NewIssuerMatcher(issuer, "")
	identity, err := verify.NewCertificateIdentity(workflow, issuedBy, certificate.Extensions{
		SourceRepositoryIdentifier:      repo.ID,
		SourceRepositoryOwnerIdentifier: repo.OwnerID,
	})
	if err != nil {
		return err
	}
	result, err := verifier.Verify(&b, verify.NewPolicy(
		verify.WithArtifactDigest("sha256", digest),
		verify.WithCertificateIdentity(identity)))
	if err != nil {
		return err
	}
	// One attestation covers every file of a release. The digest has to be
	// the one listed for this file, not for another, such as the program
	// for a different kind of machine.
	for _, file := range result.Statement.GetSubject() {
		if file.GetName() == name && file.GetDigest()["sha256"] == hex.EncodeToString(digest) {
			return nil
		}
	}
	return errors.New("the attestation lists that digest under another file's name, not " + name)
}
