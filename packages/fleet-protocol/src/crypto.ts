import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

import {
  DEVICE_ID_HEX_LENGTH,
  ED25519_PUBLIC_KEY_BYTES,
  ED25519_SEED_BYTES,
  ED25519_SIGNATURE_BYTES,
  HEADER_DEVICE,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  MAX_BODY_BYTES,
  MAX_CLOCK_SKEW_MS,
  PROTOCOL_VERSION,
  ProtocolError,
  type ProtocolErrorCode,
} from "./constants.js";

// RFC 8410 DER prefixes for raw 32-byte Ed25519 keys.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const DEVICE_ID_RE = /^[0-9a-f]{64}$/;
const FINGERPRINT_RE = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;
const METHOD_RE = /^[A-Z]+$/;
const PATH_RE = /^\/[\x21-\x7e]*$/;
const TIMESTAMP_RE = /^(0|[1-9][0-9]*)$/;
const STD_BASE64_32_RE = /^[A-Za-z0-9+/]{43}=$/;
const STD_BASE64_64_RE = /^[A-Za-z0-9+/]{86}==$/;

function isValidRequestPath(path: unknown): path is string {
  return (
    typeof path === "string" &&
    PATH_RE.test(path) &&
    !path.includes("?") &&
    !path.includes("#")
  );
}

function assertNonNegativeSafeInt(value: unknown, field: string): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError("INVALID_TIMESTAMP", `${field} must be a non-negative safe integer`);
  }
}

function assertPositiveBodyLimit(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ProtocolError("BODY_TOO_LARGE", "maxBodyBytes must be a positive safe integer");
  }
}

export interface Ed25519Keypair {
  seed: Uint8Array;
  publicKey: Uint8Array;
  publicKeyBase64: string;
  deviceId: string;
  fingerprint: string;
}

export type SignedRequestHeaders = {
  [HEADER_DEVICE]: string;
  [HEADER_TIMESTAMP]: string;
  [HEADER_SIGNATURE]: string;
};

export interface SignedRequestResult {
  headers: SignedRequestHeaders;
  deviceId: string;
  fingerprint: string;
  timestampMs: number;
  bodySha256Hex: string;
  canonical: string;
  signature: Uint8Array;
  signatureBase64: string;
}

export type HeaderInput =
  | Headers
  | Record<string, string | string[] | undefined>;

export interface VerifySignedRequestParams {
  method: string;
  path: string;
  headers: HeaderInput;
  body: Uint8Array | string;
  publicKey: Uint8Array | string;
  nowMs: number;
  lastAcceptedTimestampMs?: number | null;
  maxClockSkewMs?: number;
  maxBodyBytes?: number;
}

export interface VerifiedSignedRequest {
  deviceId: string;
  fingerprint: string;
  timestampMs: number;
  bodySha256Hex: string;
  canonical: string;
  publicKey: Uint8Array;
  bodyBytes: Uint8Array;
}

export type TryVerifySignedRequestResult =
  | ({ ok: true } & VerifiedSignedRequest)
  | { ok: false; code: ProtocolErrorCode; message: string };

function toBytes(input: Uint8Array | string): Uint8Array {
  if (typeof input === "string") {
    return Buffer.from(input, "utf8");
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  throw new ProtocolError("INVALID_SCHEMA", "request body must be a string or Uint8Array");
}

function privateKeyObjectFromSeed(seed: Uint8Array): KeyObject {
  if (seed.length !== ED25519_SEED_BYTES) {
    throw new Error(`Ed25519 seed must be ${ED25519_SEED_BYTES} bytes, got ${seed.length}`);
  }
  const der = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed)]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

function publicKeyObjectFromRaw(raw: Uint8Array): KeyObject {
  if (raw.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes, got ${raw.length}`,
    );
  }
  const der = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw)]);
  return createPublicKey({ key: der, format: "der", type: "spki" });
}

export function encodePublicKey(raw: Uint8Array): string {
  if (!(raw instanceof Uint8Array) || raw.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes`,
    );
  }
  return Buffer.from(raw).toString("base64");
}

