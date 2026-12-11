package main

import (
	"os"
	"path/filepath"
	"testing"
)

const unchangedLED = "unchanged"

func fakeLEDs(t *testing.T) statusLEDs {
	t.Helper()
	root := t.TempDir()
	leds := statusLEDs{act: filepath.Join(root, "ACT"), pwr: filepath.Join(root, "PWR")}
	for _, dir := range []string{leds.act, leds.pwr} {
		must(t, os.Mkdir(dir, 0755))
		for _, attr := range []string{"trigger", "brightness", "delay_on", "delay_off"} {
			must(t, os.WriteFile(filepath.Join(dir, attr), []byte(unchangedLED), 0644))
		}
	}
	return leds
}

func wantLED(t *testing.T, dir, attr, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(dir, attr))
	must(t, err)
	if string(got) != want {
		t.Errorf("%s/%s = %q, want %q", filepath.Base(dir), attr, string(got), want)
	}
}

func TestLEDStatus(t *testing.T) {
	for _, tc := range []struct {
		name              string
		status            ledStatus
		pwr, act, actTrig string
		delay             string
	}{
		{"hard failure", ledFailure, "1", "0", "none", unchangedLED},
		{"connecting", ledConnecting, "0", unchangedLED, "timer", "1000"},
		{"healthy", ledHealthy, "0", "1", "none", unchangedLED},
	} {
		t.Run(tc.name, func(t *testing.T) {
			leds := fakeLEDs(t)
			leds.set(tc.status)
			wantLED(t, leds.pwr, "trigger", "none")
			wantLED(t, leds.pwr, "brightness", tc.pwr)
			wantLED(t, leds.pwr, "delay_on", unchangedLED)
			wantLED(t, leds.pwr, "delay_off", unchangedLED)
			wantLED(t, leds.act, "trigger", tc.actTrig)
			wantLED(t, leds.act, "brightness", tc.act)
			wantLED(t, leds.act, "delay_on", tc.delay)
			wantLED(t, leds.act, "delay_off", tc.delay)
		})
	}
}

func TestLEDMissingSysfs(t *testing.T) {
	for _, missing := range []string{"ACT", "PWR"} {
		t.Run(missing, func(t *testing.T) {
			leds := fakeLEDs(t)
			absent, present := leds.act, leds.pwr
			if missing == "PWR" {
				absent, present = present, absent
			}
			must(t, os.RemoveAll(absent))
			leds.set(ledHealthy)
			wantLED(t, present, "trigger", unchangedLED)
			wantLED(t, present, "brightness", unchangedLED)
			if _, err := os.Stat(absent); !os.IsNotExist(err) {
				t.Errorf("missing LED path: got %v, want not exist", err)
			}
		})
	}
}

func TestLEDKeepsActiveTimer(t *testing.T) {
	leds := fakeLEDs(t)
	const active = "none mmc0 [timer]\n"
	must(t, os.WriteFile(filepath.Join(leds.act, "trigger"), []byte(active), 0644))
	leds.set(ledConnecting)
	wantLED(t, leds.act, "trigger", active)
	wantLED(t, leds.act, "delay_on", "1000")
	wantLED(t, leds.act, "delay_off", "1000")
}
