import type {
  DnsLookupRecord,
  DnsTarget,
  IngestBatch,
  LinkType,
  PingRecord,
  PingTarget,
  ProvisionBoxInput,
  ScanRecord,
} from "./model.ts";

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export const MAX_BODY_BYTES = 512 * 1024;
export const MAX_SCANS_PER_BATCH = 50;
export const MAX_PINGS_PER_BATCH = 1500;
export const MAX_DNS_PER_BATCH = 1000;
export const DEFAULT_WINDOW_DAYS = 7;
export const MAX_WINDOW_DAYS = 30;
export const MAX_LINK_SPEED_MBPS = 1_000_000;

const BOX_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const ISP_SLUG_RE = /^[a-z0-9_-]{1,32}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VIEW_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const MIN_TIMESTAMP_MS = Date.UTC(1970, 0, 1);
const MAX_TIMESTAMP_MS = Date.UTC(2100, 0, 1);

const PING_TARGETS = new Set<PingTarget>(["router", "1.1.1.1", "8.8.8.8"]);
const DNS_TARGETS = new Set<DnsTarget>(["cloudflare.com", "google.com"]);
const LINK_TYPES = new Set<LinkType>(["ethernet", "wifi", "other"]);

/**
 * Local-only or free-text keys that must never enter the cloud database.
 * Measurement tables intentionally contain no free-text error/output fields,
 * no household/server IP addresses, no M-Lab UUIDs, and no interface names.
 */
const FORBIDDEN_KEYS = new Set([
  "client_ip",
  "clientip",
  "download_uuid",
  "downloaduuid",
  "upload_uuid",
  "uploaduuid",
  "server_ip",
  "serverip",
  "server_fqdn",
  "serverfqdn",
  "interface",
  "nameservers",
  "error",
  "output",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rejectForbiddenKeys(obj: Record<string, unknown>, context: string) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key.toLowerCase())) {
      throw new ValidationError(
        `${context}: field "${key}" is forbidden (local-only / free-text data must not be uploaded)`,
      );
    }
  }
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

function reqTimestamp(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): string {
  const v = reqString(obj, field, 64, ctx);
  if (!ISO_TIMESTAMP_RE.test(v)) {
    throw new ValidationError(
      `${ctx}.${field} must be an ISO-8601 timestamp with timezone`,
    );
  }
  const ms = Date.parse(v);
  if (!Number.isFinite(ms) || ms < MIN_TIMESTAMP_MS || ms > MAX_TIMESTAMP_MS) {
    throw new ValidationError(`${ctx}.${field} is out of valid timestamp range`);
  }
  return new Date(ms).toISOString();
}

function reqBool(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): boolean {
  const v = obj[field];
  if (typeof v !== "boolean") {
    throw new ValidationError(`${ctx}.${field} must be a boolean`);
  }
  return v;
}

function reqNonNegativeNumber(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): number {
  const v = obj[field];
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ValidationError(
      `${ctx}.${field} must be a non-negative finite number`,
    );
  }
  return v;
}

function optNonNegativeNumber(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): number | null {
  const v = obj[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
    throw new ValidationError(
      `${ctx}.${field} must be a non-negative finite number or null`,
    );
  }
  return v;
}

function optBoundedInt(
  obj: Record<string, unknown>,
  field: string,
  maxVal: number,
  ctx: string,
): number | null {
  const v = obj[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > maxVal) {
    throw new ValidationError(
      `${ctx}.${field} must be an integer between 0 and ${maxVal}, or null`,
    );
  }
  return v;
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
  const view_token_hash = reqString(body, "view_token_hash", 64, "body");
  if (!SHA256_HEX_RE.test(view_token_hash)) {
    throw new ValidationError(
      "body.view_token_hash must be a 64-character lowercase SHA-256 hex digest",
    );
  }
  if (ingest_token_hash === view_token_hash) {
    throw new ValidationError(
      "body.ingest_token_hash and body.view_token_hash must be distinct",
    );
  }
  const development = optString(body, "development", 120, "body");
  const isp = optString(body, "isp", 32, "body");
  if (isp !== null && !ISP_SLUG_RE.test(isp)) {
    throw new ValidationError(
      "body.isp must be 1-32 lowercase letters, numbers, '-' or '_'",
    );
  }

  return { box_id, ingest_token_hash, view_token_hash, development, isp };
}

