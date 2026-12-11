import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  summarizeReachability,
  type DnsLookupRecord,
  type PingRecord,
} from "./model.ts";

function makeRound(opts: {
  bootId: string;
  bootStartedMs: number;
  uptime: number;
  clockSlowMs?: number;
  synced: boolean;
  router: "ok" | "fail" | "omit";
  internet: "ok" | "fail" | "not_run";
  dnsResolved?: boolean;
}): { pings: PingRecord[]; dns: DnsLookupRecord[] } {
  const trueAtMs = opts.bootStartedMs + opts.uptime * 1000;
  const at = new Date(trueAtMs - (opts.clockSlowMs ?? 0)).toISOString();

  const pings: PingRecord[] = [];
  if (opts.router !== "omit") {
    pings.push({
      at,
      clock_synchronized: opts.synced,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      target: "router",
      received: opts.router === "ok",
      rtt_ms: opts.router === "ok" ? 0.4 : null,
      output: opts.router === "ok" ? null : "no reply",
    });
  }

  for (const target of ["1.1.1.1", "8.8.8.8"] as const) {
    pings.push({
      at,
      clock_synchronized: opts.synced,
      boot_id: opts.bootId,
      uptime: opts.uptime,
      version: "0.2.2",
      target,
      received: opts.internet === "ok",
      rtt_ms: opts.internet === "ok" ? 11.2 : null,
      output:
        opts.internet === "ok"
          ? null
          : opts.internet === "not_run"
            ? "ping not run: socket: permission denied"
            : "no reply",
    });
  }

  const dns: DnsLookupRecord[] = [];
  if (opts.dnsResolved !== undefined) {
    for (const name of ["cloudflare.com", "google.com"]) {
      dns.push({
        at,
        clock_synchronized: opts.synced,
        boot_id: opts.bootId,
        uptime: opts.uptime,
        version: "0.2.2",
        name,
        resolved: opts.dnsResolved,
        rtt_ms: opts.dnsResolved ? 12 : null,
        error: opts.dnsResolved ? null : "i/o timeout",
      });
    }
  }

  return { pings, dns };
}

describe("summarizeReachability", () => {
  it("classifies online, ISP outage, router unreachable, DNS outage, and reconstructs pre-NTP timestamps", () => {
    const bootA = "boot-a";
    const bootAStart = Date.parse("2026-12-10T10:00:00.000Z");

    const pings: PingRecord[] = [];
    const dns: DnsLookupRecord[] = [];

    const push = (r: { pings: PingRecord[]; dns: DnsLookupRecord[] }) => {
      pings.push(...r.pings);
      dns.push(...r.dns);
    };

    // 2 rounds before NTP sync (clock is 1 hour slow), router reachable, ISP down
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 60,
        clockSlowMs: 3600_000,
        synced: false,
        router: "ok",
        internet: "fail",
      }),
    );
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 120,
        clockSlowMs: 3600_000,
        synced: false,
        router: "ok",
        internet: "fail",
      }),
    );

    // NTP syncs; 2 online rounds
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 180,
        synced: true,
        router: "ok",
        internet: "ok",
        dnsResolved: true,
      }),
    );
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 240,
        synced: true,
        router: "ok",
        internet: "ok",
        dnsResolved: true,
      }),
    );

    // 1 DNS outage round (internet answered, DNS failed)
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 300,
        synced: true,
        router: "ok",
        internet: "ok",
        dnsResolved: false,
      }),
    );

    // 1 router unreachable round
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 360,
        synced: true,
        router: "fail",
        internet: "fail",
      }),
    );

    const summary = summarizeReachability(pings, dns);
    assert.equal(summary.total_rounds, 6);
    assert.equal(summary.online_rounds, 2);
    assert.equal(summary.isp_outage_rounds, 2);
    assert.equal(summary.dns_outage_rounds, 1);
    assert.equal(summary.router_unreachable_rounds, 1);
    assert.equal(summary.ping_error_rounds, 0);
    assert.equal(summary.uptime_pct, 33.33);

    // Stretches are sorted newest first; check that the pre-NTP ISP outage
    // stretch got its true timestamp reconstructed (10:01:00Z .. 10:03:00Z).
    const ispStretch = summary.stretches.find((s) => s.state === "isp_outage");
    assert.ok(ispStretch);
    assert.equal(ispStretch.started_at, "2026-12-10T10:01:00.000Z");
    assert.equal(ispStretch.ended_at, "2026-12-10T10:03:00.000Z");
    assert.equal(ispStretch.duration_seconds, 120);
    assert.equal(ispStretch.rounds, 2);
  });

  it("keeps stretches with null timestamps for a boot whose clock never synced", () => {
    const bootUnsynced = "boot-unsynced";
    const start = Date.parse("1970-01-01T00:00:00.000Z");
    const r = makeRound({
      bootId: bootUnsynced,
      bootStartedMs: start,
      uptime: 30,
      synced: false,
      router: "omit",
      internet: "fail",
    });

    const summary = summarizeReachability(r.pings, r.dns);
    assert.equal(summary.total_rounds, 1);
    assert.equal(summary.router_unreachable_rounds, 1);
    assert.equal(summary.stretches[0].started_at, null);
    assert.equal(summary.stretches[0].ended_at, null);
  });
});
