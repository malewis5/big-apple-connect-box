package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// A nil host makes even the first clock or /proc read fail the test. In
// particular, never reach a real test client, network probe or health read.
func assertDormant(t *testing.T, root string, wantError bool) {
	t.Helper()
	for _, command := range []string{"scan", "ping", "health"} {
		var out strings.Builder
		err := measure(root, command, nil, &out)
		if (err != nil) != wantError || out.Len() != 0 {
			t.Fatalf("%s: err=%v, output=%q; expected no observation", command, err, out.String())
		}
	}
}

func assertConfigOnly(t *testing.T, root string) {
	t.Helper()
	entries, err := os.ReadDir(root)
	must(t, err)
	if len(entries) != 1 || entries[0].Name() != uploadConfigFile {
		t.Fatalf("unexpected files before activation: %v", entries)
	}
}

func TestActivationLifecycle(t *testing.T) {
	root := t.TempDir()
	const token = "fixture_credential"
	var claimed atomic.Bool
	var polls, ingests atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.Header.Get("Authorization") != "Bearer "+token {
			t.Error("expected bearer-authenticated POST")
		}
		switch r.RequestURI {
		case activationPath:
			polls.Add(1)
			body, err := io.ReadAll(r.Body)
			if err != nil || len(body) != 0 || r.UserAgent() != "" || r.Header.Get("Cookie") != "" {
				t.Error("activation sent more than the credential")
			}
			fmt.Fprintf(w, `{"active":%t}`, claimed.Load())
		case ingestPath:
			ingests.Add(1)
			if dir, err := measurementDir(root); err != nil || dir == "" || !claimed.Load() {
				t.Error("ingest before activation was saved")
			}
			var batch wireBatch
			if err := json.NewDecoder(r.Body).Decode(&batch); err != nil || batch.Schema != wireSchema || len(batch.Scans)+len(batch.Rounds) != 0 {
				t.Error("expected a post-activation heartbeat")
			}
			writeIngestAck(w, batch)
		default:
			t.Error("unexpected request")
		}
	}))
	defer srv.Close()
	writeUploadConfig(t, root, srv.URL+ingestPath, token)
	assertDormant(t, root, false)
	must(t, runUpload(root, srv.Client()))
	assertDormant(t, root, false)
	assertConfigOnly(t, root)
	if polls.Load() != 1 || ingests.Load() != 0 {
		t.Fatal("unclaimed box should only poll once")
	}
	claimed.Store(true)
	must(t, runUpload(root, srv.Client()))
	must(t, runUpload(root, srv.Client()))
	if polls.Load() != 2 || ingests.Load() != 2 {
		t.Fatalf("got %d polls, %d ingests; expected no more polls after activation", polls.Load(), ingests.Load())
	}
	marker := filepath.Join(root, activationFile)
	data, err := os.ReadFile(marker)
	must(t, err)
	if strings.Contains(string(data), token) || strings.Contains(string(data), srv.URL) {
		t.Fatal("activation marker disclosed config")
	}
	dataDir, err := measurementDir(root)
	must(t, err)
	for path, mode := range map[string]os.FileMode{marker: 0o600, dataDir: 0o700} {
		info, err := os.Lstat(path)
		must(t, err)
		if info.Mode().Perm() != mode {
			t.Fatalf("%s: mode %o, want %o", path, info.Mode().Perm(), mode)
		}
	}

	// Every invocation starts from disk. Even a failed upload and a reboot
	// without a network must not prevent the next round or local inventory.
	srv.Close()
	if runUpload(root, srv.Client()) == nil {
		t.Fatal("offline upload should fail")
	}
	h := piHost()
	h.files[bootIDPath] = "new-boot"
	must(t, measure(root, "ping", h, io.Discard))
	var out strings.Builder
	must(t, measure(root, "health", h, &out))
	if len(h.pinged) == 0 || !strings.Contains(out.String(), "bac_new_rounds=1\n") {
		t.Fatalf("no offline round after reboot: %s", out.String())
	}
	if _, err := os.Stat(monthlyPath(dataDir, h.now)); err != nil {
		t.Fatal(err)
	}
	// Once transport recovers, deliver the offline round, not another poll.
	var delivered bool
	client := &http.Client{Transport: httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
		var batch wireBatch
		if r.URL.Path != ingestPath || json.NewDecoder(r.Body).Decode(&batch) != nil || len(batch.Rounds) != 1 || batch.Rounds[0].BootID != "new-boot" {
			t.Fatal("did not send the offline round on recovery")
		}
		delivered = true
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(ackZero))}, nil
	})}
	must(t, runUpload(root, client))
	if !delivered {
		t.Fatal("no upload on recovery")
	}
}

