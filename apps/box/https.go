package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/http/httptrace"
	"sync"
	"time"
)

const httpsTimeout = 4 * time.Second

// Only these fixed, no-content endpoints are contacted. Neither the target
// nor any part of the request comes from the resident or upload configuration.
type httpsTarget struct{ name, host string }

var httpsTargets = [...]httpsTarget{
	{"cloudflare", "cp.cloudflare.com"},
	{"google", "connectivitycheck.gstatic.com"},
}

func (system) HTTPS(ctx context.Context, target httpsTarget) HTTPSCheck {
	// Each check needs a fresh connection. Bound the dial even if the
	// transport detaches it from a canceled request. No environment proxy.
	deadline, _ := ctx.Deadline()
	dialer := net.Dialer{Deadline: deadline, Resolver: &net.Resolver{PreferGo: true}}
	transport := &http.Transport{
		DisableKeepAlives:      true,
		DisableCompression:     true,
		TLSHandshakeTimeout:    httpsTimeout,
		MaxResponseHeaderBytes: 8 << 10,
		DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
			return dialer.DialContext(ctx, "tcp4", address)
		},
	}
	defer transport.CloseIdleConnections()
	return measureHTTPS(ctx, target, transport)
}

// RoundTrip sends exactly one request, without following redirects. Measure
// through the response headers, never reading or saving a response body.
func measureHTTPS(ctx context.Context, target httpsTarget, transport http.RoundTripper) HTTPSCheck {
	result := HTTPSCheck{Target: target.name}
	start := time.Now()
	// Trace callbacks can still be running on another goroutine at timeout.
	var mu sync.Mutex
	var dns, tcp, handshake time.Time
	stage := "http"
	begin := func(name string, at *time.Time) {
		mu.Lock()
		defer mu.Unlock()
		stage = name
		if at.IsZero() { // include retries across multiple IPv4 addresses
			*at = time.Now()
		}
	}
	end := func(at *time.Time, elapsed **int64) {
		mu.Lock()
		defer mu.Unlock()
		if !at.IsZero() {
			*elapsed = new(time.Since(*at).Microseconds())
		}
	}
	trace := &httptrace.ClientTrace{
		DNSStart:          func(httptrace.DNSStartInfo) { begin("dns", &dns) },
		DNSDone:           func(httptrace.DNSDoneInfo) { end(&dns, &result.DNSUS) },
		ConnectStart:      func(_, _ string) { begin("tcp", &tcp) },
		ConnectDone:       func(_, _ string, _ error) { end(&tcp, &result.TCPUS) },
		TLSHandshakeStart: func() { begin("tls", &handshake) },
		TLSHandshakeDone:  func(tls.ConnectionState, error) { end(&handshake, &result.TLSUS) },
		GotConn: func(httptrace.GotConnInfo) {
			mu.Lock()
			stage = "http"
			mu.Unlock()
		},
		GotFirstResponseByte: func() { end(&start, &result.TTFBUS) },
	}
	req, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), http.MethodGet,
		"https://"+target.host+"/generate_204", nil)
	if err != nil {
		result.FailureStage = new("http")
		result.DurationUS = time.Since(start).Microseconds()
		return result
	}
	req.Header.Set("User-Agent", clientName)
	resp, err := transport.RoundTrip(req)
	if resp != nil {
		defer resp.Body.Close()
	}
	mu.Lock()
	defer mu.Unlock()
	result.DurationUS = time.Since(start).Microseconds()
	if err != nil {
		result.FailureStage = new(stage)
		e, ok := errors.AsType[net.Error](err)
		result.TimedOut = errors.Is(err, context.DeadlineExceeded) || (ok && e.Timeout())
		return result
	}
	if resp.StatusCode < 100 || resp.StatusCode > 599 {
		result.FailureStage = new("http")
		return result
	}
	result.Status = new(resp.StatusCode)
	if resp.StatusCode != http.StatusNoContent {
		result.FailureStage = new("status")
	}
	return result
}
