package update

import (
	"encoding/hex"
	"os"
	"testing"

	"github.com/sigstore/sigstore-go/pkg/root"
)

// The fixtures are release v0.1.2's real attestation.json and the Sigstore
// keys (trusted_root.json) as they were when it was saved. amd64 is the
// SHA-256 of that release's big-apple-connect-box_linux_amd64, from its
// checksums.txt.
const (
	realRepo = "malewis5/big-apple-connect-box"
	amd64    = "0e2f525cf486cddca4939df0e0cf1cf57a9310c5501660a332b1d84d1f483e87"
)

func savedRoot(string) (root.TrustedMaterial, error) {
	return root.NewTrustedRootFromPath("testdata/trusted_root.json")
}

func TestCheckAttestation(t *testing.T) {
	trusted, err := savedRoot("")
	if err != nil {
		t.Fatal(err)
	}
	attestation, err := os.ReadFile("testdata/attestation.json")
	if err != nil {
		t.Fatal(err)
	}
	if got, want := subject(realRepo), "https://github.com/malewis5/big-apple-connect-box/.github/workflows/release.yml@refs/heads/main"; got != want {
		t.Fatalf("subject %q, want %q", got, want)
	}
	for _, c := range []struct {
		name, subject, digest string
		ok                    bool
	}{
		{"the release", subject(realRepo), amd64, true},
		{"a changed digest", subject(realRepo), "1" + amd64[1:], false},
		{"another workflow", "https://github.com/" + realRepo + "/.github/workflows/ci.yml@refs/heads/main", amd64, false},
		{"another branch", "https://github.com/" + realRepo + "/.github/workflows/release.yml@refs/heads/dev", amd64, false},
		{"another repository", subject("malewis5/big-apple-connect-box-staging"), amd64, false},
		{"a longer repository name", subject(realRepo + "-evil"), amd64, false},
	} {
		digest, err := hex.DecodeString(c.digest)
		if err != nil {
			t.Fatal(err)
		}
		err = checkAttestation(trusted, c.subject, attestation, digest)
		if (err == nil) != c.ok {
			t.Errorf("%s: error %v, want ok %v", c.name, err, c.ok)
		}
	}
	if err := checkAttestation(trusted, subject(realRepo), []byte("{}"), make([]byte, 32)); err == nil {
		t.Error("an empty attestation passed")
	}
}
