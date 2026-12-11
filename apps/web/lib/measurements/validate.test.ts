import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashToken } from "./model.ts";
import {
  isValidViewToken,
  MAX_SCANS_PER_BATCH,
  parseDaysParam,
  parseIngestBatch,
  parseProvisionBox,
  ValidationError,
} from "./validate.ts";

describe("parseProvisionBox", () => {
  const valid = {
    box_id: "bac_7k4m9p2x",
    ingest_token_hash: hashToken("ingest-secret-token-1"),
    view_token_hash: hashToken("view-secret-token-1"),
    development: "Queensbridge Houses",
    isp: "optimum",
  };

  it("accepts valid box provisioning payload", () => {
    assert.deepEqual(parseProvisionBox(valid), valid);
  });

  it("rejects identical ingest and view token hashes", () => {
    assert.throws(
      () =>
        parseProvisionBox({
          ...valid,
          view_token_hash: valid.ingest_token_hash,
        }),
      ValidationError,
    );
  });

  it("rejects non-hex or short token hashes", () => {
    assert.throws(
      () => parseProvisionBox({ ...valid, ingest_token_hash: "not-a-sha256" }),
      ValidationError,
    );
  });

  it("rejects invalid box_id characters", () => {
    assert.throws(
      () => parseProvisionBox({ ...valid, box_id: "aa:bb:cc:dd:ee:ff" }),
      ValidationError,
    );
  });
});

describe("parseIngestBatch", () => {
  const validScan = {
    started_at: "2026-12-10T14:00:00.000Z",
    completed_at: "2026-12-10T14:00:22.410Z",
    version: "0.2.2",
    passed: true,
    error: null,
    server_fqdn: "ndt-mlab1-lga0t.mlab-oti.measurement-lab.org",
    server_ip: "203.0.113.10",
    download_throughput: 285.4,
    download_latency: 12.8,
    download_retransmission: 0.14,
    upload_throughput: 34.2,
    upload_latency: 18.1,
    interface: "eth0",
    link_type: "ethernet",
    link_speed_mbps: 1000,
  };

  const validPing = {
    at: "2026-12-10T14:01:00.000Z",
    clock_synchronized: true,
    boot_id: "550e8400-e29b-41d4-a716-446655440000",
    uptime: 3600.5,
    version: "0.2.2",
    target: "router",
    received: true,
    rtt_ms: 0.42,
    output: null,
  };

  const validDns = {
    at: "2026-12-10T14:01:00.000Z",
    clock_synchronized: true,
    boot_id: "550e8400-e29b-41d4-a716-446655440000",
    uptime: 3600.5,
    version: "0.2.2",
    name: "cloudflare.com",
    resolved: true,
    rtt_ms: 14.2,
    error: null,
  };

  it("accepts an empty heartbeat batch", () => {
    const parsed = parseIngestBatch({ app_version: "0.2.2" });
    assert.deepEqual(parsed, {
      app_version: "0.2.2",
      scans: [],
      pings: [],
      dns_lookups: [],
    });
  });

  it("accepts a full valid batch", () => {
    const parsed = parseIngestBatch({
      app_version: "0.2.2",
      scans: [validScan],
      pings: [validPing],
      dns_lookups: [validDns],
    });
    assert.equal(parsed.scans.length, 1);
    assert.equal(parsed.pings.length, 1);
    assert.equal(parsed.dns_lookups.length, 1);
  });

  it("rejects forbidden PII / M-Lab IP-linked fields", () => {
    for (const forbidden of [
      { client_ip: "198.51.100.2" },
      { ClientIP: "198.51.100.2" },
      { download_uuid: "ndt-abc" },
      { DownloadUUID: "ndt-abc" },
      { upload_uuid: "ndt-def" },
      { UploadUUID: "ndt-def" },
    ]) {
      assert.throws(
        () => parseIngestBatch({ scans: [{ ...validScan, ...forbidden }] }),
        (err) =>
          err instanceof ValidationError && err.message.includes("forbidden"),
      );
    }

    assert.throws(
      () =>
        parseIngestBatch({
          dns_lookups: [{ ...validDns, nameservers: "192.168.1.1" }],
        }),
      (err) =>
        err instanceof ValidationError && err.message.includes("forbidden"),
    );
  });

  it("rejects raw LAN IP addresses in ping targets", () => {
    assert.throws(
      () =>
        parseIngestBatch({
          pings: [{ ...validPing, target: "192.168.1.1" }],
        }),
      ValidationError,
    );
  });

  it("rejects scans where completed_at precedes started_at", () => {
    assert.throws(
      () =>
        parseIngestBatch({
          scans: [
            {
              ...validScan,
              started_at: "2026-12-10T14:05:00.000Z",
              completed_at: "2026-12-10T14:00:00.000Z",
            },
          ],
        }),
      ValidationError,
    );
  });

  it("enforces maximum batch size limits", () => {
    const tooMany = Array.from({ length: MAX_SCANS_PER_BATCH + 1 }, () => validScan);
    assert.throws(() => parseIngestBatch({ scans: tooMany }), ValidationError);
  });
});

describe("parseDaysParam & isValidViewToken", () => {
  it("defaults days to 7 and enforces 1..30 bounds", () => {
    assert.equal(parseDaysParam(null), 7);
    assert.equal(parseDaysParam(""), 7);
    assert.equal(parseDaysParam("1"), 1);
    assert.equal(parseDaysParam("30"), 30);
    assert.throws(() => parseDaysParam("0"), ValidationError);
    assert.throws(() => parseDaysParam("31"), ValidationError);
    assert.throws(() => parseDaysParam("7.5"), ValidationError);
    assert.throws(() => parseDaysParam("abc"), ValidationError);
  });

  it("validates view tokens", () => {
    assert.equal(isValidViewToken("AbCdEf0123456789-_xy"), true);
    assert.equal(isValidViewToken("short"), false);
    assert.equal(isValidViewToken("bad token with spaces!!"), false);
  });
});