export function decodePublicKey(encoded: string): Uint8Array {
  if (typeof encoded !== "string" || !STD_BASE64_32_RE.test(encoded)) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      "Ed25519 public key must be canonical standard base64 of 32 bytes",
    );
  }
  const buf = Buffer.from(encoded, "base64");
  if (buf.length !== ED25519_PUBLIC_KEY_BYTES || buf.toString("base64") !== encoded) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      "Ed25519 public key has non-canonical base64 encoding",
    );
  }
  return new Uint8Array(buf);
}

export function encodeSignature(raw: Uint8Array): string {
  if (!(raw instanceof Uint8Array) || raw.length !== ED25519_SIGNATURE_BYTES) {
    throw new ProtocolError(
      "INVALID_SIGNATURE_ENCODING",
      `Ed25519 signature must be ${ED25519_SIGNATURE_BYTES} bytes`,
    );
  }
  return Buffer.from(raw).toString("base64");
}

export function decodeSignature(encoded: string): Uint8Array {
  if (typeof encoded !== "string" || !STD_BASE64_64_RE.test(encoded)) {
    throw new ProtocolError(
      "INVALID_SIGNATURE_ENCODING",
      "X-BAC-Signature must be canonical standard base64 of 64 bytes",
    );
  }
  const buf = Buffer.from(encoded, "base64");
  if (buf.length !== ED25519_SIGNATURE_BYTES || buf.toString("base64") !== encoded) {
    throw new ProtocolError(
      "INVALID_SIGNATURE_ENCODING",
      "X-BAC-Signature has non-canonical base64 encoding",
    );
  }
  return new Uint8Array(buf);
}

function normalizePublicKey(publicKey: Uint8Array | string): Uint8Array {
  if (typeof publicKey === "string") {
    return decodePublicKey(publicKey);
  }
  if (!(publicKey instanceof Uint8Array)) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      "Ed25519 public key must be a 32-byte Uint8Array or canonical standard base64 string",
    );
  }
  if (publicKey.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new ProtocolError(
      "INVALID_PUBLIC_KEY",
      `Ed25519 public key must be ${ED25519_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`,
    );
  }
  return publicKey;
}

export function keypairFromSeed(seed: Uint8Array): Ed25519Keypair {
  const privKey = privateKeyObjectFromSeed(seed);
  const pubKeyObj = createPublicKey(privKey);
  const spki = pubKeyObj.export({ format: "der", type: "spki" });
  const rawPub = new Uint8Array(spki.subarray(ED25519_SPKI_PREFIX.length));
  if (rawPub.length !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error("unexpected SPKI length for Ed25519 public key");
  }
  const deviceId = deriveDeviceId(rawPub);
  return {
    seed: new Uint8Array(seed),
    publicKey: rawPub,
    publicKeyBase64: encodePublicKey(rawPub),
    deviceId,
    fingerprint: formatDeviceFingerprint(deviceId),
  };
}

export function generateKeypair(): Ed25519Keypair {
  return keypairFromSeed(new Uint8Array(randomBytes(ED25519_SEED_BYTES)));
}

export function sha256Hex(body: Uint8Array | string): string {
  return createHash("sha256").update(toBytes(body)).digest("hex");
}

export function isValidDeviceId(value: string): boolean {
  return typeof value === "string" && value.length === DEVICE_ID_HEX_LENGTH && DEVICE_ID_RE.test(value);
}

export function deriveDeviceId(publicKey: Uint8Array | string): string {
  const raw = normalizePublicKey(publicKey);
  return createHash("sha256").update(raw).digest("hex");
}

export function formatDeviceFingerprint(deviceId: string): string {
  if (!isValidDeviceId(deviceId)) {
    throw new ProtocolError("INVALID_DEVICE_ID", "device id must be 64 lowercase hex characters");
  }
  const upper = deviceId.slice(0, 16).toUpperCase();
  return `${upper.slice(0, 4)}-${upper.slice(4, 8)}-${upper.slice(8, 12)}-${upper.slice(12, 16)}`;
}

