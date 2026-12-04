//go:generate go run github.com/oapi-codegen/oapi-codegen/v2/cmd/oapi-codegen@v2.4.1 --config oapi-codegen.yaml openapi.yaml

package fleetprotocol

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/go-jose/go-jose/v4"
)

const (
	ContentTypeJOSE     = "application/jose"
	MaxBodyBytes        = 16 * 1024
	ClockSkewMs         = 5 * 60 * 1000
	MinCheckinIntervalS = 60
	MaxCheckinIntervalS = 3600
	PathEnroll          = "/v1/enroll"
	PathCheckin         = "/v1/checkin"
)

// DeviceID returns the 64-char lowercase hex SHA-256 of a 32-byte raw Ed25519 public key.
func DeviceID(pub ed25519.PublicKey) (string, error) {
	if len(pub) != ed25519.PublicKeySize {
		return "", fmt.Errorf("expected %d-byte Ed25519 public key, got %d", ed25519.PublicKeySize, len(pub))
	}
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:]), nil
}

// Fingerprint formats the first 16 uppercase hex characters of deviceID as XXXX-XXXX-XXXX-XXXX.
func Fingerprint(deviceID string) string {
	upper := strings.ToUpper(deviceID)
	if len(upper) < 16 {
		return upper
	}
	return fmt.Sprintf("%s-%s-%s-%s", upper[0:4], upper[4:8], upper[8:12], upper[12:16])
}

// EncodePublicKey encodes a 32-byte raw Ed25519 public key as standard base64.
func EncodePublicKey(pub ed25519.PublicKey) (string, error) {
	if len(pub) != ed25519.PublicKeySize {
		return "", fmt.Errorf("expected %d-byte Ed25519 public key, got %d", ed25519.PublicKeySize, len(pub))
	}
	return base64.StdEncoding.EncodeToString(pub), nil
}

// ClampCheckinIntervalS clamps checkin_interval_s to [60, 3600].
func ClampCheckinIntervalS(s int) int {
	if s < MinCheckinIntervalS {
		return MinCheckinIntervalS
	}
	if s > MaxCheckinIntervalS {
		return MaxCheckinIntervalS
	}
	return s
}

// SignRequest marshals payload as JSON and signs it as a compact RFC 7515 EdDSA JWS
// with protected headers alg ("EdDSA"), kid (device_id), iat_ms, and path.
func SignRequest(priv ed25519.PrivateKey, path string, iatMs int64, payload any) (string, error) {
	if len(priv) != ed25519.PrivateKeySize {
		return "", fmt.Errorf("expected %d-byte Ed25519 private key, got %d", ed25519.PrivateKeySize, len(priv))
	}
	pub := priv.Public().(ed25519.PublicKey)
	kid, err := DeviceID(pub)
	if err != nil {
		return "", err
	}
	if req, ok := payload.(CheckinRequest); ok && req.Units == nil {
		req.Units = []UnitStatus{}
		payload = req
	} else if reqPtr, ok := payload.(*CheckinRequest); ok && reqPtr != nil && reqPtr.Units == nil {
		copied := *reqPtr
		copied.Units = []UnitStatus{}
		payload = copied
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	return SignRequestBytes(priv, kid, path, iatMs, body)
}

// SignRequestBytes signs raw JSON bytes as a compact EdDSA JWS.
func SignRequestBytes(priv ed25519.PrivateKey, kid, path string, iatMs int64, body []byte) (string, error) {
	opts := (&jose.SignerOptions{}).
		WithHeader(jose.HeaderKey("kid"), kid).
		WithHeader(jose.HeaderKey("iat_ms"), iatMs).
		WithHeader(jose.HeaderKey("path"), path)
	signer, err := jose.NewSigner(jose.SigningKey{Algorithm: jose.EdDSA, Key: priv}, opts)
	if err != nil {
		return "", err
	}
	jwsObj, err := signer.Sign(body)
	if err != nil {
		return "", err
	}
	compact, err := jwsObj.CompactSerialize()
	if err != nil {
		return "", err
	}
	if len(compact) > MaxBodyBytes {
		return "", fmt.Errorf("signed request exceeds %d bytes (%d)", MaxBodyBytes, len(compact))
	}
	return compact, nil
}

// JWSHeader holds the verified protected headers from a fleet JWS request.
type JWSHeader struct {
	Kid   string
	Path  string
	IatMs int64
}

// VerifyJWS verifies a compact EdDSA JWS against pub and returns its headers and payload.
func VerifyJWS(compact string, pub ed25519.PublicKey) (JWSHeader, []byte, error) {
	if len(compact) > MaxBodyBytes {
		return JWSHeader{}, nil, errors.New("request exceeds max body size")
	}
	obj, err := jose.ParseSigned(compact, []jose.SignatureAlgorithm{jose.EdDSA})
	if err != nil {
		return JWSHeader{}, nil, err
	}
	if len(obj.Signatures) != 1 {
		return JWSHeader{}, nil, errors.New("expected single JWS signature")
	}
	payload, err := obj.Verify(pub)
	if err != nil {
		return JWSHeader{}, nil, err
	}
	hdr := obj.Signatures[0].Protected
	path, _ := hdr.ExtraHeaders[jose.HeaderKey("path")].(string)
	var iatMs int64
	switch v := hdr.ExtraHeaders[jose.HeaderKey("iat_ms")].(type) {
	case float64:
		iatMs = int64(v)
	case json.Number:
		iatMs, _ = v.Int64()
	}
	return JWSHeader{
		Kid:   hdr.KeyID,
		Path:  path,
		IatMs: iatMs,
	}, payload, nil
}

// ParseEnrollResponse parses a POST /v1/enroll response forward-compatibly (ignoring unknown fields).
func ParseEnrollResponse(body []byte) (EnrollResponse, error) {
	var resp EnrollResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return EnrollResponse{}, err
	}
	return resp, nil
}

// ParseCheckinResponse parses a POST /v1/checkin response forward-compatibly:
// unknown fields are ignored, checkin_interval_s is clamped to [60, 3600],
// and any unknown directive.action is normalized to "none".
func ParseCheckinResponse(body []byte) (CheckinResponse, error) {
	var resp CheckinResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		return CheckinResponse{}, err
	}
	resp.CheckinIntervalS = ClampCheckinIntervalS(resp.CheckinIntervalS)
	switch resp.Directive.Action {
	case None, Update, Rollback:
	default:
		resp.Directive = Directive{Action: None}
	}
	return resp, nil
}
