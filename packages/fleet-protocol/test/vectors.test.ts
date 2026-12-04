import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  HEADER_DEVICE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  MAX_BODY_BYTES,
  MAX_EVENTS_PER_CHECKIN,
  MAX_UNITS_PER_CHECKIN,
  PATH_CHECKIN,
  PATH_ENROLL,
  ProtocolError,
  THROTTLED_CURRENTLY_THROTTLED,
  THROTTLED_THROTTLING_OCCURRED,
  THROTTLED_UNDER_VOLTAGE_NOW,
  THROTTLED_UNDER_VOLTAGE_OCCURRED,
  buildCanonicalSigningString,
  decodePublicKey,
  decodeThrottledFlags,
  deriveDeviceId,
  deriveKeyFingerprint,
  enrollResponseSchema,
  formatDeviceFingerprint,
  formatUserAgent,
  generateKeypair,
  isValidDeviceId,
  isValidFingerprint,
  isValidUserAgent,
  keypairFromSeed,
  parseCheckinRequestJson,
  parseCheckinResponseJson,
  parseEnrollRequestJson,
  parseEnrollResponseJson,
  signRequest,
  tryVerifySignedRequest,
  verifyCheckinRequest,
  verifyEnrollRequest,
  verifySignedRequest,
  type ProtocolErrorCode,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
// Compiled tests run from dist-test/test/, so package root is two levels up.
const vectorsDir = resolve(here, "../../vectors");

function readVectorFile<T>(filename: string): T {
  return JSON.parse(readFileSync(resolve(vectorsDir, filename), "utf8")) as T;
}

interface IdentityVectors {
  valid: Array<{
    name: string;
    seed_hex: string;
    public_key_hex: string;
    public_key_base64: string;
    device_id: string;
    fingerprint: string;
  }>;
  invalid_public_keys: Array<{
    name: string;
    public_key_base64: string;
    expected_error: ProtocolErrorCode;
  }>;
  invalid_device_ids: Array<{
    name: string;
    device_id: string;
  }>;
}

interface SigningVectors {
  valid: Array<{
    name: string;
    kind: "enroll" | "checkin" | "raw";
    seed_hex: string;
    public_key_base64: string;
    method: string;
    path: string;
    body: string;
    body_trailing_spaces: number;
    timestamp_ms: number;
    now_ms: number;
    last_accepted_timestamp_ms: number | null;
    headers: Record<string, string>;
    expected_device_id: string;
    expected_fingerprint: string;
    expected_body_sha256_hex: string;
    expected_canonical: string;
    expected_signature_base64: string;
  }>;
  invalid: Array<{
    name: string;
    public_key_base64: string;
    method: string;
    path: string;
    body: string;
    body_trailing_spaces: number;
    now_ms: number;
    last_accepted_timestamp_ms: number | null;
    headers: Record<string, string>;
    expected_error: ProtocolErrorCode;
  }>;
}

interface SchemaVectorGroup {
  valid: Array<{ name: string; json: string; expected_action?: string }>;
  invalid: Array<{ name: string; json: string; expected_error: ProtocolErrorCode }>;
}

interface SchemaVectors {
  enroll_request: SchemaVectorGroup;
  enroll_response: SchemaVectorGroup;
  checkin_request: SchemaVectorGroup;
  checkin_response: SchemaVectorGroup;
}

function assertProtocolError(fn: () => unknown, expectedCode: ProtocolErrorCode): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof ProtocolError, `expected ProtocolError, got ${String(err)}`);
    assert.equal(err.code, expectedCode, `expected error code ${expectedCode}, got ${err.code}: ${err.message}`);
    return true;
  });
}

