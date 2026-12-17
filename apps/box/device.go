package main

import (
	"errors"
	"io/fs"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"
)

const (
	loadAvgPath = "/proc/loadavg"
	memInfoPath = "/proc/meminfo"
	hwmonPath   = "/sys/class/hwmon/"

	powerSourceHwmonLcritAlarm = "hwmon_in0_lcrit_alarm"
)

// readDeviceHealth reads local-only host health indicators: CPU temperature,
// one-minute load average, MemAvailable, and any unprivileged Raspberry Pi
// hwmon undervoltage alarm. Failure to read one metric never stops the rest.
func readDeviceHealth(h host, start time.Time) DeviceHealth {
	dh := DeviceHealth{
		OffsetUS: h.Now().Sub(start).Microseconds(),
	}
	readCPUTemp(h, &dh)
	readLoad1(h, &dh)
	readMemAvailable(h, &dh)
	readPowerAlarm(h, &dh)
	return dh
}

func readCPUTemp(h host, dh *DeviceHealth) {
	raw, err := h.ReadFile(cpuTemperaturePath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			dh.TempStatus = ReadUnavailable
		} else {
			dh.TempStatus = ReadError
		}
		return
	}
	milli, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || milli < -40_000 || milli > 150_000 {
		dh.TempStatus = ReadError
		return
	}
	dh.TempStatus = ReadOK
	dh.CPUTempMilliC = new(milli)
}

func readLoad1(h host, dh *DeviceHealth) {
	raw, err := h.ReadFile(loadAvgPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			dh.LoadStatus = ReadUnavailable
		} else {
			dh.LoadStatus = ReadError
		}
		return
	}
	fields := strings.Fields(raw)
	if len(fields) == 0 {
		dh.LoadStatus = ReadError
		return
	}
	v, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		dh.LoadStatus = ReadError
		return
	}
	dh.LoadStatus = ReadOK
	dh.Load1 = new(v)
}

func readMemAvailable(h host, dh *DeviceHealth) {
	raw, err := h.ReadFile(memInfoPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			dh.MemoryStatus = ReadUnavailable
		} else {
			dh.MemoryStatus = ReadError
		}
		return
	}
	for line := range strings.SplitSeq(raw, "\n") {
		rest, ok := strings.CutPrefix(line, "MemAvailable:")
		if !ok {
			continue
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 || (len(fields) >= 2 && fields[1] != "kB") {
			dh.MemoryStatus = ReadError
			return
		}
		kb, err := parseNonNegInt64(fields[0])
		if err != nil {
			dh.MemoryStatus = ReadError
			return
		}
		dh.MemoryStatus = ReadOK
		dh.MemAvailableKB = new(kb)
		return
	}
	dh.MemoryStatus = ReadAbsent
}

// readPowerAlarm reads the Raspberry Pi firmware hwmon undervoltage alarm bit
// (rpi_volt -> in0_lcrit_alarm) when present under /sys/class/hwmon/. An alarm
// bit is not the full firmware throttling mask and needs no device nodes or
// external commands.
func readPowerAlarm(h host, dh *DeviceHealth) {
	entries, err := readDirNames(h, hwmonPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			dh.PowerStatus = ReadUnavailable
		} else {
			dh.PowerStatus = ReadError
		}
		return
	}
	sorted := slices.Clone(entries)
	slices.Sort(sorted)

	var matches []string
	var nameReadErr bool
	for _, name := range sorted {
		if name == "" || strings.Contains(name, "/") || name == "." || name == ".." {
			continue
		}
		drv, err := h.ReadFile(hwmonPath + name + "/name")
		if err != nil {
			if !errors.Is(err, fs.ErrNotExist) {
				nameReadErr = true
			}
			continue
		}
		if strings.TrimSpace(drv) == "rpi_volt" {
			matches = append(matches, name)
		}
	}

	switch len(matches) {
	case 0:
		if nameReadErr {
			dh.PowerStatus = ReadError
		} else {
			dh.PowerStatus = ReadUnavailable
		}
		return
	case 1:
		raw, err := h.ReadFile(hwmonPath + matches[0] + "/in0_lcrit_alarm")
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				dh.PowerStatus = ReadUnavailable
			} else {
				dh.PowerStatus = ReadError
				dh.PowerSource = powerSourceHwmonLcritAlarm
			}
			return
		}
		v, err := parseNonNegInt64(raw)
		if err != nil {
			dh.PowerStatus = ReadError
			dh.PowerSource = powerSourceHwmonLcritAlarm
			return
		}
		dh.PowerStatus = ReadOK
		dh.PowerSource = powerSourceHwmonLcritAlarm
		dh.PowerValue = new(v)
	default:
		dh.PowerStatus = ReadAmbiguous
	}
}
