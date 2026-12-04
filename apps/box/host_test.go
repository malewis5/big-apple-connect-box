package main

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Run returns everything a command printed, on either output and whatever
// its exit status, since ping prints its reason for failing and then fails.
func TestSystemRun(t *testing.T) {
	if got, want := (system{}).Run("sh", "-c", "echo printed; echo complained >&2; exit 2"), "printed\ncomplained\n"; got != want {
		t.Errorf("output %q, want %q", got, want)
	}
}

// Commands print in English, which is what pingResult reads.
func TestSystemRunInEnglish(t *testing.T) {
	t.Setenv("LC_ALL", "de_DE.UTF-8")
	if got := (system{}).Run("sh", "-c", "echo $LC_ALL"); got != "C\n" {
		t.Errorf("LC_ALL %q, want C", got)
	}
}

// A command that can't be run gives the reason, so it is saved like any
// other output.
func TestSystemRunMissingCommand(t *testing.T) {
	got := (system{}).Run("no-such-command-on-this-box")
	if !strings.Contains(got, "no-such-command-on-this-box") || !strings.Contains(got, "not found") {
		t.Errorf("output %q, want the reason it couldn't be run", got)
	}
}

func TestSystemReadFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "uptime")
	if err := os.WriteFile(path, []byte("57630.62 230240.11\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := (system{}).ReadFile(path); err != nil || got != "57630.62 230240.11\n" {
		t.Errorf("read %q, error %v", got, err)
	}
	if _, err := (system{}).ReadFile(path + ".missing"); err == nil {
		t.Error("no error for a missing file")
	}
}

func TestSystemLstat(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "flag")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	want := time.Date(2026, 12, 4, 10, 30, 0, 0, time.UTC)
	if err := os.Chtimes(path, want, want); err != nil {
		t.Fatal(err)
	}
	info, err := (system{}).Lstat(path)
	if err != nil {
		t.Fatalf("Lstat error: %v", err)
	}
	if !info.Mode().IsRegular() {
		t.Errorf("mode %v: want regular file", info.Mode())
	}
	if !info.ModTime().Equal(want) {
		t.Errorf("ModTime = %s, want %s", info.ModTime(), want)
	}
	if _, err := (system{}).Lstat(path + ".missing"); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("missing file error = %v, want fs.ErrNotExist", err)
	}

	// Directories and symlinks are reported without following links.
	subDir := filepath.Join(dir, "subdir")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if dirInfo, err := (system{}).Lstat(subDir); err != nil || dirInfo.Mode().IsRegular() {
		t.Errorf("subdir Lstat: info=%v err=%v, want non-regular", dirInfo, err)
	}

	link := filepath.Join(dir, "link")
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if linkInfo, err := (system{}).Lstat(link); err != nil || linkInfo.Mode().IsRegular() || linkInfo.Mode()&fs.ModeSymlink == 0 {
		t.Errorf("symlink Lstat: info=%v err=%v, want symlink", linkInfo, err)
	}
}

func TestSystemNow(t *testing.T) {
	before := time.Now()
	if got := (system{}).Now(); got.Before(before) || got.After(time.Now()) {
		t.Errorf("now %s, want the current time", got)
	}
}

// A canceled context returns promptly without waiting on the network.
func TestSystemLookupCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	addrs, _, err := (system{}).Lookup(ctx, "example.com")
	if err == nil || len(addrs) != 0 {
		t.Errorf("addrs %v, err %v: want an error and no addresses", addrs, err)
	}
}
