import type {
  DnsLookupRecord,
  IngestBatch,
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

const BOX_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const VIEW_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const PING_TARGETS = new Set<PingTarget>(["router", "1.1.1.1", "8.8.8.8"]);

/**
 * Keys that must never enter the cloud database because they identify a
 * household IP address, local resolver, or M-Lab BigQuery row containing one.
 */
const FORBIDDEN_PII_KEYS = new Set([
  "client_ip",
  "clientip",
  "download_uuid",
  "downloaduuid",
  "upload_uuid",
  "uploaduuid",
  "nameservers",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function rejectForbiddenKeys(obj: Record<string, unknown>, context: string) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PII_KEYS.has(key.toLowerCase())) {
      throw new ValidationError(
        `${context}: field "${key}" is forbidden (PII/IP-linked data must not be uploaded)`,
      );
    }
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
  return v.length === 0 ? null : v;
}

function reqTimestamp(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): string {
  const v = reqString(obj, field, 64, ctx);
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) {
    throw new ValidationError(`${ctx}.${field} must be a valid ISO-8601 timestamp`);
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
    throw new ValidationError(`${ctx}.${field} must be a non-negative finite number`);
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

function optNonNegativeInt(
  obj: Record<string, unknown>,
  field: string,
  ctx: string,
): number | null {
  const v = obj[field];
  if (v === undefined || v === null) return null;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
    throw new ValidationError(
      `${ctx}.${field} must be a non-negative integer or null`,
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
  const isp = optString(body, "isp", 64, "body");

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
  return {
    started_at,
    completed_at,
    version: reqString(raw, "version", 64, ctx),
    passed: reqBool(raw, "passed", ctx),
    error: optString(raw, "error", 512, ctx),
    server_fqdn: optString(raw, "server_fqdn", 253, ctx),
    server_ip: optString(raw, "server_ip", 64, ctx),
    download_throughput: optNonNegativeNumber(raw, "download_throughput", ctx),
    download_latency: optNonNegativeNumber(raw, "download_latency", ctx),
    download_retransmission: optNonNegativeNumber(
      raw,
      "download_retransmission",
      ctx,
    ),
    upload_throughput: optNonNegativeNumber(raw, "upload_throughput", ctx),
    upload_latency: optNonNegativeNumber(raw, "upload_latency", ctx),
    interface: optString(raw, "interface", 32, ctx),
    link_type: optString(raw, "link_type", 32, ctx),
    link_speed_mbps: optNonNegativeInt(raw, "link_speed_mbps", ctx),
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
    output: optString(raw, "output", 512, ctx),
  };
}

function parseDnsLookup(raw: unknown, index: number): DnsLookupRecord {
  const ctx = `dns_lookups[${index}]`;
  if (!isPlainObject(raw)) {
    throw new ValidationError(`${ctx} must be an object`);
  }
  rejectForbiddenKeys(raw, ctx);
  return {
    at: reqTimestamp(raw, "at", ctx),
    clock_synchronized: reqBool(raw, "clock_synchronized", ctx),
    boot_id: reqString(raw, "boot_id", 64, ctx),
    uptime: reqNonNegativeNumber(raw, "uptime", ctx),
    version: reqString(raw, "version", 64, ctx),
    name: reqString(raw, "name", 253, ctx),
    resolved: reqBool(raw, "resolved", ctx),
    rtt_ms: optNonNegativeNumber(raw, "rtt_ms", ctx),
    error: optString(raw, "error", 512, ctx),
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
