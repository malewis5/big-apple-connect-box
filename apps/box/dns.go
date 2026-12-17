package main

import (
	"context"
	"errors"
	"net"
	"strings"
	"time"
)

const (
	resolvConfPath = "/etc/resolv.conf"
	dnsTimeout     = 2 * time.Second
)

var dnsTargets = []string{"cloudflare.com", "google.com"}

func lookupRound(h host, start time.Time) []Lookup {
	var nameservers string
	if content, err := h.ReadFile(resolvConfPath); err == nil {
		nameservers = parseNameservers(content)
	}
	var results []Lookup
	for _, name := range dnsTargets {
		ctx, cancel := context.WithTimeout(context.Background(), dnsTimeout)
		l := Lookup{Name: name, Nameservers: nameservers, OffsetUS: h.Now().Sub(start).Microseconds()}
		addrs, elapsed, err := h.Lookup(ctx, name)
		cancel()
		l.DurationUS = elapsed.Microseconds()
		if err != nil {
			l.Outcome = lookupFailure(err)
			l.Detail = boundedDetail(err.Error())
		} else {
			l.AddressCount = new(len(addrs))
			l.Outcome = LookupResolved
			if len(addrs) == 0 {
				l.Outcome = LookupNoAddresses
			}
		}
		results = append(results, l)
	}
	return results
}

func lookupFailure(err error) LookupOutcome {
	var dns *net.DNSError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return LookupTimeout
	case errors.As(err, &dns):
		switch {
		case dns.IsTimeout:
			return LookupTimeout
		case dns.IsNotFound:
			return LookupNotFound
		case dns.IsTemporary:
			return LookupTemporary
		}
	}
	return LookupError
}

// parseNameservers returns the nameserver entries from /etc/resolv.conf,
// joined with commas in the order they appear.
func parseNameservers(content string) string {
	var servers []string
	for line := range strings.SplitSeq(content, "\n") {
		if f := strings.Fields(line); len(f) >= 2 && f[0] == "nameserver" {
			servers = append(servers, f[1])
		}
	}
	return strings.Join(servers, ",")
}
