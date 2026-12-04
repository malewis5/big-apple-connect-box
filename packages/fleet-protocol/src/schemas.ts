import { z } from "zod";

import {
  AGENT_EVENT_STATES,
  DIRECTIVE_ACTIONS,
  ENROLL_STATUSES,
  MAX_BODY_BYTES,
  MAX_BUILD_NUMBER,
  MAX_CHECKIN_INTERVAL_S,
  MAX_CPU_TEMP_MILLIC,
  MAX_EVENTS_PER_CHECKIN,
  MAX_UINT32,
  MAX_UNITS_PER_CHECKIN,
  MIN_CHECKIN_INTERVAL_S,
  MIN_CPU_TEMP_MILLIC,
  PATH_CHECKIN,
  PATH_ENROLL,
  ProtocolError,
  SLOTS,
  UPDATE_STATES,
} from "./constants.js";
import {
  decodePublicKey,
  formatDeviceFingerprint,
  isValidDeviceId,
  isValidFingerprint,
  validateBodySize,
  verifySignedRequest,
  type HeaderInput,
  type VerifiedSignedRequest,
} from "./crypto.js";

const BOARD_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CLOCK_HHMM_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const EVENT_REASON_RE = /^[a-z0-9_]{1,64}$/;
const PRINTABLE_ASCII_NO_WS_RE = /^[\x21-\x7e]+$/;

const nonNegativeSafeInt = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const positiveSafeInt = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const buildNumberSchema = z.number().int().min(1).max(MAX_BUILD_NUMBER);

const boardSchema = z.string().regex(BOARD_RE, "board must match ^[a-z0-9][a-z0-9._-]{0,63}$");
const nonEmptyText = (maxLen: number) =>
  z
    .string()
    .min(1)
    .max(maxLen)
    .refine((v) => v.trim().length > 0 && !/[\r\n\0]/.test(v), "must be non-empty single-line text");

const publicKeyBase64Schema = z.string().refine((value) => {
  try {
    decodePublicKey(value);
    return true;
  } catch {
    return false;
  }
}, "must be canonical standard base64 of a 32-byte Ed25519 public key");

const deviceIdSchema = z
  .string()
  .refine(isValidDeviceId, "must be a 64-character lowercase hex device id");

const fingerprintSchema = z
  .string()
  .refine(isValidFingerprint, "must match XXXX-XXXX-XXXX-XXXX uppercase hex format");

const httpsUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    if (value !== value.trim() || !PRINTABLE_ASCII_NO_WS_RE.test(value)) {
      return false;
    }
    try {
      const u = new URL(value);
      return u.protocol === "https:" && u.hostname.length > 0;
    } catch {
      return false;
    }
  }, "must be a valid https:// URL");

export const enrollRequestSchema = z.strictObject({
  public_key: publicKeyBase64Schema,
  board: boardSchema,
  build: buildNumberSchema,
  version: nonEmptyText(128).optional(),
});
export type EnrollRequest = z.infer<typeof enrollRequestSchema>;

export const enrollResponseSchema = z
  .object({
    device_id: deviceIdSchema,
    fingerprint: fingerprintSchema,
    status: z.enum(ENROLL_STATUSES),
    retry_after_s: z.number().int().min(1).max(MAX_CHECKIN_INTERVAL_S).optional(),
  })
  .superRefine((val, ctx) => {
    if (!isValidDeviceId(val.device_id) || !isValidFingerprint(val.fingerprint)) {
      return;
    }
    if (formatDeviceFingerprint(val.device_id) !== val.fingerprint) {
      ctx.addIssue({
        code: "custom",
        path: ["fingerprint"],
        message: "fingerprint does not match device_id",
      });
    }
  });
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;

export const healthSnapshotSchema = z.strictObject({
  uptime_s: nonNegativeSafeInt,
  data_free_bytes: nonNegativeSafeInt,
  data_total_bytes: nonNegativeSafeInt.nullable().optional(),
  mem_available_bytes: nonNegativeSafeInt,
  mem_total_bytes: nonNegativeSafeInt.nullable().optional(),
  cpu_temp_millic: z.number().int().min(MIN_CPU_TEMP_MILLIC).max(MAX_CPU_TEMP_MILLIC).nullable(),
  throttled_flags: z.number().int().min(0).max(MAX_UINT32).nullable(),
});
export type HealthSnapshot = z.infer<typeof healthSnapshotSchema>;

