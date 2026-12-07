package update

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"time"
)

// validSeed is the only shape of key file that is used: a 32-byte Ed25519
// seed, in lowercase hex.
var validSeed = regexp.MustCompile(`^[0-9a-f]{64}$`)

// now is the box's clock. It is a variable so that the tests can move it.
var now = time.Now

// boxKey returns this box's private key. Its seed is made from
// crypto/rand the first time it is needed and kept in the file key, which
// only the update account may read: a key file open to anyone else is
// closed to them first. The key is all that tells the fleet page one box
// from another, so it is the box's only secret. A key file that can't be
// read is an error, never a reason for a new identity; only one whose
// contents are damaged is replaced, and the box is then a new box.
func boxKey(dir string) (ed25519.PrivateKey, error) {
	path := filepath.Join(dir, "key")
	f, info, err := openRegular(path)
	if errors.Is(err, os.ErrNotExist) {
		return newKey(path)
	}
	if err != nil {
		return nil, fmt.Errorf("the box's key: %w", err)
	}
	defer f.Close()
	if info.Mode().Perm() != 0o600 {
		if err := f.Chmod(0o600); err != nil {
			return nil, fmt.Errorf("the box's key: %w", err)
		}
	}
	saved, err := io.ReadAll(io.LimitReader(f, 2*ed25519.SeedSize+1))
	if err != nil {
		return nil, fmt.Errorf("the box's key: %w", err)
	}
	if !validSeed.Match(saved) {
		return newKey(path)
	}
	seed, _ := hex.DecodeString(string(saved)) // never fails: checked above
	return ed25519.NewKeyFromSeed(seed), nil
}

// newKey makes a key and saves its seed at path.
func newKey(path string) (ed25519.PrivateKey, error) {
	seed := make([]byte, ed25519.SeedSize)
	rand.Read(seed) // never fails
	if err := writeFile(path, []byte(hex.EncodeToString(seed)), 0o600); err != nil {
		return nil, err
	}
	return ed25519.NewKeyFromSeed(seed), nil
}

// boxID is what the fleet page calls a box: the SHA-256 of its public key,
// in hex. Nothing in it says whose box it is or where.
func boxID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:])
}

// staggerDelay is how long after a release is first seen this box waits
// before it installs it: from 0 to 47 hours, fixed for each box by its
// key. Boxes take a release in turn, so a bad one reaches a few of them
// and is pulled before it reaches the rest.
func staggerDelay(pub ed25519.PublicKey) time.Duration {
	sum := sha256.Sum256(pub)
	return time.Duration(binary.BigEndian.Uint32(sum[:4])%48) * time.Hour
}

// sign has key sign req, whose body is body, in the three headers the fleet
// page checks. What is signed is the method, the path, the time in Unix
// seconds and the SHA-256 of the body, one to a line: the page refuses a
// request that is changed, sent to another address, or more than two
// minutes old.
func sign(req *http.Request, key ed25519.PrivateKey, body []byte) {
	ts := strconv.FormatInt(now().Unix(), 10)
	sum := sha256.Sum256(body)
	message := req.Method + "\n" + req.URL.Path + "\n" + ts + "\n" + hex.EncodeToString(sum[:])
	req.Header.Set("X-Box-PubKey", hex.EncodeToString(key.Public().(ed25519.PublicKey)))
	req.Header.Set("X-Box-Timestamp", ts)
	req.Header.Set("X-Box-Sig", hex.EncodeToString(ed25519.Sign(key, []byte(message))))
}
