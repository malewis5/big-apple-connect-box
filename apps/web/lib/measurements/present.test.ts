import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BoxViewData } from "./model.ts";
import {
  buildProofCsv,
  csvCell,
  formatDurationSeconds,
  median,
  outageStretches,
  providerOutageSeconds,
  summarizeSpeeds,
} from "./present.ts";

describe("presentation helpers", () => {
  it("computes median for odd, even, and empty arrays", () => {
    assert.equal(median([]), null);
    assert.equal(median([10]), 10);
    assert.equal(median([30, 10, 20]), 20);
    assert.equal(median([40, 10, 30, 20]), 25);
  });

  it("summarizes passed and failed scans", () => {
    const summary = summarizeSpeeds([
      {
        started_at: "2026-12-10T01:00:00.000Z",
        completed_at: "2026-12-10T01:00:22.000Z",
        version: "0.2.3",
        passed: true,
        download_throughput: 100,
        download_latency: 10,
        download_retransmission: 0.1,
        upload_throughput: 20,
        upload_latency: 15,
        link_type: "ethernet",
        link_speed_mbps: 1000,
      },
      {
        started_at: "2026-12-10T07:00:00.000Z",
        completed_at: "2026-12-10T07:00:22.000Z",
        version: "0.2.3",
        passed: true,
        download_throughput: 300,
        download_latency: 14,
        download_retransmission: 0.2,
        upload_throughput: 40,
        upload_latency: 19,
        link_type: "ethernet",
        link_speed_mbps: 1000,
      },
      {
        started_at: "2026-12-10T13:00:00.000Z",
        completed_at: "2026-12-10T13:00:10.000Z",
        version: "0.2.3",
        passed: false,
        download_throughput: null,
        download_latency: null,
        download_retransmission: null,
        upload_throughput: null,
        upload_latency: null,
        link_type: "ethernet",
        link_speed_mbps: 1000,
      },
    ]);

    assert.equal(summary.passedCount, 2);
    assert.equal(summary.failedCount, 1);
    assert.equal(summary.medianDownload, 200);
    assert.equal(summary.medianUpload, 30);
  });

  it("counts only provider-side (ISP + DNS) outage seconds for the headline", () => {
    const secs = providerOutageSeconds([
      {
        state: "isp_outage",
        boot_id: "b1",
        started_at: null,
        ended_at: null,
        duration_seconds: 300,
        rounds: 5,
      },
      {
        state: "dns_outage",
        boot_id: "b1",
        started_at: null,
        ended_at: null,
        duration_seconds: 120,
        rounds: 2,
      },
      {
        state: "router_unreachable",
        boot_id: "b1",
        started_at: null,
        ended_at: null,
        duration_seconds: 600,
        rounds: 10,
      },
      {
        state: "ping_error",
        boot_id: "b1",
        started_at: null,
        ended_at: null,
        duration_seconds: 60,
        rounds: 1,
      },
    ]);
    assert.equal(secs, 420);
  });

  it("formats durations cleanly", () => {
    assert.equal(formatDurationSeconds(45), "45s");
    assert.equal(formatDurationSeconds(120), "2 min");
    assert.equal(formatDurationSeconds(3600), "1 hr");
    assert.equal(formatDurationSeconds(5400), "1 hr 30 min");
  });

  it("quotes every CSV cell and neutralizes spreadsheet formulas on strings only", () => {
    assert.equal(csvCell(null), '""');
    assert.equal(csvCell("plain"), '"plain"');
    assert.equal(csvCell('a,"b"'), '"a,""b"""');
    assert.equal(csvCell("x;=HYPERLINK()"), '"x;=HYPERLINK()"');
    assert.equal(csvCell("=CMD()"), '"\'=CMD()"');
    assert.equal(csvCell("+1+1"), '"\'+1+1"');
    assert.equal(csvCell("-1+1"), '"\'-1+1"');
    assert.equal(csvCell("@SUM(A1)"), '"\'@SUM(A1)"');
    assert.equal(csvCell("\tfoo"), '"\'\tfoo"');
    assert.equal(csvCell(-5), '"-5"');
  });

  it("builds a proof CSV with speed tests and non-online outage stretches", () => {
    const data: BoxViewData = {
      box_id: "bac_demo_online",
      status: "online",
      development: "Queensbridge Houses",
      isp: "optimum",
      app_version: "0.2.3",
      last_seen_at: "2026-12-10T15:00:00.000Z",
      window_days: 7,
      scans: [
        {
          started_at: "2026-12-10T14:00:00.000Z",
          completed_at: "2026-12-10T14:00:22.000Z",
          version: "0.2.3",
          passed: true,
          download_throughput: 285.4,
          download_latency: 12.8,
          download_retransmission: 0.14,
          upload_throughput: 34.2,
          upload_latency: 18.1,
          link_type: "ethernet",
          link_speed_mbps: 1000,
        },
      ],
      reachability: {
        total_rounds: 20,
        measured_rounds: 20,
        link_down_rounds: 0,
        no_route_rounds: 0,
        send_unreachable_rounds: 0,
        online_rounds: 15,
        isp_outage_rounds: 5,
        router_unreachable_rounds: 0,
        dns_outage_rounds: 0,
        ping_error_rounds: 0,
        uptime_pct: 75,
        stretches: [
          {
            state: "online",
            boot_id: "b1",
            started_at: "2026-12-10T14:00:00.000Z",
            ended_at: "2026-12-10T14:15:00.000Z",
            duration_seconds: 900,
            rounds: 15,
          },
          {
            state: "isp_outage",
            boot_id: "b1",
            started_at: "2026-12-10T14:15:00.000Z",
            ended_at: "2026-12-10T14:20:00.000Z",
            duration_seconds: 300,
            rounds: 5,
          },
        ],
      },
    };

    assert.equal(outageStretches(data.reachability.stretches).length, 1);
    const csv = buildProofCsv(data);
    const lines = csv.trim().split("\r\n");
    assert.equal(lines.length, 3);
    assert.ok(
      lines[1].startsWith(
        '"speed_test","bac_demo_online","Queensbridge Houses","optimum",',
      ),
    );
    assert.ok(
      lines[2].startsWith(
        '"outage","bac_demo_online","Queensbridge Houses","optimum",',
      ),
    );
  });
});
