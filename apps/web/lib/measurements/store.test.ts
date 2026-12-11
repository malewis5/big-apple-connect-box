import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Pool } from "pg";
import { MemoryMeasurementsStore } from "./memory-store.ts";
import { hashToken, type IngestBatch } from "./model.ts";
import {
  applySchema,
  PostgresMeasurementsStore,
} from "./postgres-store.ts";
import { ConflictError, type MeasurementsStore } from "./store.ts";

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function runStoreContractTests(
  name: string,
  createStore: () => Promise<{
    store: MeasurementsStore;
    cleanup: () => Promise<void>;
  }>,
) {
  describe(`MeasurementsStore contract (${name})`, () => {
    let store: MeasurementsStore;
    let cleanup: () => Promise<void>;

    before(async () => {
      const created = await createStore();
      store = created.store;
      cleanup = created.cleanup;
    });

    after(async () => {
      await cleanup();
    });

    it("provisions, ingests idempotently, respects window_days on long boots, and cascades delete", async () => {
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
      assert.equal(await store.hasIngestTokenHash(ingestHash), true);
      assert.equal(await store.hasIngestTokenHash(hashToken("unknown")), false);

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
        { app_version: "0.2.3", scans: [], pings: [], dns_lookups: [] },
        t0,
      );
      assert.equal(unknownIngest, null);

      // Ingest a long-running boot that spans 10 days (old outage 5 days ago + recent online round)
      const t1 = new Date("2026-12-10T12:05:00.000Z");
      const batch: IngestBatch = {
        app_version: "0.2.3",
        scans: [
          {
            started_at: "2026-12-10T12:00:00.000Z",
            completed_at: "2026-12-10T12:00:22.000Z",
            version: "0.2.3",
            passed: true,
            download_throughput: 290.5,
            download_latency: 11.4,
            download_retransmission: 0.2,
            upload_throughput: 35.1,
            upload_latency: 16.0,
            link_type: "ethernet",
            link_speed_mbps: 1000,
          },
        ],
        pings: [
          // 5 days earlier on the SAME boot_id (must be excluded when days=1!)
          {
            at: "2026-12-05T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 300,
            version: "0.2.3",
            target: "router",
            received: true,
            rtt_ms: 0.4,
            ran: true,
          },
          {
            at: "2026-12-05T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 300,
            version: "0.2.3",
            target: "1.1.1.1",
            received: false,
            rtt_ms: null,
            ran: true,
          },
          // Current round on the same boot_id (inside days=1)
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 5 * 86400 + 300,
            version: "0.2.3",
            target: "router",
            received: true,
            rtt_ms: 0.4,
            ran: true,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 5 * 86400 + 300,
            version: "0.2.3",
            target: "1.1.1.1",
            received: true,
            rtt_ms: 9.2,
            ran: true,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 5 * 86400 + 300,
            version: "0.2.3",
            target: "8.8.8.8",
            received: true,
            rtt_ms: 10.1,
            ran: true,
          },
        ],
        dns_lookups: [
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 5 * 86400 + 300,
            version: "0.2.3",
            name: "cloudflare.com",
            resolved: true,
            rtt_ms: 14.0,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-long",
            uptime: 5 * 86400 + 300,
            version: "0.2.3",
            name: "google.com",
            resolved: true,
            rtt_ms: 15.5,
          },
        ],
      };

      const res1 = await store.ingestByTokenHash(ingestHash, batch, t1);
      assert.deepEqual(res1, {
        box_id: boxId,
        accepted: { scans: 1, pings: 5, dns_lookups: 2 },
      });

      // Exact retry is idempotent (0 newly accepted rows)
      const res2 = await store.ingestByTokenHash(ingestHash, batch, t1);
      assert.deepEqual(res2, {
        box_id: boxId,
        accepted: { scans: 0, pings: 0, dns_lookups: 0 },
      });

      // Window days=1 must NOT include the 5-day-old outage from the same boot
      const oneDayView = await store.getBoxViewByTokenHash(
        viewHash,
        1,
        new Date("2026-12-10T12:10:00.000Z"),
      );
      assert.ok(oneDayView);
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

runStoreContractTests("MemoryMeasurementsStore", async () => ({
  store: new MemoryMeasurementsStore(),
  cleanup: async () => {},
}));

if (process.env.DATABASE_URL) {
  runStoreContractTests("PostgresMeasurementsStore", async () => {
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    await applySchema(pool);
    return {
      store: new PostgresMeasurementsStore(pool),
      cleanup: async () => {
        await pool.end();
      },
    };
  });
}