export const unitStatusSchema = z.strictObject({
  name: nonEmptyText(128),
  active_state: nonEmptyText(32),
  sub_state: nonEmptyText(32).nullable().optional(),
  last_ran_at_ms: nonNegativeSafeInt.nullable(),
  program_failed: z.boolean(),
});
export type UnitStatus = z.infer<typeof unitStatusSchema>;

export const updateEventSchema = z.strictObject({
  id: nonEmptyText(64),
  attempt_id: nonEmptyText(64),
  state: z.enum(AGENT_EVENT_STATES),
  timestamp_ms: nonNegativeSafeInt,
  build: buildNumberSchema,
  reason: z
    .string()
    .regex(EVENT_REASON_RE, "reason must match ^[a-z0-9_]{1,64}$")
    .nullable()
    .optional(),
});
export type UpdateEvent = z.infer<typeof updateEventSchema>;

export const checkinRequestSchema = z.strictObject({
  board: boardSchema,
  build: buildNumberSchema,
  version: nonEmptyText(128),
  active_slot: z.enum(SLOTS),
  slot_committed: z.boolean(),
  committed_floor: buildNumberSchema,
  update_state: z.enum(UPDATE_STATES),
  attempt_id: nonEmptyText(64).nullable().optional(),
  spare_build: buildNumberSchema.nullable().optional(),
  health: healthSnapshotSchema,
  units: z.array(unitStatusSchema).max(MAX_UNITS_PER_CHECKIN),
  events: z.array(updateEventSchema).max(MAX_EVENTS_PER_CHECKIN),
});
export type CheckinRequest = z.infer<typeof checkinRequestSchema>;

export const rebootWindowUtcSchema = z.object({
  start: z.string().regex(CLOCK_HHMM_RE, "start must be HH:MM (00:00-23:59)"),
  end: z.string().regex(CLOCK_HHMM_RE, "end must be HH:MM (00:00-23:59)"),
});
export type RebootWindowUtc = z.infer<typeof rebootWindowUtcSchema>;

export const releaseOfferSchema = z.object({
  build: buildNumberSchema,
  version: nonEmptyText(128),
  url: httpsUrlSchema,
  size_bytes: positiveSafeInt,
});
export type ReleaseOffer = z.infer<typeof releaseOfferSchema>;

export const noneDirectiveSchema = z.object({
  action: z.literal(DIRECTIVE_ACTIONS[0]),
});
export type NoneDirective = z.infer<typeof noneDirectiveSchema>;

export const updateDirectiveSchema = z.object({
  action: z.literal(DIRECTIVE_ACTIONS[1]),
  attempt_id: nonEmptyText(64),
  release: releaseOfferSchema,
  reboot_window_utc: rebootWindowUtcSchema.nullable().optional(),
});
export type UpdateDirective = z.infer<typeof updateDirectiveSchema>;

export const rollbackDirectiveSchema = z.object({
  action: z.literal(DIRECTIVE_ACTIONS[2]),
  attempt_id: nonEmptyText(64),
  release: releaseOfferSchema,
  reboot_window_utc: rebootWindowUtcSchema.nullable().optional(),
  prefer_spare_slot: z.boolean().optional(),
});
export type RollbackDirective = z.infer<typeof rollbackDirectiveSchema>;

const knownDirectiveSchema = z.discriminatedUnion("action", [
  noneDirectiveSchema,
  updateDirectiveSchema,
  rollbackDirectiveSchema,
]);

const unknownDirectiveSchema = z
  .object({
    action: z
      .string()
      .refine(
        (value) =>
          value.trim().length > 0 && !(DIRECTIVE_ACTIONS as readonly string[]).includes(value),
        "expected unrecognized non-empty directive action",
      ),
  })
  .transform((): NoneDirective => ({ action: "none" }));

