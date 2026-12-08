package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	repoOwner       = "malewis5"
	repoName        = "big-apple-connect-box"
	repoFullName    = repoOwner + "/" + repoName
	imageName       = "big-apple-connect-box_raspberry-pi.img.xz"
	attestationName = "attestation.json"
	signerWorkflow  = repoFullName + "/.github/workflows/release.yml"
	sourceRef       = "refs/heads/main"
)

var (
	releaseTagPattern = regexp.MustCompile(`^v\d+\.\d+\.\d+$`)
	latestLocationRe  = regexp.MustCompile(
		fmt.Sprintf(`^https://github\.com/%s/%s/releases/tag/(v\d+\.\d+\.\d+)$`,
			regexp.QuoteMeta(repoOwner), regexp.QuoteMeta(repoName)),
	)
)

func newDownloadClient() *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			DialContext: (&net.Dialer{
				Timeout:   30 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
			TLSHandshakeTimeout:   15 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second,
		},
	}
}

func resolveLatestTag(client *http.Client) (string, error) {
	noRedirect := *client
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	url := fmt.Sprintf("https://github.com/%s/%s/releases/latest", repoOwner, repoName)
	resp, err := noRedirect.Get(url)
	if err != nil {
		return "", fmt.Errorf("fetch latest release: %w", err)
	}
	defer resp.Body.Close()

	loc := resp.Header.Get("Location")
	matches := latestLocationRe.FindStringSubmatch(loc)
	if len(matches) != 2 {
		return "", fmt.Errorf("could not resolve latest release tag (status %d, location %q)", resp.StatusCode, loc)
	}
	return matches[1], nil
}

func fetchReleaseImage(tag string, out io.Writer) (string, string, error) {
	client := newDownloadClient()
	if tag == "" {
		fmt.Fprintln(out, "Checking latest release...")
		var err error
		tag, err = resolveLatestTag(client)
		if err != nil {
			return "", "", err
		}
	} else if !releaseTagPattern.MatchString(tag) {
		return "", "", fmt.Errorf("invalid release tag %q (expected vX.Y.Z)", tag)
	}

	cacheBase, err := os.UserCacheDir()
	if err != nil {
		return "", "", fmt.Errorf("locate cache directory: %w", err)
	}
	dir := filepath.Join(cacheBase, "bac", tag)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", "", fmt.Errorf("create cache directory: %w", err)
	}

	baseURL := fmt.Sprintf("https://github.com/%s/%s/releases/download/%s", repoOwner, repoName, tag)
	checksumsPath := filepath.Join(dir, "checksums.txt")
	attestationPath := filepath.Join(dir, attestationName)
	imagePath := filepath.Join(dir, imageName)

	// Always refresh checksums.txt and attestation.json so stale metadata can't break verification.
	fmt.Fprintf(out, "Downloading checksums and attestation for %s...\n", tag)
	if err := downloadFile(client, baseURL+"/checksums.txt", checksumsPath, nil); err != nil {
		return "", "", fmt.Errorf("download checksums.txt: %w", err)
	}
	if err := downloadFile(client, baseURL+"/"+attestationName, attestationPath, nil); err != nil {
		return "", "", fmt.Errorf("download %s: %w", attestationName, err)
	}
	expectedHash, err := lookupChecksum(checksumsPath, imageName)
	if err != nil {
		return "", "", err
	}

	// Reuse cached image only if both SHA-256 and Sigstore attestation pass.
	if _, err := os.Stat(imagePath); err == nil {
		fmt.Fprintf(out, "Verifying cached %s (%s)...\n", tag, imageName)
		if err := verifyFileSHA256(imagePath, expectedHash); err == nil {
			if err := verifyAttestation(imagePath, attestationPath); err == nil {
				fmt.Fprintln(out, "SHA-256 and Sigstore attestation verified (cached).")
				return tag, imagePath, nil
			}
			fmt.Fprintln(out, "Cached file failed attestation; re-downloading...")
		} else {
			fmt.Fprintln(out, "Cached file failed checksum; re-downloading...")
		}
	}

	fmt.Fprintf(out, "Downloading %s (%s)...\n", tag, imageName)
	if err := downloadFile(client, baseURL+"/"+imageName, imagePath, out); err != nil {
		return "", "", fmt.Errorf("download %s: %w", imageName, err)
	}

	fmt.Fprintln(out, "Verifying SHA-256...")
	if err := verifyFileSHA256(imagePath, expectedHash); err != nil {
		_ = os.Remove(imagePath)
		return "", "", err
	}
	fmt.Fprintln(out, "Verifying Sigstore attestation...")
	if err := verifyAttestation(imagePath, attestationPath); err != nil {
		_ = os.Remove(imagePath)
		return "", "", err
	}
	fmt.Fprintln(out, "SHA-256 and Sigstore attestation verified.")
	return tag, imagePath, nil
}

