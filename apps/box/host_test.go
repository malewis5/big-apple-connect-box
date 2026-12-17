package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"runtime"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"golang.org/x/net/icmp"
	"golang.org/x/net/ipv4"
)

// Linux's unprivileged ping socket rewrites the echo ID but not the payload.
func TestSystemPing(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("the box runs Linux")
	}
	p := (system{}).Ping(time.Now(), ProbeTarget{TargetRouter, "127.0.0.1"}, 1, probeTimeout)
	if p.Error == ProbeErrPermission {
		t.Skip("ping sockets unavailable")
	}
	if p.Outcome != ProbeReply || p.RTTUS == nil || *p.RTTUS > 1000000 {
		t.Fatalf("loopback: %+v", p)
	}
}

type echoFixture struct {
	net.PacketConn
	writeErr, readErr error
	writes, reads     int
}

func (c *echoFixture) SetDeadline(time.Time) error { return nil }
func (c *echoFixture) WriteTo(data []byte, _ net.Addr) (int, error) {
	c.writes++
	if c.writeErr != nil {
		return 0, c.writeErr
	}
	return len(data), nil
}
func (c *echoFixture) ReadFrom([]byte) (int, net.Addr, error) {
	c.reads++
	return 0, nil, c.readErr
}

func TestExchangeEcho(t *testing.T) {
	for _, tc := range []struct {
		write, read error
		outcome     ProbeOutcome
		reads       int
	}{
		{errTimeout, nil, ProbeSendError, 0},
		{errNoRoute, nil, ProbeSendError, 0},
		{nil, errTimeout, ProbeTimeout, 1},
		{nil, errRefused, ProbeUnknown, 1},
	} {
		c := &echoFixture{writeErr: tc.write, readErr: tc.read}
		got := exchangeEcho(c, Probe{Sequence: 2}, netip.MustParseAddr("192.0.2.1"), time.Now().Add(-time.Second), probeTimeout)
		if got.Outcome != tc.outcome || got.RTTUS != nil || got.OffsetUS < 1000000 || c.reads != tc.reads || c.writes != 1 {
			t.Errorf("exchange %+v, got %+v", c, got)
		}
	}
}

// echoSocket records the actual outbound request, including its random nonce.
// The test drives the receive queue on synctest's clock. Even a late packet
// reaches exchangeEcho so the test exercises its own deadline check.
type echoSocket struct {
	net.PacketConn
	deadline time.Time
	peer     net.Addr
	request  []byte
	incoming chan echoPacket
	result   chan Probe
}

type echoPacket struct {
	from net.Addr
	data []byte
}

func (s *echoSocket) SetDeadline(d time.Time) error { s.deadline = d; return nil }
func (s *echoSocket) WriteTo(b []byte, to net.Addr) (int, error) {
	s.peer, s.request = to, append([]byte(nil), b...)
	return len(b), nil
}
func (s *echoSocket) ReadFrom(b []byte) (int, net.Addr, error) {
	p, ok := <-s.incoming
	if !ok {
		return 0, nil, errTimeout
	}
	return copy(b, p.data), p.from, nil
}

func beginEcho(t *testing.T, start time.Time, seq int) *echoSocket {
	t.Helper()
	s := &echoSocket{incoming: make(chan echoPacket, 2), result: make(chan Probe, 1)}
	address := netip.MustParseAddr("192.0.2.1")
	deadline := time.Now().Add(probeTimeout)
	go func() { s.result <- exchangeEcho(s, Probe{Sequence: seq}, address, start, probeTimeout) }()
	synctest.Wait() // The exchange is waiting on ReadFrom.
	if !s.deadline.Equal(deadline) || s.peer == nil || s.peer.String() != "192.0.2.1:0" {
		t.Fatalf("deadline %v, peer %v", s.deadline, s.peer)
	}
	return s
}

func (s *echoSocket) reply(t *testing.T, kind string) echoPacket {
	t.Helper()
	m, err := icmp.ParseMessage(1, s.request)
	if err != nil {
		t.Fatal(err)
	}
	if m.Type != ipv4.ICMPTypeEcho {
		t.Fatalf("unexpected request: %v", m.Type)
	}
	from := s.peer
	m.Type = ipv4.ICMPTypeEchoReply
	echo := m.Body.(*icmp.Echo)
	switch kind {
	case "matching":
	case "source":
		from = &net.UDPAddr{IP: net.IPv4(192, 0, 2, 2)}
	case "sequence":
		echo.Seq++
	case "nonce":
		echo.Data = append([]byte(nil), echo.Data...)
		echo.Data[0] ^= 1
	case "type":
		m.Type = ipv4.ICMPTypeEcho
	default:
		t.Fatalf("unknown reply kind %q", kind)
	}
	b, err := m.Marshal(nil)
	if err != nil {
		t.Fatal(err)
	}
	return echoPacket{from: from, data: b}
}

