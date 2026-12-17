import type { ProvisionBoxInput } from "./model.ts";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_SCANS_PER_BATCH = 50;
export const MAX_ROUNDS_PER_BATCH = 500;
export const DEFAULT_WINDOW_DAYS = 7;
export const MAX_WINDOW_DAYS = 30;
export const MAX_LINK_SPEED_MBPS = 1_000_000;

const BOX_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const ISP_SLUG_RE = /^[a-z0-9_-]{1,32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VIEW_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function assertCleanString(v: string, field: string, ctx: string) {
  if (v.includes("\0")) {
    throw new ValidationError(`${ctx}.${field} must not contain NUL bytes`);
  }
}

function reqString(
  obj: Record<string, unknown>,
  field: string,
  maxLen: number,
  ctx: string,
): string {
  const v = obj[field];
  if (typeof v !== "string" || v.length === 0 || v.length > maxLen) {
    throw new ValidationError(
      `${ctx}.${field} must be a non-empty string (max ${maxLen} chars)`,
    );
  }
  assertCleanString(v, field, ctx);
  return v;
}

function optString(
  obj: Record<string, unknown>,
  field: string,
  maxLen: number,
  ctx: string,
): string | null {
  const v = obj[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v.length > maxLen) {
    throw new ValidationError(
      `${ctx}.${field} must be a string (max ${maxLen} chars) or null`,
    );
  }
  assertCleanString(v, field, ctx);
  return v.length === 0 ? null : v;
}

export function isValidViewToken(token: string): boolean {
  return VIEW_TOKEN_RE.test(token);
}

export function parseDaysParam(raw: string | null): number {
  if (raw === null || raw === "") return DEFAULT_WINDOW_DAYS;
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError(
      `days must be an integer between 1 and ${MAX_WINDOW_DAYS}`,
    );
  }
  const n = Number(raw);
  if (n < 1 || n > MAX_WINDOW_DAYS) {
    throw new ValidationError(
      `days must be an integer between 1 and ${MAX_WINDOW_DAYS}`,
    );
  }
  return n;
}

