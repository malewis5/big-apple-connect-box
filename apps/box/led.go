package main

import (
	"os"
	"path/filepath"
	"strings"
)

type ledStatus int

const (
	ledFailure ledStatus = iota
	ledConnecting
	ledHealthy
)

type statusLEDs struct {
	act, pwr string
}

var onboardLEDs = statusLEDs{act: "/sys/class/leds/ACT", pwr: "/sys/class/leds/PWR"}

// set replaces the Pi's default LED activity with the result of the last
// round. Other hosts may have neither LED. LED I/O is deliberately best
// effort, independent of whether the round was saved.
func (leds statusLEDs) set(status ledStatus) {
	for _, dir := range []string{leds.act, leds.pwr} {
		if info, err := os.Stat(dir); err != nil || !info.IsDir() {
			return
		}
	}

	writeLED(leds.pwr, "trigger", "none")
	if status == ledFailure {
		writeLED(leds.pwr, "brightness", "1")
		writeLED(leds.act, "trigger", "none")
		writeLED(leds.act, "brightness", "0")
		return
	}

	writeLED(leds.pwr, "brightness", "0")
	if status == ledHealthy {
		writeLED(leds.act, "trigger", "none")
		writeLED(leds.act, "brightness", "1")
		return
	}

	// Re-selecting the same trigger would start the blink over and recreate
	// its delay attributes. The udev change rule sets the period if the
	// kernel just created those files and they aren't yet writable by us.
	if current, _ := os.ReadFile(filepath.Join(leds.act, "trigger")); !strings.Contains(string(current), "[timer]") {
		writeLED(leds.act, "trigger", "timer")
	}
	writeLED(leds.act, "delay_on", "1000")
	writeLED(leds.act, "delay_off", "1000")
}

func writeLED(dir, attr, value string) {
	// A sysfs attribute must already exist; don't create a file on failure.
	f, err := os.OpenFile(filepath.Join(dir, attr), os.O_WRONLY|os.O_TRUNC, 0)
	if err == nil {
		_, _ = f.WriteString(value)
		_ = f.Close()
	}
}
