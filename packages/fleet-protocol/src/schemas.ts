import { z } from "zod";

export const CONTENT_TYPE_JOSE = "application/jose";
export const MAX_BODY_BYTES = 16 * 1024;
export const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MIN_CHECKIN_INTERVAL_S = 60;
export const DEFAULT_CHECKIN_INTERVAL_S = 900;
export const MAX_CHECKIN_INTERVAL_S = 3600;
export const MAX_INT32 = 2_147_483_647;
export const PATH_ENROLL = "/v1/enroll";
export const PATH_CHECKIN = "/v1/checkin";

const boardRe = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const reasonRe = /^[a-z0-9_]{1,64}$/;
const clockHHMMRe = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const deviceIdRe = /^[0-9a-f]{64}$/;
const fingerprintRe = /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/;
const pubKeyB64Re = /^[A-Za-z0-9+/]{43}=$/;

const nonEmptyLine = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((s) => s.trim().length > 0 && !/[\r\n\0]/.test(s), "single-line non-empty text");

export const slotSchema = z.enum(["A", "B"]);
export const enrollStatusSchema = z.enum(["pending", "active", "rejected"]);
export const updateStateSchema = z.enum(["idle", "downloading", "staged", "trial"]);
export const attemptEventStateSchema = z.enum([
  "downloading",
  "staged",
  "trial",
  "committed",
  "rolled_back",
  "inconclusive",
  "failed",
]);
export const directiveActionSchema = z.enum(["none", "update", "rollback"]);

export const enrollRequestSchema = z
  .object({
    public_key: z.string().regex(pubKeyB64Re, "canonical base64 of 32-byte Ed25519 key"),
    board: z.string().regex(boardRe),
    build: z.number().int().min(1).max(MAX_INT32),
    version: nonEmptyLine(128).optional(),
  })
  .strict();

export const enrollResponseSchema = z.object({
  device_id: z.string().regex(deviceIdRe),
  fingerprint: z.string().regex(fingerprintRe),
  status: enrollStatusSchema,
  retry_after_s: z.number().int().min(1).max(MAX_INT32).optional(),
});

export const healthSnapshotSchema = z
  .object({
    uptime_s: z.number().int().min(0),
    data_free_bytes: z.number().int().min(0),
    mem_available_bytes: z.number().int().min(0),
    cpu_temp_millic: z.number().int().nullable().optional(),
    throttled_flags: z.number().int().min(0).max(0xffffffff).nullable().optional(),
  })
  .strict();

export const unitStatusSchema = z
  .object({
    name: nonEmptyLine(128),
    active_state: nonEmptyLine(32),
    last_ran_at_ms: z.number().int().min(0).nullable().optional(),
    program_failed: z.boolean(),
  })
  .strict();

export const attemptEventSchema = z
  .object({
    attempt_id: nonEmptyLine(64),
    state: attemptEventStateSchema,
    timestamp_ms: z.number().int().min(0),
    build: z.number().int().min(1).max(MAX_INT32),
    reason: z.string().regex(reasonRe).optional(),
  })
  .strict();

export const checkinRequestSchema = z
  .object({
    board: z.string().regex(boardRe),
    build: z.number().int().min(1).max(MAX_INT32),
    version: nonEmptyLine(128),
    active_slot: slotSchema,
    slot_committed: z.boolean(),
    committed_floor: z.number().int().min(0).max(MAX_INT32),
    update_state: updateStateSchema,
    attempt_id: nonEmptyLine(64).optional(),
    spare_build: z.number().int().min(1).max(MAX_INT32).optional(),
    health: healthSnapshotSchema,
    units: z.array(unitStatusSchema).max(32),
    attempt_event: attemptEventSchema.optional(),
  })
  .strict();

export const rebootWindowUtcSchema = z.object({
  start: z.string().regex(clockHHMMRe),
  end: z.string().regex(clockHHMMRe),
});

export const releaseOfferSchema = z.object({
  build: z.number().int().min(1).max(MAX_INT32),
  version: nonEmptyLine(128),
  url: z.url().refine((u) => u.startsWith("https://"), "must be https://"),
  size_bytes: z.number().int().min(1),
});

export const directiveSchema = z.object({
  action: directiveActionSchema,
  attempt_id: nonEmptyLine(64).optional(),
  release: releaseOfferSchema.optional(),
  reboot_window_utc: rebootWindowUtcSchema.optional(),
});

export const checkinResponseSchema = z.object({
  checkin_interval_s: z.number().int().min(MIN_CHECKIN_INTERVAL_S).max(MAX_CHECKIN_INTERVAL_S),
  directive: directiveSchema,
});

export function clampCheckinIntervalS(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_CHECKIN_INTERVAL_S;
  const n = Math.trunc(value);
  if (n < MIN_CHECKIN_INTERVAL_S) return MIN_CHECKIN_INTERVAL_S;
  if (n > MAX_CHECKIN_INTERVAL_S) return MAX_CHECKIN_INTERVAL_S;
  return n;
}

export type EnrollRequest = z.infer<typeof enrollRequestSchema>;
export type EnrollResponse = z.infer<typeof enrollResponseSchema>;
export type HealthSnapshot = z.infer<typeof healthSnapshotSchema>;
export type UnitStatus = z.infer<typeof unitStatusSchema>;
export type AttemptEvent = z.infer<typeof attemptEventSchema>;
export type CheckinRequest = z.infer<typeof checkinRequestSchema>;
export type CheckinResponse = z.infer<typeof checkinResponseSchema>;
export type Directive = z.infer<typeof directiveSchema>;
