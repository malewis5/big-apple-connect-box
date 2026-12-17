import fixture from "../../../box/testdata/ingest-v1.json" with { type: "json" };
import { round, scan } from "./wire-fixture.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hashToken } from "./model.ts";
import {
  isValidViewToken,
  MAX_LINK_SPEED_MBPS,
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
    claim_key_hash: hashToken("claim-key-1"),
    development: "Queensbridge Houses",
    isp: "optimum",
  };

  it("accepts valid box provisioning payload", () => {
    assert.deepEqual(parseProvisionBox(valid), { ...valid, view_token_hash: null });
    assert.throws(() => parseProvisionBox({ ...valid, view_token_hash: hashToken("old") }), ValidationError);
    assert.throws(() => parseProvisionBox({ ...valid, claim_key_hash: undefined }), ValidationError);
  });

  it("rejects identical ingest and claim hashes", () => {
    assert.throws(
      () =>
        parseProvisionBox({
          ...valid,
          claim_key_hash: valid.ingest_token_hash,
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

  it("rejects invalid box_id, invalid isp, and NUL bytes", () => {
    assert.throws(
      () => parseProvisionBox({ ...valid, box_id: "aa:bb:cc:dd:ee:ff" }),
      ValidationError,
    );
    assert.throws(
      () => parseProvisionBox({ ...valid, isp: "Optimum Apt 4B" }),
      ValidationError,
    );
    assert.throws(
      () => parseProvisionBox({ ...valid, development: "Queens\0bridge" }),
      ValidationError,
    );
  });
});

describe("parseIngestBatch", () => {
  const heartbeat = { schema: 1, app_version: "abc123def456+dirty" };
  const batch = { ...heartbeat, rounds: [round], scans: [scan] };
  it("accepts the Go uploader's complete batch without changing it", () => {
    assert.deepEqual(parseIngestBatch(fixture), fixture);
  });
  it("requires schema 1 and validates every field without coercing null to zero", () => {
    assert.deepEqual(parseIngestBatch(heartbeat), {
      ...heartbeat,
      rounds: [],
      scans: [],
    });
    assert.deepEqual(parseIngestBatch(batch), batch);
    for (const bad of [
      {},
      { app_version: "dev" },
      { ...heartbeat, schema: 2 },
      { ...heartbeat, app_version: "192.0.2.1" },
      { ...heartbeat, pings: [] },
      { ...heartbeat, dns_lookups: [] },
      { ...heartbeat, rounds: null },
    ]) {
      assert.throws(() => parseIngestBatch(bad), ValidationError);
    }
  });
  it("rejects unknown keys at every depth, including local-only fields", () => {
    for (const path of [
      "",
      "rounds.0",
      "rounds.0.network",
      "rounds.0.probes.0",
      "rounds.0.lookups.0",
      "rounds.0.https_checks.0",
      "scans.0",
      "scans.0.network",
      "scans.0.phases.0",
      "scans.0.latency.0",
    ]) {
      const body = structuredClone(batch);
      let obj: unknown = body;
      if (path)
        for (const key of path.split("."))
          obj = (obj as Record<string, unknown>)[key];
      Object.assign(obj as object, { private_field: "excluded" });
      assert.throws(() => parseIngestBatch(body), ValidationError);
    }
  });
  it("accepts older rounds and restricts HTTPS evidence to two distinct targets", () => {
    const [check] = round.https_checks;
    const parse = (checks?: unknown) =>
      parseIngestBatch({
        ...batch,
        rounds: [{ ...round, https_checks: checks }],
      }).rounds[0].https_checks;
    assert.deepEqual(parse(), []);
    assert.equal(
      parse([{ ...check, status: 302, failure_stage: "status" }])[0].status,
      302,
    );
    for (const invalid of [
      null,
      [check, check],
      [...round.https_checks, check],
      ...[
        { target: "router.local" },
        { failure_stage: "private text" },
        { status: 600 },
        { status: null },
        { status: 200 },
        { timed_out: true },
        { dns_us: -1 },
        { tls_us: 0.1 },
        { ttfb_us: check.duration_us + 1 },
      ].map((fields) => [{ ...check, ...fields }]),
    ]) {
      assert.throws(() => parse(invalid), ValidationError);
    }
  });
  it("rejects invalid keys, timestamps, enums, units and duplicate packets", () => {
    const probe = round.probes[0];
    for (const bad of [
      { boot_id: "arbitrary" },
      { uptime_us: -1 },
      { uptime_us: 2 ** 53 },
      { duration_us: 1.2 },
      { at: "2026-02-30T00:00:00.000Z" },
      { network: { ...round.network, interface_status: "eth0" } },
      { network: { ...round.network, speed_mbps: MAX_LINK_SPEED_MBPS + 1 } },
      { probes: [probe, probe] },
      ...[
        { target: "192.0.2.1" },
        { outcome: "lost" },
        { seq: 0 },
        { seq: 6 },
        { error: "free text" },
        { outcome: "timeout" },
        { rtt_us: undefined },
      ].map((fields) => ({ probes: [{ ...probe, ...fields }] })),
      { lookups: [{ ...round.lookups[0], name: "example.com" }] },
      { lookups: Array(9).fill(round.lookups[0]) },
    ])
      assert.throws(
        () => parseIngestBatch({ ...batch, rounds: [{ ...round, ...bad }] }),
        ValidationError,
      );
  });
  it("requires a nullable monotonic setup end even when setup fails or is skipped", () => {
    const parsePhase = (fields: Record<string, unknown>) =>
      parseIngestBatch({
        ...batch,
        scans: [
          {
            ...scan,
            phases: [
              { ...scan.phases[0], start_offset_us: 5, end_offset_us: 10, ...fields },
            ],
          },
        ],
      }).scans[0].phases[0];
    for (const setup_end_offset_us of [undefined, -1, 4, 5.5, 11]) {
      assert.throws(() => parsePhase({ setup_end_offset_us }), ValidationError);
    }
    const noStream = { end_offset_us: null, elapsed_us: null, sample_count: 0 };
    assert.equal(
      parsePhase({
        ...noStream,
        outcome: "start_error",
        setup_end_offset_us: 8,
      }).setup_end_offset_us,
      8,
    );
    assert.equal(
      parsePhase({
        ...noStream,
        outcome: "not_started",
        setup_end_offset_us: null,
      }).setup_end_offset_us,
      null,
    );
  });
  it("bounds scans, phases, and loaded latency", () => {
    for (const bad of [
      { phases: [scan.phases[0], scan.phases[0]] },
      { latency: Array(601).fill(scan.latency[0]) },
      { latency: [{ ...scan.latency[0], phase: "invalid" }] },
      { download_latency: -1 },
      { link_type: "eth0" },
    ]) {
      assert.throws(
        () => parseIngestBatch({ ...batch, scans: [{ ...scan, ...bad }] }),
        ValidationError,
      );
    }
    assert.throws(
      () =>
        parseIngestBatch({
          ...batch,
          scans: Array(MAX_SCANS_PER_BATCH + 1).fill(scan),
        }),
      ValidationError,
    );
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