export function parseProvisionBox(body: unknown): ProvisionBoxInput {
  if (!isPlainObject(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  const box_id = reqString(body, "box_id", 64, "body");
  if (!BOX_ID_RE.test(box_id)) {
    throw new ValidationError(
      "body.box_id must be 4-64 chars of letters, numbers, '-' or '_'",
    );
  }
  const ingest_token_hash = reqString(body, "ingest_token_hash", 64, "body");
  if (!SHA256_HEX_RE.test(ingest_token_hash)) {
    throw new ValidationError(
      "body.ingest_token_hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  // A newly registered box must never work as an anonymous report.
  const claim_key_hash = reqString(body, "claim_key_hash", 64, "body");
  if (!SHA256_HEX_RE.test(claim_key_hash) || ingest_token_hash === claim_key_hash) {
    throw new ValidationError("A separate SHA-256 claim key hash is required");
  }
  if (body.view_token_hash != null || Object.keys(body).some((k) =>
    !["box_id", "ingest_token_hash", "claim_key_hash", "view_token_hash", "development", "isp"].includes(k))) {
    throw new ValidationError("Unexpected box registration field");
  }
  const development = optString(body, "development", 120, "body");
  const isp = optString(body, "isp", 32, "body");
  if (isp !== null && !ISP_SLUG_RE.test(isp)) {
    throw new ValidationError(
      "body.isp must be 1-32 lowercase letters, numbers, '-' or '_'",
    );
  }

  return { box_id, ingest_token_hash, claim_key_hash, view_token_hash: null, development, isp };
}

// Each parser constructs a fresh allowlisted value. Errors identify the schema
// path, never an untrusted field name or its contents.
type Parser<T> = (value: unknown, path: string) => T;
function invalid(path: string): never {
  throw new ValidationError(`Invalid ${path}`);
}

function object<T extends Record<string, Parser<unknown>>>(fields: T) {
  return (value: unknown, path: string) => {
    if (
      !isPlainObject(value) ||
      Object.keys(value).some((k) => !Object.hasOwn(fields, k))
    ) {
      invalid(path);
    }
    const result: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
      result[key] = parse(value[key], `${path}.${key}`);
    }
    return result as { [K in keyof T]: ReturnType<T[K]> };
  };
}

function list<T>(parse: Parser<T>, max: number, optional = false): Parser<T[]> {
  return (value, path) => {
    if (optional && value === undefined) return [];
    if (!Array.isArray(value) || value.length > max) invalid(path);
    return value.map((item, i) => parse(item, `${path}[${i}]`));
  };
}

function nullable<T>(parse: Parser<T>): Parser<T | null> {
  return (v, path) => (v === null ? null : parse(v, path));
}
function word<const T extends string>(...values: T[]): Parser<T> {
  return (v, path) => values.find((w) => w === v) ?? invalid(path);
}
function pattern(re: RegExp): Parser<string> {
  return (v, path) => (typeof v === "string" && re.test(v) ? v : invalid(path));
}
function integer(min = 0, max = Number.MAX_SAFE_INTEGER): Parser<number> {
  return (v, path) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max
      ? v
      : invalid(path);
}
const uint = integer();
const bool: Parser<boolean> = (v, path) =>
  typeof v === "boolean" ? v : invalid(path);
const metric = nullable<number>((v, path) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : invalid(path),
);
const timestamp: Parser<string> = (v, path) => {
  if (typeof v !== "string") invalid(path);
  const ms = Date.parse(v);
  return ms >= 0 &&
    ms <= Date.UTC(2100, 0, 1) &&
    new Date(ms).toISOString() === v
    ? v
    : invalid(path);
};
const version = pattern(
  /^(?:dev|[0-9a-f]{12}(?:\+dirty)?|v?\d{1,6}\.\d{1,6}\.\d{1,6})$/,
);
const status = word("ok", "absent", "unavailable", "read_error", "ambiguous");
const speed = nullable(integer(0, MAX_LINK_SPEED_MBPS));
const parent = {
  boot_id: pattern(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  ),
  uptime_us: uint,
  clock_synchronized: bool,
  version,
  duration_us: uint,
  network: nullable(
    object({
      offset_us: uint,
      interface_status: status,
      link_status: status,
      carrier: nullable(bool),
      oper_state: nullable(
        word(
          "up",
          "down",
          "dormant",
          "lowerlayerdown",
          "notpresent",
          "testing",
          "unknown",
        ),
      ),
      speed_mbps: speed,
      duplex: nullable(word("full", "half", "unknown")),
      carrier_changes: nullable(uint),
      mtu: nullable(uint),
      counters_status: status,
      rx_errors: nullable(uint),
      tx_errors: nullable(uint),
      rx_dropped: nullable(uint),
      tx_dropped: nullable(uint),
      rx_crc_errors: nullable(uint),
      address_status: status,
      route_status: status,
      route_on_wired: nullable(bool),
      has_gateway: nullable(bool),
    }),
  ),
};
const probe = {
  target: word("router", "1.1.1.1", "8.8.8.8"),
  seq: integer(1, 600),
  offset_us: uint,
  outcome: word("reply", "timeout", "send_error", "socket_error", "unknown"),
  error: nullable(
    word("network_unreachable", "host_unreachable", "permission", "other"),
  ),
  rtt_us: nullable(uint),
};
const round = object({
  ...parent,
  at: timestamp,
  probe_count: integer(1, 32),
  probe_interval_us: uint,
  probe_timeout_us: uint,
  probes: list(object(probe), 32),
  // Rounds collected before HTTPS checks were added omit this array.
  https_checks: list(
    object({
      target: word("cloudflare", "google"),
      offset_us: uint,
      duration_us: uint,
      dns_us: nullable(uint),
      tcp_us: nullable(uint),
      tls_us: nullable(uint),
      ttfb_us: nullable(uint),
      status: nullable(integer(100, 599)),
      failure_stage: nullable(word("dns", "tcp", "tls", "http", "status")),
      timed_out: bool,
    }),
    2,
    true,
  ),
  lookups: list(
    object({
      name: word("cloudflare.com", "google.com"),
      offset_us: uint,
      duration_us: uint,
      outcome: word(
        "resolved",
        "no_addresses",
        "not_found",
        "timeout",
        "temporary",
        "error",
        "unknown",
      ),
      address_count: nullable(uint),
    }),
    8,
  ),
});
const scan = object({
  ...parent,
  started_at: timestamp,
  completed_at: timestamp,
  passed: bool,
  download_throughput: metric,
  download_latency: metric,
  download_retransmission: metric,
  upload_throughput: metric,
  upload_latency: metric,
  link_type: nullable(word("ethernet", "wifi", "other")),
  link_speed_mbps: speed,
  phases: list(
    object({
      direction: word("download", "upload"),
      outcome: word(
        "complete",
        "short",
        "start_error",
        "not_started",
        "unknown",
      ),
      start_offset_us: uint,
      setup_end_offset_us: nullable(uint),
      end_offset_us: nullable(uint),
      elapsed_us: nullable(uint),
      sample_count: uint,
      truncated: bool,
    }),
    2,
  ),
  latency: list(
    object({
      ...probe,
      phase: word("before", "download", "between", "upload", "after"),
    }),
    600,
  ),
});
const batch = object({
  schema: (v: unknown, path: string): 1 => (v === 1 ? 1 : invalid(path)),
  app_version: version,
  rounds: list(round, MAX_ROUNDS_PER_BATCH, true),
  scans: list(scan, MAX_SCANS_PER_BATCH, true),
});

function checkProbes(
  probes: ReturnType<typeof round>["probes"],
  count: number,
) {
  const seen = new Set<string>();
  for (const p of probes) {
    const key = `${p.target}:${p.seq}`;
    if (
      seen.has(key) ||
      p.seq > count ||
      (p.outcome !== "reply" && p.rtt_us !== null) ||
      (p.error !== null &&
        p.outcome !== "send_error" &&
        p.outcome !== "socket_error")
    )
      invalid("probe");
    seen.add(key);
  }
}

export function parseIngestBatch(body: unknown) {
  const parsed = batch(body, "body");
  for (const r of parsed.rounds) {
    checkProbes(r.probes, r.probe_count);
    const seen = new Set<string>();
    for (const check of r.https_checks) {
      const { target, status, failure_stage, timed_out, duration_us } = check;
      if (seen.has(target)) invalid("https_checks.target");
      seen.add(target);
      for (const us of [check.dns_us, check.tcp_us, check.tls_us, check.ttfb_us])
        if (us !== null && us > duration_us) invalid("https_checks.duration_us");
      if (status === null) {
        if (failure_stage === null || failure_stage === "status")
          invalid("https_checks.failure_stage");
      } else if (
        timed_out || failure_stage !== (status === 204 ? null : "status")
      ) {
        invalid("https_checks.status");
      }
    }
  }
  for (const s of parsed.scans) {
    checkProbes(s.latency, 600);
    if (new Set(s.phases.map((p) => p.direction)).size !== s.phases.length)
      invalid("phases");
    for (const p of s.phases) {
      const setup = p.setup_end_offset_us;
      if (setup !== null && setup < p.start_offset_us) invalid("phase setup");
      if (
        p.end_offset_us !== null &&
        p.end_offset_us < (setup ?? p.start_offset_us)
      )
        invalid("phase end");
    }
  }
  return parsed;
}
