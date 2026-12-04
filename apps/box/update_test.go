package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestUpdateInProgress(t *testing.T) {
	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)

	for _, c := range []struct {
		name     string
		modTimes map[string]time.Time
		want     bool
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
	} {
		t.Run(c.name, func(t *testing.T) {
			h := &fakeHost{now: now, modTimes: c.modTimes}
			if got := updateInProgress(h, "/run/bac", now); got != c.want {
				t.Errorf("updateInProgress = %v, want %v", got, c.want)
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
}