export const directiveSchema = z.union([knownDirectiveSchema, unknownDirectiveSchema]);
export type Directive = z.infer<typeof directiveSchema>;

export const checkinResponseSchema = z.object({
  checkin_interval_s: z.number().int().min(MIN_CHECKIN_INTERVAL_S).max(MAX_CHECKIN_INTERVAL_S),
  directive: directiveSchema,
});
export type CheckinResponse = z.infer<typeof checkinResponseSchema>;

function parseJsonWithSizeLimit(body: Uint8Array | string, maxBodyBytes: number): unknown {
  const bytes = validateBodySize(body, maxBodyBytes);
  const text = Buffer.from(bytes).toString("utf8");
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ProtocolError(
      "INVALID_JSON",
      `failed to parse JSON body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseWithSchema<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const summary = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ProtocolError("INVALID_SCHEMA", summary);
  }
  return parsed.data;
}

export function parseEnrollRequestJson(
  body: Uint8Array | string,
  maxBodyBytes: number = MAX_BODY_BYTES,
): EnrollRequest {
  return parseWithSchema(enrollRequestSchema, parseJsonWithSizeLimit(body, maxBodyBytes));
}

export function parseEnrollResponseJson(
  body: Uint8Array | string,
  maxBodyBytes: number = MAX_BODY_BYTES,
): EnrollResponse {
  return parseWithSchema(enrollResponseSchema, parseJsonWithSizeLimit(body, maxBodyBytes));
}

export function parseCheckinRequestJson(
  body: Uint8Array | string,
  maxBodyBytes: number = MAX_BODY_BYTES,
): CheckinRequest {
  return parseWithSchema(checkinRequestSchema, parseJsonWithSizeLimit(body, maxBodyBytes));
}

export function parseCheckinResponseJson(
  body: Uint8Array | string,
  maxBodyBytes: number = MAX_BODY_BYTES,
): CheckinResponse {
  return parseWithSchema(checkinResponseSchema, parseJsonWithSizeLimit(body, maxBodyBytes));
}

export interface VerifiedEnrollRequest extends VerifiedSignedRequest {
  payload: EnrollRequest;
}

export function verifyEnrollRequest(params: {
  method?: string;
  path?: string;
  headers: HeaderInput;
  body: Uint8Array | string;
  nowMs: number;
  maxClockSkewMs?: number;
  maxBodyBytes?: number;
}): VerifiedEnrollRequest {
  const maxBodyBytes = params.maxBodyBytes === undefined ? MAX_BODY_BYTES : params.maxBodyBytes;
  const payload = parseEnrollRequestJson(params.body, maxBodyBytes);
  const verified = verifySignedRequest({
    method: params.method ?? "POST",
    path: params.path ?? PATH_ENROLL,
    headers: params.headers,
    body: params.body,
    publicKey: payload.public_key,
    nowMs: params.nowMs,
    maxClockSkewMs: params.maxClockSkewMs,
    maxBodyBytes,
  });
  return { ...verified, payload };
}

export interface VerifiedCheckinRequest extends VerifiedSignedRequest {
  payload: CheckinRequest;
}

export function verifyCheckinRequest(params: {
  method?: string;
  path?: string;
  headers: HeaderInput;
  body: Uint8Array | string;
  publicKey: Uint8Array | string;
  nowMs: number;
  lastAcceptedTimestampMs?: number | null;
  maxClockSkewMs?: number;
  maxBodyBytes?: number;
}): VerifiedCheckinRequest {
  const maxBodyBytes = params.maxBodyBytes === undefined ? MAX_BODY_BYTES : params.maxBodyBytes;
  const verified = verifySignedRequest({
    method: params.method ?? "POST",
    path: params.path ?? PATH_CHECKIN,
    headers: params.headers,
    body: params.body,
    publicKey: params.publicKey,
    nowMs: params.nowMs,
    lastAcceptedTimestampMs: params.lastAcceptedTimestampMs,
    maxClockSkewMs: params.maxClockSkewMs,
    maxBodyBytes,
  });
  const payload = parseCheckinRequestJson(verified.bodyBytes, maxBodyBytes);
  return { ...verified, payload };
}
