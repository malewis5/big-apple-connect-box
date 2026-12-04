import { createHash } from "node:crypto";
import { CompactSign, compactVerify, decodeProtectedHeader, importJWK } from "jose";
import {
  checkinRequestSchema,
  CLOCK_SKEW_MS,
  enrollRequestSchema,
  MAX_BODY_BYTES,
  PATH_CHECKIN,
  PATH_ENROLL,
  type CheckinRequest,
  type EnrollRequest,
} from "./schemas.js";

const ED25519_KEY_BYTES = 32;

export class ProtocolError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

export function decodePublicKey(b64: string): Uint8Array {
  const buf = Buffer.from(b64, "base64");
  if (buf.length !== ED25519_KEY_BYTES || buf.toString("base64") !== b64) {
    throw new ProtocolError("INVALID_PUBLIC_KEY", "Expected canonical base64 of 32-byte Ed25519 key");
  }
  return new Uint8Array(buf);
}

export function deriveDeviceId(publicKey: Uint8Array | string): string {
  const raw = typeof publicKey === "string" ? decodePublicKey(publicKey) : publicKey;
  if (raw.length !== ED25519_KEY_BYTES) {
    throw new ProtocolError("INVALID_PUBLIC_KEY", "Expected 32-byte Ed25519 public key");
  }
  return createHash("sha256").update(raw).digest("hex");
}

export function formatFingerprint(deviceId: string): string {
  const u = deviceId.toUpperCase();
  return `${u.slice(0, 4)}-${u.slice(4, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}`;
}

async function importPublicKey(raw: Uint8Array) {
  return importJWK(
    { kty: "OKP", crv: "Ed25519", x: Buffer.from(raw).toString("base64url") },
    "EdDSA",
  );
}

async function importPrivateKey(seed: Uint8Array, pubRaw: Uint8Array) {
  return importJWK(
    {
      kty: "OKP",
      crv: "Ed25519",
      d: Buffer.from(seed).toString("base64url"),
      x: Buffer.from(pubRaw).toString("base64url"),
    },
    "EdDSA",
  );
}

function assertBodySize(compact: string) {
  if (Buffer.byteLength(compact, "utf8") > MAX_BODY_BYTES) {
    throw new ProtocolError("BODY_TOO_LARGE", `Request exceeds ${MAX_BODY_BYTES} bytes`);
  }
}

function parseHeaders(compact: string, expectedPath: string, nowMs: number) {
  let header: Record<string, unknown>;
  try {
    header = decodeProtectedHeader(compact) as Record<string, unknown>;
  } catch {
    throw new ProtocolError("INVALID_JWS", "Malformed JWS protected header");
  }
  if (header.alg !== "EdDSA") {
    throw new ProtocolError("INVALID_ALG", "JWS alg must be EdDSA");
  }
  if (typeof header.kid !== "string" || !/^[0-9a-f]{64}$/.test(header.kid)) {
    throw new ProtocolError("INVALID_KID", "JWS kid must be a 64-char hex device_id");
  }
  if (header.path !== expectedPath) {
    throw new ProtocolError("PATH_MISMATCH", `JWS path must equal ${expectedPath}`);
  }
  if (typeof header.iat_ms !== "number" || !Number.isSafeInteger(header.iat_ms) || header.iat_ms < 0) {
    throw new ProtocolError("INVALID_TIMESTAMP", "JWS iat_ms must be a non-negative integer");
  }
  if (Math.abs(nowMs - header.iat_ms) > CLOCK_SKEW_MS) {
    throw new ProtocolError("CLOCK_SKEW", "JWS iat_ms outside allowed +/-5m clock skew");
  }
  return { kid: header.kid, iatMs: header.iat_ms, path: header.path };
}

/**
 * Validates the unverified JWS protected header (alg, kid, path, and clock skew)
 * and returns `kid` so the server can look up the device public key before running
 * `verifyCheckinJws`.
 */
export function peekCheckinKid(compact: string, options: { nowMs?: number } = {}): string {
  assertBodySize(compact);
  return parseHeaders(compact, PATH_CHECKIN, options.nowMs ?? Date.now()).kid;
}

function parsePayloadJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ProtocolError("INVALID_JSON", "JWS payload is not valid UTF-8 JSON");
  }
}

export async function signRequestJws(params: {
  seed: Uint8Array;
  publicKey: Uint8Array;
  path: string;
  iatMs: number;
  payload: unknown;
}): Promise<string> {
  const kid = deriveDeviceId(params.publicKey);
  const key = await importPrivateKey(params.seed, params.publicKey);
  const bytes = new TextEncoder().encode(JSON.stringify(params.payload));
  return new CompactSign(bytes)
    .setProtectedHeader({ alg: "EdDSA", kid, iat_ms: params.iatMs, path: params.path })
    .sign(key);
}

export async function verifyEnrollJws(
  compact: string,
  options: { nowMs?: number } = {},
): Promise<{ deviceId: string; fingerprint: string; iatMs: number; payload: EnrollRequest }> {
  assertBodySize(compact);
  const nowMs = options.nowMs ?? Date.now();
  const { kid, iatMs } = parseHeaders(compact, PATH_ENROLL, nowMs);

  // Extract and validate payload first to obtain the self-asserted public_key,
  // verify kid === sha256(public_key), then verify the EdDSA signature.
  const parts = compact.split(".");
  if (parts.length !== 3 || !parts[1]) {
    throw new ProtocolError("INVALID_JWS", "Expected compact 3-part JWS");
  }
  const parsed = enrollRequestSchema.safeParse(
    parsePayloadJson(new Uint8Array(Buffer.from(parts[1], "base64url"))),
  );
  if (!parsed.success) {
    throw new ProtocolError("INVALID_SCHEMA", parsed.error.message);
  }
  const pubRaw = decodePublicKey(parsed.data.public_key);
  const deviceId = deriveDeviceId(pubRaw);
  if (deviceId !== kid) {
    throw new ProtocolError("KID_MISMATCH", "JWS kid does not match SHA-256 of payload public_key");
  }

  try {
    await compactVerify(compact, await importPublicKey(pubRaw), { algorithms: ["EdDSA"] });
  } catch {
    throw new ProtocolError("INVALID_SIGNATURE", "EdDSA JWS signature verification failed");
  }

  return { deviceId, fingerprint: formatFingerprint(deviceId), iatMs, payload: parsed.data };
}

export async function verifyCheckinJws(
  compact: string,
  params: {
    publicKey: string | Uint8Array;
    lastCheckinTsMs: number;
    nowMs?: number;
  },
): Promise<{ deviceId: string; fingerprint: string; iatMs: number; payload: CheckinRequest }> {
  assertBodySize(compact);
  const nowMs = params.nowMs ?? Date.now();
  const { kid, iatMs } = parseHeaders(compact, PATH_CHECKIN, nowMs);

  const pubRaw =
    typeof params.publicKey === "string" ? decodePublicKey(params.publicKey) : params.publicKey;
  const deviceId = deriveDeviceId(pubRaw);
  if (deviceId !== kid) {
    throw new ProtocolError("KID_MISMATCH", "JWS kid does not match stored device public key");
  }

  let verifiedPayload: Uint8Array;
  try {
    const res = await compactVerify(compact, await importPublicKey(pubRaw), {
      algorithms: ["EdDSA"],
    });
    verifiedPayload = res.payload;
  } catch {
    throw new ProtocolError("INVALID_SIGNATURE", "EdDSA JWS signature verification failed");
  }

  if (iatMs <= params.lastCheckinTsMs) {
    throw new ProtocolError("REPLAY", "JWS iat_ms must be strictly greater than last_checkin_ts_ms");
  }

  const parsed = checkinRequestSchema.safeParse(parsePayloadJson(verifiedPayload));
  if (!parsed.success) {
    throw new ProtocolError("INVALID_SCHEMA", parsed.error.message);
  }

  return { deviceId, fingerprint: formatFingerprint(deviceId), iatMs, payload: parsed.data };
}
