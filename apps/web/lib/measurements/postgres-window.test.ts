import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { Pool } from "pg";
import { hashToken } from "./model.ts";
import { applySchema, PostgresMeasurementsStore } from "./postgres-store.ts";
import { MAX_BODY_BYTES, parseIngestBatch } from "./validate.ts";
import { round, upload } from "./wire-fixture.ts";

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
          scans: start === 0 ? upload.scans : [],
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
      const counts = await pool.query(`SELECT
        (SELECT count(*)::int FROM rounds) AS rounds,
        (SELECT count(*)::int FROM probes WHERE round_id IS NOT NULL) AS packets,
        (SELECT count(*)::int FROM lookups) AS lookups,
        (SELECT count(*)::int FROM https_checks) AS https_checks,
        (SELECT count(*)::int FROM scans) AS scans,
        (SELECT count(*)::int FROM probes WHERE scan_id IS NOT NULL) AS latency,
        (SELECT count(*)::int FROM scan_phases) AS phases,
        (SELECT count(*)::int FROM network_readings) AS networks`);
      assert.deepEqual(counts.rows[0], {
        rounds: minutes,
        packets: minutes * 15,
        lookups: minutes * 2,
        https_checks: minutes * 2,
        scans: 2,
        latency: 6,
        phases: 4,
        networks: minutes + 1,
      });
      const checks = await pool.query(`SELECT target, offset_us::int, duration_us::int,
        dns_us::int, tcp_us::int, tls_us::int, ttfb_us::int, status, failure_stage, timed_out
        FROM https_checks WHERE round_id = (SELECT min(id) FROM rounds) ORDER BY target`);
      assert.deepEqual(checks.rows, round.https_checks);
      const setup = await pool.query(
        "SELECT outcome, setup_end_offset_us::int AS offset_us FROM scan_phases ORDER BY outcome",
      );
      assert.deepEqual(
        setup.rows,
        upload.scans
          .flatMap((s) => s.phases)
          .map((p) => ({ outcome: p.outcome, offset_us: p.setup_end_offset_us }))
          .sort((a, b) => a.outcome.localeCompare(b.outcome)),
      );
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
