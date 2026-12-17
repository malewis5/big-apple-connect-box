package main

import (
	"io/fs"
	"reflect"
	"testing"
	"time"
)

func TestReadDeviceHealthHealthyPi5(t *testing.T) {
	start := time.Now()
	h := &obsHost{
		now: start.Add(2500 * time.Microsecond),
		files: map[string]string{
			"/sys/class/thermal/thermal_zone0/temp":   "48250\n",
			"/proc/loadavg":                           "0.15 0.10 0.05 1/182 4321\n",
			"/proc/meminfo":                           "MemTotal:        8256000 kB\nMemFree:         6123456 kB\nMemAvailable:    7456123 kB\n",
			"/sys/class/hwmon/hwmon0/name":            "cpu_thermal\n",
			"/sys/class/hwmon/hwmon1/name":            "rpi_volt\n",
			"/sys/class/hwmon/hwmon1/in0_lcrit_alarm": "0\n",
		},
		dirs: map[string][]string{
			"/sys/class/hwmon": {"hwmon0", "hwmon1"},
		},
	}

	got := readDeviceHealth(h, start)
	want := DeviceHealth{
		OffsetUS:       2500,
		TempStatus:     ReadOK,
		CPUTempMilliC:  new(48250),
		LoadStatus:     ReadOK,
		Load1:          new(0.15),
		MemoryStatus:   ReadOK,
		MemAvailableKB: new(int64(7456123)),
		PowerStatus:    ReadOK,
		PowerSource:    "hwmon_in0_lcrit_alarm",
		PowerValue:     new(int64(0)),
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("readDeviceHealth:\n got  %+v\n want %+v", got, want)
	}
}

func TestReadDeviceHealthUncertaintyAndIsolation(t *testing.T) {
	start := time.Now()

	t.Run("all sources missing", func(t *testing.T) {
		got := readDeviceHealth(&obsHost{now: start}, start)
		if got.TempStatus != ReadUnavailable || got.LoadStatus != ReadUnavailable ||
			got.MemoryStatus != ReadUnavailable || got.PowerStatus != ReadUnavailable {
			t.Errorf("expected all unavailable, got %+v", got)
		}
		if got.CPUTempMilliC != nil || got.Load1 != nil || got.MemAvailableKB != nil || got.PowerValue != nil {
			t.Errorf("expected all values nil, got %+v", got)
		}
	})

	t.Run("permission and parse errors isolated per metric", func(t *testing.T) {
		h := &obsHost{
			now: start,
			fileErrs: map[string]error{
				"/sys/class/thermal/thermal_zone0/temp": fs.ErrPermission,
			},
			files: map[string]string{
				"/proc/loadavg":                           "NaN 0.0 0.0\n",
				"/proc/meminfo":                           "MemTotal: 1000 kB\n",
				"/sys/class/hwmon/hwmon0/name":            "rpi_volt\n",
				"/sys/class/hwmon/hwmon0/in0_lcrit_alarm": "1\n",
			},
			dirs: map[string][]string{
				"/sys/class/hwmon": {"hwmon0"},
			},
		}
		got := readDeviceHealth(h, start)
		if got.TempStatus != ReadError || got.CPUTempMilliC != nil {
			t.Errorf("TempStatus = %s, want read_error", got.TempStatus)
		}
		if got.LoadStatus != ReadError || got.Load1 != nil {
			t.Errorf("LoadStatus = %s, want read_error", got.LoadStatus)
		}
		if got.MemoryStatus != ReadAbsent || got.MemAvailableKB != nil {
			t.Errorf("MemoryStatus = %s, want absent", got.MemoryStatus)
		}
		if got.PowerStatus != ReadOK || got.PowerValue == nil || *got.PowerValue != 1 || got.PowerSource != "hwmon_in0_lcrit_alarm" {
			t.Errorf("expected undervoltage alarm=1 even when other reads fail, got %+v", got)
		}
	})

	t.Run("zero load and zero mem available are preserved as zero", func(t *testing.T) {
		h := &obsHost{
			now: start,
			files: map[string]string{
				"/sys/class/thermal/thermal_zone0/temp": "0\n",
				"/proc/loadavg":                         "0.00 0.00 0.00 0/10 1\n",
				"/proc/meminfo":                         "MemAvailable: 0 kB\n",
			},
		}
		got := readDeviceHealth(h, start)
		if got.TempStatus != ReadOK || got.CPUTempMilliC == nil || *got.CPUTempMilliC != 0 {
			t.Errorf("expected Temp=0, got %+v", got)
		}
		if got.LoadStatus != ReadOK || got.Load1 == nil || *got.Load1 != 0 {
			t.Errorf("expected Load1=0, got %+v", got)
		}
		if got.MemoryStatus != ReadOK || got.MemAvailableKB == nil || *got.MemAvailableKB != 0 {
			t.Errorf("expected MemAvailableKB=0, got %+v", got)
		}
	})

	t.Run("hwmon without rpi_volt is unavailable", func(t *testing.T) {
		h := &obsHost{
			now: start,
			dirs: map[string][]string{
				"/sys/class/hwmon": {"hwmon0"},
			},
			files: map[string]string{
				"/sys/class/hwmon/hwmon0/name": "cpu_thermal\n",
			},
		}
		got := readDeviceHealth(h, start)
		if got.PowerStatus != ReadUnavailable || got.PowerSource != "" || got.PowerValue != nil {
			t.Errorf("expected PowerStatus=unavailable, got %+v", got)
		}
	})

	t.Run("multiple rpi_volt hwmon entries are ambiguous", func(t *testing.T) {
		h := &obsHost{
			now: start,
			dirs: map[string][]string{
				"/sys/class/hwmon": {"hwmon0", "hwmon1"},
			},
			files: map[string]string{
				"/sys/class/hwmon/hwmon0/name": "rpi_volt\n",
				"/sys/class/hwmon/hwmon1/name": "rpi_volt\n",
			},
		}
		got := readDeviceHealth(h, start)
		if got.PowerStatus != ReadAmbiguous || got.PowerValue != nil {
			t.Errorf("expected PowerStatus=ambiguous, got %+v", got)
		}
	})
}
