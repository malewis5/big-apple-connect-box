export const PROTOCOL_VERSION = "bac-fleet-v1" as const;

export const PATH_ENROLL = "/v1/enroll" as const;
export const PATH_CHECKIN = "/v1/checkin" as const;

export const HEADER_DEVICE = "X-BAC-Device" as const;
export const HEADER_TIMESTAMP = "X-BAC-Timestamp" as const;
export const HEADER_SIGNATURE = "X-BAC-Signature" as const;
export const HEADER_USER_AGENT = "User-Agent" as const;

export const USER_AGENT_PREFIX = "bac-fleet-agent/" as const;

export const MAX_BODY_BYTES = 16 * 1024; // 16 KiB
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_CHECKIN_INTERVAL_S = 900; // 15 minutes
export const MIN_CHECKIN_INTERVAL_S = 60;
export const MAX_CHECKIN_INTERVAL_S = 86_400;

export const ED25519_SEED_BYTES = 32;
export const ED25519_PUBLIC_KEY_BYTES = 32;
export const ED25519_SIGNATURE_BYTES = 64;

export const DEVICE_ID_HEX_LENGTH = 64;
export const MAX_UNITS_PER_CHECKIN = 32;
export const MAX_EVENTS_PER_CHECKIN = 64;
export const MAX_BUILD_NUMBER = 2_147_483_647;
export const MAX_UINT32 = 4_294_967_295;
export const MIN_CPU_TEMP_MILLIC = -50_000;
export const MAX_CPU_TEMP_MILLIC = 150_000;

export const SLOTS = ["A", "B"] as const;
export type Slot = (typeof SLOTS)[number];

export const ENROLL_STATUSES = ["pending", "active"] as const;
export type EnrollStatus = (typeof ENROLL_STATUSES)[number];

export const UPDATE_STATES = [
  "idle",
  "offered",
  "downloading",
  "staged",
  "trial",
  "committed",
  "rolled_back",
  "inconclusive",
  "failed",
] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

export const AGENT_EVENT_STATES = [
  "downloading",
  "staged",
  "trial",
  "committed",
  "rolled_back",
  "inconclusive",
  "failed",
] as const;
export type AgentEventState = (typeof AGENT_EVENT_STATES)[number];

export const ATTEMPT_STATES = [
  "offered",
  "downloading",
  "staged",
  "trial",
  "committed",
  "rolled_back",
  "inconclusive",
  "failed",
  "expired",
] as const;
export type AttemptState = (typeof ATTEMPT_STATES)[number];

export const DIRECTIVE_ACTIONS = ["none", "update", "rollback"] as const;
export type DirectiveAction = (typeof DIRECTIVE_ACTIONS)[number];

export const PROTOCOL_ERROR_CODES = [
  "BODY_TOO_LARGE",
  "INVALID_METHOD",
  "INVALID_PATH",
  "INVALID_DEVICE_ID",
  "INVALID_TIMESTAMP",
  "TIMESTAMP_OUT_OF_WINDOW",
  "TIMESTAMP_NOT_MONOTONIC",
  "INVALID_PUBLIC_KEY",
  "DEVICE_ID_MISMATCH",
  "INVALID_SIGNATURE_ENCODING",
  "INVALID_SIGNATURE",
  "INVALID_JSON",
  "INVALID_SCHEMA",
] as const;
export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;

  constructor(code: ProtocolErrorCode, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

// Raspberry Pi firmware get_throttled bitmask (mailbox tag 0x00030046).
export const THROTTLED_UNDER_VOLTAGE_NOW = 0x00001;
export const THROTTLED_ARM_FREQ_CAPPED_NOW = 0x00002;
export const THROTTLED_CURRENTLY_THROTTLED = 0x00004;
export const THROTTLED_SOFT_TEMP_LIMIT_NOW = 0x00008;
export const THROTTLED_UNDER_VOLTAGE_OCCURRED = 0x10000;
export const THROTTLED_ARM_FREQ_CAPPED_OCCURRED = 0x20000;
export const THROTTLED_THROTTLING_OCCURRED = 0x40000;
export const THROTTLED_SOFT_TEMP_LIMIT_OCCURRED = 0x80000;

export interface DecodedThrottledFlags {
  underVoltageNow: boolean;
  armFreqCappedNow: boolean;
  currentlyThrottled: boolean;
  softTempLimitNow: boolean;
  underVoltageOccurred: boolean;
  armFreqCappedOccurred: boolean;
  throttlingOccurred: boolean;
  softTempLimitOccurred: boolean;
}

export function decodeThrottledFlags(flags: number): DecodedThrottledFlags {
  return {
    underVoltageNow: (flags & THROTTLED_UNDER_VOLTAGE_NOW) !== 0,
    armFreqCappedNow: (flags & THROTTLED_ARM_FREQ_CAPPED_NOW) !== 0,
    currentlyThrottled: (flags & THROTTLED_CURRENTLY_THROTTLED) !== 0,
    softTempLimitNow: (flags & THROTTLED_SOFT_TEMP_LIMIT_NOW) !== 0,
    underVoltageOccurred: (flags & THROTTLED_UNDER_VOLTAGE_OCCURRED) !== 0,
    armFreqCappedOccurred: (flags & THROTTLED_ARM_FREQ_CAPPED_OCCURRED) !== 0,
    throttlingOccurred: (flags & THROTTLED_THROTTLING_OCCURRED) !== 0,
    softTempLimitOccurred: (flags & THROTTLED_SOFT_TEMP_LIMIT_OCCURRED) !== 0,
  };
}

const USER_AGENT_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export function formatUserAgent(version: string): string {
  if (!USER_AGENT_VERSION_RE.test(version)) {
    throw new Error(`invalid fleet-agent version for User-Agent: ${JSON.stringify(version)}`);
  }
  return `${USER_AGENT_PREFIX}${version}`;
}

export function isValidUserAgent(value: string): boolean {
  if (!value.startsWith(USER_AGENT_PREFIX)) {
    return false;
  }
  return USER_AGENT_VERSION_RE.test(value.slice(USER_AGENT_PREFIX.length));
}