func TestActivationFailures(t *testing.T) {
	const token = "private_fixture"
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{
		{"redirect", 307, ""},
		{"rejected", 401, token},
		{"server", 503, `{"active":true}`},
		{"empty", 200, ""},
		{"portal", 200, "<html>" + token},
		{"missing", 200, `{}`},
		{"null", 200, `{"active":null}`},
		{"string", 200, `{"active":"true"}`},
		{"duplicate", 200, `{"active":false,"active":true}`},
		{"extra", 200, `{"active":true,"other":0}`},
		{"trailing", 200, `{"active":true} {}`},
		{"oversized", 200, `{"active":true}` + strings.Repeat(" ", 1024)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.RequestURI != activationPath {
					t.Error("followed redirect or sent ingest after failure")
				}
				w.Header().Set("Location", "/unexpected")
				w.WriteHeader(tc.status)
				io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			writeUploadConfig(t, root, srv.URL+ingestPath, token)
			if err := runUpload(root, srv.Client()); err == nil || strings.Contains(err.Error(), token) {
				t.Fatal("activation failure missing or disclosed credential")
			}
			assertDormant(t, root, false)
			assertConfigOnly(t, root)
		})
	}
}

func TestActivationConfig(t *testing.T) {
	root := t.TempDir()
	assertDormant(t, root, false)
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("unconfigured box created files: %v, %v", entries, err)
	}
	const token = "private_fixture"
	client := &http.Client{Transport: httpsTransportFunc(func(*http.Request) (*http.Response, error) {
		t.Error("attempted network request with invalid or standalone config")
		return nil, errors.New(token)
	})}
	path := filepath.Join(root, uploadConfigFile)
	for _, cfg := range []string{
		"{", `{}`, `{"local_only":false}`, `{"local_only":true,"ingest_token":"private_fixture"}`,
		`{"local_only":true,"endpoint":""}`, `{"local_only":false,"local_only":true}`,
		`{"endpoint":"https://unit.invalid/api/v1/ingest"}`,
		`{"endpoint":"https://unit.invalid/api/v1/ingest","ingest_token":"private_fixture\n"}`,
		`{"endpoint":"https://unit.invalid/api/v1/ingest","ingest_token":"private_fixture","local_only":true}`,
	} {
		must(t, os.WriteFile(path, []byte(cfg), 0o600))
		assertDormant(t, root, true)
		if err := runUpload(root, client); err == nil || strings.Contains(err.Error(), token) {
			t.Fatal("invalid config accepted or credential disclosed")
		}
	}
	for _, endpoint := range []string{
		"https://unit.invalid/", "https://unit.invalid/prefix/api/v1/ingest",
		"https://private_fixture@unit.invalid/api/v1/ingest", "https://unit.invalid/api/v1/ingest?private_fixture",
		"https://unit.invalid/api/v1/ingest#private_fixture", "http://unit.invalid/api/v1/ingest",
	} {
		writeUploadConfig(t, root, endpoint, token)
		assertDormant(t, root, true)
		if err := runUpload(root, client); err == nil || strings.Contains(err.Error(), token) {
			t.Fatal("invalid endpoint accepted or credential disclosed")
		}
	}
	assertConfigOnly(t, root)
	must(t, os.WriteFile(path, []byte(`{"local_only":true}`), 0o600))
	must(t, runUpload(root, client))
	var out strings.Builder
	must(t, measure(root, "health", piHost(), &out))
	if !strings.Contains(out.String(), "bac_new_rounds=0\n") {
		t.Fatal("explicit standalone mode did not enable local observations")
	}
	must(t, os.WriteFile(filepath.Join(root, activationFile), []byte("a prior activation"), 0o600))
	assertDormant(t, root, true)
}

