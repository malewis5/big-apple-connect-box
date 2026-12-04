import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkinResponseSchema,
  clampCheckinIntervalS,
  decodePublicKey,
  deriveDeviceId,
  formatFingerprint,
  MAX_BODY_BYTES,
  PATH_CHECKIN,
  PATH_ENROLL,
  ProtocolError,
  signRequestJws,
  verifyCheckinJws,
  verifyEnrollJws,
} from "../src/index.js";

interface GoldenFixture {
  seed_hex: string;
  public_key_b64: string;
  device_id: string;
  fingerprint: string;
  iat_ms: number;
  enroll: Record<string, unknown>;
  enroll_jws: string;
  checkin: Record<string, unknown>;
  checkin_jws: string;
}

const goldenPath = fileURLToPath(new URL("../../vectors/golden.json", import.meta.url));
const golden = JSON.parse(readFileSync(goldenPath, "utf8")) as GoldenFixture;
const seed = new Uint8Array(Buffer.from(golden.seed_hex, "hex"));
const pubRaw = decodePublicKey(golden.public_key_b64);

describe("@bac/fleet-protocol", () => {
  it("matches shared golden fixture (identity + Go-signed JWS verified in TS)", async () => {
    const devId = deriveDeviceId(pubRaw);
    assert.equal(devId, golden.device_id);
    assert.equal(formatFingerprint(devId), golden.fingerprint);

    const enrolled = await verifyEnrollJws(golden.enroll_jws, { nowMs: golden.iat_ms });
    assert.equal(enrolled.deviceId, golden.device_id);
    assert.equal(enrolled.fingerprint, golden.fingerprint);
    assert.equal(enrolled.payload.build, golden.enroll.build);

    const checkedIn = await verifyCheckinJws(golden.checkin_jws, {
      publicKey: golden.public_key_b64,
      lastCheckinTsMs: golden.iat_ms - 1,
      nowMs: golden.iat_ms,
    });
    assert.equal(checkedIn.deviceId, golden.device_id);
    assert.equal(checkedIn.payload.build, golden.checkin.build);
  });

  it("rejects tampered JWS, wrong path, clock skew, replay, kid mismatch, and oversized bodies", async () => {
    // Tampered signature must fail signature verification before revealing replay state
    const tampered = `${golden.checkin_jws.slice(0, -4)}AAAA`;
    await assert.rejects(
      verifyCheckinJws(tampered, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: golden.iat_ms + 1000,
        nowMs: golden.iat_ms,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_SIGNATURE",
    );

    // Wrong path (enroll token sent to checkin)
    await assert.rejects(
      verifyCheckinJws(golden.enroll_jws, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: 0,
        nowMs: golden.iat_ms,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "PATH_MISMATCH",
    );

    // Clock skew (> 5 min)
    await assert.rejects(
      verifyCheckinJws(golden.checkin_jws, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: 0,
        nowMs: golden.iat_ms + 5 * 60 * 1000 + 1,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "CLOCK_SKEW",
    );

    // Replay (iat_ms <= lastCheckinTsMs)
    await assert.rejects(
      verifyCheckinJws(golden.checkin_jws, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: golden.iat_ms,
        nowMs: golden.iat_ms,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "REPLAY",
    );

    // Oversized body (> 16 KiB)
    await assert.rejects(
      verifyEnrollJws("a".repeat(MAX_BODY_BYTES + 1), { nowMs: golden.iat_ms }),
      (err: unknown) => err instanceof ProtocolError && err.code === "BODY_TOO_LARGE",
    );

    // Enroll kid mismatch (signed with different public_key in payload)
    const otherPub = Buffer.alloc(32, 0x42).toString("base64");
    const mismatchJws = await signRequestJws({
      seed,
      publicKey: pubRaw,
      path: PATH_ENROLL,
      iatMs: golden.iat_ms,
      payload: { public_key: otherPub, board: "pi4", build: 1 },
    });
    await assert.rejects(
      verifyEnrollJws(mismatchJws, { nowMs: golden.iat_ms }),
      (err: unknown) => err instanceof ProtocolError && err.code === "KID_MISMATCH",
    );
  });

  it("enforces privacy rules (rejects unknown keys like exit_status and free-form reason)", async () => {
    const withExitStatus = await signRequestJws({
      seed,
      publicKey: pubRaw,
      path: PATH_CHECKIN,
      iatMs: golden.iat_ms + 100,
      payload: {
        ...golden.checkin,
        units: [
          {
            name: "big-apple-connect-box.service",
            active_state: "active",
            program_failed: false,
            exit_status: 1,
          },
        ],
      },
    });
    await assert.rejects(
      verifyCheckinJws(withExitStatus, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: golden.iat_ms,
        nowMs: golden.iat_ms + 100,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_SCHEMA",
    );

    const withBadReason = await signRequestJws({
      seed,
      publicKey: pubRaw,
      path: PATH_CHECKIN,
      iatMs: golden.iat_ms + 100,
      payload: {
        ...golden.checkin,
        attempt_event: {
          attempt_id: "at_1",
          state: "rolled_back",
          timestamp_ms: golden.iat_ms,
          build: 12,
          reason: "free form error with IP 1.2.3.4",
        },
      },
    });
    await assert.rejects(
      verifyCheckinJws(withBadReason, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: golden.iat_ms,
        nowMs: golden.iat_ms + 100,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_SCHEMA",
    );

    // Clamp & response schema smoke check (including non-finite inputs).
    assert.equal(clampCheckinIntervalS(10), 60);
    assert.equal(clampCheckinIntervalS(9999), 3600);
    assert.equal(clampCheckinIntervalS(Number.NaN), 900);
    assert.equal(clampCheckinIntervalS(Number.POSITIVE_INFINITY), 900);
    assert.ok(
      checkinResponseSchema.parse({
        checkin_interval_s: 900,
        directive: { action: "none" },
      }),
    );

    // Int32 upper-bound check on build / committed_floor.
    const hugeFloor = await signRequestJws({
      seed,
      publicKey: pubRaw,
      path: PATH_CHECKIN,
      iatMs: golden.iat_ms + 200,
      payload: { ...golden.checkin, committed_floor: 3_000_000_000 },
    });
    await assert.rejects(
      verifyCheckinJws(hugeFloor, {
        publicKey: golden.public_key_b64,
        lastCheckinTsMs: golden.iat_ms,
        nowMs: golden.iat_ms + 200,
      }),
      (err: unknown) => err instanceof ProtocolError && err.code === "INVALID_SCHEMA",
    );
  });
});
