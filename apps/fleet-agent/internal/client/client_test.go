package client

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

func newTestKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return pub, priv
}

func TestEnrollAndCheckinJWSVerification(t *testing.T) {
	pub, priv := newTestKey(t)
	wantDevID, err := fleetprotocol.DeviceID(pub)
	if err != nil {
		t.Fatalf("DeviceID: %v", err)
	}
	wantPubB64, err := fleetprotocol.EncodePublicKey(pub)
	if err != nil {
		t.Fatalf("EncodePublicKey: %v", err)
	}

	var mu sync.Mutex
	var gotPaths []string
	var gotIatMs []int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Content-Type"); got != fleetprotocol.ContentTypeJOSE {
			t.Errorf("Content-Type = %q, want %q", got, fleetprotocol.ContentTypeJOSE)
		}
		if got := r.Header.Get("User-Agent"); got != "bac-fleet-agent/v0.2.0+b42" {
			t.Errorf("User-Agent = %q, want %q", got, "bac-fleet-agent/v0.2.0+b42")
		}

		rawBody, err := io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		hdr, payload, err := fleetprotocol.VerifyJWS(string(rawBody), pub)
		if err != nil {
			t.Errorf("VerifyJWS(%s): %v", r.URL.Path, err)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if hdr.Kid != wantDevID {
			t.Errorf("hdr.Kid = %q, want %q", hdr.Kid, wantDevID)
		}
		if hdr.Path != r.URL.Path {
			t.Errorf("hdr.Path = %q, want %q", hdr.Path, r.URL.Path)
		}

		mu.Lock()
		gotPaths = append(gotPaths, r.URL.Path)
		gotIatMs = append(gotIatMs, hdr.IatMs)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case fleetprotocol.PathEnroll:
			var req fleetprotocol.EnrollRequest
			if err := json.Unmarshal(payload, &req); err != nil {
				t.Errorf("unmarshal enroll payload: %v", err)
			}
			if req.PublicKey != wantPubB64 {
				t.Errorf("enroll public_key = %q, want %q", req.PublicKey, wantPubB64)
			}
			_ = json.NewEncoder(w).Encode(fleetprotocol.EnrollResponse{
				DeviceId:    wantDevID,
				Fingerprint: fleetprotocol.Fingerprint(wantDevID),
				Status:      fleetprotocol.Active,
			})
		case fleetprotocol.PathCheckin:
			var req fleetprotocol.CheckinRequest
			if err := json.Unmarshal(payload, &req); err != nil {
				t.Errorf("unmarshal checkin payload: %v", err)
			}
			if req.Build != 42 || req.ActiveSlot != fleetprotocol.A {
				t.Errorf("unexpected checkin payload: %+v", req)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"checkin_interval_s": 120,
				"directive": map[string]any{
					"action": "none",
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c, err := New(Config{
		BaseURL:    srv.URL,
		PrivateKey: priv,
		Version:    "v0.2.0+b42",
		HTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ver := "v0.2.0+b42"
	enrollResp, err := c.Enroll(context.Background(), fleetprotocol.EnrollRequest{
		Board:   "pi4",
		Build:   42,
		Version: &ver,
	})
	if err != nil {
		t.Fatalf("Enroll: %v", err)
	}
	if enrollResp.Status != fleetprotocol.Active || enrollResp.DeviceId != wantDevID {
		t.Fatalf("unexpected enrollResp: %+v", enrollResp)
	}

	checkinResp, err := c.Checkin(context.Background(), fleetprotocol.CheckinRequest{
		Board:          "pi4",
		Build:          42,
		Version:        ver,
		ActiveSlot:     fleetprotocol.A,
		SlotCommitted:  true,
		CommittedFloor: 1,
		UpdateState:    fleetprotocol.UpdateStateIdle,
		Health: fleetprotocol.HealthSnapshot{
			UptimeS:           100,
			DataFreeBytes:     1024,
			MemAvailableBytes: 2048,
		},
	})
	if err != nil {
		t.Fatalf("Checkin: %v", err)
	}
	if checkinResp.CheckinIntervalS != 120 || checkinResp.Directive.Action != fleetprotocol.None {
		t.Fatalf("unexpected checkinResp: %+v", checkinResp)
	}

	if len(gotIatMs) != 2 || gotIatMs[1] <= gotIatMs[0] {
		t.Fatalf("expected strictly increasing iat_ms, got %v", gotIatMs)
	}
}

func TestMonotonicIatMsUnderFrozenClockAndConcurrency(t *testing.T) {
	pub, priv := newTestKey(t)

	var mu sync.Mutex
	var seen []int64

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		hdr, _, err := fleetprotocol.VerifyJWS(string(rawBody), pub)
		if err != nil {
			t.Errorf("VerifyJWS: %v", err)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Lock()
		seen = append(seen, hdr.IatMs)
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"checkin_interval_s":300,"directive":{"action":"none"}}`))
	}))
	defer srv.Close()

	// Frozen clock that even steps backwards should still yield strictly increasing iat_ms.
	var clockMu sync.Mutex
	clockTimes := []int64{1700000000000, 1700000000000, 1699999999000, 1700000000000, 1700000000500}
	clockIdx := 0
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		ms := clockTimes[clockIdx%len(clockTimes)]
		clockIdx++
		return time.UnixMilli(ms)
	}

	c, err := New(Config{
		BaseURL:    srv.URL,
		PrivateKey: priv,
		Version:    "test",
		HTTPClient: srv.Client(),
		Now:        nowFn,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	const calls = 12
	var wg sync.WaitGroup
	errs := make(chan error, calls)
	for i := 0; i < calls; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := c.Checkin(context.Background(), fleetprotocol.CheckinRequest{
				Board:          "pi4",
				Build:          1,
				Version:        "v1",
				ActiveSlot:     fleetprotocol.A,
				SlotCommitted:  true,
				CommittedFloor: 1,
				UpdateState:    fleetprotocol.UpdateStateIdle,
			})
			errs <- err
		}()
	}
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("concurrent Checkin failed: %v", err)
		}
	}

	if len(seen) != calls {
		t.Fatalf("server saw %d requests, want %d", len(seen), calls)
	}
	for i := 1; i < len(seen); i++ {
		if seen[i] <= seen[i-1] {
			t.Fatalf("iat_ms not strictly monotonic at index %d: %v", i, seen)
		}
	}
}

func TestCheckinForwardCompatDirectiveAndIntervalClamp(t *testing.T) {
	_, priv := newTestKey(t)

	cases := []struct {
		name         string
		body         string
		wantInterval int
		wantAction   fleetprotocol.DirectiveAction
	}{
		{
			name:         "unknown directive and low interval",
			body:         `{"checkin_interval_s":10,"future_field":"ignored","directive":{"action":"factory_reset","extra":true}}`,
			wantInterval: fleetprotocol.MinCheckinIntervalS,
			wantAction:   fleetprotocol.None,
		},
		{
			name:         "high interval and valid update directive",
			body:         `{"checkin_interval_s":99999,"directive":{"action":"update","attempt_id":"at_9","release":{"build":9,"version":"v9","url":"https://example.com/9.rugixb","size_bytes":100}}}`,
			wantInterval: fleetprotocol.MaxCheckinIntervalS,
			wantAction:   fleetprotocol.Update,
		},
		{
			name:         "valid rollback directive",
			body:         `{"checkin_interval_s":300,"directive":{"action":"rollback","attempt_id":"at_8","release":{"build":8,"version":"v8","url":"https://example.com/8.rugixb","size_bytes":100}}}`,
			wantInterval: 300,
			wantAction:   fleetprotocol.Rollback,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			c, err := New(Config{
				BaseURL:    srv.URL,
				PrivateKey: priv,
				Version:    "v1",
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("New: %v", err)
			}

			resp, err := c.Checkin(context.Background(), fleetprotocol.CheckinRequest{
				Board:       "pi4",
				Build:       1,
				Version:     "v1",
				ActiveSlot:  fleetprotocol.A,
				UpdateState: fleetprotocol.UpdateStateIdle,
			})
			if err != nil {
				t.Fatalf("Checkin: %v", err)
			}
			if resp.CheckinIntervalS != tc.wantInterval {
				t.Fatalf("CheckinIntervalS = %d, want %d", resp.CheckinIntervalS, tc.wantInterval)
			}
			if resp.Directive.Action != tc.wantAction {
				t.Fatalf("Directive.Action = %q, want %q", resp.Directive.Action, tc.wantAction)
			}
		})
	}
}

func TestAPIErrorCodes(t *testing.T) {
	_, priv := newTestKey(t)

	cases := []struct {
		name           string
		status         int
		body           string
		wantCode       string
		wantRetryAfter *int
	}{
		{
			name:           "403 pending with retry_after_s",
			status:         http.StatusForbidden,
			body:           `{"error":"pending","retry_after_s":30}`,
			wantCode:       "pending",
			wantRetryAfter: intPtr(30),
		},
		{
			name:     "403 rejected",
			status:   http.StatusForbidden,
			body:     `{"error":"rejected"}`,
			wantCode: "rejected",
		},
		{
			name:     "403 retired",
			status:   http.StatusForbidden,
			body:     `{"error":"retired"}`,
			wantCode: "retired",
		},
		{
			name:           "403 enrollment_closed",
			status:         http.StatusForbidden,
			body:           `{"error":"enrollment_closed","retry_after_s":60}`,
			wantCode:       "enrollment_closed",
			wantRetryAfter: intPtr(60),
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			c, err := New(Config{
				BaseURL:    srv.URL,
				PrivateKey: priv,
				Version:    "v1",
				HTTPClient: srv.Client(),
			})
			if err != nil {
				t.Fatalf("New: %v", err)
			}

			_, err = c.Checkin(context.Background(), fleetprotocol.CheckinRequest{
				Board:       "pi4",
				Build:       1,
				Version:     "v1",
				ActiveSlot:  fleetprotocol.A,
				UpdateState: fleetprotocol.UpdateStateIdle,
			})
			if err == nil {
				t.Fatal("expected *APIError, got nil")
			}

			var apiErr *APIError
			if !errors.As(err, &apiErr) {
				t.Fatalf("expected *APIError, got %T: %v", err, err)
			}
			if apiErr.StatusCode != tc.status {
				t.Fatalf("StatusCode = %d, want %d", apiErr.StatusCode, tc.status)
			}
			if apiErr.Code != tc.wantCode {
				t.Fatalf("Code = %q, want %q", apiErr.Code, tc.wantCode)
			}
			if tc.wantRetryAfter == nil {
				if apiErr.RetryAfterS != nil {
					t.Fatalf("RetryAfterS = %d, want nil", *apiErr.RetryAfterS)
				}
			} else {
				if apiErr.RetryAfterS == nil || *apiErr.RetryAfterS != *tc.wantRetryAfter {
					t.Fatalf("RetryAfterS = %v, want %d", apiErr.RetryAfterS, *tc.wantRetryAfter)
				}
			}
		})
	}
}

func intPtr(v int) *int {
	return &v
}
