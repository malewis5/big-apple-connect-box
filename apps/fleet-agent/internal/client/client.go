package client

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	fleetprotocol "github.com/malewis5/big-apple-connect-box/packages/fleet-protocol"
)

const (
	defaultTimeout   = 30 * time.Second
	defaultVersion   = "dev"
	maxResponseBytes = 64 * 1024
	userAgentPrefix  = "bac-fleet-agent/"
)

// APIError is returned for non-2xx HTTP responses from the fleet checkin service.
type APIError struct {
	StatusCode  int
	Code        string
	RetryAfterS *int
	Body        string
}

func (e *APIError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("fleet api error (status %d): %s", e.StatusCode, e.Code)
	}
	return fmt.Sprintf("fleet api error (status %d)", e.StatusCode)
}

// Config configures a Fleet API Client.
type Config struct {
	BaseURL    string
	PrivateKey ed25519.PrivateKey
	Version    string
	HTTPClient *http.Client
	// Now overrides time.Now for testing monotonic iat_ms behavior.
	Now func() time.Time
}

// Client is a serialized, JWS-signing HTTP client for the fleet device API.
type Client struct {
	baseURL      string
	priv         ed25519.PrivateKey
	deviceID     string
	publicKeyB64 string
	userAgent    string
	httpClient   *http.Client
	now          func() time.Time

	mu        sync.Mutex
	lastIatMs int64
}

// New constructs a Client validated against cfg.
func New(cfg Config) (*Client, error) {
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if baseURL == "" {
		return nil, errors.New("base URL must not be empty")
	}
	if len(cfg.PrivateKey) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("expected %d-byte Ed25519 private key, got %d", ed25519.PrivateKeySize, len(cfg.PrivateKey))
	}

	priv := make(ed25519.PrivateKey, len(cfg.PrivateKey))
	copy(priv, cfg.PrivateKey)
	pub := priv.Public().(ed25519.PublicKey)

	deviceID, err := fleetprotocol.DeviceID(pub)
	if err != nil {
		return nil, fmt.Errorf("derive device id: %w", err)
	}
	pubB64, err := fleetprotocol.EncodePublicKey(pub)
	if err != nil {
		return nil, fmt.Errorf("encode public key: %w", err)
	}

	version := strings.TrimSpace(cfg.Version)
	if version == "" {
		version = defaultVersion
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: defaultTimeout}
	}

	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = time.Now
	}

	return &Client{
		baseURL:      baseURL,
		priv:         priv,
		deviceID:     deviceID,
		publicKeyB64: pubB64,
		userAgent:    userAgentPrefix + version,
		httpClient:   httpClient,
		now:          nowFn,
	}, nil
}

// DeviceID returns the 64-char hex device ID derived from the client's Ed25519 key.
func (c *Client) DeviceID() string {
	return c.deviceID
}

// PublicKeyB64 returns the standard base64-encoded 32-byte raw Ed25519 public key.
func (c *Client) PublicKeyB64() string {
	return c.publicKeyB64
}

// UserAgent returns the User-Agent header value sent on outbound requests.
func (c *Client) UserAgent() string {
	return c.userAgent
}

// Enroll sends a signed POST /v1/enroll request. If req.PublicKey is empty,
// it is populated automatically from the client's Ed25519 public key.
func (c *Client) Enroll(ctx context.Context, req fleetprotocol.EnrollRequest) (*fleetprotocol.EnrollResponse, error) {
	if req.PublicKey == "" {
		req.PublicKey = c.publicKeyB64
	}
	body, err := c.postJWS(ctx, fleetprotocol.PathEnroll, req)
	if err != nil {
		return nil, err
	}
	resp, err := fleetprotocol.ParseEnrollResponse(body)
	if err != nil {
		return nil, fmt.Errorf("parse enroll response: %w", err)
	}
	return &resp, nil
}

// Checkin sends a signed POST /v1/checkin request. The returned CheckinIntervalS
// is clamped to [60, 3600] and any unknown directive.Action is normalized to "none".
func (c *Client) Checkin(ctx context.Context, req fleetprotocol.CheckinRequest) (*fleetprotocol.CheckinResponse, error) {
	body, err := c.postJWS(ctx, fleetprotocol.PathCheckin, req)
	if err != nil {
		return nil, err
	}
	resp, err := fleetprotocol.ParseCheckinResponse(body)
	if err != nil {
		return nil, fmt.Errorf("parse checkin response: %w", err)
	}
	resp.CheckinIntervalS = fleetprotocol.ClampCheckinIntervalS(resp.CheckinIntervalS)
	switch resp.Directive.Action {
	case fleetprotocol.None, fleetprotocol.Update, fleetprotocol.Rollback:
	default:
		resp.Directive = fleetprotocol.Directive{Action: fleetprotocol.None}
	}
	return &resp, nil
}

// postJWS serializes all outbound requests under c.mu so that every request
// carries a strictly increasing iat_ms and arrives in monotonic order.
func (c *Client) postJWS(ctx context.Context, path string, payload any) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()

	iatMs := c.nextIatMsLocked()
	jwsCompact, err := fleetprotocol.SignRequest(c.priv, path, iatMs, payload)
	if err != nil {
		return nil, fmt.Errorf("sign %s request: %w", path, err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+path, strings.NewReader(jwsCompact))
	if err != nil {
		return nil, fmt.Errorf("build %s request: %w", path, err)
	}
	httpReq.Header.Set("Content-Type", fleetprotocol.ContentTypeJOSE)
	httpReq.Header.Set("User-Agent", c.userAgent)
	httpReq.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("read %s response: %w", path, err)
	}

	if resp.StatusCode < http.StatusOK || resp.StatusCode >= http.StatusMultipleChoices {
		return nil, parseAPIError(resp.StatusCode, resp.Header, body)
	}

	return body, nil
}

func (c *Client) nextIatMsLocked() int64 {
	nowMs := c.now().UnixMilli()
	if nowMs <= c.lastIatMs {
		nowMs = c.lastIatMs + 1
	}
	c.lastIatMs = nowMs
	return nowMs
}

func parseAPIError(statusCode int, hdr http.Header, body []byte) *APIError {
	apiErr := &APIError{
		StatusCode: statusCode,
		Body:       strings.TrimSpace(string(body)),
	}
	var errResp fleetprotocol.ErrorResponse
	if len(body) > 0 && json.Unmarshal(body, &errResp) == nil {
		apiErr.Code = errResp.Error
		apiErr.RetryAfterS = errResp.RetryAfterS
	}
	if apiErr.RetryAfterS == nil {
		if ra := strings.TrimSpace(hdr.Get("Retry-After")); ra != "" {
			if secs, err := strconv.Atoi(ra); err == nil && secs > 0 {
				apiErr.RetryAfterS = &secs
			}
		}
	}
	return apiErr
}
