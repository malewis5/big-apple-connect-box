package update

import (
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"

	"github.com/sigstore/sigstore-go/pkg/root"
)

// The fixtures are release v0.1.2's real attestation.json and the Sigstore
// keys (trusted_root.json) as they were when it was saved. The ids are the
// real repository's and its owner's. amd64 is the SHA-256 of that
// release's big-apple-connect-box_linux_amd64, from its checksums.txt.
var real = Repo{Name: "malewis5/big-apple-connect-box", ID: "1455771623", OwnerID: "29663600"}

const (
	amd64Name = "big-apple-connect-box_linux_amd64"
	amd64     = "0e2f525cf486cddca4939df0e0cf1cf57a9310c5501660a332b1d84d1f483e87"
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
	for _, c := range []struct {
		why          string
		repo         Repo
		digest, name string
		ok           bool
	}{
		{"the release", real, amd64, amd64Name, true},
		{"a changed digest", real, "1" + amd64[1:], amd64Name, false},
		{"the digest under another file's name", real, amd64, "big-apple-connect-box_linux_arm64", false},
		{"another repository", Repo{real.Name + "-staging", real.ID, real.OwnerID}, amd64, amd64Name, false},
		{"another repository id", Repo{real.Name, "1455771624", real.OwnerID}, amd64, amd64Name, false},
		{"another owner id", Repo{real.Name, real.ID, "29663601"}, amd64, amd64Name, false},
		// The verifier doesn't compare an id it is given empty, so a build
		// that lost one would trust the name alone.
		{"no repository id", Repo{real.Name, "", real.OwnerID}, amd64, amd64Name, false},
		{"no owner id", Repo{real.Name, real.ID, ""}, amd64, amd64Name, false},
		{"neither id", Repo{Name: real.Name}, amd64, amd64Name, false},
		{"no repository name", Repo{"", real.ID, real.OwnerID}, amd64, amd64Name, false},
	} {
		digest, err := hex.DecodeString(c.digest)
		if err != nil {
			t.Fatal(err)
		}
		err = checkAttestation(trusted, c.repo, attestation, digest, c.name)
		if (err == nil) != c.ok {
			t.Errorf("%s: error %v, want ok %v", c.why, err, c.ok)
		}
	}
}

// One damaged file among the saved keys must not stop updates for good:
// the keys are fetched afresh. This asks Sigstore's real key server, so it
// is skipped where that can't be reached.
func TestDamagedKeysHeal(t *testing.T) {
	cache := t.TempDir()
	if _, err := trustedRoot(cache); err != nil {
		t.Skip("Sigstore's key server can't be reached:", err)
	}
	saved, _ := filepath.Glob(filepath.Join(cache, "*", "timestamp.json"))
	if len(saved) != 1 || os.Truncate(saved[0], 0) != nil {
		t.Fatalf("no saved timestamp.json to damage: %v", saved)
	}
	if _, err := trustedRoot(cache); err != nil {
		t.Error(err)
	}
	if info, _ := os.Stat(saved[0]); info == nil || info.Size() == 0 {
		t.Error("the damaged file was not replaced")
	}
}
