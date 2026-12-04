package health

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

const (
	DefaultReleasePath     = "/etc/bac-release"
	DefaultFloorPath       = "/var/lib/bac-ota/floor"
	DefaultProcUptimePath  = "/proc/uptime"
	DefaultProcMeminfoPath = "/proc/meminfo"
	DefaultThermalZonePath = "/sys/class/thermal/thermal_zone0/temp"
	DefaultDataDir         = "/var/lib/bac-fleet"
	DefaultVcgencmdBin     = "vcgencmd"
	DefaultSystemctlBin    = "systemctl"
)

// DefaultMonitoredUnits lists the systemd units reported in fleet check-ins.
var DefaultMonitoredUnits = []string{
	"big-apple-connect-box-self-check.service",
	"big-apple-connect-box.service",
	"big-apple-connect-box-ping.service",
	"big-apple-connect-box.timer",
	"big-apple-connect-box-ping.timer",
}

// ReleaseInfo holds parsed metadata from /etc/bac-release.
type ReleaseInfo struct {
	Board   string
	Build   int
	Version string
	Floor   int
}

// CommandRunner executes an external command and returns its stdout.
type CommandRunner interface {
	Run(ctx context.Context, name string, args ...string) ([]byte, error)
}

// ExecRunner executes commands via os/exec.
type ExecRunner struct{}

// Run executes name with args under ctx and returns stdout.
func (ExecRunner) Run(ctx context.Context, name string, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, name, args...).Output()
}

// Config configures paths and command execution for CollectHealth.
type Config struct {
	// DataDir is the directory checked with statfs for DataFreeBytes.
	// CollectHealth never opens scans.db.
	DataDir string

	// ProcUptimePath defaults to DefaultProcUptimePath.
	ProcUptimePath string

	// ProcMeminfoPath defaults to DefaultProcMeminfoPath.
	ProcMeminfoPath string

	// ThermalZonePath defaults to DefaultThermalZonePath.
	ThermalZonePath string

	// Runner executes external commands such as vcgencmd. Defaults to ExecRunner{}.
	Runner CommandRunner

	// VcgencmdBin defaults to DefaultVcgencmdBin.
	VcgencmdBin string

	// StatfsFunc optionally overrides statfs lookup for testing.
	StatfsFunc func(path string) (int64, error)
}

// ReadReleaseInfo parses a KEY=VALUE /etc/bac-release file.
func ReadReleaseInfo(path string) (ReleaseInfo, error) {
	if path == "" {
		path = DefaultReleasePath
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ReleaseInfo{}, fmt.Errorf("read release info %q: %w", path, err)
	}

	var info ReleaseInfo
	var hasBuild bool

	scanner := bufio.NewScanner(bytes.NewReader(data))
	lineNum := 0
	for scanner.Scan() {
		lineNum++
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			return ReleaseInfo{}, fmt.Errorf("parse release info %q line %d: missing '='", path, lineNum)
		}
		key = strings.TrimSpace(key)
		val = unquoteValue(strings.TrimSpace(val))

		switch key {
		case "BOARD":
			info.Board = val
		case "VERSION":
			info.Version = val
		case "BUILD":
			n, err := strconv.Atoi(val)
			if err != nil || n < 1 {
				return ReleaseInfo{}, fmt.Errorf("parse release info %q line %d: invalid BUILD %q", path, lineNum, val)
			}
			info.Build = n
			hasBuild = true
		case "FLOOR":
			n, err := strconv.Atoi(val)
			if err != nil || n < 0 {
				return ReleaseInfo{}, fmt.Errorf("parse release info %q line %d: invalid FLOOR %q", path, lineNum, val)
			}
			info.Floor = n
		}
	}
	if err := scanner.Err(); err != nil {
		return ReleaseInfo{}, fmt.Errorf("scan release info %q: %w", path, err)
	}

	if info.Board == "" {
		return ReleaseInfo{}, fmt.Errorf("parse release info %q: missing BOARD", path)
	}
	if !hasBuild {
		return ReleaseInfo{}, fmt.Errorf("parse release info %q: missing BUILD", path)
	}
	if info.Version == "" {
		return ReleaseInfo{}, fmt.Errorf("parse release info %q: missing VERSION", path)
	}

	return info, nil
}