export function deriveKeyFingerprint(publicKey: Uint8Array | string): string {
  return formatDeviceFingerprint(deriveDeviceId(publicKey));
}

export function isValidFingerprint(value: string): boolean {
  return typeof value === "string" && FINGERPRINT_RE.test(value);
}

export function parseTimestampMs(raw: string): number {
  if (typeof raw !== "string" || !TIMESTAMP_RE.test(raw)) {
    throw new ProtocolError(
      "INVALID_TIMESTAMP",
      "X-BAC-Timestamp must be a canonical non-negative integer millisecond string",
    );
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== raw) {
    throw new ProtocolError(
      "INVALID_TIMESTAMP",
      "X-BAC-Timestamp is outside safe integer millisecond range",
    );
  }
  return parsed;
}

export function validateTimestampWindow(
  timestampMs: number,
  nowMs: number,
  options?: {
    lastAcceptedTimestampMs?: number | null;
    maxClockSkewMs?: number;
  },
): void {
  assertNonNegativeSafeInt(timestampMs, "timestamp");
  assertNonNegativeSafeInt(nowMs, "nowMs");
  const maxSkew =
    options?.maxClockSkewMs === undefined ? MAX_CLOCK_SKEW_MS : options.maxClockSkewMs;
  assertNonNegativeSafeInt(maxSkew, "maxClockSkewMs");
  const lastAccepted = options?.lastAcceptedTimestampMs;
  if (lastAccepted !== undefined && lastAccepted !== null) {
    assertNonNegativeSafeInt(lastAccepted, "lastAcceptedTimestampMs");
  }
  if (Math.abs(nowMs - timestampMs) > maxSkew) {
    throw new ProtocolError(
      "TIMESTAMP_OUT_OF_WINDOW",
      `timestamp ${timestampMs} is outside ±${maxSkew}ms window of ${nowMs}`,
    );
  }
  if (lastAccepted !== undefined && lastAccepted !== null && timestampMs <= lastAccepted) {
    throw new ProtocolError(
      "TIMESTAMP_NOT_MONOTONIC",
      `timestamp ${timestampMs} must be strictly greater than last accepted timestamp ${lastAccepted}`,
    );
  }
}

export function validateBodySize(
  body: Uint8Array | string,
  maxBodyBytes: number = MAX_BODY_BYTES,
): Uint8Array {
  assertPositiveBodyLimit(maxBodyBytes);
  const bytes = toBytes(body);
  if (bytes.byteLength > maxBodyBytes) {
    throw new ProtocolError(
      "BODY_TOO_LARGE",
      `request body is ${bytes.byteLength} bytes, exceeding ${maxBodyBytes}-byte limit`,
    );
  }
  return bytes;
}

export interface CanonicalSigningParams {
  method: string;
  path: string;
  deviceId: string;
  timestampMs: number | string;
  body: Uint8Array | string;
}

export function buildCanonicalSigningString(params: CanonicalSigningParams): string {
  if (typeof params.method !== "string" || !METHOD_RE.test(params.method)) {
    throw new ProtocolError("INVALID_METHOD", "HTTP method must be uppercase ASCII letters");
  }
  if (!isValidRequestPath(params.path)) {
    throw new ProtocolError(
      "INVALID_PATH",
      "request path must start with '/' and contain only printable ASCII with no whitespace, query string, or fragment",
    );
  }
  if (!isValidDeviceId(params.deviceId)) {
    throw new ProtocolError("INVALID_DEVICE_ID", "X-BAC-Device must be 64 lowercase hex characters");
  }
  const timestampStr =
    typeof params.timestampMs === "number"
      ? (() => {
          if (!Number.isSafeInteger(params.timestampMs) || params.timestampMs < 0) {
            throw new ProtocolError(
              "INVALID_TIMESTAMP",
              "timestampMs must be a non-negative safe integer",
            );
          }
          return String(params.timestampMs);
        })()
      : (() => {
          parseTimestampMs(params.timestampMs);
          return params.timestampMs;
        })();

  const bodyHash = sha256Hex(params.body);
  return `${PROTOCOL_VERSION}\n${params.method}\n${params.path}\n${params.deviceId}\n${timestampStr}\n${bodyHash}`;
}

