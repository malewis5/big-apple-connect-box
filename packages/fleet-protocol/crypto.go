package fleetprotocol

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"regexp"
	"strconv"
	"strings"
)

var (
	deviceIDRe    = regexp.MustCompile(`^[0-9a-f]{64}$`)
	fingerprintRe = regexp.MustCompile(`^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$`)
	methodRe      = regexp.MustCompile(`^[A-Z]+$`)
	pathRe        = regexp.MustCompile(`^/[\x21-\x7e]*$`)
	timestampRe   = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)
	stdBase6432Re = regexp.MustCompile(`^[A-Za-z0-9+/]{43}=$`)
	stdBase6464Re = regexp.MustCompile(`^[A-Za-z0-9+/]{86}==$`)
)

func isValidRequestPath(path string) bool {
	return pathRe.MatchString(path) && !strings.ContainsAny(path, "?#")
}

type Keypair struct {
	Seed            []byte
	PrivateKey      ed25519.PrivateKey
	PublicKey       ed25519.PublicKey
	PublicKeyBase64 string
	DeviceID        string
	Fingerprint     string
}

type SignedRequest struct {
	Headers         http.Header
	DeviceID        string
	Fingerprint     string
	TimestampMs     int64
	BodySHA256Hex   string
	Canonical       string
	Signature       []byte
	SignatureBase64 string
}

type VerifySignedRequestParams struct {
	Method                  string
	Path                    string
	Headers                 http.Header
	Body                    []byte
	PublicKey               ed25519.PublicKey
	PublicKeyBase64         string
	NowMs                   int64
	LastAcceptedTimestampMs *int64
	MaxClockSkewMs          int64
	MaxBodyBytes            int
}

type VerifiedSignedRequest struct {
	DeviceID      string
	Fingerprint   string
	TimestampMs   int64
	BodySHA256Hex string
	Canonical     string
	PublicKey     ed25519.PublicKey
	BodyBytes     []byte
}