func unquoteValue(v string) string {
	if len(v) >= 2 {
		if (v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'') {
			return v[1 : len(v)-1]
		}
	}
	return v
}

// ReadFloor reads the integer downgrade floor from path.
// If the file does not exist, ReadFloor returns 0, nil.
func ReadFloor(path string) (int, error) {
	if path == "" {
		path = DefaultFloorPath
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, fmt.Errorf("read floor %q: %w", path, err)
	}
	raw := strings.TrimSpace(string(data))
	n, err := strconv.Atoi(raw)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("parse floor %q: invalid integer %q", path, raw)
	}
	return n, nil
}

// CollectHealth gathers Pi 4 / Linux health telemetry into a HealthSnapshot.
// Optional hardware fields (CpuTempMillic, ThrottledFlags) are left nil when unavailable.
func CollectHealth(ctx context.Context, cfg Config) (fleetprotocol.HealthSnapshot, error) {
	uptimePath := cfg.ProcUptimePath
	if uptimePath == "" {
		uptimePath = DefaultProcUptimePath
	}
	meminfoPath := cfg.ProcMeminfoPath
	if meminfoPath == "" {
		meminfoPath = DefaultProcMeminfoPath
	}
	thermalPath := cfg.ThermalZonePath
	if thermalPath == "" {
		thermalPath = DefaultThermalZonePath
	}
	dataDir := cfg.DataDir
	if dataDir == "" {
		dataDir = DefaultDataDir
	}
	runner := cfg.Runner
	if runner == nil {
		runner = ExecRunner{}
	}
	vcgencmdBin := cfg.VcgencmdBin
	if vcgencmdBin == "" {
		vcgencmdBin = DefaultVcgencmdBin
	}
	statfsFn := cfg.StatfsFunc
	if statfsFn == nil {
		statfsFn = statfsAvailableBytes
	}

	uptimeS, err := readProcUptime(uptimePath)
	if err != nil {
		return fleetprotocol.HealthSnapshot{}, err
	}

	dataFreeBytes, err := statfsFn(dataDir)
	if err != nil {
		return fleetprotocol.HealthSnapshot{}, err
	}

	memAvailableBytes, err := readMemAvailable(meminfoPath)
	if err != nil {
		return fleetprotocol.HealthSnapshot{}, err
	}

	snap := fleetprotocol.HealthSnapshot{
		UptimeS:           uptimeS,
		DataFreeBytes:     dataFreeBytes,
		MemAvailableBytes: memAvailableBytes,
	}

	if temp, err := readThermalZone(thermalPath); err == nil {
		snap.CpuTempMillic = &temp
	}

	if out, err := runner.Run(ctx, vcgencmdBin, "get_throttled"); err == nil {
		if flags, err := parseThrottledFlags(string(out)); err == nil {
			snap.ThrottledFlags = &flags
		}
	}

	return snap, nil
}

func readProcUptime(path string) (int64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, fmt.Errorf("read uptime %q: %w", path, err)
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0, fmt.Errorf("parse uptime %q: empty file", path)
	}
	secs, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(secs) || math.IsInf(secs, 0) || secs < 0 {
		return 0, fmt.Errorf("parse uptime %q: invalid value %q", path, fields[0])
	}
	return int64(secs), nil
}

func readMemAvailable(path string) (int64, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, fmt.Errorf("read meminfo %q: %w", path, err)
	}
	scanner := bufio.NewScanner(bytes.NewReader(data))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "MemAvailable:") {
			continue
		}
		rest := strings.TrimSpace(strings.TrimPrefix(line, "MemAvailable:"))
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return 0, fmt.Errorf("parse meminfo %q: empty MemAvailable", path)
		}
		val, err := strconv.ParseInt(fields[0], 10, 64)
		if err != nil || val < 0 {
			return 0, fmt.Errorf("parse meminfo %q: invalid MemAvailable %q", path, fields[0])
		}
		mult := int64(1)
		if len(fields) >= 2 {
			switch strings.ToLower(fields[1]) {
			case "b":
				mult = 1
			case "kb", "kib":
				mult = 1024
			case "mb", "mib":
				mult = 1024 * 1024
			case "gb", "gib":
				mult = 1024 * 1024 * 1024
			default:
				return 0, fmt.Errorf("parse meminfo %q: unsupported unit %q", path, fields[1])
			}
		}
		if val > math.MaxInt64/mult {
			return math.MaxInt64, nil
		}
		return val * mult, nil
	}
	if err := scanner.Err(); err != nil {
		return 0, fmt.Errorf("scan meminfo %q: %w", path, err)
	}
	return 0, fmt.Errorf("parse meminfo %q: MemAvailable not found", path)
}

