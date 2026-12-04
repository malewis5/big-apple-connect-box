package health

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

type fakeRunner struct {
	fn func(ctx context.Context, name string, args ...string) ([]byte, error)
}

func (f fakeRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	return f.fn(ctx, name, args...)
}

func writeFixture(t *testing.T, dir, name, content string) string {
	t.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, []byte(content), 0o600); err != nil {
		t.Fatalf("write fixture %s: %v", p, err)
	}
	return p
}

func TestReadReleaseInfo(t *testing.T) {
	dir := t.TempDir()

	t.Run("valid release file with comments and quotes", func(t *testing.T) {
		p := writeFixture(t, dir, "bac-release", `
# Big Apple Connect OS release
BOARD="box-pi4"
BUILD=42
VERSION='1.2.3'
FLOOR=10
EXTRA_KEY=ignored
`)
		got, err := ReadReleaseInfo(p)
		if err != nil {
			t.Fatalf("ReadReleaseInfo() error = %v", err)
		}
		want := ReleaseInfo{
			Board:   "box-pi4",
			Build:   42,
			Version: "1.2.3",
			Floor:   10,
		}
		if got != want {
			t.Fatalf("ReadReleaseInfo() = %+v, want %+v", got, want)
		}
	})

	t.Run("optional floor defaults to zero", func(t *testing.T) {
		p := writeFixture(t, dir, "bac-release-no-floor", "BOARD=box-pi4\nBUILD=1\nVERSION=0.1.0\n")
		got, err := ReadReleaseInfo(p)
		if err != nil {
			t.Fatalf("ReadReleaseInfo() error = %v", err)
		}
		if got.Floor != 0 {
			t.Fatalf("Floor = %d, want 0", got.Floor)
		}
	})

	t.Run("missing required field errors", func(t *testing.T) {
		p := writeFixture(t, dir, "bac-release-missing-version", "BOARD=box-pi4\nBUILD=5\n")
		if _, err := ReadReleaseInfo(p); err == nil {
			t.Fatal("expected error for missing VERSION, got nil")
		}
	})

	t.Run("invalid build errors", func(t *testing.T) {
		p := writeFixture(t, dir, "bac-release-bad-build", "BOARD=box-pi4\nBUILD=0\nVERSION=1.0.0\n")
		if _, err := ReadReleaseInfo(p); err == nil {
			t.Fatal("expected error for BUILD=0, got nil")
		}
	})

	t.Run("invalid floor errors", func(t *testing.T) {
		p := writeFixture(t, dir, "bac-release-bad-floor", "BOARD=box-pi4\nBUILD=2\nVERSION=1.0.0\nFLOOR=-1\n")
		if _, err := ReadReleaseInfo(p); err == nil {
			t.Fatal("expected error for negative FLOOR, got nil")
		}
	})
}

func TestReadFloor(t *testing.T) {
	dir := t.TempDir()

	t.Run("missing file returns 0", func(t *testing.T) {
		got, err := ReadFloor(filepath.Join(dir, "does-not-exist"))
		if err != nil {
			t.Fatalf("ReadFloor() error = %v", err)
		}
		if got != 0 {
			t.Fatalf("ReadFloor() = %d, want 0", got)
		}
	})

	t.Run("valid integer floor", func(t *testing.T) {
		p := writeFixture(t, dir, "floor", "  17\n")
		got, err := ReadFloor(p)
		if err != nil {
			t.Fatalf("ReadFloor() error = %v", err)
		}
		if got != 17 {
			t.Fatalf("ReadFloor() = %d, want 17", got)
		}
	})

	t.Run("invalid integer errors", func(t *testing.T) {
		p := writeFixture(t, dir, "floor-bad", "not-a-number\n")
		if _, err := ReadFloor(p); err == nil {
			t.Fatal("expected error for invalid floor, got nil")
		}
	})

	t.Run("negative floor errors", func(t *testing.T) {
		p := writeFixture(t, dir, "floor-neg", "-3\n")
		if _, err := ReadFloor(p); err == nil {
			t.Fatal("expected error for negative floor, got nil")
		}
	})
}

