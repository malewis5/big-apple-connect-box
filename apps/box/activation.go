package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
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
)

const (
	uploadConfigFile = "upload.json"
	activationFile   = "activation.json"
	ingestPath       = "/api/v1/ingest"
	activationPath   = "/api/v1/activation"
	managedWrapper   = "/usr/lib/big-apple-connect-box/mender-inventory-bac-health"
)

type uploadConfig struct {
	Endpoint    string `json:"endpoint"`
	IngestToken string `json:"ingest_token"`
	LocalOnly   bool   `json:"-"`
}

// Reject links, devices and inadvertently shared copies of either file.
func readPrivateFile(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0o600 || info.Size() > 4096 {
		return nil, fmt.Errorf("%s must be a small regular file with mode 0600", path)
	}
	return os.ReadFile(path)
}

var bearerToken = regexp.MustCompile(`^[A-Za-z0-9._~+/-]+=*$`)

func loadUploadConfig(path string) (uploadConfig, bool, error) {
	data, err := readPrivateFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return uploadConfig{}, false, nil
	}
	if err != nil {
		return uploadConfig{}, false, err
	}
	// The standalone opt-in is a different document, never an option on a
	// managed config. In particular, a partial credential pair isn't local.
	var standalone struct {
		LocalOnly bool `json:"local_only"`
	}
	if json.Unmarshal(data, &standalone, json.RejectUnknownMembers(true)) == nil && standalone.LocalOnly {
		return uploadConfig{LocalOnly: true}, true, nil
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

// Neither measurement nor inventory ever calls the server. A missing config
// or an activation for another identity means no work, even if databases exist.
func measurementDir(dir string) (string, error) {
	cfg, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok {
		return "", err
	}
	if cfg.LocalOnly {
		return standaloneDir(dir, managedWrapper)
	}
	return activatedDir(dir, cfg)
}

func standaloneDir(dir, wrapper string) (string, error) {
	// Only managed installs ship this wrapper in the live application directory.
	// Also refuse a previously activated card even after a standalone reinstall.
	for _, path := range []string{wrapper, filepath.Join(dir, activationFile)} {
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return "", errors.New("local_only is not available on managed boxes")
		}
	}
	return dir, nil
}

// Bind both the endpoint and a fresh directory name to the exact ingest token.
// Never store the token in the marker or put a token-derived ID in a path/log.
type activation struct {
	Dir string `json:"data_dir"`
	Tag string `json:"tag"`
}

func (cfg uploadConfig) tag(dir string) string {
	mac := hmac.New(sha256.New, []byte(cfg.IngestToken))
	io.WriteString(mac, cfg.Endpoint+"\x00"+dir)
	return hex.EncodeToString(mac.Sum(nil))
}

func activatedDir(dir string, cfg uploadConfig) (string, error) {
	data, err := readPrivateFile(filepath.Join(dir, activationFile))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var a activation
	if json.Unmarshal(data, &a, json.RejectUnknownMembers(true)) != nil ||
		!strings.HasPrefix(a.Dir, "measurements-") || filepath.Base(a.Dir) != a.Dir || a.Tag != cfg.tag(a.Dir) {
		return "", nil
	}
	path := filepath.Join(dir, a.Dir)
	info, err := os.Lstat(path)
	if err != nil || !info.IsDir() || info.Mode().Perm() != 0o700 {
		return "", errors.New("missing or unsafe activation directory")
	}
	return path, nil
}

func activate(dir string, cfg uploadConfig) (string, error) {
	// Don't publish a late response for a config replaced during the poll.
	current, ok, err := loadUploadConfig(filepath.Join(dir, uploadConfigFile))
	if err != nil || !ok || current != cfg {
		return "", errors.New("upload.json changed during activation")
	}
	// Do not import flat files or repurpose a previous box's databases, WALs,
	// cursors or retry queue. A writer already in flight keeps its own path.
	path, err := os.MkdirTemp(dir, "measurements-")
	if err != nil {
		return "", err
	}
	name := filepath.Base(path)
	data, err := json.Marshal(activation{Dir: name, Tag: cfg.tag(name)})
	if err == nil {
		err = writePrivateFile(filepath.Join(dir, activationFile), append(data, '\n'))
	}
	if err != nil {
		return "", fmt.Errorf("save activation: %w", err)
	}
	// Persist the new directory and marker rename together before checking in.
	parent, err := os.Open(dir)
	if err != nil {
		return "", err
	}
	defer parent.Close()
	return path, parent.Sync()
}

// The only pre-claim request. No body, measurement metadata or build string.
// Never log the request, response body or server-controlled error text.
func pollActivation(parent context.Context, client *http.Client, cfg uploadConfig) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, uploadRequestTimeout)
	defer cancel()
	endpoint := strings.TrimSuffix(cfg.Endpoint, ingestPath) + activationPath
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, nil)
	if err != nil {
		return false, errors.New("invalid activation endpoint")
	}
	req.Header.Set("Authorization", "Bearer "+cfg.IngestToken)
	req.Header.Set("User-Agent", "")
	resp, err := client.Do(req)
	if err != nil {
		return false, errors.New("activation request failed")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("activation rejected (HTTP %d)", resp.StatusCode)
	}
	var reply struct {
		Active *bool `json:"active"`
	}
	const limit = 1024
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil || len(body) > limit || json.Unmarshal(body, &reply, json.RejectUnknownMembers(true)) != nil || reply.Active == nil {
		return false, errors.New("invalid activation response")
	}
	return *reply.Active, nil
}
