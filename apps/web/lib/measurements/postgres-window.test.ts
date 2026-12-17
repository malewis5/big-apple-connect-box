import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Pool } from "pg";
import { hashToken } from "./model.ts";
import { applySchema, PostgresMeasurementsStore } from "./postgres-store.ts";
import { MAX_BODY_BYTES, parseIngestBatch } from "./validate.ts";
import { round, scan } from "./wire-fixture.ts";

// Explicit opt-in: exercise a full month without touching DATABASE_URL or a
// running server. Use a short private socket path even on macOS.
const bin = process.env.BAC_TEST_POSTGRES_BIN;
if (bin) {
  it("persists and reads 43,200 rounds with 648,000 packets on ephemeral PostgreSQL", async (t) => {
    const dir = mkdtempSync("/tmp/bac-proof.");
    const data = join(dir, "db");
    const run = (tool: string, args: string[]) =>
      execFileSync(join(bin, tool), args, {
        env: {
          HOME: dir,
          LC_ALL: "C",
          PATH: "/usr/bin:/bin",
          NODE_ENV: "test",
        },
      });
    t.after(() => {
      if (existsSync(join(data, "postmaster.pid")))
        run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
      rmSync(dir, { recursive: true });
    });
    run("initdb", [
      "-D",
      data,
      "-U",
      "proof",
      "--auth-local=trust",
      "--auth-host=reject",
      "--no-locale",
      "--encoding=UTF8",
      "--no-sync",
    ]);
    run("pg_ctl", [
      "-D",
      data,
      "-l",
      join(dir, "log"),
      "-o",
      `-F -c listen_addresses='' -k ${dir} -p 55432`,
      "-w",
      "start",
    ]);
    const pool = new Pool({
      host: dir,
      port: 55432,
      user: "proof",
      database: "postgres",
      ssl: false,
      statement_timeout: 10000,
    });
    try {
      const identity = await pool.query(
        "SELECT current_setting('data_directory') AS dir, current_setting('listen_addresses') AS listeners",
      );
      assert.deepEqual(identity.rows, [{ dir: data, listeners: "" }]);
      await applySchema(pool);
      const store = new PostgresMeasurementsStore(pool);
      const ingest = hashToken("synthetic-ingest"),
        view = hashToken("synthetic-view");
      await store.provisionBox({
        box_id: "synthetic",
        ingest_token_hash: ingest,
        view_token_hash: view,
        isp: null,
        development: null,
      });
      const now = new Date("2026-12-10T12:05:00.000Z");
      const minutes = 30 * 24 * 60;
      const probes = (["router", "1.1.1.1", "8.8.8.8"] as const).flatMap(
        (target) =>
          Array.from({ length: 5 }, (_, i) => ({
            ...round.probes[0],
            target,
            seq: i + 1,
            offset_us: 500000 * i,
          })),
      );
      const lookups = [
        round.lookups[0],
        { ...round.lookups[0], name: "google.com" },
      ];
      for (let start = 0; start < minutes; start += 120) {
        const rounds = Array.from({ length: 120 }, (_, i) => ({
          ...round,
          at: new Date(
            now.getTime() - (minutes - start - i) * 60000,
          ).toISOString(),
          uptime_us: (start + i) * 60000000,
          probes,
          lookups,
        }));
        const batch = parseIngestBatch({
          schema: 1,
          app_version: "dev",
          rounds,
          scans: start === 0 ? [scan] : [],
        });
        assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= MAX_BODY_BYTES);
        const ack = await store.ingestByTokenHash(ingest, batch, now);
        assert.deepEqual(ack?.accepted, {
          rounds: 120,
          scans: batch.scans.length,
        });
        if (start === 0) {
          const retry = await store.ingestByTokenHash(ingest, batch, now);
          assert.deepEqual(retry?.accepted, { rounds: 0, scans: 0 });
        }
      }
      // Deliberately bypass the parser to induce a child constraint failure.
      // Neither the new round nor any of its children may survive rollback.
      await assert.rejects(
        store.ingestByTokenHash(
          ingest,
          {
            schema: 1,
            app_version: "dev",
            scans: [],
            rounds: [
              {
                ...round,
                uptime_us: 1,
                probes: [round.probes[0], round.probes[0]],
              },
            ],
          },
          now,
        ),
        { code: "23505" },
      );
      const failedPhase = {
        direction: "download",
        outcome: "start_error",
        start_offset_us: 5,
        setup_end_offset_us: 80,
        end_offset_us: null,
        elapsed_us: null,
        sample_count: 0,
        truncated: false,
      };
      const failedScan = {
        ...scan,
        uptime_us: scan.uptime_us + 1,
        passed: false,
        network: null,
        latency: [],
        download_throughput: null,
        download_latency: null,
        download_retransmission: null,
        upload_throughput: null,
        upload_latency: null,
        phases: [
          failedPhase,
          {
            ...failedPhase,
            direction: "upload",
            outcome: "not_started",
            start_offset_us: 81,
            setup_end_offset_us: null,
          },
        ],
      };
      const failedBatch = parseIngestBatch({
        schema: 1,
        app_version: "dev",
        scans: [failedScan],
      });
      await store.ingestByTokenHash(ingest, failedBatch, now);
      const counts = await pool.query(`SELECT
        (SELECT count(*)::int FROM rounds) AS rounds,
        (SELECT count(*)::int FROM probes WHERE round_id IS NOT NULL) AS packets,
        (SELECT count(*)::int FROM lookups) AS lookups,
        (SELECT count(*)::int FROM scans) AS scans,
        (SELECT count(*)::int FROM probes WHERE scan_id IS NOT NULL) AS latency,
        (SELECT count(*)::int FROM scan_phases) AS phases,
        (SELECT count(*)::int FROM network_readings) AS networks`);
      assert.deepEqual(counts.rows[0], {
        rounds: minutes,
        packets: minutes * 15,
        lookups: minutes * 2,
        scans: 2,
        latency: 1,
        phases: 3,
        networks: minutes + 1,
      });
      const setup = await pool.query(
        "SELECT outcome, setup_end_offset_us::int AS offset_us FROM scan_phases ORDER BY outcome",
      );
      assert.deepEqual(setup.rows, [
        { outcome: "complete", offset_us: scan.phases[0].setup_end_offset_us },
        { outcome: "not_started", offset_us: null },
        { outcome: "start_error", offset_us: 80 },
      ]);
      const report = await store.getBoxViewByTokenHash(view, 30, now);
      assert.equal(report?.reachability.total_rounds, minutes);
      assert.equal(report.reachability.online_rounds, minutes);
      assert.equal(report.reachability.stretches.length, 1);
      assert.equal(report.scans.length, 2);
      assert.equal(
        (await store.getBoxMeasurements("synthetic", 1, now)).reachability
          .total_rounds,
        1440,
      );
    } finally {
      await pool.end();
    }
  });
}
