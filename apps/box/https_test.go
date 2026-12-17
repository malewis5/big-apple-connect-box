package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"testing"
	"testing/synctest"
	"time"
)

func TestHTTPSResponse(t *testing.T) {
	for _, status := range []int{204, 200, 302, 503} {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.RequestURI != "/generate_204" || r.TLS == nil || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
				t.Errorf("unexpected request: %+v", r)
			}
			w.Header().Set("Location", "/must-not-follow")
			w.WriteHeader(status)
			if status != 204 {
				w.(http.Flusher).Flush()
				// Waiting for the body would consume the entire deadline.
				<-r.Context().Done()
			}
		}))
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		target := httpsTarget{"google", srv.Listener.Addr().String()}
		got := measureHTTPS(ctx, target, srv.Client().Transport)
		cancel()
		srv.Close()
		if got.Target != target.name || got.Status == nil || *got.Status != status || got.TimedOut {
			t.Fatalf("status %d: %+v", status, got)
		}
		if (status == 204 && got.FailureStage != nil) || (status != 204 && str(got.FailureStage) != "status") {
			t.Errorf("status %d: failure stage %v", status, str(got.FailureStage))
		}
		if got.DNSUS != nil || got.TCPUS == nil || got.TLSUS == nil || got.TTFBUS == nil || *got.TTFBUS > got.DurationUS {
			t.Fatalf("wrong timings for an IP literal: %+v", got)
		}
	}
}

func TestHTTPSVerifiesCertificates(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("sent a request to an untrusted server")
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	got := (system{}).HTTPS(ctx, httpsTarget{"cloudflare", srv.Listener.Addr().String()})
	if str(got.FailureStage) != "tls" || got.Status != nil || got.TTFBUS != nil || got.TLSUS == nil || got.TimedOut {
		t.Fatalf("untrusted certificate: %+v", got)
	}
}

type httpsTransportFunc func(*http.Request) (*http.Response, error)

func (f httpsTransportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Each timeout records where progress stopped, without inventing times for
// unfinished or unattempted stages. No public DNS or internet access required.
func TestHTTPSStages(t *testing.T) {
	for i, stage := range []string{"dns", "tcp", "tls", "http"} {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), httpsTimeout)
			defer cancel()
			transport := httpsTransportFunc(func(req *http.Request) (*http.Response, error) {
				trace := httptrace.ContextClientTrace(req.Context())
				trace.DNSStart(httptrace.DNSStartInfo{})
				if i >= 1 {
					time.Sleep(time.Millisecond)
					trace.DNSDone(httptrace.DNSDoneInfo{})
					trace.ConnectStart("tcp4", "")
				}
				if i >= 2 {
					time.Sleep(2 * time.Millisecond)
					trace.ConnectDone("tcp4", "", nil)
					trace.TLSHandshakeStart()
				}
				if i >= 3 {
					time.Sleep(3 * time.Millisecond)
					trace.TLSHandshakeDone(tls.ConnectionState{}, nil)
					trace.GotConn(httptrace.GotConnInfo{})
				}
				<-req.Context().Done()
				return nil, errors.Join(req.Context().Err(), errors.New("private detail"))
			})
			got := measureHTTPS(ctx, httpsTargets[0], transport)
			if str(got.FailureStage) != stage || got.Status != nil || got.TTFBUS != nil || !got.TimedOut || got.DurationUS != 4_000_000 {
				t.Fatalf("timeout at %s: %+v", stage, got)
			}
			for j, elapsed := range []*int64{got.DNSUS, got.TCPUS, got.TLSUS} {
				if (j < i && (elapsed == nil || *elapsed != int64(j+1)*1000)) || (j >= i && elapsed != nil) {
					t.Errorf("timeout at %s: bad stage %d timing", stage, j)
				}
			}
		})
	}
}