export function signCanonicalString(canonical: string, seed: Uint8Array): Uint8Array {
  const privKey = privateKeyObjectFromSeed(seed);
  return new Uint8Array(cryptoSign(null, Buffer.from(canonical, "utf8"), privKey));
}

export function verifyCanonicalSignature(
  canonical: string,
  signature: Uint8Array | string,
  publicKey: Uint8Array | string,
): boolean {
  const rawPub = normalizePublicKey(publicKey);
  const rawSig =
    typeof signature === "string"
      ? decodeSignature(signature)
      : (() => {
          if (!(signature instanceof Uint8Array) || signature.length !== ED25519_SIGNATURE_BYTES) {
            throw new ProtocolError(
              "INVALID_SIGNATURE_ENCODING",
              `Ed25519 signature must be ${ED25519_SIGNATURE_BYTES} bytes`,
            );
          }
          return signature;
        })();
  const pubKeyObj = publicKeyObjectFromRaw(rawPub);
  return cryptoVerify(null, Buffer.from(canonical, "utf8"), pubKeyObj, Buffer.from(rawSig));
}

export function signRequest(params: {
  method: string;
  path: string;
  body: Uint8Array | string;
  timestampMs: number;
  seed: Uint8Array;
  maxBodyBytes?: number;
}): SignedRequestResult {
  const maxBodyBytes = params.maxBodyBytes === undefined ? MAX_BODY_BYTES : params.maxBodyBytes;
  const bodyBytes = validateBodySize(params.body, maxBodyBytes);
  const kp = keypairFromSeed(params.seed);
  const canonical = buildCanonicalSigningString({
    method: params.method,
    path: params.path,
    deviceId: kp.deviceId,
    timestampMs: params.timestampMs,
    body: bodyBytes,
  });
  const signature = signCanonicalString(canonical, params.seed);
  const signatureBase64 = encodeSignature(signature);
  return {
    headers: {
      [HEADER_DEVICE]: kp.deviceId,
      [HEADER_TIMESTAMP]: String(params.timestampMs),
      [HEADER_SIGNATURE]: signatureBase64,
    },
    deviceId: kp.deviceId,
    fingerprint: kp.fingerprint,
    timestampMs: params.timestampMs,
    bodySha256Hex: sha256Hex(bodyBytes),
    canonical,
    signature,
    signatureBase64,
  };
}

export function getHeaderValue(headers: HeaderInput, name: string): string | undefined {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const val = headers.get(name);
    return val === null ? undefined : val;
  }
  const target = name.toLowerCase();
  let found: string | undefined;
  let count = 0;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (Array.isArray(v)) {
        for (const item of v) {
          if (typeof item !== "string") {
            return undefined;
          }
          found = item;
          count++;
        }
      } else if (typeof v === "string") {
        found = v;
        count++;
      } else if (v !== undefined) {
        return undefined;
      }
    }
  }
  return count === 1 ? found : undefined;
}

