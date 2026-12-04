package fleetprotocol

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type goldenFixture struct {
	SeedHex      string         `json:"seed_hex"`
	PublicKeyB64 string         `json:"public_key_b64"`
	DeviceID     string         `json:"device_id"`
	Fingerprint  string         `json:"fingerprint"`
	IatMs        int64          `json:"iat_ms"`
	Enroll       EnrollRequest  `json:"enroll"`
	EnrollJWS    string         `json:"enroll_jws"`
	Checkin      CheckinRequest `json:"checkin"`
	CheckinJWS   string         `json:"checkin_jws"`
}

func loadGolden(t *testing.T) goldenFixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("vectors", "golden.json"))
	if err != nil {
		t.Fatalf("read golden.json: %v", err)
	}
	var g goldenFixture
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatalf("unmarshal golden.json: %v", err)
	}
	return g
}

func TestGoldenFixture(t *testing.T) {
	g := loadGolden(t)
	seed, err := hex.DecodeString(g.SeedHex)
	if err != nil {
		t.Fatalf("decode seed: %v", err)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)

	pubB64, err := EncodePublicKey(pub)
	if err != nil || pubB64 != g.PublicKeyB64 {
		t.Fatalf("EncodePublicKey = %q (%v), want %q", pubB64, err, g.PublicKeyB64)
	}
	devID, err := DeviceID(pub)
	if err != nil || devID != g.DeviceID {
		t.Fatalf("DeviceID = %q (%v), want %q", devID, err, g.DeviceID)
	}
	if fp := Fingerprint(devID); fp != g.Fingerprint {
		t.Fatalf("Fingerprint = %q, want %q", fp, g.Fingerprint)
	}

	// Verify golden JWS tokens produced for cross-language interop.
	hdr, payload, err := VerifyJWS(g.EnrollJWS, pub)
	if err != nil {
		t.Fatalf("VerifyJWS(enroll): %v", err)
	}
	if hdr.Kid != g.DeviceID || hdr.Path != PathEnroll || hdr.IatMs != g.IatMs {
		t.Fatalf("enroll header mismatch: %+v", hdr)
	}
	var gotEnroll EnrollRequest
	if err := json.Unmarshal(payload, &gotEnroll); err != nil || gotEnroll.Build != g.Enroll.Build {
		t.Fatalf("enroll payload mismatch: %+v (%v)", gotEnroll, err)
	}

	hdr, payload, err = VerifyJWS(g.CheckinJWS, pub)
	if err != nil {
		t.Fatalf("VerifyJWS(checkin): %v", err)
	}
	if hdr.Kid != g.DeviceID || hdr.Path != PathCheckin || hdr.IatMs != g.IatMs {
		t.Fatalf("checkin header mismatch: %+v", hdr)
	}
	var gotCheckin CheckinRequest
	if err := json.Unmarshal(payload, &gotCheckin); err != nil || gotCheckin.Build != g.Checkin.Build {
		t.Fatalf("checkin payload mismatch: %+v (%v)", gotCheckin, err)
	}

	// Sign fresh tokens with Go and confirm they verify cleanly.
	signedEnroll, err := SignRequest(priv, PathEnroll, g.IatMs, g.Enroll)
	if err != nil {
		t.Fatalf("SignRequest(enroll): %v", err)
	}
	if _, _, err := VerifyJWS(signedEnroll, pub); err != nil {
		t.Fatalf("VerifyJWS(fresh enroll): %v", err)
	}

	// Nil Units slice marshals as [] rather than null.
	reqNilUnits := g.Checkin
	reqNilUnits.Units = nil
	signedNil, err := SignRequest(priv, PathCheckin, g.IatMs+1, reqNilUnits)
	if err != nil {
		t.Fatalf("SignRequest(nil units): %v", err)
	}
	_, body, err := VerifyJWS(signedNil, pub)
	if err != nil {
		t.Fatalf("VerifyJWS(nil units): %v", err)
	}
	var rawMap map[string]any
	if err := json.Unmarshal(body, &rawMap); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	if _, ok := rawMap["units"].([]any); !ok {
		t.Fatalf("expected units to marshal as JSON array, got %T", rawMap["units"])
	}
}

func TestParseCheckinResponseForwardCompat(t *testing.T) {
	// Unknown fields ignored, interval clamped, unknown directive action -> none.
	raw := []byte(`{
		"checkin_interval_s": 5,
		"future_field": true,
		"directive": {
			"action": "reboot_now",
			"future_arg": 123
		}
	}`)
	resp, err := ParseCheckinResponse(raw)
	if err != nil {
		t.Fatalf("ParseCheckinResponse: %v", err)
	}
	if resp.CheckinIntervalS != MinCheckinIntervalS {
		t.Fatalf("interval = %d, want %d", resp.CheckinIntervalS, MinCheckinIntervalS)
	}
	if resp.Directive.Action != None {
		t.Fatalf("action = %q, want %q", resp.Directive.Action, None)
	}

	// Upper clamp & valid rollback directive preserved.
	rawRollback := []byte(`{
		"checkin_interval_s": 99999,
		"directive": {
			"action": "rollback",
			"attempt_id": "at_1",
			"release": {
				"build": 12,
				"version": "v0.1.0+b12",
				"url": "https://blob.example/12.rugixb",
				"size_bytes": 12345
			}
		}
	}`)
	resp2, err := ParseCheckinResponse(rawRollback)
	if err != nil {
		t.Fatalf("ParseCheckinResponse(rollback): %v", err)
	}
	if resp2.CheckinIntervalS != MaxCheckinIntervalS {
		t.Fatalf("interval = %d, want %d", resp2.CheckinIntervalS, MaxCheckinIntervalS)
	}
	if resp2.Directive.Action != Rollback || resp2.Directive.Release == nil || resp2.Directive.Release.Build != 12 {
		t.Fatalf("unexpected rollback directive: %+v", resp2.Directive)
	}
}
