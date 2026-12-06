package main

import (
	"context"
	"net"
	"net/netip"
	"os"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// A host is the box the program runs on: its clock, what its files hold,
// what answers its pings and what its name resolver returns.
type host interface {
	Now() time.Time
	ReadFile(path string) (string, error)
	// Ping sends one echo request to the IPv4 address target and reports
	// how long its reply took. It waits for the reply until ctx's deadline.
	Ping(ctx context.Context, target string) (rtt time.Duration, err error)
	// Lookup resolves name through the box's configured DNS resolver and
	// reports the addresses returned and how long the lookup took.
	Lookup(ctx context.Context, name string) (addrs []string, elapsed time.Duration, err error)
}

// system is the box itself.
type system struct{}

func (system) Now() time.Time { return time.Now() }

func (system) ReadFile(path string) (string, error) {
	content, err := os.ReadFile(path)
	return string(content), err
}

func (system) Ping(ctx context.Context, target string) (time.Duration, error) {
	address, err := netip.ParseAddr(target)
	if err != nil {
		return 0, err
	}
	// "udp4" is the kind of ICMP socket a program needs no privilege to
	// open, where the kernel's net.ipv4.ping_group_range covers its group.
	// The kernel numbers the socket's requests and hands it only their
	// replies, so whatever is read here is the reply.
	conn, err := icmp.ListenPacket("udp4", "0.0.0.0")
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	deadline, _ := ctx.Deadline()
	if err := conn.SetDeadline(deadline); err != nil {
		return 0, err
	}

	// 56 bytes of data, as the system's ping sends.
	request, err := (&icmp.Message{Type: ipv4.ICMPTypeEcho, Body: &icmp.Echo{Seq: 1, Data: make([]byte, 56)}}).Marshal(nil)
	if err != nil {
		return 0, err
	}
	sent := time.Now()
	if _, err := conn.WriteTo(request, net.UDPAddrFromAddrPort(netip.AddrPortFrom(address, 0))); err != nil {
		return 0, err
	}
	_, _, err = conn.ReadFrom(make([]byte, 1500))
	return time.Since(sent), err
}

func (system) Lookup(ctx context.Context, name string) ([]string, time.Duration, error) {
	// PreferGo reads /etc/resolv.conf directly and honors ctx deadlines cleanly
	// instead of blocking inside libc's resolver. The trailing dot stops the
	// resolver trying local search domains first.
	r := &net.Resolver{PreferGo: true}
	start := time.Now()
	addrs, err := r.LookupHost(ctx, name+".")
	return addrs, time.Since(start), err
}