func TestCollectHealth_AllFields(t *testing.T) {
	dir := t.TempDir()
	uptimePath := writeFixture(t, dir, "uptime", "86401.92 341200.11\n")
	meminfoPath := writeFixture(t, dir, "meminfo", `MemTotal:        3884256 kB
MemFree:         2100000 kB
MemAvailable:    3145728 kB
Buffers:          120000 kB
`)
	thermalPath := writeFixture(t, dir, "temp", "48250\n")

	var gotCmd string
	var gotArgs []string
	runner := fakeRunner{
		fn: func(_ context.Context, name string, args ...string) ([]byte, error) {
			gotCmd = name
			gotArgs = append([]string(nil), args...)
			return []byte("throttled=0x50005\n"), nil
		},
	}

	snap, err := CollectHealth(context.Background(), Config{
		DataDir:         dir,
		ProcUptimePath:  uptimePath,
		ProcMeminfoPath: meminfoPath,
		ThermalZonePath: thermalPath,
		Runner:          runner,
	})
	if err != nil {
		t.Fatalf("CollectHealth() error = %v", err)
	}

	if gotCmd != "vcgencmd" || !reflect.DeepEqual(gotArgs, []string{"get_throttled"}) {
		t.Fatalf("unexpected vcgencmd call: %q %v", gotCmd, gotArgs)
	}
	if snap.UptimeS != 86401 {
		t.Fatalf("UptimeS = %d, want 86401", snap.UptimeS)
	}
	if snap.DataFreeBytes <= 0 {
		t.Fatalf("DataFreeBytes = %d, want > 0 from real statfs on temp dir", snap.DataFreeBytes)
	}
	wantMem := int64(3145728) * 1024
	if snap.MemAvailableBytes != wantMem {
		t.Fatalf("MemAvailableBytes = %d, want %d", snap.MemAvailableBytes, wantMem)
	}
	if snap.CpuTempMillic == nil || *snap.CpuTempMillic != 48250 {
		t.Fatalf("CpuTempMillic = %v, want 48250", snap.CpuTempMillic)
	}
	if snap.ThrottledFlags == nil || *snap.ThrottledFlags != 0x50005 {
		t.Fatalf("ThrottledFlags = %v, want 0x50005", snap.ThrottledFlags)
	}
}

func TestCollectHealth_MissingOptionalFields(t *testing.T) {
	dir := t.TempDir()
	uptimePath := writeFixture(t, dir, "uptime", "120.50 10.00\n")
	meminfoPath := writeFixture(t, dir, "meminfo", "MemAvailable: 512000 kB\n")

	runner := fakeRunner{
		fn: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
			return nil, errors.New("vcgencmd not found")
		},
	}

	snap, err := CollectHealth(context.Background(), Config{
		DataDir:         dir,
		ProcUptimePath:  uptimePath,
		ProcMeminfoPath: meminfoPath,
		ThermalZonePath: filepath.Join(dir, "missing-thermal"),
		Runner:          runner,
		StatfsFunc: func(string) (int64, error) {
			return 123456789, nil
		},
	})
	if err != nil {
		t.Fatalf("CollectHealth() error = %v", err)
	}

	if snap.UptimeS != 120 {
		t.Fatalf("UptimeS = %d, want 120", snap.UptimeS)
	}
	if snap.DataFreeBytes != 123456789 {
		t.Fatalf("DataFreeBytes = %d, want 123456789", snap.DataFreeBytes)
	}
	if snap.MemAvailableBytes != 512000*1024 {
		t.Fatalf("MemAvailableBytes = %d, want %d", snap.MemAvailableBytes, 512000*1024)
	}
	if snap.CpuTempMillic != nil {
		t.Fatalf("CpuTempMillic = %v, want nil", *snap.CpuTempMillic)
	}
	if snap.ThrottledFlags != nil {
		t.Fatalf("ThrottledFlags = %v, want nil", *snap.ThrottledFlags)
	}
}

func TestParseThrottledFlags(t *testing.T) {
	tests := []struct {
		name    string
		input   string
		want    int64
		wantErr bool
	}{
		{name: "zero", input: "throttled=0x0\n", want: 0},
		{name: "undervoltage and throttled", input: "throttled=0x50005\n", want: 0x50005},
		{name: "uppercase hex", input: "throttled=0X80008", want: 0x80008},
		{name: "missing prefix", input: "0x50005", wantErr: true},
		{name: "non-hex", input: "throttled=1234", wantErr: true},
		{name: "invalid hex digits", input: "throttled=0xZZZZ", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := parseThrottledFlags(tc.input)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("parseThrottledFlags(%q) expected error, got %d", tc.input, got)
				}
				return
			}
			if err != nil {
				t.Fatalf("parseThrottledFlags(%q) error = %v", tc.input, err)
			}
			if got != tc.want {
				t.Fatalf("parseThrottledFlags(%q) = 0x%x, want 0x%x", tc.input, got, tc.want)
			}
		})
	}
}

