package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"io/fs"
	"net"
	"net/netip"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// A host is the box the program runs on. Calls may overlap during a burst.
type host interface {
	Now() time.Time
	ReadFile(path string) (string, error)
	ReadDir(path string) ([]string, error)
	Ping(start time.Time, target ProbeTarget, seq int, timeout time.Duration) Probe
	Lookup(ctx context.Context, name string) (addrs []string, elapsed time.Duration, err error)
}

type system struct{}

func (system) Now() time.Time { return time.Now() }
func (system) ReadFile(path string) (string, error) {
	content, err := os.ReadFile(path)
	return string(content), err
}
func (system) ReadDir(path string) ([]string, error) {
	entries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	names := make([]string, len(entries))
	for i, e := range entries {
		names[i] = e.Name()
	}
	return names, nil
}

func readDirNames(h host, path string) ([]string, error) {
	trimmed := strings.TrimSuffix(path, "/")
	names, err := h.ReadDir(trimmed)
	if err != nil && trimmed != path && errors.Is(err, fs.ErrNotExist) {
		return h.ReadDir(path)
	}
	return names, err
}

func parseNonNegInt64(raw string) (int64, error) {
	v, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || v < 0 {
		return 0, errors.New("expected non-negative integer")
	}
	return v, nil
}

func (system) InterfaceIPv4(iface string) ([]netip.Prefix, error) {
	ifi, err := net.InterfaceByName(iface)
	if err != nil {
		return nil, err
	}
	addrs, err := ifi.Addrs()
	if err != nil {
		return nil, err
	}
	var out []netip.Prefix
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		ip4 := ipNet.IP.To4()
		if ip4 == nil {
			continue
		}
		ones, bits := ipNet.Mask.Size()
		if bits != 32 {
			continue
		}
		addr, ok := netip.AddrFromSlice(ip4)
		if !ok {
			continue
		}
		out = append(out, netip.PrefixFrom(addr, ones))
	}
	return out, nil
}

func (system) Ping(start time.Time, target ProbeTarget, seq int, timeout time.Duration) Probe {
	p := Probe{Role: target.Role, Target: target.Address, Sequence: seq, OffsetUS: time.Since(start).Microseconds()}
	address, err := netip.ParseAddr(target.Address)
	if err != nil || !address.Is4() {
		p.Outcome = ProbeUnknown
		p.Detail = "invalid IPv4 target"
		return p
	}
	// A separate unprivileged ping socket per attempt lets Linux select the
	// echo ID. Check a per-packet nonce too, even if the kernel reuses an ID.
	conn, err := icmp.ListenPacket("udp4", "0.0.0.0")
	if err != nil {
		return probeFailure(p, ProbeSocketError, err)
	}
	defer conn.Close()
	return exchangeEcho(conn, p, address, start, timeout)
}

func exchangeEcho(conn net.PacketConn, p Probe, address netip.Addr, start time.Time, timeout time.Duration) Probe {
	seq := p.Sequence
	data := make([]byte, 56)
	rand.Read(data[:16])
	request, err := (&icmp.Message{Type: ipv4.ICMPTypeEcho, Body: &icmp.Echo{Seq: seq, Data: data}}).Marshal(nil)
	if err != nil {
		return probeFailure(p, ProbeUnknown, err)
	}
	if err := conn.SetDeadline(time.Now().Add(timeout)); err != nil {
		return probeFailure(p, ProbeSocketError, err)
	}
	peer := net.UDPAddrFromAddrPort(netip.AddrPortFrom(address, 0))
	sent := time.Now()
	p.OffsetUS = sent.Sub(start).Microseconds()
	if _, err := conn.WriteTo(request, peer); err != nil {
		return probeFailure(p, ProbeSendError, err)
	}
	reply := make([]byte, 1500)
	for {
		n, from, err := conn.ReadFrom(reply)
		elapsed := time.Since(sent)
		if errors.Is(err, os.ErrDeadlineExceeded) {
			p.Outcome = ProbeTimeout
			return p
		}
		if err != nil {
			return probeFailure(p, ProbeUnknown, err)
		}
		if elapsed >= timeout {
			p.Outcome = ProbeTimeout
			return p
		}
		if matchesReply(reply[:n], from, address, seq, data) {
			p.Outcome = ProbeReply
			p.RTTUS = new(elapsed.Microseconds())
			return p
		}
	}
}

func matchesReply(packet []byte, from net.Addr, address netip.Addr, seq int, data []byte) bool {
	peer, ok := from.(*net.UDPAddr)
	if !ok || !peer.IP.Equal(address.AsSlice()) {
		return false
	}
	msg, err := icmp.ParseMessage(1, packet)
	if err != nil || msg.Type != ipv4.ICMPTypeEchoReply || msg.Code != 0 {
		return false
	}
	echo, ok := msg.Body.(*icmp.Echo)
	return ok && echo.Seq == seq && bytes.Equal(echo.Data, data)
}

func probeFailure(p Probe, outcome ProbeOutcome, err error) Probe {
	p.Outcome = outcome
	p.Detail = probeDetail(err)
	if outcome == ProbeSocketError || outcome == ProbeSendError {
		switch {
		case errors.Is(err, syscall.ENETUNREACH):
			p.Error = ProbeErrNetworkUnreachable
		case errors.Is(err, syscall.EHOSTUNREACH):
			p.Error = ProbeErrHostUnreachable
		case errors.Is(err, os.ErrPermission):
			p.Error = ProbeErrPermission
		default:
			p.Error = ProbeErrOther
		}
	}
	return p
}

func probeDetail(err error) string {
	s := err.Error()
	return s[:min(len(s), maxDetailBytes)]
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