func TestActivationPermissions(t *testing.T) {
	root, dir := uploadTestDirs(t)
	writeActiveConfig(t, root, "https://unit.invalid", "private_fixture")
	for _, path := range []string{filepath.Join(root, uploadConfigFile), filepath.Join(root, activationFile), dir} {
		info, err := os.Stat(path)
		must(t, err)
		must(t, os.Chmod(path, info.Mode().Perm()|0o044))
		assertDormant(t, root, true)
		must(t, os.Chmod(path, info.Mode().Perm()))
		must(t, os.Rename(path, path+".old"))
		must(t, os.Symlink(path+".old", path))
		assertDormant(t, root, true)
		must(t, os.Remove(path))
		must(t, os.Rename(path+".old", path))
	}
	must(t, os.Remove(filepath.Join(root, uploadConfigFile)))
	assertDormant(t, root, false)
	writeUploadConfig(t, root, "https://unit.invalid"+ingestPath, "private_fixture")
	must(t, os.WriteFile(filepath.Join(root, activationFile), []byte(`{"data_dir":"measurements-test"}`), 0o600))
	assertDormant(t, root, false)
}

func TestActivationReprovision(t *testing.T) {
	root, old := uploadTestDirs(t)
	var ingests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer new_identity" {
			t.Error("wrong identity")
		}
		switch r.RequestURI {
		case activationPath:
			io.WriteString(w, `{"active":true}`)
		case ingestPath:
			ingests.Add(1)
			var b wireBatch
			if err := json.NewDecoder(r.Body).Decode(&b); err != nil || len(b.Scans)+len(b.Rounds) != 0 {
				t.Error("new identity received prior data")
			}
			writeIngestAck(w, b)
		default:
			t.Error("unexpected request")
		}
	}))
	defer srv.Close()
	writeActiveConfig(t, root, srv.URL, "old_identity")
	at := piHost().now
	for _, path := range []string{root, old} {
		must(t, saveRound(testDB(t, monthlyPath(path, at)), roundAt(at, "old-boot")))
		must(t, saveUploadState(filepath.Join(path, uploadStateFile), uploadState{LastDataUploadAt: at}))
	}
	// Changing either field invalidates the old marker before any request.
	writeUploadConfig(t, root, "https://different.invalid"+ingestPath, "old_identity")
	assertDormant(t, root, false)
	writeUploadConfig(t, root, srv.URL+ingestPath, "new_identity")
	assertDormant(t, root, false)
	must(t, runUpload(root, srv.Client()))
	data, err := measurementDir(root)
	must(t, err)
	if data == "" || data == old || data == root || ingests.Load() != 1 {
		t.Fatal("new identity did not start with a fresh directory and one heartbeat")
	}
	var out strings.Builder
	must(t, measure(root, "health", piHost(), &out))
	if !strings.Contains(out.String(), "bac_new_rounds=0\n") || !strings.Contains(out.String(), "bac_data_upload_age_min=-1\n") {
		t.Fatal("health reused a prior identity's observations")
	}
	for _, path := range []string{root, old} {
		if _, err := os.Stat(monthlyPath(path, at)); err != nil || !loadUploadStateOrReset(filepath.Join(path, uploadStateFile)).LastDataUploadAt.Equal(at) {
			t.Error("activation removed or modified prior data")
		}
	}
	// Restoring the previous config does not revive a prior activation.
	writeUploadConfig(t, root, srv.URL+ingestPath, "old_identity")
	assertDormant(t, root, false)
}

func TestActivationTransportAndPublicationFailure(t *testing.T) {
	root := t.TempDir()
	const endpoint = "https://unit.invalid" + ingestPath
	writeUploadConfig(t, root, endpoint, "private_fixture")
	client := &http.Client{Transport: httpsTransportFunc(func(*http.Request) (*http.Response, error) {
		return nil, errors.New("private_fixture")
	})}
	if err := runUpload(root, client); err == nil || strings.Contains(err.Error(), "private_fixture") {
		t.Fatal("network error missing or leaked a secret")
	}
	assertConfigOnly(t, root)
	for _, failure := range []string{"config changed", "cannot publish marker"} {
		client.Transport = httpsTransportFunc(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path != activationPath {
				t.Fatal("heartbeat sent after failed activation")
			}
			if failure == "config changed" {
				writeUploadConfig(t, root, endpoint, "replacement")
			} else {
				must(t, os.Mkdir(filepath.Join(root, activationFile), 0o700))
			}
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"active":true}`))}, nil
		})
		if err := runUpload(root, client); err == nil {
			t.Fatal("activation succeeded despite " + failure)
		}
		assertDormant(t, root, failure == "cannot publish marker")
	}
}
