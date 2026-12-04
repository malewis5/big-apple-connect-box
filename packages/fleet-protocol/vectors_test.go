package fleetprotocol

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type identityVectorsFile struct {
	Valid []struct {
		Name            string `json:"name"`
		SeedHex         string `json:"seed_hex"`
		PublicKeyHex    string `json:"public_key_hex"`
		PublicKeyBase64 string `json:"public_key_base64"`
		DeviceID        string `json:"device_id"`
		Fingerprint     string `json:"fingerprint"`
	} `json:"valid"`
	InvalidPublicKeys []struct {
		Name            string    `json:"name"`
		PublicKeyBase64 string    `json:"public_key_base64"`
		ExpectedError   ErrorCode `json:"expected_error"`
	} `json:"invalid_public_keys"`
	InvalidDeviceIDs []struct {
		Name     string `json:"name"`
		DeviceID string `json:"device_id"`
	} `json:"invalid_device_ids"`
}

type signingVectorsFile struct {
	Valid []struct {
		Name                    string            `json:"name"`
		Kind                    string            `json:"kind"`
		SeedHex                 string            `json:"seed_hex"`
		PublicKeyBase64         string            `json:"public_key_base64"`
		Method                  string            `json:"method"`
		Path                    string            `json:"path"`
		Body                    string            `json:"body"`
		BodyTrailingSpaces      int               `json:"body_trailing_spaces"`
		TimestampMs             int64             `json:"timestamp_ms"`
		NowMs                   int64             `json:"now_ms"`
		LastAcceptedTimestampMs *int64            `json:"last_accepted_timestamp_ms"`
		Headers                 map[string]string `json:"headers"`
		ExpectedDeviceID        string            `json:"expected_device_id"`
		ExpectedFingerprint     string            `json:"expected_fingerprint"`
		ExpectedBodySHA256Hex   string            `json:"expected_body_sha256_hex"`
		ExpectedCanonical       string            `json:"expected_canonical"`
		ExpectedSignatureBase64 string            `json:"expected_signature_base64"`
	} `json:"valid"`
	Invalid []struct {
		Name                    string            `json:"name"`
		PublicKeyBase64         string            `json:"public_key_base64"`
		Method                  string            `json:"method"`
		Path                    string            `json:"path"`
		Body                    string            `json:"body"`
		BodyTrailingSpaces      int               `json:"body_trailing_spaces"`
		NowMs                   int64             `json:"now_ms"`
		LastAcceptedTimestampMs *int64            `json:"last_accepted_timestamp_ms"`
		Headers                 map[string]string `json:"headers"`
		ExpectedError           ErrorCode         `json:"expected_error"`
	} `json:"invalid"`
}

type schemaVectorGroup struct {
	Valid []struct {
		Name           string          `json:"name"`
		JSON           string          `json:"json"`
		ExpectedAction DirectiveAction `json:"expected_action"`
	} `json:"valid"`
	Invalid []struct {
		Name          string    `json:"name"`
		JSON          string    `json:"json"`
		ExpectedError ErrorCode `json:"expected_error"`
	} `json:"invalid"`
}

type schemaVectorsFile struct {
	EnrollRequest   schemaVectorGroup `json:"enroll_request"`
	EnrollResponse  schemaVectorGroup `json:"enroll_response"`
	CheckinRequest  schemaVectorGroup `json:"checkin_request"`
	CheckinResponse schemaVectorGroup `json:"checkin_response"`
}

func loadVectorFile(t *testing.T, name string, dst any) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("vectors", name))
	if err != nil {
		t.Fatalf("read vectors/%s: %v", name, err)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		t.Fatalf("unmarshal vectors/%s: %v", name, err)
	}
}

func assertProtocolErrorCode(t *testing.T, err error, want ErrorCode) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected ProtocolError %q, got nil", want)
	}
	var perr *ProtocolError
	if !errors.As(err, &perr) {
		t.Fatalf("expected *ProtocolError %q, got %T (%v)", want, err, err)
	}
	if perr.Code != want {
		t.Fatalf("expected error code %q, got %q (%s)", want, perr.Code, perr.Message)
	}
}

func headersFromMap(m map[string]string) http.Header {
	h := make(http.Header, len(m))
	for k, v := range m {
		h.Set(k, v)
	}
	return h
}