func downloadFile(client *http.Client, url, dest string, progressOut io.Writer) error {
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d for %s", resp.StatusCode, url)
	}

	tmp := dest + ".tmp"
	f, err := os.Create(tmp)
	if err != nil {
		return err
	}

	var src io.Reader = resp.Body
	var pr *progressReader
	if progressOut != nil {
		pr = &progressReader{r: resp.Body, out: progressOut, start: time.Now()}
		src = pr
	}

	_, copyErr := io.Copy(f, src)
	closeErr := f.Close()
	if pr != nil {
		pr.finish()
	}
	if copyErr != nil {
		_ = os.Remove(tmp)
		return copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return closeErr
	}
	return os.Rename(tmp, dest)
}

func lookupChecksum(checksumsPath, filename string) (string, error) {
	f, err := os.Open(checksumsPath)
	if err != nil {
		return "", fmt.Errorf("open checksums: %w", err)
	}
	defer f.Close()
	return parseChecksum(f, filename)
}

func parseChecksum(r io.Reader, filename string) (string, error) {
	scanner := bufio.NewScanner(r)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) != 2 {
			continue
		}
		hash := strings.ToLower(fields[0])
		name := strings.TrimPrefix(fields[1], "*")
		if name == filename {
			if len(hash) != 64 {
				return "", fmt.Errorf("invalid sha256 length for %s", filename)
			}
			if _, err := hex.DecodeString(hash); err != nil {
				return "", fmt.Errorf("invalid sha256 hex for %s", filename)
			}
			return hash, nil
		}
	}
	if err := scanner.Err(); err != nil {
		return "", err
	}
	return "", fmt.Errorf("%s not found in checksums.txt", filename)
}

func verifyFileSHA256(path, expected string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open %s: %w", path, err)
	}
	defer f.Close()

	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return fmt.Errorf("hash %s: %w", path, err)
	}
	actual := hex.EncodeToString(h.Sum(nil))
	if actual != strings.ToLower(expected) {
		return fmt.Errorf("sha256 mismatch for %s: got %s, want %s", filepath.Base(path), actual, expected)
	}
	return nil
}

func attestationVerifyArgs(imagePath, bundlePath string) []string {
	return []string{
		"attestation", "verify", imagePath,
		"--repo", repoFullName,
		"--bundle", bundlePath,
		"--signer-workflow", signerWorkflow,
		"--source-ref", sourceRef,
	}
}

func verifyAttestation(imagePath, bundlePath string) error {
	ghPath, err := exec.LookPath("gh")
	if err != nil {
		return errors.New("gh CLI not found in PATH (required to verify release attestation; install with: brew install gh)")
	}
	out, err := exec.Command(ghPath, attestationVerifyArgs(imagePath, bundlePath)...).CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg != "" {
			return fmt.Errorf("attestation verification failed: %w\n%s", err, msg)
		}
		return fmt.Errorf("attestation verification failed: %w", err)
	}
	return nil
}