func EncodePublicKey(raw ed25519.PublicKey) (string, error) {
	if len(raw) != Ed25519PublicKeyBytes {
		return "", newProtocolError(
			ErrCodeInvalidPublicKey,
			"Ed25519 public key must be %d bytes, got %d",
			Ed25519PublicKeyBytes,
			len(raw),
		)
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func DecodePublicKey(encoded string) (ed25519.PublicKey, error) {
	if !stdBase6432Re.MatchString(encoded) {
		return nil, newProtocolError(
			ErrCodeInvalidPublicKey,
			"Ed25519 public key must be canonical standard base64 of 32 bytes",
		)
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) != Ed25519PublicKeyBytes || base64.StdEncoding.EncodeToString(raw) != encoded {
		return nil, newProtocolError(
			ErrCodeInvalidPublicKey,
			"Ed25519 public key has non-canonical base64 encoding",
		)
	}
	return ed25519.PublicKey(raw), nil
}

func EncodeSignature(raw []byte) (string, error) {
	if len(raw) != Ed25519SignatureBytes {
		return "", newProtocolError(
			ErrCodeInvalidSignatureEncoding,
			"Ed25519 signature must be %d bytes, got %d",
			Ed25519SignatureBytes,
			len(raw),
		)
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}

func DecodeSignature(encoded string) ([]byte, error) {
	if !stdBase6464Re.MatchString(encoded) {
		return nil, newProtocolError(
			ErrCodeInvalidSignatureEncoding,
			"X-BAC-Signature must be canonical standard base64 of 64 bytes",
		)
	}
	raw, err := base64.StdEncoding.Strict().DecodeString(encoded)
	if err != nil || len(raw) != Ed25519SignatureBytes || base64.StdEncoding.EncodeToString(raw) != encoded {
		return nil, newProtocolError(
			ErrCodeInvalidSignatureEncoding,
			"X-BAC-Signature has non-canonical base64 encoding",
		)
	}
	return raw, nil
}

func KeypairFromSeed(seed []byte) (*Keypair, error) {
	if len(seed) != Ed25519SeedBytes {
		return nil, newProtocolError(
			ErrCodeInvalidPublicKey,
			"Ed25519 seed must be %d bytes, got %d",
			Ed25519SeedBytes,
			len(seed),
		)
	}
	seedCopy := append([]byte(nil), seed...)
	priv := ed25519.NewKeyFromSeed(seedCopy)
	pub := priv.Public().(ed25519.PublicKey)
	pubB64, err := EncodePublicKey(pub)
	if err != nil {
		return nil, err
	}
	deviceID, err := DeriveDeviceID(pub)
	if err != nil {
		return nil, err
	}
	fp, err := FormatDeviceFingerprint(deviceID)
	if err != nil {
		return nil, err
	}
	return &Keypair{
		Seed:            seedCopy,
		PrivateKey:      priv,
		PublicKey:       pub,
		PublicKeyBase64: pubB64,
		DeviceID:        deviceID,
		Fingerprint:     fp,
	}, nil
}

func GenerateKeypair() (*Keypair, error) {
	seed := make([]byte, Ed25519SeedBytes)
	if _, err := rand.Read(seed); err != nil {
		return nil, err
	}
	return KeypairFromSeed(seed)
}

func SHA256Hex(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func IsValidDeviceID(value string) bool {
	return len(value) == DeviceIDHexLength && deviceIDRe.MatchString(value)
}

func DeriveDeviceID(pub ed25519.PublicKey) (string, error) {
	if len(pub) != Ed25519PublicKeyBytes {
		return "", newProtocolError(
			ErrCodeInvalidPublicKey,
			"Ed25519 public key must be %d bytes, got %d",
			Ed25519PublicKeyBytes,
			len(pub),
		)
	}
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:]), nil
}

func FormatDeviceFingerprint(deviceID string) (string, error) {
	if !IsValidDeviceID(deviceID) {
		return "", newProtocolError(
			ErrCodeInvalidDeviceID,
			"device id must be 64 lowercase hex characters",
		)
	}
	upper := strings.ToUpper(deviceID[:16])
	return upper[0:4] + "-" + upper[4:8] + "-" + upper[8:12] + "-" + upper[12:16], nil
}

func DeriveKeyFingerprint(pub ed25519.PublicKey) (string, error) {
	deviceID, err := DeriveDeviceID(pub)
	if err != nil {
		return "", err
	}
	return FormatDeviceFingerprint(deviceID)
}

func IsValidFingerprint(value string) bool {
	return fingerprintRe.MatchString(value)
}

func ParseTimestampMs(raw string) (int64, error) {
	if !timestampRe.MatchString(raw) {
		return 0, newProtocolError(
			ErrCodeInvalidTimestamp,
			"X-BAC-Timestamp must be a canonical non-negative integer millisecond string",
		)
	}
	parsed, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || parsed < 0 || parsed > MaxSafeInt || strconv.FormatInt(parsed, 10) != raw {
		return 0, newProtocolError(
			ErrCodeInvalidTimestamp,
			"X-BAC-Timestamp is outside safe integer millisecond range",
		)
	}
	return parsed, nil
}

func ValidateTimestampWindow(timestampMs, nowMs int64, lastAcceptedTimestampMs *int64, maxClockSkewMs int64) error {
	if timestampMs < 0 || timestampMs > MaxSafeInt {
		return newProtocolError(ErrCodeInvalidTimestamp, "timestamp must be a non-negative safe integer")
	}
	if nowMs < 0 || nowMs > MaxSafeInt {
		return newProtocolError(ErrCodeInvalidTimestamp, "nowMs must be a non-negative safe integer")
	}
	if maxClockSkewMs < 0 || maxClockSkewMs > MaxSafeInt {
		return newProtocolError(ErrCodeInvalidTimestamp, "maxClockSkewMs must be a non-negative safe integer")
	}
	if maxClockSkewMs == 0 {
		maxClockSkewMs = MaxClockSkewMs
	}
	if lastAcceptedTimestampMs != nil && (*lastAcceptedTimestampMs < 0 || *lastAcceptedTimestampMs > MaxSafeInt) {
		return newProtocolError(ErrCodeInvalidTimestamp, "lastAcceptedTimestampMs must be a non-negative safe integer")
	}
	diff := nowMs - timestampMs
	if diff < 0 {
		diff = -diff
	}
	if diff > maxClockSkewMs {
		return newProtocolError(
			ErrCodeTimestampOutOfWindow,
			"timestamp %d is outside +/-%dms window of %d",
			timestampMs,
			maxClockSkewMs,
			nowMs,
		)
	}
	if lastAcceptedTimestampMs != nil && timestampMs <= *lastAcceptedTimestampMs {
		return newProtocolError(
			ErrCodeTimestampNotMonotonic,
			"timestamp %d must be strictly greater than last accepted timestamp %d",
			timestampMs,
			*lastAcceptedTimestampMs,
		)
	}
	return nil
}

func ValidateBodySize(body []byte, maxBodyBytes int) error {
	if maxBodyBytes < 0 {
		return newProtocolError(ErrCodeBodyTooLarge, "maxBodyBytes must be a positive integer")
	}
	if maxBodyBytes == 0 {
		maxBodyBytes = MaxBodyBytes
	}
	if len(body) > maxBodyBytes {
		return newProtocolError(
			ErrCodeBodyTooLarge,
			"request body is %d bytes, exceeding %d-byte limit",
			len(body),
			maxBodyBytes,
		)
	}
	return nil
}

func BuildCanonicalSigningString(method, path, deviceID string, timestampMs int64, body []byte) (string, error) {
	if !methodRe.MatchString(method) {
		return "", newProtocolError(ErrCodeInvalidMethod, "HTTP method must be uppercase ASCII letters")
	}
	if !isValidRequestPath(path) {
		return "", newProtocolError(
			ErrCodeInvalidPath,
			"request path must start with '/' and contain only printable ASCII with no whitespace, query string, or fragment",
		)
	}
	if !IsValidDeviceID(deviceID) {
		return "", newProtocolError(ErrCodeInvalidDeviceID, "X-BAC-Device must be 64 lowercase hex characters")
	}
	if timestampMs < 0 || timestampMs > MaxSafeInt {
		return "", newProtocolError(ErrCodeInvalidTimestamp, "timestampMs must be a non-negative safe integer")
	}
	bodyHash := SHA256Hex(body)
	return ProtocolVersion + "\n" +
		method + "\n" +
		path + "\n" +
		deviceID + "\n" +
		strconv.FormatInt(timestampMs, 10) + "\n" +
		bodyHash, nil
}

func SignCanonicalString(canonical string, priv ed25519.PrivateKey) []byte {
	return ed25519.Sign(priv, []byte(canonical))
}

func VerifyCanonicalSignature(canonical string, sig []byte, pub ed25519.PublicKey) bool {
	if len(pub) != Ed25519PublicKeyBytes || len(sig) != Ed25519SignatureBytes {
		return false
	}
	return ed25519.Verify(pub, []byte(canonical), sig)
}

func SignRequest(method, path string, body []byte, timestampMs int64, priv ed25519.PrivateKey) (*SignedRequest, error) {
	if err := ValidateBodySize(body, MaxBodyBytes); err != nil {
		return nil, err
	}
	if len(priv) != ed25519.PrivateKeySize {
		return nil, newProtocolError(ErrCodeInvalidPublicKey, "Ed25519 private key must be %d bytes", ed25519.PrivateKeySize)
	}
	pub := priv.Public().(ed25519.PublicKey)
	deviceID, err := DeriveDeviceID(pub)
	if err != nil {
		return nil, err
	}
	fp, err := FormatDeviceFingerprint(deviceID)
	if err != nil {
		return nil, err
	}
	canonical, err := BuildCanonicalSigningString(method, path, deviceID, timestampMs, body)
	if err != nil {
		return nil, err
	}
	sig := SignCanonicalString(canonical, priv)
	sigB64, err := EncodeSignature(sig)
	if err != nil {
		return nil, err
	}
	headers := make(http.Header)
	headers.Set(HeaderDevice, deviceID)
	headers.Set(HeaderTimestamp, strconv.FormatInt(timestampMs, 10))
	headers.Set(HeaderSignature, sigB64)
	return &SignedRequest{
		Headers:         headers,
		DeviceID:        deviceID,
		Fingerprint:     fp,
		TimestampMs:     timestampMs,
		BodySHA256Hex:   SHA256Hex(body),
		Canonical:       canonical,
		Signature:       sig,
		SignatureBase64: sigB64,
	}, nil
}

func getSingleHeader(headers http.Header, name string) (string, bool) {
	if headers == nil {
		return "", false
	}
	// Perform case-insensitive lookup without requiring canonicalized map keys.
	var found []string
	for k, vals := range headers {
		if strings.EqualFold(k, name) {
			found = append(found, vals...)
		}
	}
	if len(found) != 1 {
		return "", false
	}
	return found[0], true
}

func VerifySignedRequest(params VerifySignedRequestParams) (*VerifiedSignedRequest, error) {
	if err := ValidateBodySize(params.Body, params.MaxBodyBytes); err != nil {
		return nil, err
	}
	if params.NowMs < 0 || params.NowMs > MaxSafeInt {
		return nil, newProtocolError(ErrCodeInvalidTimestamp, "nowMs must be a non-negative safe integer")
	}
	if params.MaxClockSkewMs < 0 || params.MaxClockSkewMs > MaxSafeInt {
		return nil, newProtocolError(ErrCodeInvalidTimestamp, "maxClockSkewMs must be a non-negative safe integer")
	}
	if params.LastAcceptedTimestampMs != nil && (*params.LastAcceptedTimestampMs < 0 || *params.LastAcceptedTimestampMs > MaxSafeInt) {
		return nil, newProtocolError(ErrCodeInvalidTimestamp, "lastAcceptedTimestampMs must be a non-negative safe integer")
	}
	if !methodRe.MatchString(params.Method) {
		return nil, newProtocolError(ErrCodeInvalidMethod, "HTTP method must be uppercase ASCII letters")
	}
	if !isValidRequestPath(params.Path) {
		return nil, newProtocolError(
			ErrCodeInvalidPath,
			"request path must start with '/' and contain only printable ASCII with no whitespace, query string, or fragment",
		)
	}

	deviceID, ok := getSingleHeader(params.Headers, HeaderDevice)
	if !ok || !IsValidDeviceID(deviceID) {
		return nil, newProtocolError(
			ErrCodeInvalidDeviceID,
			"%s header is missing or not 64 lowercase hex characters",
			HeaderDevice,
		)
	}

	tsRaw, ok := getSingleHeader(params.Headers, HeaderTimestamp)
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidTimestamp, "%s header is missing", HeaderTimestamp)
	}
	timestampMs, err := ParseTimestampMs(tsRaw)
	if err != nil {
		return nil, err
	}

	sigRaw, ok := getSingleHeader(params.Headers, HeaderSignature)
	if !ok {
		return nil, newProtocolError(ErrCodeInvalidSignatureEncoding, "%s header is missing", HeaderSignature)
	}
	sigBytes, err := DecodeSignature(sigRaw)
	if err != nil {
		return nil, err
	}

	var pub ed25519.PublicKey
	if len(params.PublicKey) > 0 {
		if len(params.PublicKey) != Ed25519PublicKeyBytes {
			return nil, newProtocolError(
				ErrCodeInvalidPublicKey,
				"Ed25519 public key must be %d bytes, got %d",
				Ed25519PublicKeyBytes,
				len(params.PublicKey),
			)
		}
		pub = params.PublicKey
	} else {
		pub, err = DecodePublicKey(params.PublicKeyBase64)
		if err != nil {
			return nil, err
		}
	}

	derivedDeviceID, err := DeriveDeviceID(pub)
	if err != nil {
		return nil, err
	}
	if derivedDeviceID != deviceID {
		return nil, newProtocolError(
			ErrCodeDeviceIDMismatch,
			"%s does not match SHA-256 of Ed25519 public key",
			HeaderDevice,
		)
	}

	// Validate clock-skew window before signature check, but enforce monotonic
	// timestamp ONLY AFTER the Ed25519 signature verifies so unauthenticated
	// callers cannot probe a device's last accepted timestamp via error codes.
	if err := ValidateTimestampWindow(timestampMs, params.NowMs, nil, params.MaxClockSkewMs); err != nil {
		return nil, err
	}

	canonical, err := BuildCanonicalSigningString(params.Method, params.Path, deviceID, timestampMs, params.Body)
	if err != nil {
		return nil, err
	}
	if !VerifyCanonicalSignature(canonical, sigBytes, pub) {
		return nil, newProtocolError(ErrCodeInvalidSignature, "Ed25519 signature verification failed")
	}

	if params.LastAcceptedTimestampMs != nil && timestampMs <= *params.LastAcceptedTimestampMs {
		return nil, newProtocolError(
			ErrCodeTimestampNotMonotonic,
			"timestamp %d must be strictly greater than last accepted timestamp %d",
			timestampMs,
			*params.LastAcceptedTimestampMs,
		)
	}

	fp, err := FormatDeviceFingerprint(deviceID)
	if err != nil {
		return nil, err
	}
	return &VerifiedSignedRequest{
		DeviceID:      deviceID,
		Fingerprint:   fp,
		TimestampMs:   timestampMs,
		BodySHA256Hex: SHA256Hex(params.Body),
		Canonical:     canonical,
		PublicKey:     pub,
		BodyBytes:     append([]byte(nil), params.Body...),
	}, nil
}
