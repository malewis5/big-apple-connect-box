import { testDatabaseURL } from "../db/test-postgres.ts";
import { round, scan } from "./wire-fixture.ts";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it, type TestContext } from "node:test";
import { Pool } from "pg";
import { MemoryMeasurementsStore } from "./memory-store.ts";
import { hashToken, type IngestBatch, type RoundRecord } from "./model.ts";
import { seedReport } from "../../db/report-fixtures.ts";
import { migrateDatabase } from "../../db/migrate.ts";
import { PostgresMeasurementsStore } from "./postgres-store.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function runStoreContractTests(
  name: string,
  createStore: () => Promise<{
    store: MeasurementsStore;
    seed: MemoryMeasurementsStore["seedReport"];
    cleanup: () => Promise<void>;
  }>,
) {
  describe(`MeasurementsStore contract (${name})`, () => {
    let store: MeasurementsStore;
    let seed: MemoryMeasurementsStore["seedReport"];
    let cleanup: () => Promise<void>;

    before(async () => {
      const created = await createStore();
      store = created.store;
      seed = created.seed;
      cleanup = created.cleanup;
    });

    after(async () => {
      await cleanup();
    });

    async function provision(t: TestContext) {
      const boxId = randomId("bac");
      const ingest = hashToken(randomId("ing"));
      const view = hashToken(randomId("view"));
      await store.provisionBox({
        box_id: boxId,
        ingest_token_hash: ingest,
        view_token_hash: view,
        development: null,
        isp: null,
      });
      t.after(async () => {
        await store.deleteBoxByViewTokenHash(view);
      });
      return { boxId, view };
    }

    it("counts explicit local failures but not unverified checks in box connectivity", async (t) => {
      const { boxId, view } = await provision(t);
      const network = round.network!;
      const noRoute = {
        ...network,
        route_status: "absent",
        route_on_wired: null,
        has_gateway: null,
      } as const;
      const disconnected = { ...noRoute, carrier: false };
      const refused = {
        ...round.probes[1],
        outcome: "send_error",
        error: "network_unreachable",
        rtt_us: null,
      } as const;
      let minute = 0;
      const append = async (observations: Partial<RoundRecord>[]) => {
        const rounds = observations.map((fields) => {
          const index = minute++;
          return {
            ...round,
            probes: [],
            lookups: [],
            ...fields,
            at: new Date(Date.parse(round.at) + index * 60000).toISOString(),
            uptime_us: round.uptime_us + index * 60000000,
          };
        });
        const now = new Date(Date.parse(round.at) + minute * 60000);
        await seed(
          boxId, view,
          { schema: 1, app_version: "dev", rounds, scans: [] },
          now,
        );
        return (await store.getBoxMeasurements(boxId, 1, now)).reachability;
      };
      const half = await append([
        ...Array.from({ length: 5 }, () => ({
          probes: round.probes,
          network: disconnected,
        })),
        ...Array.from({ length: 5 }, () => ({ network: noRoute })),
      ]);
      assert.equal(half.online_rounds, 5);
      assert.equal(half.no_route_rounds, 5);
      assert.equal(half.measured_rounds, 10);
      assert.equal(half.uptime_pct, 50);
      const mixed = await append([
        { network: disconnected },
        { network: { ...network, carrier: false, route_on_wired: null } },
        {
          network: null,
          probes: [
            round.probes[0],
            refused,
            { ...refused, seq: 2, error: "host_unreachable" },
          ],
        },
        { network: { ...network, carrier: false, route_on_wired: false } },
        { network: { ...network, link_status: "read_error", carrier: false } },
        { network: { ...noRoute, route_status: "unavailable" } },
        { network: { ...network, has_gateway: false } },
        { network: null, probes: [round.probes[0]] },
        { probes: [refused, { ...refused, seq: 2, error: null }] },
        { probes: [refused, { ...refused, seq: 2, error: "permission" }] },
        { probes: [{ ...refused, outcome: "socket_error" }] },
      ]);
      assert.equal(mixed.total_rounds, 21);
      assert.equal(mixed.measured_rounds, 13);
      assert.equal(mixed.uptime_pct, 38.46);
      assert.equal(mixed.link_down_rounds, 2);
      assert.equal(mixed.no_route_rounds, 5);
      assert.equal(mixed.send_unreachable_rounds, 1);
      assert.equal(mixed.ping_error_rounds, 8);
      assert.equal(mixed.isp_outage_rounds, 0);
      assert.equal(mixed.router_unreachable_rounds, 0);
    });

    it("requires an unanswered router packet to report router loss", async (t) => {
      const { boxId, view } = await provision(t);
      const [router, internet] = round.probes;
      const timeout = { ...router, outcome: "timeout", rtt_us: null } as const;
      const routerBursts: RoundRecord["probes"][] = [
        [],
        [{ ...router, outcome: "send_error", error: "other", rtt_us: null }],
        [timeout],
        [timeout, { ...router, seq: 2 }],
      ];
      const rounds = routerBursts.map((burst, i) => ({
        ...round,
        at: new Date(Date.parse(round.at) + i * 60000).toISOString(),
        uptime_us: round.uptime_us + i * 60000000,
        probes: [
          ...burst,
          { ...internet, outcome: "timeout" as const, rtt_us: null },
        ],
      }));
      const now = new Date(Date.parse(round.at) + 4 * 60000);
      await seed(
        boxId, view,
        { schema: 1, app_version: "dev", rounds, scans: [] },
        now,
      );
      const { reachability } = await store.getBoxMeasurements(boxId, 1, now);
      assert.deepEqual(
        reachability.stretches.map((s) => [s.state, s.rounds]),
        [
          ["isp_outage", 1],
          ["router_unreachable", 1],
          ["ping_error", 2],
        ],
      );
    });

    it("anchors a fast pre-sync clock even when the sync is outside the window", async (t) => {
      const { boxId, view } = await provision(t);

      // The clock read 12:01 at uptime 60s. At 120s it synced to 11:59,
      // placing the link failure at 11:58, outside the one-day window.
      const now = new Date("2026-12-10T12:00:00.000Z");
      const rounds: RoundRecord[] = [
        {
          ...round,
          at: "2026-12-09T12:01:00.000Z",
          uptime_us: 60e6,
          clock_synchronized: false,
          network: { ...round.network!, carrier: false },
          probes: [],
        },
        { ...round, at: "2026-12-09T11:59:00.000Z", uptime_us: 120e6 },
        {
          ...round,
          boot_id: "00000000-0000-4000-8000-000000000002",
          at: "2026-12-10T11:55:00.000Z",
          uptime_us: 60e6,
        },
      ];
      await seed(
        boxId, view,
        { schema: 1, app_version: "dev", rounds, scans: [] },
        now,
      );
      const day = (await store.getBoxMeasurements(boxId, 1, now)).reachability;
      assert.equal(day.uptime_pct, 100);
      assert.equal(day.total_rounds, 1);
      const week = (await store.getBoxMeasurements(boxId, 7, now)).reachability;
      assert.equal(week.total_rounds, 3);
      assert.equal(week.stretches.at(-1)?.started_at, "2026-12-09T11:58:00.000Z");
    });

    it("includes a slow-clock round when neither raw timestamp is in the window", async (t) => {
      const { boxId, view } = await provision(t);
      const now = new Date("2026-12-10T12:00:00.000Z");
      const rounds = [
        { ...round, at: "2026-12-10T12:00:30.000Z", uptime_us: 120e6 },
        {
          ...round,
          at: "1970-01-01T00:01:00.000Z",
          clock_synchronized: false,
          uptime_us: 60e6,
        },
      ];
      await seed(
        boxId, view,
        { schema: 1, app_version: "dev", rounds, scans: [] },
        now,
      );
      const { reachability } = await store.getBoxMeasurements(boxId, 1, now);
      assert.equal(reachability.total_rounds, 1);
      assert.equal(reachability.stretches[0].started_at, "2026-12-10T11:59:30.000Z");
    });

    it("keeps legacy reports read-only, seeds idempotently, respects window_days and cascades delete", async () => {
      const boxId = randomId("bac");
      const ingestToken = randomId("ing");
      const viewToken = randomId("view_tok_long");
      const ingestHash = hashToken(ingestToken);
      const viewHash = hashToken(viewToken);

      const t0 = new Date("2026-12-10T12:00:00.000Z");
      const provisioned = await store.provisionBox(
        {
          box_id: boxId,
          ingest_token_hash: ingestHash,
          view_token_hash: viewHash,
          development: "Queensbridge Houses",
          isp: "optimum",
        },
        t0,
      );
      assert.equal(provisioned.box_id, boxId);
      assert.equal(provisioned.last_seen_at, null);
      assert.deepEqual(await store.uploadPolicy(ingestHash), { upload_since: null });
      assert.equal(await store.uploadPolicy(hashToken("unknown")), null);

      // Duplicate box_id fails with ConflictError
      await assert.rejects(
        () =>
          store.provisionBox(
            {
              box_id: boxId,
              ingest_token_hash: hashToken(randomId("ing2")),
              view_token_hash: hashToken(randomId("view2")),
              development: null,
              isp: null,
            },
            t0,
          ),
        ConflictError,
      );

      // Before first check-in: waiting
      const initialView = await store.getBoxViewByTokenHash(viewHash, 7, t0);
      assert.ok(initialView);
      assert.equal(initialView.status, "waiting");
      assert.equal(initialView.scans.length, 0);
      assert.equal(initialView.reachability.total_rounds, 0);

      // Unknown ingest token returns null
      const unknownIngest = await store.ingestByTokenHash(
        hashToken("wrong-token"),
        { app_version: "0.2.3", schema: 1, scans: [], rounds: [] },
        t0,
      );
      assert.equal(unknownIngest, null);

      // Ingest a long-running boot that spans 10 days (old outage 5 days ago + recent online round)
      const t1 = new Date("2026-12-10T12:05:00.000Z");
      const batch: IngestBatch = {
        schema: 1,
        app_version: "0.2.3",
        scans: [scan],
        rounds: [
          {
            ...round,
            at: "2026-12-05T12:04:00.000Z",
            uptime_us: 300e6,
            probes: [
              round.probes[0],
              { ...round.probes[1], outcome: "timeout", rtt_us: null },
            ],
          },
          round,
        ],
      };

      assert.equal(await store.ingestByTokenHash(ingestHash, batch, t1), null);
      await assert.rejects(seed(boxId, hashToken("wrong-view"), batch, t1), /Missing synthetic report/);
      const res1 = await seed(boxId, viewHash, batch, t1);
      assert.deepEqual(res1, {
        box_id: boxId,
        schema: 1,
        accepted: { scans: 1, rounds: 2 },
      });

      // Exact retry is idempotent (0 newly accepted rows)
      const res2 = await seed(boxId, viewHash, batch, t1);
      assert.deepEqual(res2, {
        box_id: boxId,
        schema: 1,
        accepted: { scans: 0, rounds: 0 },
      });

      // Retry with different evidence must not append children to a stored parent.
      const retry = await seed(
        boxId, viewHash,
        {
          ...batch,
          rounds: [
            { ...batch.rounds[0], probes: [{ ...round.probes[1], seq: 2 }] },
          ],
        },
        t1,
      );
      assert.equal(retry?.accepted.rounds, 0);
      // Window days=1 must NOT include the 5-day-old outage from the same boot
      const oneDayView = await store.getBoxViewByTokenHash(
        viewHash,
        1,
        new Date("2026-12-10T12:10:00.000Z"),
      );
      assert.ok(oneDayView);
      assert.equal(oneDayView.scans.length, 1);
      assert.ok(!("latency" in oneDayView.scans[0]));
      assert.equal(oneDayView.status, "online");
      assert.equal(oneDayView.reachability.total_rounds, 1);
      assert.equal(oneDayView.reachability.online_rounds, 1);
      assert.equal(oneDayView.reachability.isp_outage_rounds, 0);

      // Window days=7 includes both rounds
      const sevenDayView = await store.getBoxViewByTokenHash(
        viewHash,
        7,
        new Date("2026-12-10T12:10:00.000Z"),
      );
      assert.ok(sevenDayView);
      assert.equal(sevenDayView.reachability.total_rounds, 2);
      assert.equal(sevenDayView.reachability.isp_outage_rounds, 1);

      // Default DB-clock path (without explicit `now`) executes cleanly
      const metaDefaultNow = await store.getBoxMetaByTokenHash(viewHash);
      assert.ok(metaDefaultNow);
      const measDefaultNow = await store.getBoxMeasurements(boxId, 7);
      assert.equal(measDefaultNow.window_days, 7);

      // View after >15 minutes is offline
      const offlineView = await store.getBoxViewByTokenHash(
        viewHash,
        7,
        new Date("2026-12-10T12:30:00.000Z"),
      );
      assert.ok(offlineView);
      assert.equal(offlineView.status, "offline");

      // Delete removes box + cascades measurements
      assert.equal(await store.deleteBoxByViewTokenHash(viewHash), true);
      assert.equal(await store.deleteBoxByViewTokenHash(viewHash), false);
      assert.equal(await store.getBoxViewByTokenHash(viewHash, 7, t1), null);
    });
  });
}

runStoreContractTests("MemoryMeasurementsStore", async () => {
  const store = new MemoryMeasurementsStore();
  return { store, seed: store.seedReport.bind(store), cleanup: async () => {} };
});

const connectionString = testDatabaseURL();
if (connectionString) {
  runStoreContractTests("PostgresMeasurementsStore", async () => {
    const pool = new Pool({ connectionString });
    await migrateDatabase(pool);
    return {
      store: new PostgresMeasurementsStore(pool),
      seed: seedReport.bind(null, pool),
      cleanup: async () => {
        await pool.end();
      },
    };
  });
}