describe("vectors/identity.json", () => {
  const vectors = readVectorFile<IdentityVectors>("identity.json");

  for (const tc of vectors.valid) {
    it(`valid identity: ${tc.name}`, () => {
      const seed = Buffer.from(tc.seed_hex, "hex");
      const kp = keypairFromSeed(seed);
      assert.equal(Buffer.from(kp.publicKey).toString("hex"), tc.public_key_hex);
      assert.equal(kp.publicKeyBase64, tc.public_key_base64);
      assert.equal(kp.deviceId, tc.device_id);
      assert.equal(kp.fingerprint, tc.fingerprint);

      const decodedPub = decodePublicKey(tc.public_key_base64);
      assert.equal(Buffer.from(decodedPub).toString("hex"), tc.public_key_hex);
      assert.equal(deriveDeviceId(decodedPub), tc.device_id);
      assert.equal(deriveDeviceId(tc.public_key_base64), tc.device_id);
      assert.equal(deriveKeyFingerprint(decodedPub), tc.fingerprint);
      assert.equal(deriveKeyFingerprint(tc.public_key_base64), tc.fingerprint);
      assert.equal(formatDeviceFingerprint(tc.device_id), tc.fingerprint);
      assert.equal(isValidDeviceId(tc.device_id), true);
      assert.equal(isValidFingerprint(tc.fingerprint), true);
    });
  }

  for (const tc of vectors.invalid_public_keys) {
    it(`invalid public key: ${tc.name}`, () => {
      assertProtocolError(() => decodePublicKey(tc.public_key_base64), tc.expected_error);
      assertProtocolError(() => deriveDeviceId(tc.public_key_base64), tc.expected_error);
    });
  }

  for (const tc of vectors.invalid_device_ids) {
    it(`invalid device id: ${tc.name}`, () => {
      assert.equal(isValidDeviceId(tc.device_id), false);
      assertProtocolError(() => formatDeviceFingerprint(tc.device_id), "INVALID_DEVICE_ID");
    });
  }
});

describe("vectors/signing.json", () => {
  const vectors = readVectorFile<SigningVectors>("signing.json");

  for (const tc of vectors.valid) {
    it(`valid signing vector: ${tc.name}`, () => {
      const body =
        tc.body_trailing_spaces > 0 ? tc.body + " ".repeat(tc.body_trailing_spaces) : tc.body;
      const seed = Buffer.from(tc.seed_hex, "hex");

      // Deterministic re-signing must match vector byte-for-byte.
      const signed = signRequest({
        method: tc.method,
        path: tc.path,
        body,
        timestampMs: tc.timestamp_ms,
        seed,
      });
      assert.equal(signed.deviceId, tc.expected_device_id);
      assert.equal(signed.fingerprint, tc.expected_fingerprint);
      assert.equal(signed.bodySha256Hex, tc.expected_body_sha256_hex);
      assert.equal(signed.canonical, tc.expected_canonical);
      assert.equal(signed.signatureBase64, tc.expected_signature_base64);
      assert.deepEqual(signed.headers, tc.headers);

      // Canonical builder standalone check.
      assert.equal(
        buildCanonicalSigningString({
          method: tc.method,
          path: tc.path,
          deviceId: tc.expected_device_id,
          timestampMs: tc.timestamp_ms,
          body,
        }),
        tc.expected_canonical,
      );

      // Verify using exact headers from the vector (including Fetch Headers instance).
      const verified = verifySignedRequest({
        method: tc.method,
        path: tc.path,
        headers: new Headers(tc.headers),
        body,
        publicKey: tc.public_key_base64,
        nowMs: tc.now_ms,
        lastAcceptedTimestampMs: tc.last_accepted_timestamp_ms,
      });
      assert.equal(verified.deviceId, tc.expected_device_id);
      assert.equal(verified.fingerprint, tc.expected_fingerprint);
      assert.equal(verified.timestampMs, tc.timestamp_ms);
      assert.equal(verified.bodySha256Hex, tc.expected_body_sha256_hex);
      assert.equal(verified.canonical, tc.expected_canonical);

      // Also verify via route-level helpers when applicable.
      if (tc.kind === "enroll") {
        const res = verifyEnrollRequest({
          method: tc.method,
          path: tc.path,
          headers: tc.headers,
          body,
          nowMs: tc.now_ms,
        });
        assert.equal(res.deviceId, tc.expected_device_id);
        assert.equal(res.payload.public_key, tc.public_key_base64);
      } else if (tc.kind === "checkin") {
        const res = verifyCheckinRequest({
          method: tc.method,
          path: tc.path,
          headers: tc.headers,
          body,
          publicKey: tc.public_key_base64,
          nowMs: tc.now_ms,
          lastAcceptedTimestampMs: tc.last_accepted_timestamp_ms,
        });
        assert.equal(res.deviceId, tc.expected_device_id);
        assert.equal(res.payload.board, "pi4");
      }
    });
  }

  for (const tc of vectors.invalid) {
    it(`invalid signing vector: ${tc.name} -> ${tc.expected_error}`, () => {
      const body =
        tc.body_trailing_spaces > 0 ? tc.body + " ".repeat(tc.body_trailing_spaces) : tc.body;

      assertProtocolError(
        () =>
          verifySignedRequest({
            method: tc.method,
            path: tc.path,
            headers: tc.headers,
            body,
            publicKey: tc.public_key_base64,
            nowMs: tc.now_ms,
            lastAcceptedTimestampMs: tc.last_accepted_timestamp_ms,
          }),
        tc.expected_error,
      );

      const res = tryVerifySignedRequest({
        method: tc.method,
        path: tc.path,
        headers: tc.headers,
        body,
        publicKey: tc.public_key_base64,
        nowMs: tc.now_ms,
        lastAcceptedTimestampMs: tc.last_accepted_timestamp_ms,
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, tc.expected_error);
      }
    });
  }
});

