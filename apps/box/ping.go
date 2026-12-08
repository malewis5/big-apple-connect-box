package main

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	// The kernel's id for this start-up. It changes every time the box starts.
	bootIDPath = "/proc/sys/kernel/random/boot_id"
	// The kernel's count of seconds since the box started, then its idle time.
	uptimePath = "/proc/uptime"
	// systemd's time service creates this file when it first sets the clock
	// from a time server after the box starts.
	synchronizedPath = "/run/systemd/timesync/synchronized"
	// How long a ping waits for its reply.
	pingTimeout = 2 * time.Second
)

// internetTargets are the internet addresses a round pings: Cloudflare's and
// Google's. There are two, run by different operators, so that one of them
// being down doesn't look like the internet being down. They are addresses
// and not names, so that no name lookup is involved.
var internetTargets = []string{"1.1.1.1", "8.8.8.8"}

// A Ping is one ping and what came back, with the state of the box when the
// ping's round began. The pings of a round share that state exactly, which
// is what marks them as one round.
type Ping struct {
	At time.Time // the box's clock
	// ClockSynchronized is whether the time service had set that clock from
	// a time server since the box started. Until it has, At can't be relied
	// on; BootID and Uptime still place the ping.
	ClockSynchronized bool
	BootID            string
	Uptime            float64  // seconds since the box started
	Version           string   // the build of this program
	Target            string   // the address pinged
	Received          int      // 1 when a reply came, else 0
	RTT               *float64 // the reply's round-trip time in ms
	Output            string   // why there was no reply; see noReply
}

// runPings runs one round of pings and DNS lookups on h and saves them to the
// monthly database. A ping with no reply or a DNS lookup that fails is what a
// round is there to record, so it is not an error.
func runPings(dir string, h host) error {
	return runPingsWithLEDs(dir, h, onboardLEDs)
}

func runPingsWithLEDs(dir string, h host, leds statusLEDs) error {
	status := ledFailure
	defer func() { leds.set(status) }()

	round := roundStamp(h)
	path, err := checkDatabase(dir, round.At, round.ClockSynchronized)
	if err != nil {
		return err
	}
	pings, hasRouter, err := pingRound(h, round)
	if err != nil {
		noteFault(dir, round.At, "ping", err)
		return errors.Join(err, recordFailure(dir, round.At, "network"))
	}
	lookups := dnsRound(h, pings[0])

	// Printed before saving, so a round that can't be saved is at least in
	// the log.
	var results []string
	for _, p := range pings {
		result := p.Output
		if p.RTT != nil {
			result = strconv.FormatFloat(*p.RTT, 'f', -1, 64) + " ms"
		}
		results = append(results, p.Target+" "+result)
	}
	var dnsResults []string
	for _, l := range lookups {
		result := "failed"
		if l.RTT != nil {
			result = strconv.FormatFloat(*l.RTT, 'f', -1, 64) + " ms"
		}
		dnsResults = append(dnsResults, l.Name+" "+result)
	}
	fmt.Println(strings.Join(results, ", ") + "; dns " + strings.Join(dnsResults, ", "))
	// The LED reflects the SQLite save, not the separate health and outbox
	// work carried out by record after saving the round.
	saved := false
	err = record(dir, path, round.At, round.ClockSynchronized, pingBatch(pings, lookups), func(db *sql.DB) error {
		saveErr := saveRound(db, pings, lookups)
		saved = saveErr == nil
		return saveErr
	})
	if saved && hasRouter && pings[0].Received > 0 {
		status = ledConnecting
		for _, p := range pings[1:] {
			if p.Received > 0 {
				status = ledHealthy
				break
			}
		}
	}
	return err
}

func roundStamp(h host) Ping {
	// Whether the clock has been set is read before the clock. Read the
	// other way round, a clock set between the two would be saved as it was
	// before, and marked as set.
	_, err := h.ReadFile(synchronizedPath)
	return Ping{ClockSynchronized: err == nil, At: h.Now(), Version: version}
}

// pingRound pings the router, if the box has a route to one, and then each
// of internetTargets, once each. The second result says whether the router
// was the first target. It does not wait for the network or clock.
func pingRound(h host, round Ping) ([]Ping, bool, error) {
	bootID, err := h.ReadFile(bootIDPath)
	if err != nil {
		return nil, false, fmt.Errorf("read the boot id: %w", err)
	}
	round.BootID = strings.TrimSpace(bootID)

	if round.Uptime, err = uptime(h); err != nil {
		return nil, false, err
	}

	targets := internetTargets
	router, _ := defaultRoute(h)
	if router != "" {
		targets = append([]string{router}, targets...)
	}
	var pings []Ping
	for _, target := range targets {
		p := round
		p.Target = target
		rtt, err := h.Ping(target)
		if err == nil {
			p.Received, p.RTT = 1, new(float64(rtt.Microseconds())/1000)
		} else {
			p.Output = noReply(err)
		}
		pings = append(pings, p)
	}
	return pings, router != "", nil
}

// uptime returns the kernel's count of seconds since the box started.
func uptime(h host) (float64, error) {
	text, err := h.ReadFile(uptimePath)
	if err != nil {
		return 0, fmt.Errorf("read the uptime: %w", err)
	}
	seconds, _, _ := strings.Cut(strings.TrimSpace(text), " ")
	up, err := strconv.ParseFloat(seconds, 64)
	if err != nil {
		return 0, fmt.Errorf("read the uptime: %w", err)
	}
	return up, nil
}

// noReply says why a ping got no reply, in one of a fixed set of wordings
// that rows can be counted by. The kernel's two ways of refusing to send,
// for want of a route, are told apart from other errors by their text,
// which Go fixes whatever the box's language.
func noReply(err error) string {
	switch reason := err.Error(); {
	case errors.Is(err, os.ErrDeadlineExceeded):
		return "no reply"
	case strings.HasSuffix(reason, "network is unreachable"), strings.HasSuffix(reason, "no route to host"):
		return "network unreachable"
	default:
		return "ping not run: " + reason
	}
}