func readThermalZone(path string) (int, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	return strconv.Atoi(strings.TrimSpace(string(data)))
}

func parseThrottledFlags(output string) (int64, error) {
	trimmed := strings.TrimSpace(output)
	idx := strings.Index(strings.ToLower(trimmed), "throttled=")
	if idx < 0 {
		return 0, fmt.Errorf("missing throttled= prefix in %q", trimmed)
	}
	valStr := strings.Fields(trimmed[idx+len("throttled="):])
	if len(valStr) == 0 {
		return 0, fmt.Errorf("empty throttled value in %q", trimmed)
	}
	hexPart := valStr[0]
	if !strings.HasPrefix(hexPart, "0x") && !strings.HasPrefix(hexPart, "0X") {
		return 0, fmt.Errorf("expected hex prefix in %q", hexPart)
	}
	u, err := strconv.ParseUint(hexPart[2:], 16, 63)
	if err != nil {
		return 0, fmt.Errorf("parse throttled hex %q: %w", hexPart, err)
	}
	return int64(u), nil
}

// CollectUnits queries systemd for the status of unitNames via `systemctl show`
// and maps each unit to fleetprotocol.UnitStatus without exit_status or free-form errors.
func CollectUnits(ctx context.Context, runner CommandRunner, unitNames []string) ([]fleetprotocol.UnitStatus, error) {
	if len(unitNames) == 0 {
		return []fleetprotocol.UnitStatus{}, nil
	}
	if runner == nil {
		runner = ExecRunner{}
	}

	args := make([]string, 0, 2+len(unitNames))
	args = append(args, "show", "--property=ActiveState,Result,ExecMainExitTimestamp")
	args = append(args, unitNames...)

	out, err := runner.Run(ctx, DefaultSystemctlBin, args...)
	if err != nil {
		return nil, fmt.Errorf("systemctl show: %w", err)
	}

	blocks := splitUnitBlocks(string(out))
	if len(blocks) != len(unitNames) {
		return nil, fmt.Errorf("systemctl show: expected %d unit blocks, got %d", len(unitNames), len(blocks))
	}

	units := make([]fleetprotocol.UnitStatus, 0, len(unitNames))
	for i, block := range blocks {
		props := parseKeyValues(block)
		activeState := props["ActiveState"]
		result := props["Result"]
		programFailed := activeState == "failed" || (result != "" && result != "success")

		var lastRanAtMs *int64
		if ts := strings.TrimSpace(props["ExecMainExitTimestamp"]); ts != "" && !strings.EqualFold(ts, "n/a") {
			if ms, ok := parseSystemdTimestampMs(ts); ok {
				lastRanAtMs = &ms
			}
		}

		units = append(units, fleetprotocol.UnitStatus{
			Name:          unitNames[i],
			ActiveState:   activeState,
			LastRanAtMs:   lastRanAtMs,
			ProgramFailed: programFailed,
		})
	}

	return units, nil
}

func splitUnitBlocks(output string) [][]string {
	normalized := strings.ReplaceAll(output, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")

	var blocks [][]string
	var cur []string
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			if len(cur) > 0 {
				blocks = append(blocks, cur)
				cur = nil
			}
			continue
		}
		cur = append(cur, trimmed)
	}
	if len(cur) > 0 {
		blocks = append(blocks, cur)
	}
	return blocks
}

func parseKeyValues(lines []string) map[string]string {
	props := make(map[string]string, len(lines))
	for _, line := range lines {
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		props[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	return props
}

var systemdTimestampLayouts = []string{
	"Mon 2006-01-02 15:04:05 MST",
	"Mon 2006-01-02 15:04:05 -0700",
	"Mon 2006-01-02 15:04:05 -07:00",
	"2006-01-02 15:04:05 MST",
	"2006-01-02 15:04:05 -0700",
	time.RFC3339,
}

func parseSystemdTimestampMs(raw string) (int64, bool) {
	for _, layout := range systemdTimestampLayouts {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UnixMilli(), true
		}
	}
	return 0, false
}
