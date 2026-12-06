package update

import (
	"github.com/sigstore/sigstore-go/pkg/bundle"
	"github.com/sigstore/sigstore-go/pkg/root"
	"github.com/sigstore/sigstore-go/pkg/tuf"
	"github.com/sigstore/sigstore-go/pkg/verify"
)

// issuer is who vouches for a GitHub Actions run's identity.
const issuer = "https://token.actions.githubusercontent.com"

// subject is the one identity whose builds a box installs: repo's release
// workflow, run from the main branch.
func subject(repo string) string {
	return "https://github.com/" + repo + "/.github/workflows/release.yml@refs/heads/main"
}

// trustedRoot returns Sigstore's current keys. It refreshes them into the
// folder cache; when that fails it uses what an earlier run saved there,
// for as long as Sigstore said that stays good. With nothing saved it
// fails. It is a variable so that the tests can use a saved copy.
var trustedRoot = func(cache string) (root.TrustedMaterial, error) {
	opts := tuf.DefaultOptions().WithCachePath(cache)
	trusted, err := root.FetchTrustedRootWithOptions(opts)
	if err != nil {
		trusted, err = root.FetchTrustedRootWithOptions(opts.WithForceCache())
	}
	return trusted, err
}

// checkAttestation returns nil only when attestation is Sigstore's record
// that subject built a file with this SHA-256 digest: signed with a
// certificate issued to subject, and entered in the public log.
func checkAttestation(trusted root.TrustedMaterial, subject string, attestation, digest []byte) error {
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
	identity, err := verify.NewShortCertificateIdentity(issuer, "", subject, "")
	if err != nil {
		return err
	}
	_, err = verifier.Verify(&b, verify.NewPolicy(
		verify.WithArtifactDigest("sha256", digest),
		verify.WithCertificateIdentity(identity)))
	return err
}