describe("vectors/schemas.json", () => {
  const vectors = readVectorFile<SchemaVectors>("schemas.json");

  for (const tc of vectors.enroll_request.valid) {
    it(`valid enroll_request: ${tc.name}`, () => {
      const parsed = parseEnrollRequestJson(tc.json);
      assert.ok(parsed.build >= 1);
    });
  }
  for (const tc of vectors.enroll_request.invalid) {
    it(`invalid enroll_request: ${tc.name} -> ${tc.expected_error}`, () => {
      assertProtocolError(() => parseEnrollRequestJson(tc.json), tc.expected_error);
    });
  }

  for (const tc of vectors.enroll_response.valid) {
    it(`valid enroll_response: ${tc.name}`, () => {
      const parsed = parseEnrollResponseJson(tc.json);
      assert.equal(formatDeviceFingerprint(parsed.device_id), parsed.fingerprint);
    });
  }
  for (const tc of vectors.enroll_response.invalid) {
    it(`invalid enroll_response: ${tc.name} -> ${tc.expected_error}`, () => {
      assertProtocolError(() => parseEnrollResponseJson(tc.json), tc.expected_error);
    });
  }

  for (const tc of vectors.checkin_request.valid) {
    it(`valid checkin_request: ${tc.name}`, () => {
      const parsed = parseCheckinRequestJson(tc.json);
      assert.ok(parsed.build >= 1);
    });
  }
  for (const tc of vectors.checkin_request.invalid) {
    it(`invalid checkin_request: ${tc.name} -> ${tc.expected_error}`, () => {
      assertProtocolError(() => parseCheckinRequestJson(tc.json), tc.expected_error);
    });
  }

  for (const tc of vectors.checkin_response.valid) {
    it(`valid checkin_response: ${tc.name}`, () => {
      const parsed = parseCheckinResponseJson(tc.json);
      assert.ok(parsed.checkin_interval_s >= 60);
      if (tc.expected_action !== undefined) {
        assert.equal(parsed.directive.action, tc.expected_action);
      }
    });
  }
  for (const tc of vectors.checkin_response.invalid) {
    it(`invalid checkin_response: ${tc.name} -> ${tc.expected_error}`, () => {
      assertProtocolError(() => parseCheckinResponseJson(tc.json), tc.expected_error);
    });
  }
});

