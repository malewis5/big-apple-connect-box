package main

import (
	"bytes"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestUpdateInProgress(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	for _, c := range []struct {
		name      string
		modTimes  map[string]time.Time
		fileModes map[string]fs.FileMode
		statErrs  map[string]error
		want      bool
		wantWarn  bool
	}{
		{
			name: "no flag files",
			want: false,
		},
		{
			name: "trial flag active",
			modTimes: map[string]time.Time{
				"/run/bac/trial": now.Add(-10 * time.Minute),
			},
			want: true,
		},
		{
			name: "trial flag has no mtime expiry (clock jump after boot)",
			modTimes: map[string]time.Time{
				"/run/bac/trial": time.Unix(0, 0).UTC(),
			},
			want: true,
		},
		{
			name: "download flag fresh",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(-30 * time.Minute),
			},
			want: true,
		},
		{
			name: "download flag at exact 3h boundary is still active",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(-3 * time.Hour),
			},
			want: true,
		},
		{
			name: "download flag older than 3h is ignored as stale",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(-3*time.Hour - time.Second),
			},
			want: false,
		},
		{
			name: "download flag slightly in the future (clock step back) is active",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(5 * time.Second),
			},
			want: true,
		},
		{
			name: "trial flag wins even if download flag is stale",
			modTimes: map[string]time.Time{
				"/run/bac/trial":             now.Add(-48 * time.Hour),
				"/run/bac/download/updating": now.Add(-24 * time.Hour),
			},
			want: true,
		},
		{
			name: "trial directory does not count as flag",
			modTimes: map[string]time.Time{
				"/run/bac/trial": now.Add(-1 * time.Minute),
			},
			fileModes: map[string]fs.FileMode{
				"/run/bac/trial": fs.ModeDir | 0o755,
			},
			want: false,
		},
		{
			name: "trial symlink does not count as flag",
			modTimes: map[string]time.Time{
				"/run/bac/trial": now.Add(-1 * time.Minute),
			},
			fileModes: map[string]fs.FileMode{
				"/run/bac/trial": fs.ModeSymlink | 0o777,
			},
			want: false,
		},
		{
			name: "trial directory still checks download flag",
			modTimes: map[string]time.Time{
				"/run/bac/trial":             now.Add(-1 * time.Minute),
				"/run/bac/download/updating": now.Add(-10 * time.Minute),
			},
			fileModes: map[string]fs.FileMode{
				"/run/bac/trial": fs.ModeDir | 0o755,
			},
			want: true,
		},
		{
			name: "download directory does not count as flag",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(-1 * time.Minute),
			},
			fileModes: map[string]fs.FileMode{
				"/run/bac/download/updating": fs.ModeDir | 0o755,
			},
			want: false,
		},
		{
			name: "download symlink does not count as flag",
			modTimes: map[string]time.Time{
				"/run/bac/download/updating": now.Add(-1 * time.Minute),
			},
			fileModes: map[string]fs.FileMode{
				"/run/bac/download/updating": fs.ModeSymlink | 0o777,
			},
			want: false,
		},
		{
			name: "EACCES on trial fails closed with warning",
			statErrs: map[string]error{
				"/run/bac/trial": fs.ErrPermission,
			},
			want:     true,
			wantWarn: true,
		},
		{
			name: "EACCES on download flag fails closed with warning",
			statErrs: map[string]error{
				"/run/bac/download/updating": fs.ErrPermission,
			},
			want:     true,
			wantWarn: true,
		},
	} {
		t.Run(c.name, func(t *testing.T) {
			var logBuf bytes.Buffer
			origOut := log.Writer()
			log.SetOutput(&logBuf)
			t.Cleanup(func() { log.SetOutput(origOut) })

			h := &fakeHost{
				now:       now,
				modTimes:  c.modTimes,
				fileModes: c.fileModes,
				statErrs:  c.statErrs,
			}
			if got := updateInProgress(h, "/run/bac", now); got != c.want {
				t.Errorf("updateInProgress = %v, want %v", got, c.want)
			}
			hasWarn := strings.Contains(logBuf.String(), "assuming update in progress")
			if hasWarn != c.wantWarn {
				t.Errorf("warning logged = %v (log=%q), want %v", hasWarn, logBuf.String(), c.wantWarn)
			}
		})
	}
}

// Verify updateInProgress against real flag files on disk using system{}.
func TestUpdateInProgressFilesystem(t *testing.T) {
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)

	t.Run("missing flag dir", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), "does-not-exist")
		if updateInProgress(system{}, dir, now) {
			t.Error("got true for missing dir, want false")
		}
	})

	t.Run("trial flag file", func(t *testing.T) {
		dir := t.TempDir()
		trial := filepath.Join(dir, "trial")
		if err := os.WriteFile(trial, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		old := now.Add(-72 * time.Hour)
		if err := os.Chtimes(trial, old, old); err != nil {
			t.Fatal(err)
		}
		if !updateInProgress(system{}, dir, now) {
			t.Error("got false with trial flag present, want true")
		}
	})

	t.Run("download flag fresh vs expired", func(t *testing.T) {
		dir := t.TempDir()
		dlDir := filepath.Join(dir, "download")
		if err := os.MkdirAll(dlDir, 0o755); err != nil {
			t.Fatal(err)
		}
		flag := filepath.Join(dlDir, "updating")
		if err := os.WriteFile(flag, nil, 0o644); err != nil {
			t.Fatal(err)
		}

		fresh := now.Add(-2 * time.Hour)
		if err := os.Chtimes(flag, fresh, fresh); err != nil {
			t.Fatal(err)
		}
		if !updateInProgress(system{}, dir, now) {
			t.Error("got false for 2h-old download flag, want true")
		}

		stale := now.Add(-3*time.Hour - time.Minute)
		if err := os.Chtimes(flag, stale, stale); err != nil {
			t.Fatal(err)
		}
		if updateInProgress(system{}, dir, now) {
			t.Error("got true for 3h1m-old download flag, want false")
		}
	})

	t.Run("directories and symlinks do not count as flags", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, "trial"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(dir, "download", "updating"), 0o755); err != nil {
			t.Fatal(err)
		}
		if updateInProgress(system{}, dir, now) {
			t.Error("got true for directory flags, want false")
		}

		linkDir := t.TempDir()
		target := filepath.Join(linkDir, "real-file")
		if err := os.WriteFile(target, nil, 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(target, now, now); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(linkDir, "trial")); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(filepath.Join(linkDir, "download"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, filepath.Join(linkDir, "download", "updating")); err != nil {
			t.Fatal(err)
		}
		if updateInProgress(system{}, linkDir, now) {
			t.Error("got true for symlink flags, want false")
		}
	})

	t.Run("unreadable flag dir fails closed", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("running as root bypasses directory permissions")
		}
		dir := t.TempDir()
		if err := os.Chmod(dir, 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })

		var logBuf bytes.Buffer
		origOut := log.Writer()
		log.SetOutput(&logBuf)
		t.Cleanup(func() { log.SetOutput(origOut) })

		if !updateInProgress(system{}, dir, now) {
			t.Error("got false for unreadable flag dir, want true (fail closed)")
		}
		if !strings.Contains(logBuf.String(), "assuming update in progress") {
			t.Errorf("expected warning in log, got %q", logBuf.String())
		}
	})
}
