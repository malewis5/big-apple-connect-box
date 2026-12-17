package main

import (
	"context"
	"encoding/json/jsontext"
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
	activationPath   = "/api/v1/activation"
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

// Sharing permission lasts only for the current run. An empty boundary means
// no sharing. Never log the request, response body or server-controlled errors.
func checkSharing(ctx context.Context, dir string, client *http.Client) (uploadConfig, string, error) {
	cfg, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok {
		return uploadConfig{}, "", err
	}
	endpoint := strings.TrimSuffix(cfg.Endpoint, ingestPath) + activationPath
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return uploadConfig{}, "", errors.New("invalid activation endpoint")
	}
	req.Header.Set("Authorization", "Bearer "+cfg.IngestToken)
	req.Header.Set("User-Agent", "")
	resp, err := client.Do(req)
	if err != nil {
		return uploadConfig{}, "", errors.New("activation request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return uploadConfig{}, "", fmt.Errorf("activation rejected (HTTP %d)", resp.StatusCode)
	}
	since, err := sharingBoundary(resp.Body)
	if err != nil || since == "" {
		return uploadConfig{}, "", err
	}
	// Don't apply a late response to a box that was reprovisioned mid-request.
	current, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok || current != cfg {
		return uploadConfig{}, "", errors.New("upload.json changed during activation")
	}
	return cfg, since, nil
}

// Require the exact UTC millisecond format used by SQLite. Only timestamps
// in this format can be compared as strings, including at the consent boundary.
func sharingBoundary(r io.Reader) (string, error) {
	var reply struct {
		Active      *bool          `json:"active"`
		UploadSince jsontext.Value `json:"upload_since"`
	}
	const limit = 1024
	invalid := errors.New("invalid activation response")
	body, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil || len(body) > limit || json.Unmarshal(body, &reply, json.RejectUnknownMembers(true)) != nil || reply.Active == nil {
		return "", invalid
	}
	if !*reply.Active {
		if len(reply.UploadSince) != 0 {
			return "", invalid
		}
		return "", nil
	}
	var since string
	if json.Unmarshal(reply.UploadSince, &since) != nil {
		return "", invalid
	}
	if !canonicalUploadTime(since) {
		return "", invalid
	}
	return since, nil
}

// Local health is always available. Only Mender's inventory command checks
// sharing, leaving room for the snapshot within the wrapper's 12s timeout.
func runInventory(dir string, client *http.Client, h host, out io.Writer) error {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	_, since, err := checkSharing(ctx, dir, uploadClient(client))
	if err != nil || since == "" {
		return err
	}
	runHealth(dir, h, out)
	return nil
}
