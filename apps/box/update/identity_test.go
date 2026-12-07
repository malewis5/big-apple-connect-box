package update

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Fixed keys for the tests, as they would be saved in the key file. A box
// with seed waits 31 hours for its turn; one with noWait waits none.
const (
	seed   = "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60"
	noWait = "000000000000000000000000000000000000000000000000000000000000008f"
)

// keyed gives the box in dir the fixed key, and returns its public half.
func keyed(t *testing.T, dir string) ed25519.PublicKey {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, "key"), []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	raw, _ := hex.DecodeString(seed)
	return ed25519.NewKeyFromSeed(raw).Public().(ed25519.PublicKey)
}

// The key is made once, as 64 hex characters only its owner can read, and
// read back the same each time. A damaged key file is replaced.
func TestBoxKey(t *testing.T) {
	dir := t.TempDir()
	key, err := boxKey(dir)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "key")
	saved, _ := os.ReadFile(path)
	if !validSeed.Match(saved) || hex.EncodeToString(key.Seed()) != string(saved) {
		t.Errorf("key file %q, want the seed in lowercase hex", saved)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Errorf("key has mode %v, want 0600", info.Mode().Perm())
	}
	again, err := boxKey(dir)
	if err != nil || !again.Equal(key) {
		t.Errorf("a second read gave another key (%v)", err)
	}
	for _, damaged := range []string{"192.168.0.1", strings.ToUpper(seed), seed + "\n", seed[:62]} {
		os.WriteFile(path, []byte(damaged), 0o600)
		if next, err := boxKey(dir); err != nil || next.Equal(key) {
			t.Errorf("after %q: the same key, or error %v", damaged, err)
		}
		if saved, _ := os.ReadFile(path); !validSeed.Match(saved) {
			t.Errorf("after %q: key file %q", damaged, saved)
		}
	}
}

// A box id is the SHA-256 of the public key; the key file's own key gives
// its own id.
func TestBoxID(t *testing.T) {
	pub := keyed(t, t.TempDir())
	sum := sha256.Sum256(pub)
	if got := boxID(pub); got != hex.EncodeToString(sum[:]) || len(got) != 64 {
		t.Errorf("id %q", got)
	}
}

// What is signed is exactly method, path, time and the body's SHA-256, a
// line each. A request changed in any of them doesn't verify.
func TestSign(t *testing.T) {
	at(t, time.Unix(1796666400, 0))
	dir := t.TempDir()
	pub := keyed(t, dir)
	key, _ := boxKey(dir)
	body := []byte(`{"version":"v0.1.6"}`)
	req, _ := http.NewRequest(http.MethodPost, "https://fleet.example/api/checkin?x=1", nil)
	sign(req, key, body)

	if got := req.Header.Get("X-Box-PubKey"); got != hex.EncodeToString(pub) {
		t.Errorf("public key %q", got)
	}
	if got := req.Header.Get("X-Box-Timestamp"); got != "1796666400" {
		t.Errorf("timestamp %q", got)
	}
	sigHex := req.Header.Get("X-Box-Sig")
	sig, err := hex.DecodeString(sigHex)
	if err != nil || len(sigHex) != 128 || sigHex != strings.ToLower(sigHex) {
		t.Fatalf("signature %q", sigHex)
	}
	sum := sha256.Sum256(body)
	want := "POST\n/api/checkin\n1796666400\n" + hex.EncodeToString(sum[:])
	if !ed25519.Verify(pub, []byte(want), sig) {
		t.Errorf("signature doesn't verify over %q", want)
	}
	other := sha256.Sum256([]byte(`{"version":"v9.9.9"}`))
	for _, changed := range []string{
		"GET\n/api/checkin\n1796666400\n" + hex.EncodeToString(sum[:]),
		"POST\n/api/upload\n1796666400\n" + hex.EncodeToString(sum[:]),
		"POST\n/api/checkin\n1796666401\n" + hex.EncodeToString(sum[:]),
		"POST\n/api/checkin\n1796666400\n" + hex.EncodeToString(other[:]),
	} {
		if ed25519.Verify(pub, []byte(changed), sig) {
			t.Errorf("signature verifies over %q too", changed)
		}
	}
}

// The delay is the key's SHA-256, first four bytes big-endian, modulo 48,
// in hours.
func TestStaggerDelay(t *testing.T) {
	pub := keyed(t, t.TempDir())
	sum := sha256.Sum256(pub)
	n := uint32(sum[0])<<24 | uint32(sum[1])<<16 | uint32(sum[2])<<8 | uint32(sum[3])
	if got, want := staggerDelay(pub), time.Duration(n%48)*time.Hour; got != want || got != 31*time.Hour {
		t.Errorf("delay %v, want %v and 31h", got, want)
	}
	raw, _ := hex.DecodeString(noWait)
	if got := staggerDelay(ed25519.NewKeyFromSeed(raw).Public().(ed25519.PublicKey)); got != 0 {
		t.Errorf("noWait's delay %v, want 0", got)
	}
	seen := map[time.Duration]bool{}
	for i := range 2000 {
		var raw [32]byte
		raw[0], raw[1] = byte(i), byte(i>>8)
		d := staggerDelay(ed25519.NewKeyFromSeed(raw[:]).Public().(ed25519.PublicKey))
		if d < 0 || d >= 48*time.Hour || d%time.Hour != 0 {
			t.Fatalf("delay %v out of range", d)
		}
		seen[d] = true
	}
	if len(seen) != 48 {
		t.Errorf("%d different delays over 2000 keys, want all 48", len(seen))
	}
}

// A key file someone else could read is closed to them, and kept. One that
// isn't a plain file, or can't be read, is an error: the box's identity is
// never replaced over it.
func TestBoxKeyBoundary(t *testing.T) {
	dir := t.TempDir()
	pub := keyed(t, dir)
	path := filepath.Join(dir, "key")
	os.Chmod(path, 0o644)
	key, err := boxKey(dir)
	if err != nil || !key.Public().(ed25519.PublicKey).Equal(pub) {
		t.Fatalf("error %v, or another key", err)
	}
	if info, _ := os.Stat(path); info.Mode().Perm() != 0o600 {
		t.Errorf("key has mode %v, want 0600", info.Mode().Perm())
	}

	elsewhere := filepath.Join(t.TempDir(), "key")
	os.WriteFile(elsewhere, []byte(noWait), 0o600)
	os.Remove(path)
	os.Symlink(elsewhere, path)
	if _, err := boxKey(dir); err == nil {
		t.Error("a link was taken for the key")
	}
	if target, err := os.Readlink(path); err != nil || target != elsewhere {
		t.Errorf("the link was replaced: %q, %v", target, err)
	}

	if os.Getuid() != 0 {
		os.Remove(path)
		os.WriteFile(path, []byte(seed), 0o000)
		if _, err := boxKey(dir); err == nil {
			t.Error("a key that can't be read gave a key")
		}
		os.Chmod(path, 0o600)
		if saved, _ := os.ReadFile(path); string(saved) != seed {
			t.Errorf("the key was replaced with %q", saved)
		}
	}
}
