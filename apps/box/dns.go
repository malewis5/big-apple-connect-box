package main

import (
	"context"
	"math"
	"strings"
	"time"
)

const (
	// resolvConfPath holds the DNS resolvers DHCP gave the box.
	resolvConfPath = "/etc/resolv.conf"
	// dnsTimeout matches ping's 2-second wait.
	dnsTimeout = 2 * time.Second
)

// dnsTargets are the domain names a round looks up through the box's own
// configured resolver: two independent operators, matching internetTargets,
// so one domain's failure doesn't look like DNS being down.
var dnsTargets = []string{"cloudflare.com", "google.com"}

// A DNSLookup is one name lookup and what came back, sharing the box's clock,
// boot id and uptime with the pings of the same round.
type DNSLookup struct {
	At                time.Time
	ClockSynchronized bool
	BootID            string
	Uptime            float64
	Version           string
	Nameservers       string   // comma-separated nameservers from /etc/resolv.conf
	Name              string   // the domain name looked up
	Resolved          bool     // whether at least one address came back
	RTT               *float64 // lookup duration in ms when it resolved
	Error             string   // why the lookup failed; empty when it resolved
	UpdateInProgress  bool     // whether an OTA download or uncommitted trial boot was active
}

// dnsRound looks up each name in dnsTargets through the box's configured
// resolver, stamping each row with the round state already read by pingRound.
func dnsRound(h host, round Ping) []DNSLookup {
	var nameservers string
	if content, err := h.ReadFile(resolvConfPath); err == nil {
		nameservers = parseNameservers(content)
	}
	base := DNSLookup{
		At:                round.At,
		ClockSynchronized: round.ClockSynchronized,
		BootID:            round.BootID,
		Uptime:            round.Uptime,
		Version:           round.Version,
		Nameservers:       nameservers,
		UpdateInProgress:  round.UpdateInProgress,
	}

	var lookups []DNSLookup
	for _, name := range dnsTargets {
		l := base
		l.Name = name
		ctx, cancel := context.WithTimeout(context.Background(), dnsTimeout)
		addrs, elapsed, err := h.Lookup(ctx, name)
		cancel()
		switch {
		case err != nil:
			l.Error = err.Error()
		case len(addrs) == 0:
			l.Error = "no addresses returned"
		default:
			l.Resolved = true
			ms := math.Round(float64(elapsed.Microseconds())) / 1000
			l.RTT = &ms
		}
		lookups = append(lookups, l)
	}
	return lookups
}

// parseNameservers returns the nameserver entries from /etc/resolv.conf,
// joined with commas in the order they appear.
func parseNameservers(content string) string {
	var servers []string
	for _, line := range strings.Split(content, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, ";") {
			continue
		}
		if f := strings.Fields(line); len(f) >= 2 && f[0] == "nameserver" {
			servers = append(servers, f[1])
		}
	}
	return strings.Join(servers, ",")
}
