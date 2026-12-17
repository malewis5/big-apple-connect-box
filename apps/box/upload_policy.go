package main

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	uploadConfigFile = "upload.json"
	ingestPath       = "/api/v1/ingest"
	uploadPolicyPath = "/api/v1/upload-policy"
)

type uploadConfig struct {
	Endpoint    string `json:"endpoint"`
	IngestToken string `json:"ingest_token"`
}

var bearerToken = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)

func loadUploadConfig(path string) (uploadConfig, bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return uploadConfig{}, false, nil
	}
	if err != nil {
		return uploadConfig{}, false, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() > 4096 {
		return uploadConfig{}, false, errors.New("upload.json must be a small regular file with mode 0600")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return uploadConfig{}, false, err
	}
	var cfg uploadConfig
	if json.Unmarshal(data, &cfg, json.RejectUnknownMembers(true)) != nil || !bearerToken.MatchString(cfg.IngestToken) {
		return uploadConfig{}, false, errors.New("invalid upload.json")
	}
	// Require exactly the provisioned path, with no userinfo, query or fragment.
	u, err := url.Parse(cfg.Endpoint)
	if err != nil || u.Hostname() == "" || cfg.Endpoint != u.Scheme+"://"+u.Host+ingestPath {
		return uploadConfig{}, false, errors.New("invalid upload.json ingest endpoint")
	}
	loopback := u.Hostname() == "localhost" || u.Hostname() == "127.0.0.1" || u.Hostname() == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && loopback) {
		return uploadConfig{}, false, errors.New("endpoint must use https (http is only allowed for localhost)")
	}
	return cfg, true, nil
}

// An upload policy lasts only for the current run. An empty boundary means
// no sharing. Never log the request, response body or server-controlled errors.
func fetchUploadPolicy(ctx context.Context, dir string, client *http.Client) (uploadConfig, string, error) {
	cfg, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok {
		return uploadConfig{}, "", err
	}
	endpoint := strings.TrimSuffix(cfg.Endpoint, ingestPath) + uploadPolicyPath
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return uploadConfig{}, "", errors.New("invalid upload policy endpoint")
	}
	req.Header.Set("Authorization", "Bearer "+cfg.IngestToken)
	req.Header.Set("User-Agent", "")
	resp, err := client.Do(req)
	if err != nil {
		return uploadConfig{}, "", errors.New("upload policy request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return uploadConfig{}, "", fmt.Errorf("upload policy request rejected (HTTP %d)", resp.StatusCode)
	}
	since, err := parseUploadPolicy(resp.Body)
	if err != nil || since == "" {
		return uploadConfig{}, "", err
	}
	// Don't apply a late response to a box that was reprovisioned mid-request.
	current, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok || current != cfg {
		return uploadConfig{}, "", errors.New("upload.json changed during upload policy check")
	}
	return cfg, since, nil
}

// Exactly one key: null disables sharing; a missing or malformed boundary
// is an error. json/v2 rejects duplicate keys as well as trailing data.
func parseUploadPolicy(r io.Reader) (string, error) {
	const limit = 1024
	invalid := errors.New("invalid upload policy")
	body, err := io.ReadAll(io.LimitReader(r, limit+1))
	var policy map[string]*string
	if err != nil || len(body) > limit || json.Unmarshal(body, &policy) != nil || len(policy) != 1 {
		return "", invalid
	}
	since, ok := policy["upload_since"]
	if !ok {
		return "", invalid
	}
	if since == nil {
		return "", nil
	}
	if !canonicalUploadTime(*since) {
		return "", invalid
	}
	return *since, nil
}

// Local health is always available. Only Mender's inventory command checks
// sharing, leaving room for the snapshot within the wrapper's 12s timeout.
func runInventory(dir string, client *http.Client, h host, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, since, err := fetchUploadPolicy(ctx, dir, uploadClient(client))
	if err != nil || since == "" {
		return err
	}
	reportHealth(dir, h, out, since)
	return nil
}