export function verifySignedRequest(params: VerifySignedRequestParams): VerifiedSignedRequest {
  if (!params || typeof params !== "object") {
    throw new ProtocolError("INVALID_SCHEMA", "verification params must be an object");
  }

  const maxBodyBytes = params.maxBodyBytes === undefined ? MAX_BODY_BYTES : params.maxBodyBytes;
  const bodyBytes = validateBodySize(params.body, maxBodyBytes);

  assertNonNegativeSafeInt(params.nowMs, "nowMs");
  const maxClockSkewMs =
    params.maxClockSkewMs === undefined ? MAX_CLOCK_SKEW_MS : params.maxClockSkewMs;
  assertNonNegativeSafeInt(maxClockSkewMs, "maxClockSkewMs");
  const lastAcceptedTimestampMs = params.lastAcceptedTimestampMs;
  if (lastAcceptedTimestampMs !== undefined && lastAcceptedTimestampMs !== null) {
    assertNonNegativeSafeInt(lastAcceptedTimestampMs, "lastAcceptedTimestampMs");
  }

  if (typeof params.method !== "string" || !METHOD_RE.test(params.method)) {
    throw new ProtocolError("INVALID_METHOD", "HTTP method must be uppercase ASCII letters");
  }
  if (!isValidRequestPath(params.path)) {
    throw new ProtocolError(
      "INVALID_PATH",
      "request path must start with '/' and contain only printable ASCII with no whitespace, query string, or fragment",
    );
  }

  const deviceId = getHeaderValue(params.headers, HEADER_DEVICE);
  if (!deviceId || !isValidDeviceId(deviceId)) {
    throw new ProtocolError(
      "INVALID_DEVICE_ID",
      `${HEADER_DEVICE} header is missing or not 64 lowercase hex characters`,
    );
  }

  const timestampHeader = getHeaderValue(params.headers, HEADER_TIMESTAMP);
  if (timestampHeader === undefined) {
    throw new ProtocolError("INVALID_TIMESTAMP", `${HEADER_TIMESTAMP} header is missing`);
  }
  const timestampMs = parseTimestampMs(timestampHeader);

  const signatureHeader = getHeaderValue(params.headers, HEADER_SIGNATURE);
  if (signatureHeader === undefined) {
    throw new ProtocolError("INVALID_SIGNATURE_ENCODING", `${HEADER_SIGNATURE} header is missing`);
  }
  const signatureBytes = decodeSignature(signatureHeader);

  const publicKeyBytes = normalizePublicKey(params.publicKey);
  const derivedDeviceId = deriveDeviceId(publicKeyBytes);
  if (derivedDeviceId !== deviceId) {
    throw new ProtocolError(
      "DEVICE_ID_MISMATCH",
      `${HEADER_DEVICE} does not match SHA-256 of Ed25519 public key`,
    );
  }

  // Validate clock-skew window before signature check, but check monotonicity
  // ONLY AFTER the Ed25519 signature verifies so unauthenticated callers cannot
  // probe a device's last accepted timestamp via distinct error codes.
  validateTimestampWindow(timestampMs, params.nowMs, { maxClockSkewMs });

  const canonical = buildCanonicalSigningString({
    method: params.method,
    path: params.path,
    deviceId,
    timestampMs,
    body: bodyBytes,
  });

  const ok = verifyCanonicalSignature(canonical, signatureBytes, publicKeyBytes);
  if (!ok) {
    throw new ProtocolError("INVALID_SIGNATURE", "Ed25519 signature verification failed");
  }

  if (
    lastAcceptedTimestampMs !== undefined &&
    lastAcceptedTimestampMs !== null &&
    timestampMs <= lastAcceptedTimestampMs
  ) {
    throw new ProtocolError(
      "TIMESTAMP_NOT_MONOTONIC",
      `timestamp ${timestampMs} must be strictly greater than last accepted timestamp ${lastAcceptedTimestampMs}`,
    );
  }

  return {
    deviceId,
    fingerprint: formatDeviceFingerprint(deviceId),
    timestampMs,
    bodySha256Hex: sha256Hex(bodyBytes),
    canonical,
    publicKey: publicKeyBytes,
    bodyBytes,
  };
}

export function tryVerifySignedRequest(
  params: VerifySignedRequestParams,
): TryVerifySignedRequestResult {
  try {
    return { ok: true, ...verifySignedRequest(params) };
  } catch (err) {
    if (err instanceof ProtocolError) {
      return { ok: false, code: err.code, message: err.message };
    }
    throw err;
  }
}