function parseScan(raw: unknown, index: number): ScanRecord {
  const ctx = `scans[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ValidationError(`${ctx} must be an object`);
  }
  rejectForbiddenKeys(raw, ctx);
  const started_at = reqTimestamp(raw, "started_at", ctx);
  const completed_at = reqTimestamp(raw, "completed_at", ctx);
  if (Date.parse(completed_at) < Date.parse(started_at)) {
    throw new ValidationError(`${ctx}.completed_at must be >= started_at`);
  }
  const linkTypeRaw = optString(raw, "link_type", 16, ctx);
  if (linkTypeRaw !== null && !LINK_TYPES.has(linkTypeRaw as LinkType)) {
    throw new ValidationError(
      `${ctx}.link_type must be one of "ethernet", "wifi", "other", or null`,
    );
  }
  return {
    started_at,
    completed_at,
    version: reqString(raw, "version", 64, ctx),
    passed: reqBool(raw, "passed", ctx),
    download_throughput: optNonNegativeNumber(raw, "download_throughput", ctx),
    download_latency: optNonNegativeNumber(raw, "download_latency", ctx),
    download_retransmission: optNonNegativeNumber(
      raw,
      "download_retransmission",
      ctx,
    ),
    upload_throughput: optNonNegativeNumber(raw, "upload_throughput", ctx),
    upload_latency: optNonNegativeNumber(raw, "upload_latency", ctx),
    link_type: linkTypeRaw as LinkType | null,
    link_speed_mbps: optBoundedInt(
      raw,
      "link_speed_mbps",
      MAX_LINK_SPEED_MBPS,
      ctx,
    ),
  };
}

function parsePing(raw: unknown, index: number): PingRecord {
  const ctx = `pings[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ValidationError(`${ctx} must be an object`);
  }
  rejectForbiddenKeys(raw, ctx);
  const target = reqString(raw, "target", 32, ctx);
  if (!PING_TARGETS.has(target as PingTarget)) {
    throw new ValidationError(
      `${ctx}.target must be one of "router", "1.1.1.1", "8.8.8.8"`,
    );
  }
  return {
    at: reqTimestamp(raw, "at", ctx),
    clock_synchronized: reqBool(raw, "clock_synchronized", ctx),
    boot_id: reqString(raw, "boot_id", 64, ctx),
    uptime: reqNonNegativeNumber(raw, "uptime", ctx),
    version: reqString(raw, "version", 64, ctx),
    target: target as PingTarget,
    received: reqBool(raw, "received", ctx),
    rtt_ms: optNonNegativeNumber(raw, "rtt_ms", ctx),
    ran: reqBool(raw, "ran", ctx),
  };
}

function parseDnsLookup(raw: unknown, index: number): DnsLookupRecord {
  const ctx = `dns_lookups[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ValidationError(`${ctx} must be an object`);
  }
  rejectForbiddenKeys(raw, ctx);
  const name = reqString(raw, "name", 64, ctx);
  if (!DNS_TARGETS.has(name as DnsTarget)) {
    throw new ValidationError(
      `${ctx}.name must be one of "cloudflare.com", "google.com"`,
    );
  }
  return {
    at: reqTimestamp(raw, "at", ctx),
    clock_synchronized: reqBool(raw, "clock_synchronized", ctx),
    boot_id: reqString(raw, "boot_id", 64, ctx),
    uptime: reqNonNegativeNumber(raw, "uptime", ctx),
    version: reqString(raw, "version", 64, ctx),
    name: name as DnsTarget,
    resolved: reqBool(raw, "resolved", ctx),
    rtt_ms: optNonNegativeNumber(raw, "rtt_ms", ctx),
  };
}

export function parseIngestBatch(body: unknown): IngestBatch {
  if (!isPlainObject(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  rejectForbiddenKeys(body, "body");

  const app_version = optString(body, "app_version", 64, "body");

  const rawScans = body.scans === undefined ? [] : body.scans;
  if (!Array.isArray(rawScans)) {
    throw new ValidationError("body.scans must be an array");
  }
  if (rawScans.length > MAX_SCANS_PER_BATCH) {
    throw new ValidationError(
      `body.scans exceeds maximum batch size of ${MAX_SCANS_PER_BATCH}`,
    );
  }

  const rawPings = body.pings === undefined ? [] : body.pings;
  if (!Array.isArray(rawPings)) {
    throw new ValidationError("body.pings must be an array");
  }
  if (rawPings.length > MAX_PINGS_PER_BATCH) {
    throw new ValidationError(
      `body.pings exceeds maximum batch size of ${MAX_PINGS_PER_BATCH}`,
    );
  }

  const rawDns = body.dns_lookups === undefined ? [] : body.dns_lookups;
  if (!Array.isArray(rawDns)) {
    throw new ValidationError("body.dns_lookups must be an array");
  }
  if (rawDns.length > MAX_DNS_PER_BATCH) {
    throw new ValidationError(
      `body.dns_lookups exceeds maximum batch size of ${MAX_DNS_PER_BATCH}`,
    );
  }

  return {
    app_version,
    scans: rawScans.map((s, i) => parseScan(s, i)),
    pings: rawPings.map((p, i) => parsePing(p, i)),
    dns_lookups: rawDns.map((d, i) => parseDnsLookup(d, i)),
  };
}
