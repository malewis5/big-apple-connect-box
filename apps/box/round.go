package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	bootIDPath       = "/proc/sys/kernel/random/boot_id"
	uptimePath       = "/proc/uptime"
	synchronizedPath = "/run/systemd/timesync/synchronized"
)

func readStamp(h host) (RoundStamp, error) {
	// A clock set between these two reads must not mark an older time as set.
	_, syncErr := h.ReadFile(synchronizedPath)
	stamp := RoundStamp{ClockSynchronized: syncErr == nil, At: h.Now(), Version: version}
	bootID, err := h.ReadFile(bootIDPath)
	if err != nil {
		return stamp, fmt.Errorf("read the boot id: %w", err)
	}
	stamp.BootID = strings.TrimSpace(bootID)
	if stamp.BootID == "" {
		return stamp, errors.New("empty boot id")
	}
	text, err := h.ReadFile(uptimePath)
	if err != nil {
		return stamp, fmt.Errorf("read the uptime: %w", err)
	}
	// Parse the decimal seconds directly: floating point rounding must not
	// change a microsecond in the parent's key.
	seconds, _, _ := strings.Cut(strings.TrimSpace(text), " ")
	whole, fraction, dot := strings.Cut(seconds, ".")
	if whole == "" || (dot && fraction == "") || len(fraction) > 6 {
		return stamp, errors.New("invalid uptime")
	}
	us, err := strconv.ParseUint(whole+fraction+strings.Repeat("0", 6-len(fraction)), 10, 63)
	if err != nil {
		return stamp, fmt.Errorf("read the uptime: %w", err)
	}
	stamp.UptimeUS = int64(us)
	return stamp, nil
}

func runPings(dir string, h host) error {
	stamp, err := readStamp(h)
	if err != nil {
		return err
	}
	path, err := checkDatabase(dir, stamp.At, stamp.ClockSynchronized)
	if err != nil {
		return err
	}
	round := collectRound(h, stamp)
	// Keep the observations in the journal even if the database write fails.
	for _, p := range round.Probes {
		result := string(p.Outcome)
		if p.RTTUS != nil {
			result += " " + (time.Duration(*p.RTTUS) * time.Microsecond).String()
		} else if p.Error != ProbeErrNone {
			result += " " + string(p.Error)
		}
		fmt.Printf("%s #%d %s\n", p.Role, p.Sequence, result)
	}
	for _, l := range round.Lookups {
		fmt.Printf("dns %s %s %s\n", l.Name, l.Outcome, time.Duration(l.DurationUS)*time.Microsecond)
	}
	for _, c := range round.HTTPS {
		fmt.Printf("https %s status=%s failure=%s timeout=%t %s\n", c.Target, intStr(c.Status), str(c.FailureStage), c.TimedOut, time.Duration(c.DurationUS)*time.Microsecond)
	}
	return record(dir, path, stamp.At, stamp.ClockSynchronized, func(db *sql.DB) error { return saveRound(db, round) })
}

func collectRound(h host, stamp RoundStamp) Round {
	network := readNetworkState(h, stamp.At)
	device := readDeviceHealth(h, stamp.At)
	round := Round{
		RoundStamp:      stamp,
		ProbeCount:      probesPerTarget,
		ProbeIntervalUS: probeInterval.Microseconds(),
		ProbeTimeoutUS:  probeTimeout.Microseconds(),
		Network:         &network,
		Device:          &device,
	}
	var pending sync.WaitGroup
	pending.Go(func() { round.Lookups = lookupRound(h, stamp.At) })
	round.HTTPS = make([]HTTPSCheck, len(httpsTargets))
	for i, target := range httpsTargets {
		pending.Go(func() {
			ctx, cancel := context.WithTimeout(context.Background(), httpsTimeout)
			defer cancel()
			offset := h.Now().Sub(stamp.At).Microseconds()
			check := h.HTTPS(ctx, target)
			check.OffsetUS = offset
			round.HTTPS[i] = check
		})
	}
	round.Probes = probeBurst(h, stamp.At, probeTargets(network), probesPerTarget, probeInterval, probeTimeout)
	pending.Wait()
	round.DurationUS = h.Now().Sub(stamp.At).Microseconds()
	return round
}