func TestCollectUnits(t *testing.T) {
	wantTS, err := time.Parse("Mon 2006-01-02 15:04:05 MST", "Fri 2026-12-04 20:15:30 UTC")
	if err != nil {
		t.Fatalf("parse ref time: %v", err)
	}
	wantFailTS, err := time.Parse("Mon 2006-01-02 15:04:05 MST", "Fri 2026-12-04 20:16:00 UTC")
	if err != nil {
		t.Fatalf("parse ref fail time: %v", err)
	}

	var gotName string
	var gotArgs []string
	runner := fakeRunner{
		fn: func(_ context.Context, name string, args ...string) ([]byte, error) {
			gotName = name
			gotArgs = append([]string(nil), args...)
			out := "" +
				"ActiveState=inactive\nResult=success\nExecMainExitTimestamp=Fri 2026-12-04 20:15:30 UTC\n\n" +
				"ActiveState=failed\nResult=exit-code\nExecMainExitTimestamp=Fri 2026-12-04 20:16:00 UTC\n\n" +
				"ActiveState=inactive\nResult=timeout\nExecMainExitTimestamp=n/a\n\n" +
				"ActiveState=active\nResult=success\nExecMainExitTimestamp=\n\n" +
				"ActiveState=active\nResult=success\nExecMainExitTimestamp=\n"
			return []byte(out), nil
		},
	}

	units, err := CollectUnits(context.Background(), runner, DefaultMonitoredUnits)
	if err != nil {
		t.Fatalf("CollectUnits() error = %v", err)
	}

	wantArgs := append([]string{"show", "--property=ActiveState,Result,ExecMainExitTimestamp"}, DefaultMonitoredUnits...)
	if gotName != "systemctl" || !reflect.DeepEqual(gotArgs, wantArgs) {
		t.Fatalf("unexpected systemctl invocation: %q %v", gotName, gotArgs)
	}

	if len(units) != len(DefaultMonitoredUnits) {
		t.Fatalf("len(units) = %d, want %d", len(units), len(DefaultMonitoredUnits))
	}

	// Unit 0: self-check succeeded
	if units[0].Name != "big-apple-connect-box-self-check.service" ||
		units[0].ActiveState != "inactive" ||
		units[0].ProgramFailed ||
		units[0].LastRanAtMs == nil ||
		*units[0].LastRanAtMs != wantTS.UnixMilli() {
		t.Fatalf("unexpected unit[0]: %+v", units[0])
	}

	// Unit 1: main box service failed
	if units[1].Name != "big-apple-connect-box.service" ||
		units[1].ActiveState != "failed" ||
		!units[1].ProgramFailed ||
		units[1].LastRanAtMs == nil ||
		*units[1].LastRanAtMs != wantFailTS.UnixMilli() {
		t.Fatalf("unexpected unit[1]: %+v", units[1])
	}

	// Unit 2: ping service timed out with n/a timestamp
	if units[2].Name != "big-apple-connect-box-ping.service" ||
		units[2].ActiveState != "inactive" ||
		!units[2].ProgramFailed ||
		units[2].LastRanAtMs != nil {
		t.Fatalf("unexpected unit[2]: %+v", units[2])
	}

	// Units 3 & 4: active timers with empty timestamps
	for _, idx := range []int{3, 4} {
		if units[idx].ActiveState != "active" || units[idx].ProgramFailed || units[idx].LastRanAtMs != nil {
			t.Fatalf("unexpected unit[%d]: %+v", idx, units[idx])
		}
	}
}

func TestCollectUnits_EmptyAndErrors(t *testing.T) {
	t.Run("empty unit list returns empty slice without running systemctl", func(t *testing.T) {
		called := false
		runner := fakeRunner{
			fn: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
				called = true
				return nil, nil
			},
		}
		got, err := CollectUnits(context.Background(), runner, nil)
		if err != nil {
			t.Fatalf("CollectUnits() error = %v", err)
		}
		if called {
			t.Fatal("expected runner not to be called for empty unitNames")
		}
		if got == nil || len(got) != 0 {
			t.Fatalf("got = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("block count mismatch returns error", func(t *testing.T) {
		runner := fakeRunner{
			fn: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
				return []byte("ActiveState=active\nResult=success\nExecMainExitTimestamp=\n"), nil
			},
		}
		if _, err := CollectUnits(context.Background(), runner, []string{"a.service", "b.service"}); err == nil {
			t.Fatal("expected error on block count mismatch, got nil")
		}
	})

	t.Run("runner error propagates", func(t *testing.T) {
		runner := fakeRunner{
			fn: func(_ context.Context, _ string, _ ...string) ([]byte, error) {
				return nil, errors.New("dbus unavailable")
			},
		}
		if _, err := CollectUnits(context.Background(), runner, []string{"a.service"}); err == nil {
			t.Fatal("expected error when systemctl fails, got nil")
		}
	})
}
