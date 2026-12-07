package main

import (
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
	// How long a round is kept. Kept for ever, the rounds fill the 512 MB
	// that the units allow a file in 21 months, and nothing more is saved.
	keep = 365 * 24 * time.Hour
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
// database at path. A ping with no reply or a DNS lookup that fails is what a
// round is there to record, so it is not an error.
func runPings(path string, h host) error {
	db, err := openDB(path)
	if err != nil {
		return err
	}
	defer db.Close()

	pings, err := pingRound(h)
	if err != nil {
		return err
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
	// Only prune old rounds when the time service has set this clock, so a
	// wrong clock after a power cut cannot erase history before NTP corrects it.
	var old time.Time
	if pings[0].ClockSynchronized {
		old = pings[0].At.Add(-keep)
	}
	return saveRound(db, pings, lookups, old)
}

// pingRound pings the router, if the box has a route to one, and then each
// of internetTargets, once each. It does not wait for the network or the
// clock: a round with no route or an unset clock is recorded as it is.
func pingRound(h host) ([]Ping, error) {
	// Whether the clock has been set is read before the clock. Read the
	// other way round, a clock set between the two would be saved as it was
	// before, and marked as set.
	_, err := h.ReadFile(synchronizedPath)
	round := Ping{ClockSynchronized: err == nil, At: h.Now(), Version: version}

	bootID, err := h.ReadFile(bootIDPath)
	if err != nil {
		return nil, fmt.Errorf("read the boot id: %w", err)
	}
	round.BootID = strings.TrimSpace(bootID)

	if round.Uptime, err = uptime(h); err != nil {
		return nil, err
	}

	targets := internetTargets
	if router, _ := defaultRoute(h); router != "" {
		targets = append([]string{router}, targets...)
	}
	var pings []Ping
	for _, target := range targets {
		p := round
		p.Target = target
		rtt, err := h.Ping(target)
		if err == nil {
			ms := float64(rtt.Microseconds()) / 1000
			p.Received, p.RTT = 1, &ms
		} else {
			p.Output = noReply(err)
		}
		pings = append(pings, p)
	}
	return pings, nil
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