describe("helpers and round-trip checks", () => {
  it("generates random keypairs and round-trips enroll and checkin requests", () => {
    const kp = generateKeypair();
    const nowMs = Date.now();
    const enrollBody = JSON.stringify({
      public_key: kp.publicKeyBase64,
      board: "pi4",
      build: 1,
      version: "v0.1.0+b1",
    });
    const signed = signRequest({
      method: "POST",
      path: PATH_ENROLL,
      body: enrollBody,
      timestampMs: nowMs,
      seed: kp.seed,
    });
    assert.equal(signed.headers[HEADER_DEVICE], kp.deviceId);
    assert.equal(signed.headers[HEADER_TIMESTAMP], String(nowMs));
    assert.ok(signed.headers[HEADER_SIGNATURE].length === 88);

    const verified = verifyEnrollRequest({
      headers: signed.headers,
      body: enrollBody,
      nowMs,
    });
    assert.equal(verified.deviceId, kp.deviceId);
    assert.equal(verified.fingerprint, kp.fingerprint);
    assert.equal(verified.payload.build, 1);

    // Case-insensitive header lookup check on plain objects.
    const lowerHeaders = {
      "x-bac-device": signed.headers[HEADER_DEVICE],
      "x-bac-timestamp": signed.headers[HEADER_TIMESTAMP],
      "x-bac-signature": signed.headers[HEADER_SIGNATURE],
    };
    const verifiedLower = verifyEnrollRequest({
      headers: lowerHeaders,
      body: enrollBody,
      nowMs,
    });
    assert.equal(verifiedLower.deviceId, kp.deviceId);
  });

  it("formats and validates User-Agent", () => {
    const ua = formatUserAgent("v0.0.4-17-g2d6b351+b142");
    assert.equal(ua, "bac-fleet-agent/v0.0.4-17-g2d6b351+b142");
    assert.equal(isValidUserAgent(ua), true);
    assert.equal(isValidUserAgent("curl/8.7.1"), false);
    assert.equal(isValidUserAgent("bac-fleet-agent/"), false);
    assert.equal(isValidUserAgent("bac-fleet-agent/bad space"), false);
    assert.throws(() => formatUserAgent("bad space"));
  });

  it("decodes Raspberry Pi throttled bitmask flags", () => {
    const mask =
      THROTTLED_UNDER_VOLTAGE_NOW |
      THROTTLED_CURRENTLY_THROTTLED |
      THROTTLED_UNDER_VOLTAGE_OCCURRED |
      THROTTLED_THROTTLING_OCCURRED;
    assert.equal(mask, 0x50005);
    const decoded = decodeThrottledFlags(mask);
    assert.deepEqual(decoded, {
      underVoltageNow: true,
      armFreqCappedNow: false,
      currentlyThrottled: true,
      softTempLimitNow: false,
      underVoltageOccurred: true,
      armFreqCappedOccurred: false,
      throttlingOccurred: true,
      softTempLimitOccurred: false,
    });
  });

  it("rejects mismatched public_key vs X-BAC-Device in verifyEnrollRequest", () => {
    const kp1 = generateKeypair();
    const kp2 = generateKeypair();
    const nowMs = 1764854400000;
    const body = JSON.stringify({
      public_key: kp1.publicKeyBase64,
      board: "pi4",
      build: 10,
    });
    // Signed by kp2, carrying kp2's X-BAC-Device, but claiming kp1's public_key in JSON body.
    const signed = signRequest({
      method: "POST",
      path: PATH_ENROLL,
      body,
      timestampMs: nowMs,
      seed: kp2.seed,
    });
    assertProtocolError(
      () =>
        verifyEnrollRequest({
          headers: signed.headers,
          body,
          nowMs,
        }),
      "DEVICE_ID_MISMATCH",
    );
  });

  it("rejects checkin request when signed body has invalid schema", () => {
    const kp = generateKeypair();
    const nowMs = 1764854400000;
    const body = JSON.stringify({ board: "pi4" });
    const signed = signRequest({
      method: "POST",
      path: PATH_CHECKIN,
      body,
      timestampMs: nowMs,
      seed: kp.seed,
    });
    assertProtocolError(
      () =>
        verifyCheckinRequest({
          headers: signed.headers,
          body,
          publicKey: kp.publicKeyBase64,
          nowMs,
        }),
      "INVALID_SCHEMA",
    );
  });

  it("enrollResponseSchema.safeParse returns validation failure instead of throwing on malformed device_id", () => {
    for (const badDeviceId of ["not-hex", "", "ABCD", "0".repeat(63), "0".repeat(65)]) {
      const res = enrollResponseSchema.safeParse({
        device_id: badDeviceId,
        fingerprint: "0000-0000-0000-0000",
        status: "pending",
      });
      assert.equal(res.success, false, `expected safeParse failure for device_id=${JSON.stringify(badDeviceId)}`);
    }

    const badFp = enrollResponseSchema.safeParse({
      device_id: "0".repeat(64),
      fingerprint: "not-a-fingerprint",
      status: "pending",
    });
    assert.equal(badFp.success, false);
  });

  it("ignores unknown response fields and degrades unrecognized directive actions to none", () => {
    const enroll = parseEnrollResponseJson(
      JSON.stringify({
        device_id: "21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9",
        fingerprint: "21FE-31DF-A154-A261",
        status: "active",
        extra_future_field: "ignored",
      }),
    );
    assert.equal("extra_future_field" in enroll, false);

    const checkin = parseCheckinResponseJson(
      JSON.stringify({
        checkin_interval_s: 900,
        server_version: "2.0",
        directive: {
          action: "collect_diagnostics",
          target: "journal",
        },
      }),
    );
    assert.equal("server_version" in checkin, false);
    assert.deepEqual(checkin.directive, { action: "none" });
  });

  it("fits a worst-case valid CheckinRequest inside MAX_BODY_BYTES and enforces tightened array caps", () => {
    const maxUnit = {
      name: "u".repeat(128),
      active_state: "a".repeat(32),
      sub_state: "s".repeat(32),
      last_ran_at_ms: Number.MAX_SAFE_INTEGER,
      program_failed: true,
    };
    const maxEvent = {
      id: "e".repeat(64),
      attempt_id: "a".repeat(64),
      state: "inconclusive" as const,
      timestamp_ms: Number.MAX_SAFE_INTEGER,
      build: 2_147_483_647,
      reason: "r".repeat(64),
    };
    const worstCase = {
      board: "b".repeat(64),
      build: 2_147_483_647,
      version: "v".repeat(128),
      active_slot: "B" as const,
      slot_committed: true,
      committed_floor: 2_147_483_647,
      update_state: "inconclusive" as const,
      attempt_id: "a".repeat(64),
      spare_build: 2_147_483_647,
      health: {
        uptime_s: Number.MAX_SAFE_INTEGER,
        data_free_bytes: Number.MAX_SAFE_INTEGER,
        data_total_bytes: Number.MAX_SAFE_INTEGER,
        mem_available_bytes: Number.MAX_SAFE_INTEGER,
        mem_total_bytes: Number.MAX_SAFE_INTEGER,
        cpu_temp_millic: 150_000,
        throttled_flags: 4_294_967_295,
      },
      units: Array.from({ length: MAX_UNITS_PER_CHECKIN }, () => maxUnit),
      events: Array.from({ length: MAX_EVENTS_PER_CHECKIN }, () => maxEvent),
    };

    const json = JSON.stringify(worstCase);
    const bytes = Buffer.byteLength(json, "utf8");
    assert.ok(
      bytes <= MAX_BODY_BYTES,
      `worst-case valid CheckinRequest is ${bytes} bytes, exceeding MAX_BODY_BYTES (${MAX_BODY_BYTES})`,
    );
    const parsed = parseCheckinRequestJson(json);
    assert.equal(parsed.units.length, MAX_UNITS_PER_CHECKIN);
    assert.equal(parsed.events.length, MAX_EVENTS_PER_CHECKIN);

    assertProtocolError(
      () =>
        parseCheckinRequestJson(
          JSON.stringify({
            ...worstCase,
            units: Array.from({ length: MAX_UNITS_PER_CHECKIN + 1 }, () => ({
              name: "a.service",
              active_state: "active",
              last_ran_at_ms: null,
              program_failed: false,
            })),
            events: [],
          }),
        ),
      "INVALID_SCHEMA",
    );

    assertProtocolError(
      () =>
        parseCheckinRequestJson(
          JSON.stringify({
            ...worstCase,
            units: [],
            events: Array.from({ length: MAX_EVENTS_PER_CHECKIN + 1 }, () => ({
              id: "ev_1",
              attempt_id: "at_1",
              state: "failed",
              timestamp_ms: 1764854400000,
              build: 1,
            })),
          }),
        ),
      "INVALID_SCHEMA",
    );
  });

  it("rejects NaN, negative, non-integer, and infinite security options in verifySignedRequest", () => {
    const kp = generateKeypair();
    const nowMs = 1764854400000;
    const body = "{}";
    const signed = signRequest({
      method: "POST",
      path: PATH_CHECKIN,
      body,
      timestampMs: nowMs,
      seed: kp.seed,
    });

    const base = {
      method: "POST",
      path: PATH_CHECKIN,
      headers: signed.headers,
      body,
      publicKey: kp.publicKeyBase64,
      nowMs,
    };

    for (const bad of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      assertProtocolError(() => verifySignedRequest({ ...base, nowMs: bad }), "INVALID_TIMESTAMP");
      assertProtocolError(
        () => verifySignedRequest({ ...base, maxClockSkewMs: bad }),
        "INVALID_TIMESTAMP",
      );
      assertProtocolError(
        () => verifySignedRequest({ ...base, lastAcceptedTimestampMs: bad }),
        "INVALID_TIMESTAMP",
      );
      assertProtocolError(
        () => verifySignedRequest({ ...base, maxBodyBytes: bad }),
        "BODY_TOO_LARGE",
      );
    }
    assertProtocolError(() => verifySignedRequest({ ...base, maxBodyBytes: 0 }), "BODY_TOO_LARGE");
  });

  it("tryVerifySignedRequest returns ProtocolError results without throwing TypeError on missing inputs", () => {
    const kp = generateKeypair();
    const nowMs = 1764854400000;
    const signed = signRequest({
      method: "POST",
      path: PATH_CHECKIN,
      body: "{}",
      timestampMs: nowMs,
      seed: kp.seed,
    });

    const cases: Array<[string, unknown, ProtocolErrorCode]> = [
      ["null params", null, "INVALID_SCHEMA"],
      [
        "missing body",
        {
          method: "POST",
          path: PATH_CHECKIN,
          headers: signed.headers,
          body: undefined,
          publicKey: kp.publicKeyBase64,
          nowMs,
        },
        "INVALID_SCHEMA",
      ],
      [
        "missing headers",
        {
          method: "POST",
          path: PATH_CHECKIN,
          headers: undefined,
          body: "{}",
          publicKey: kp.publicKeyBase64,
          nowMs,
        },
        "INVALID_DEVICE_ID",
      ],
      [
        "missing publicKey",
        {
          method: "POST",
          path: PATH_CHECKIN,
          headers: signed.headers,
          body: "{}",
          publicKey: undefined,
          nowMs,
        },
        "INVALID_PUBLIC_KEY",
      ],
      [
        "NaN maxClockSkewMs",
        {
          method: "POST",
          path: PATH_CHECKIN,
          headers: signed.headers,
          body: "{}",
          publicKey: kp.publicKeyBase64,
          nowMs,
          maxClockSkewMs: Number.NaN,
        },
        "INVALID_TIMESTAMP",
      ],
    ];

    for (const [label, input, expectedCode] of cases) {
      const res = tryVerifySignedRequest(input as Parameters<typeof tryVerifySignedRequest>[0]);
      assert.equal(res.ok, false, `expected ok=false for ${label}`);
      if (!res.ok) {
        assert.equal(res.code, expectedCode, `unexpected code for ${label}: ${res.code}`);
      }
    }
  });
});
