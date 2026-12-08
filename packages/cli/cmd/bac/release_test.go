package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestParseChecksum(t *testing.T) {
	want := strings.Repeat("a", 64)
	body := strings.Join([]string{
		strings.Repeat("b", 64) + "  big-apple-connect-box_linux_arm64",
		want + "  big-apple-connect-box_raspberry-pi.img.xz",
		strings.Repeat("c", 64) + "  LICENSE",
	}, "\n")

	got, err := parseChecksum(strings.NewReader(body), imageName)
	if err != nil {
		t.Fatalf("parseChecksum failed: %v", err)
	}
	if got != want {
		t.Fatalf("got %s, want %s", got, want)
	}

	if _, err := parseChecksum(strings.NewReader("deadbeef  "+imageName), imageName); err == nil {
		t.Fatal("expected error for short sha256")
	}
	if _, err := parseChecksum(strings.NewReader(strings.Repeat("b", 64)+"  other.img"), imageName); err == nil {
		t.Fatal("expected error when image is missing")
	}
}

func TestVerifyFileSHA256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.img.xz")
	payload := []byte("golden-image-bytes")
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(payload)
	expected := hex.EncodeToString(sum[:])

	if err := verifyFileSHA256(path, expected); err != nil {
		t.Fatalf("expected matching sha256 to pass, got: %v", err)
	}
	if err := verifyFileSHA256(path, strings.Repeat("0", 64)); err == nil {
		t.Fatal("expected mismatch error")
	}
}

func TestLatestLocationPattern(t *testing.T) {
	valid := "https://github.com/malewis5/big-apple-connect-box/releases/tag/v0.4.2"
	matches := latestLocationRe.FindStringSubmatch(valid)
	if len(matches) != 2 || matches[1] != "v0.4.2" {
		t.Fatalf("unexpected match for valid tag URL: %+v", matches)
	}
	if latestLocationRe.MatchString("https://github.com/other/repo/releases/tag/v0.4.2") {
		t.Fatal("should not match other repository")
	}
}

func TestAttestationVerifyArgs(t *testing.T) {
	args := attestationVerifyArgs("/tmp/box.img.xz", "/tmp/attestation.json")
	got := strings.Join(args, " ")
	want := "attestation verify /tmp/box.img.xz --repo malewis5/big-apple-connect-box --bundle /tmp/attestation.json --signer-workflow malewis5/big-apple-connect-box/.github/workflows/release.yml --source-ref refs/heads/main"
	if got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}
