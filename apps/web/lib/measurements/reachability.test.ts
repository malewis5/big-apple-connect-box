import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  summarizeReachability,
  aggregateRound,
  type RoundAgg,
  type RoundRecord,
} from "./model.ts";
import { round } from "./wire-fixture.ts";

function makeRound(opts: {
  bootId: string;
  bootStartedMs: number;
  uptime: number;
  clockSlowMs?: number;
  synced: boolean;
  router: "ok" | "fail" | "omit";
  internet: "ok" | "fail" | "not_run";
  dnsResolved?: boolean;
}): RoundAgg {
  const probes: RoundRecord["probes"] = [];
  for (const target of ["router", "1.1.1.1", "8.8.8.8"] as const) {
    const state = target === "router" ? opts.router : opts.internet;
    if (state === "omit") continue;
    probes.push({
      ...round.probes[0],
      target,
      outcome:
        state === "not_run"
          ? "socket_error"
          : state === "ok"
            ? "reply"
            : "timeout",
      rtt_us: state === "ok" ? 1000 : null,
    });
  }
  return aggregateRound({
    ...round,
    boot_id: opts.bootId,
    uptime_us: opts.uptime * 1e6,
    at: new Date(
      opts.bootStartedMs + opts.uptime * 1000 - (opts.clockSlowMs ?? 0),
    ).toISOString(),
    clock_synchronized: opts.synced,
    probes,
    lookups:
      opts.dnsResolved === undefined
        ? []
        : [
            {
              ...round.lookups[0],
              outcome: opts.dnsResolved ? "resolved" : "timeout",
            },
          ],
  });
}

describe("summarizeReachability", () => {
  it("classifies online, ISP outage, router unreachable, DNS outage, ping_error, and reconstructs pre-NTP timestamps", () => {
    const bootA = "boot-a";
    const bootAStart = Date.parse("2026-12-10T10:00:00.000Z");

    const rounds: RoundAgg[] = [];
    const push = (r: RoundAgg) => rounds.push(r);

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

    // 1 ping_error round (pings did not run) — excluded from uptime denominator
    push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootAStart,
        uptime: 420,
        synced: true,
        router: "omit",
        internet: "not_run",
      }),
    );

    const summary = summarizeReachability(rounds);
    assert.equal(summary.total_rounds, 7);
    assert.equal(summary.online_rounds, 2);
    assert.equal(summary.isp_outage_rounds, 2);
    assert.equal(summary.dns_outage_rounds, 1);
    assert.equal(summary.router_unreachable_rounds, 1);
    assert.equal(summary.ping_error_rounds, 1);
    // 2 online out of 6 measured rounds (excluding 1 ping_error)
    assert.equal(summary.uptime_pct, 33.33);

    const ispStretch = summary.stretches.find((s) => s.state === "isp_outage");
    assert.ok(ispStretch);
    assert.equal(ispStretch.started_at, "2026-12-10T10:01:00.000Z");
    assert.equal(ispStretch.ended_at, "2026-12-10T10:03:00.000Z");
    assert.equal(ispStretch.duration_seconds, 120);
    assert.equal(ispStretch.rounds, 2);
  });

  it("clips rounds before cutoffMs and splits stretches across gaps > 90s", () => {
    const bootA = "boot-clip";
    const bootStart = Date.parse("2026-12-01T00:00:00.000Z");
    const rounds: RoundAgg[] = [];

    // Round at day 1 (outside 1-day window)
    rounds.push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootStart,
        uptime: 60,
        synced: true,
        router: "ok",
        internet: "fail",
      }),
    );
    // Two online rounds at day 10 separated by a 5-minute gap
    const day10 = 9 * 86400;
    rounds.push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootStart,
        uptime: day10,
        synced: true,
        router: "ok",
        internet: "ok",
      }),
    );
    rounds.push(
      makeRound({
        bootId: bootA,
        bootStartedMs: bootStart,
        uptime: day10 + 300,
        synced: true,
        router: "ok",
        internet: "ok",
      }),
    );

    const cutoffMs = Date.parse("2026-12-09T12:00:00.000Z");
    const summary = summarizeReachability(rounds, cutoffMs);
    assert.equal(summary.total_rounds, 2);
    assert.equal(summary.isp_outage_rounds, 0);
    assert.equal(summary.online_rounds, 2);
    assert.equal(summary.stretches.length, 2);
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

    const summary = summarizeReachability([r]);
    assert.equal(summary.total_rounds, 1);
    assert.equal(summary.ping_error_rounds, 1);
    assert.equal(summary.uptime_pct, null);
    assert.equal(summary.stretches[0].started_at, null);
    assert.equal(summary.stretches[0].ended_at, null);
  });
});

it("distinguishes router timeouts from missing, unknown and unsent probes", () => {
  const [router, internet] = round.probes;
  for (const outcome of [
    null,
    "send_error",
    "socket_error",
    "unknown",
    "timeout",
  ] as const) {
    const probes: RoundRecord["probes"] = [
      { ...internet, outcome: "timeout", rtt_us: null },
    ];
    if (outcome) probes.push({ ...router, outcome, rtt_us: null });
    const agg = aggregateRound({ ...round, probes });
    const timedOut = outcome === "timeout";
    assert.equal(agg.routerTimedOut, timedOut);
    const summary = summarizeReachability([agg]);
    assert.equal(
      summary.stretches[0].state,
      timedOut ? "router_unreachable" : "ping_error",
    );
    assert.equal(summary.uptime_pct, timedOut ? 0 : null);
  }
});

it("counts one burst once and never infers packet loss from failed sends", () => {
  const [router, internet] = round.probes;
  const errors: RoundRecord["probes"] = [
    {
      ...internet,
      outcome: "send_error",
      error: "network_unreachable",
      rtt_us: null,
    },
    {
      ...internet,
      seq: 2,
      outcome: "socket_error",
      error: "permission",
      rtt_us: null,
    },
    { ...internet, seq: 3, outcome: "unknown", rtt_us: null },
  ];
  const missed = summarizeReachability([
    aggregateRound({ ...round, probes: [router, ...errors] }),
  ]);
  assert.equal(missed.ping_error_rounds, 1);
  assert.equal(missed.uptime_pct, null);
  const measured = summarizeReachability([
    aggregateRound({
      ...round,
      probes: [
        router,
        ...errors,
        { ...internet, seq: 4, outcome: "timeout", rtt_us: null },
        { ...internet, seq: 5 },
      ],
    }),
  ]);
  assert.equal(measured.total_rounds, 1);
  assert.equal(measured.online_rounds, 1);
});

it("includes the full 30 days of minute bursts, clipping older rounds", () => {
  const minutes = 30 * 24 * 60;
  const start = Date.parse(round.at);
  const probes = (["router", "1.1.1.1", "8.8.8.8"] as const).flatMap((target) =>
    Array.from({ length: 5 }, (_, i) => ({
      ...round.probes[0],
      target,
      seq: i + 1,
      offset_us: 500000 * i,
    })),
  );
  const observations = Array.from({ length: minutes + 1 }, (_, i) =>
    aggregateRound({
      ...round,
      probes,
      uptime_us: i * 60000000,
      at: new Date(start + i * 60000).toISOString(),
    }),
  );
  const summary = summarizeReachability(
    observations,
    start + 60000,
    start + minutes * 60000,
  );
  assert.equal(summary.total_rounds, minutes);
  assert.equal(summary.online_rounds, minutes);
  assert.equal(summary.stretches.length, 1);
});