func TestIdentityVectors(t *testing.T) {
	var vecs identityVectorsFile
	loadVectorFile(t, "identity.json", &vecs)

	for _, tc := range vecs.Valid {
		t.Run("valid/"+tc.Name, func(t *testing.T) {
			seed, err := hex.DecodeString(tc.SeedHex)
			if err != nil {
				t.Fatalf("decode seed: %v", err)
			}
			kp, err := KeypairFromSeed(seed)
			if err != nil {
				t.Fatalf("KeypairFromSeed: %v", err)
			}
			if got := hex.EncodeToString(kp.PublicKey); got != tc.PublicKeyHex {
				t.Fatalf("public_key_hex = %q, want %q", got, tc.PublicKeyHex)
			}
			if kp.PublicKeyBase64 != tc.PublicKeyBase64 {
				t.Fatalf("public_key_base64 = %q, want %q", kp.PublicKeyBase64, tc.PublicKeyBase64)
			}
			if kp.DeviceID != tc.DeviceID {
				t.Fatalf("device_id = %q, want %q", kp.DeviceID, tc.DeviceID)
			}
			if kp.Fingerprint != tc.Fingerprint {
				t.Fatalf("fingerprint = %q, want %q", kp.Fingerprint, tc.Fingerprint)
			}

			decodedPub, err := DecodePublicKey(tc.PublicKeyBase64)
			if err != nil {
				t.Fatalf("DecodePublicKey: %v", err)
			}
			if got := hex.EncodeToString(decodedPub); got != tc.PublicKeyHex {
				t.Fatalf("decoded pub hex = %q, want %q", got, tc.PublicKeyHex)
			}
			devID, err := DeriveDeviceID(decodedPub)
			if err != nil || devID != tc.DeviceID {
				t.Fatalf("DeriveDeviceID = (%q, %v), want %q", devID, err, tc.DeviceID)
			}
			fp, err := DeriveKeyFingerprint(decodedPub)
			if err != nil || fp != tc.Fingerprint {
				t.Fatalf("DeriveKeyFingerprint = (%q, %v), want %q", fp, err, tc.Fingerprint)
			}
			if !IsValidDeviceID(tc.DeviceID) {
				t.Fatalf("expected IsValidDeviceID(%q) == true", tc.DeviceID)
			}
			if !IsValidFingerprint(tc.Fingerprint) {
				t.Fatalf("expected IsValidFingerprint(%q) == true", tc.Fingerprint)
			}
		})
	}

	for _, tc := range vecs.InvalidPublicKeys {
		t.Run("invalid_public_key/"+tc.Name, func(t *testing.T) {
			_, err := DecodePublicKey(tc.PublicKeyBase64)
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}

	for _, tc := range vecs.InvalidDeviceIDs {
		t.Run("invalid_device_id/"+tc.Name, func(t *testing.T) {
			if IsValidDeviceID(tc.DeviceID) {
				t.Fatalf("expected IsValidDeviceID(%q) == false", tc.DeviceID)
			}
			_, err := FormatDeviceFingerprint(tc.DeviceID)
			assertProtocolErrorCode(t, err, ErrCodeInvalidDeviceID)
		})
	}
}

func TestSigningVectors(t *testing.T) {
	var vecs signingVectorsFile
	loadVectorFile(t, "signing.json", &vecs)

	for _, tc := range vecs.Valid {
		t.Run("valid/"+tc.Name, func(t *testing.T) {
			bodyStr := tc.Body
			if tc.BodyTrailingSpaces > 0 {
				bodyStr += strings.Repeat(" ", tc.BodyTrailingSpaces)
			}
			body := []byte(bodyStr)

			seed, err := hex.DecodeString(tc.SeedHex)
			if err != nil {
				t.Fatalf("decode seed: %v", err)
			}
			kp, err := KeypairFromSeed(seed)
			if err != nil {
				t.Fatalf("KeypairFromSeed: %v", err)
			}

			// Deterministic re-signing must match the vector byte-for-byte.
			signed, err := SignRequest(tc.Method, tc.Path, body, tc.TimestampMs, kp.PrivateKey)
			if err != nil {
				t.Fatalf("SignRequest: %v", err)
			}
			if signed.DeviceID != tc.ExpectedDeviceID {
				t.Fatalf("DeviceID = %q, want %q", signed.DeviceID, tc.ExpectedDeviceID)
			}
			if signed.Fingerprint != tc.ExpectedFingerprint {
				t.Fatalf("Fingerprint = %q, want %q", signed.Fingerprint, tc.ExpectedFingerprint)
			}
			if signed.BodySHA256Hex != tc.ExpectedBodySHA256Hex {
				t.Fatalf("BodySHA256Hex = %q, want %q", signed.BodySHA256Hex, tc.ExpectedBodySHA256Hex)
			}
			if signed.Canonical != tc.ExpectedCanonical {
				t.Fatalf("Canonical = %q, want %q", signed.Canonical, tc.ExpectedCanonical)
			}
			if signed.SignatureBase64 != tc.ExpectedSignatureBase64 {
				t.Fatalf("SignatureBase64 = %q, want %q", signed.SignatureBase64, tc.ExpectedSignatureBase64)
			}

			// Verify exact vector headers.
			verified, err := VerifySignedRequest(VerifySignedRequestParams{
				Method:                  tc.Method,
				Path:                    tc.Path,
				Headers:                 headersFromMap(tc.Headers),
				Body:                    body,
				PublicKeyBase64:         tc.PublicKeyBase64,
				NowMs:                   tc.NowMs,
				LastAcceptedTimestampMs: tc.LastAcceptedTimestampMs,
			})
			if err != nil {
				t.Fatalf("VerifySignedRequest failed: %v", err)
			}
			if verified.DeviceID != tc.ExpectedDeviceID {
				t.Fatalf("verified.DeviceID = %q, want %q", verified.DeviceID, tc.ExpectedDeviceID)
			}
			if verified.Fingerprint != tc.ExpectedFingerprint {
				t.Fatalf("verified.Fingerprint = %q, want %q", verified.Fingerprint, tc.ExpectedFingerprint)
			}
			if verified.Canonical != tc.ExpectedCanonical {
				t.Fatalf("verified.Canonical = %q, want %q", verified.Canonical, tc.ExpectedCanonical)
			}

			switch tc.Kind {
			case "enroll":
				res, err := VerifyEnrollRequest(VerifyEnrollRequestParams{
					Method:  tc.Method,
					Path:    tc.Path,
					Headers: headersFromMap(tc.Headers),
					Body:    body,
					NowMs:   tc.NowMs,
				})
				if err != nil {
					t.Fatalf("VerifyEnrollRequest failed: %v", err)
				}
				if res.Payload.PublicKey != tc.PublicKeyBase64 {
					t.Fatalf("payload.PublicKey = %q, want %q", res.Payload.PublicKey, tc.PublicKeyBase64)
				}
			case "checkin":
				res, err := VerifyCheckinRequest(VerifyCheckinRequestParams{
					Method:                  tc.Method,
					Path:                    tc.Path,
					Headers:                 headersFromMap(tc.Headers),
					Body:                    body,
					PublicKeyBase64:         tc.PublicKeyBase64,
					NowMs:                   tc.NowMs,
					LastAcceptedTimestampMs: tc.LastAcceptedTimestampMs,
				})
				if err != nil {
					t.Fatalf("VerifyCheckinRequest failed: %v", err)
				}
				if res.Payload.Board != "pi4" {
					t.Fatalf("payload.Board = %q, want pi4", res.Payload.Board)
				}
			}
		})
	}

	for _, tc := range vecs.Invalid {
		t.Run("invalid/"+tc.Name, func(t *testing.T) {
			bodyStr := tc.Body
			if tc.BodyTrailingSpaces > 0 {
				bodyStr += strings.Repeat(" ", tc.BodyTrailingSpaces)
			}
			_, err := VerifySignedRequest(VerifySignedRequestParams{
				Method:                  tc.Method,
				Path:                    tc.Path,
				Headers:                 headersFromMap(tc.Headers),
				Body:                    []byte(bodyStr),
				PublicKeyBase64:         tc.PublicKeyBase64,
				NowMs:                   tc.NowMs,
				LastAcceptedTimestampMs: tc.LastAcceptedTimestampMs,
			})
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}
}

func TestSchemaVectors(t *testing.T) {
	var vecs schemaVectorsFile
	loadVectorFile(t, "schemas.json", &vecs)

	for _, tc := range vecs.EnrollRequest.Valid {
		t.Run("enroll_request/valid/"+tc.Name, func(t *testing.T) {
			parsed, err := ParseEnrollRequestJSON([]byte(tc.JSON))
			if err != nil {
				t.Fatalf("ParseEnrollRequestJSON failed: %v", err)
			}
			if parsed.Build < 1 {
				t.Fatalf("unexpected build %d", parsed.Build)
			}
		})
	}
	for _, tc := range vecs.EnrollRequest.Invalid {
		t.Run("enroll_request/invalid/"+tc.Name, func(t *testing.T) {
			_, err := ParseEnrollRequestJSON([]byte(tc.JSON))
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}

	for _, tc := range vecs.EnrollResponse.Valid {
		t.Run("enroll_response/valid/"+tc.Name, func(t *testing.T) {
			parsed, err := ParseEnrollResponseJSON([]byte(tc.JSON))
			if err != nil {
				t.Fatalf("ParseEnrollResponseJSON failed: %v", err)
			}
			wantFP, _ := FormatDeviceFingerprint(parsed.DeviceID)
			if parsed.Fingerprint != wantFP {
				t.Fatalf("fingerprint %q != %q", parsed.Fingerprint, wantFP)
			}
		})
	}
	for _, tc := range vecs.EnrollResponse.Invalid {
		t.Run("enroll_response/invalid/"+tc.Name, func(t *testing.T) {
			_, err := ParseEnrollResponseJSON([]byte(tc.JSON))
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}

	for _, tc := range vecs.CheckinRequest.Valid {
		t.Run("checkin_request/valid/"+tc.Name, func(t *testing.T) {
			parsed, err := ParseCheckinRequestJSON([]byte(tc.JSON))
			if err != nil {
				t.Fatalf("ParseCheckinRequestJSON failed: %v", err)
			}
			if parsed.Build < 1 {
				t.Fatalf("unexpected build %d", parsed.Build)
			}
		})
	}
	for _, tc := range vecs.CheckinRequest.Invalid {
		t.Run("checkin_request/invalid/"+tc.Name, func(t *testing.T) {
			_, err := ParseCheckinRequestJSON([]byte(tc.JSON))
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}

	for _, tc := range vecs.CheckinResponse.Valid {
		t.Run("checkin_response/valid/"+tc.Name, func(t *testing.T) {
			parsed, err := ParseCheckinResponseJSON([]byte(tc.JSON))
			if err != nil {
				t.Fatalf("ParseCheckinResponseJSON failed: %v", err)
			}
			if parsed.CheckinIntervalS < MinCheckinIntervalS {
				t.Fatalf("unexpected interval %d", parsed.CheckinIntervalS)
			}
			if tc.ExpectedAction != "" && parsed.Directive.Action != tc.ExpectedAction {
				t.Fatalf("directive.action = %q, want %q", parsed.Directive.Action, tc.ExpectedAction)
			}
		})
	}
	for _, tc := range vecs.CheckinResponse.Invalid {
		t.Run("checkin_response/invalid/"+tc.Name, func(t *testing.T) {
			_, err := ParseCheckinResponseJSON([]byte(tc.JSON))
			assertProtocolErrorCode(t, err, tc.ExpectedError)
		})
	}
}

func TestHelpersAndRoundTrip(t *testing.T) {
	t.Run("random_keypair_and_enroll_roundtrip", func(t *testing.T) {
		kp, err := GenerateKeypair()
		if err != nil {
			t.Fatalf("GenerateKeypair: %v", err)
		}
		nowMs := int64(1764854400000)
		ver := "v0.1.0+b1"
		body, err := json.Marshal(EnrollRequest{
			PublicKey: kp.PublicKeyBase64,
			Board:     "pi4",
			Build:     1,
			Version:   &ver,
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		signed, err := SignRequest(http.MethodPost, PathEnroll, body, nowMs, kp.PrivateKey)
		if err != nil {
			t.Fatalf("SignRequest: %v", err)
		}
		verified, err := VerifyEnrollRequest(VerifyEnrollRequestParams{
			Headers: signed.Headers,
			Body:    body,
			NowMs:   nowMs,
		})
		if err != nil {
			t.Fatalf("VerifyEnrollRequest: %v", err)
		}
		if verified.DeviceID != kp.DeviceID || verified.Fingerprint != kp.Fingerprint {
			t.Fatalf("identity mismatch: got (%s, %s)", verified.DeviceID, verified.Fingerprint)
		}
	})

	t.Run("user_agent", func(t *testing.T) {
		ua, err := FormatUserAgent("v0.0.4-17-g2d6b351+b142")
		if err != nil {
			t.Fatalf("FormatUserAgent: %v", err)
		}
		if ua != "bac-fleet-agent/v0.0.4-17-g2d6b351+b142" {
			t.Fatalf("got %q", ua)
		}
		if !IsValidUserAgent(ua) {
			t.Fatalf("expected valid user agent")
		}
		if IsValidUserAgent("curl/8.7.1") || IsValidUserAgent("bac-fleet-agent/") || IsValidUserAgent("bac-fleet-agent/bad space") {
			t.Fatalf("expected invalid user agent")
		}
		if _, err := FormatUserAgent("bad space"); err == nil {
			t.Fatalf("expected error for version with space")
		}
	})

	t.Run("throttled_flags", func(t *testing.T) {
		mask := ThrottledUnderVoltageNow | ThrottledCurrentlyThrottled | ThrottledUnderVoltageOccurred | ThrottledThrottlingOccurred
		if mask != 0x50005 {
			t.Fatalf("mask = 0x%x, want 0x50005", mask)
		}
		d := DecodeThrottledFlags(mask)
		if !d.UnderVoltageNow || d.ARMFreqCappedNow || !d.CurrentlyThrottled || d.SoftTempLimitNow ||
			!d.UnderVoltageOccurred || d.ARMFreqCappedOccurred || !d.ThrottlingOccurred || d.SoftTempLimitOccurred {
			t.Fatalf("unexpected decoded flags: %+v", d)
		}
	})

	t.Run("checkin_request_nil_slices_marshal_roundtrip", func(t *testing.T) {
		req := CheckinRequest{
			Board:          "pi4",
			Build:          142,
			Version:        "v0.1.0+b142",
			ActiveSlot:     SlotA,
			SlotCommitted:  true,
			CommittedFloor: 140,
			UpdateState:    UpdateStateIdle,
			Health: HealthSnapshot{
				UptimeS:           60,
				DataFreeBytes:     1024,
				MemAvailableBytes: 2048,
			},
			Units:  nil,
			Events: nil,
		}
		for _, tc := range []struct {
			name string
			val  any
		}{
			{"value", req},
			{"pointer", &req},
		} {
			raw, err := json.Marshal(tc.val)
			if err != nil {
				t.Fatalf("%s: json.Marshal: %v", tc.name, err)
			}
			s := string(raw)
			if !strings.Contains(s, `"units":[]`) || !strings.Contains(s, `"events":[]`) {
				t.Fatalf("%s: expected empty JSON arrays for nil slices, got %s", tc.name, s)
			}
			if strings.Contains(s, `"units":null`) || strings.Contains(s, `"events":null`) {
				t.Fatalf("%s: nil slices serialized as null: %s", tc.name, s)
			}
			parsed, err := ParseCheckinRequestJSON(raw)
			if err != nil {
				t.Fatalf("%s: ParseCheckinRequestJSON failed: %v", tc.name, err)
			}
			if parsed.Units == nil || len(parsed.Units) != 0 || parsed.Events == nil || len(parsed.Events) != 0 {
				t.Fatalf("%s: expected non-nil empty slices after parse, got units=%#v events=%#v", tc.name, parsed.Units, parsed.Events)
			}
		}
	})

	t.Run("worst_case_checkin_fits_max_body_bytes", func(t *testing.T) {
		sub := strings.Repeat("s", 32)
		lastRan := int64(MaxSafeInt)
		reason := strings.Repeat("r", 64)
		attempt := strings.Repeat("a", 64)
		spare := MaxBuildNumber
		total := int64(MaxSafeInt)
		cpu := MaxCPUTempMilliC
		throt := uint32(MaxUint32)

		units := make([]UnitStatus, MaxUnitsPerCheckin)
		for i := range units {
			units[i] = UnitStatus{
				Name:          strings.Repeat("u", 128),
				ActiveState:   strings.Repeat("a", 32),
				SubState:      &sub,
				LastRanAtMs:   &lastRan,
				ProgramFailed: true,
			}
		}
		events := make([]UpdateEvent, MaxEventsPerCheckin)
		for i := range events {
			events[i] = UpdateEvent{
				ID:          strings.Repeat("e", 64),
				AttemptID:   attempt,
				State:       AgentEventInconclusive,
				TimestampMs: MaxSafeInt,
				Build:       MaxBuildNumber,
				Reason:      &reason,
			}
		}
		req := CheckinRequest{
			Board:          strings.Repeat("b", 64),
			Build:          MaxBuildNumber,
			Version:        strings.Repeat("v", 128),
			ActiveSlot:     SlotB,
			SlotCommitted:  true,
			CommittedFloor: MaxBuildNumber,
			UpdateState:    UpdateStateInconclusive,
			AttemptID:      &attempt,
			SpareBuild:     &spare,
			Health: HealthSnapshot{
				UptimeS:           MaxSafeInt,
				DataFreeBytes:     MaxSafeInt,
				DataTotalBytes:    &total,
				MemAvailableBytes: MaxSafeInt,
				MemTotalBytes:     &total,
				CPUTempMilliC:     &cpu,
				ThrottledFlags:    &throt,
			},
			Units:  units,
			Events: events,
		}
		raw, err := json.Marshal(req)
		if err != nil {
			t.Fatalf("marshal worst-case CheckinRequest: %v", err)
		}
		if len(raw) > MaxBodyBytes {
			t.Fatalf("worst-case valid CheckinRequest is %d bytes, exceeding MaxBodyBytes (%d)", len(raw), MaxBodyBytes)
		}
		parsed, err := ParseCheckinRequestJSON(raw)
		if err != nil {
			t.Fatalf("ParseCheckinRequestJSON failed on worst-case payload: %v", err)
		}
		if len(parsed.Units) != MaxUnitsPerCheckin || len(parsed.Events) != MaxEventsPerCheckin {
			t.Fatalf("unexpected counts: units=%d events=%d", len(parsed.Units), len(parsed.Events))
		}
	})

	t.Run("negative_security_options_rejected", func(t *testing.T) {
		kp, err := GenerateKeypair()
		if err != nil {
			t.Fatalf("GenerateKeypair: %v", err)
		}
		nowMs := int64(1764854400000)
		body := []byte("{}")
		signed, err := SignRequest(http.MethodPost, PathCheckin, body, nowMs, kp.PrivateKey)
		if err != nil {
			t.Fatalf("SignRequest: %v", err)
		}
		neg := int64(-1)
		_, err = VerifySignedRequest(VerifySignedRequestParams{
			Method:          http.MethodPost,
			Path:            PathCheckin,
			Headers:         signed.Headers,
			Body:            body,
			PublicKeyBase64: kp.PublicKeyBase64,
			NowMs:           -1,
		})
		assertProtocolErrorCode(t, err, ErrCodeInvalidTimestamp)

		_, err = VerifySignedRequest(VerifySignedRequestParams{
			Method:          http.MethodPost,
			Path:            PathCheckin,
			Headers:         signed.Headers,
			Body:            body,
			PublicKeyBase64: kp.PublicKeyBase64,
			NowMs:           nowMs,
			MaxClockSkewMs:  -1,
		})
		assertProtocolErrorCode(t, err, ErrCodeInvalidTimestamp)

		_, err = VerifySignedRequest(VerifySignedRequestParams{
			Method:                  http.MethodPost,
			Path:                    PathCheckin,
			Headers:                 signed.Headers,
			Body:                    body,
			PublicKeyBase64:         kp.PublicKeyBase64,
			NowMs:                   nowMs,
			LastAcceptedTimestampMs: &neg,
		})
		assertProtocolErrorCode(t, err, ErrCodeInvalidTimestamp)

		_, err = VerifySignedRequest(VerifySignedRequestParams{
			Method:          http.MethodPost,
			Path:            PathCheckin,
			Headers:         signed.Headers,
			Body:            body,
			PublicKeyBase64: kp.PublicKeyBase64,
			NowMs:           nowMs,
			MaxBodyBytes:    -1,
		})
		assertProtocolErrorCode(t, err, ErrCodeBodyTooLarge)
	})

	t.Run("embedded_vectors_fs", func(t *testing.T) {
		for _, name := range []string{"vectors/identity.json", "vectors/signing.json", "vectors/schemas.json"} {
			data, err := VectorsFS.ReadFile(name)
			if err != nil {
				t.Fatalf("VectorsFS.ReadFile(%q): %v", name, err)
			}
			if !json.Valid(data) {
				t.Fatalf("VectorsFS %q is not valid JSON", name)
			}
		}
	})
}