func TestExchangeEchoReplies(t *testing.T) {
	for _, tc := range []struct {
		name    string
		delay   time.Duration
		outcome ProbeOutcome
	}{
		{"matching", time.Millisecond, ProbeReply},
		{"just before deadline", probeTimeout - time.Microsecond, ProbeReply},
		{"at deadline", probeTimeout, ProbeTimeout},
		{"late", probeTimeout + time.Microsecond, ProbeTimeout},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := beginEcho(t, time.Now(), 3)
				time.Sleep(tc.delay)
				s.incoming <- s.reply(t, "matching")
				close(s.incoming)
				p := <-s.result
				if p.Outcome != tc.outcome || p.Sequence != 3 || p.OffsetUS != 0 {
					t.Fatalf("got %+v", p)
				}
				if tc.outcome == ProbeReply {
					if p.RTTUS == nil || *p.RTTUS != tc.delay.Microseconds() {
						t.Fatalf("wrong reply timing: %+v", p)
					}
				} else if p.RTTUS != nil {
					t.Fatalf("timeout with RTT %d", *p.RTTUS)
				}
			})
		})
	}
}

func TestExchangeEchoIgnoresUnrelated(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		s := beginEcho(t, time.Now(), 3)
		for _, kind := range []string{"source", "sequence", "nonce", "type"} {
			time.Sleep(time.Millisecond)
			s.incoming <- s.reply(t, kind)
			synctest.Wait()
			select {
			case p := <-s.result:
				t.Fatalf("%s ended exchange: %+v", kind, p)
			default:
			}
		}
		time.Sleep(time.Millisecond)
		s.incoming <- s.reply(t, "matching")
		close(s.incoming)
		if p := <-s.result; p.Outcome != ProbeReply || p.RTTUS == nil || *p.RTTUS != 5000 {
			t.Fatalf("after unrelated packets: %+v", p)
		}
	})
}

func TestExchangeEchoOverlap(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		first := beginEcho(t, start, 1)
		time.Sleep(500 * time.Millisecond)
		second := beginEcho(t, start, 2)
		// Both sockets see the second reply first. Only the second should finish.
		time.Sleep(time.Millisecond)
		first.incoming <- second.reply(t, "matching")
		second.incoming <- second.reply(t, "matching")
		close(second.incoming)
		if p := <-second.result; p.Sequence != 2 || p.OffsetUS != 500000 || p.Outcome != ProbeReply || p.RTTUS == nil || *p.RTTUS != 1000 {
			t.Fatalf("second: %+v", p)
		}
		time.Sleep(time.Millisecond)
		first.incoming <- first.reply(t, "matching")
		close(first.incoming)
		if p := <-first.result; p.Sequence != 1 || p.OffsetUS != 0 || p.Outcome != ProbeReply || p.RTTUS == nil || *p.RTTUS != 502000 {
			t.Fatalf("first: %+v", p)
		}
	})
}

func TestProbeFailure(t *testing.T) {
	for _, c := range []struct {
		outcome ProbeOutcome
		err     error
		want    ProbeError
	}{
		{ProbeSocketError, errNotAllowed, ProbeErrPermission},
		{ProbeSendError, errNoRoute, ProbeErrNetworkUnreachable},
		{ProbeSendError, errRefused, ProbeErrHostUnreachable},
		{ProbeSendError, errTimeout, ProbeErrOther},
		{ProbeSendError, errors.New("network is unreachable"), ProbeErrOther},
		{ProbeUnknown, errors.New(strings.Repeat("x", 300)), ProbeErrNone},
	} {
		p := probeFailure(Probe{}, c.outcome, c.err)
		if p.Outcome != c.outcome || p.Error != c.want || p.RTTUS != nil || len(p.Detail) > maxDetailBytes {
			t.Errorf("%v: %+v", c.err, p)
		}
	}
}

func TestMatchesReply(t *testing.T) {
	address := netip.MustParseAddr("192.0.2.1")
	peer := &net.UDPAddr{IP: address.AsSlice()}
	data := []byte("this request")
	packet, err := (&icmp.Message{Type: ipv4.ICMPTypeEchoReply, Body: &icmp.Echo{ID: 42, Seq: 3, Data: data}}).Marshal(nil)
	if err != nil {
		t.Fatal(err)
	}
	if !matchesReply(packet, peer, address, 3, data) {
		t.Fatal("rejected matching echo reply")
	}
	if matchesReply(packet, peer, address, 2, data) || matchesReply(packet, peer, address, 3, []byte("other")) || matchesReply(packet, peer, netip.MustParseAddr("192.0.2.2"), 3, data) || matchesReply(packet[:3], peer, address, 3, data) {
		t.Fatal("accepted unrelated or malformed reply")
	}
	packet[0] = byte(ipv4.ICMPTypeEcho)
	if matchesReply(packet, peer, address, 3, data) {
		t.Fatal("accepted echo request")
	}
}

func TestSystemLookupCanceled(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	addrs, _, err := (system{}).Lookup(ctx, "example.com")
	if err == nil || len(addrs) != 0 {
		t.Errorf("addrs %v, err %v: want an error and no addresses", addrs, err)
	}
}
