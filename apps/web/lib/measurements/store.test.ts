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

    it("provisions a box, starts in waiting state, ingests idempotently, views, and cascades delete", async () => {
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
        { app_version: "0.2.2", scans: [], pings: [], dns_lookups: [] },
        t0,
      );
      assert.equal(unknownIngest, null);

      // First ingest with 1 scan, 1 ping round (3 targets), 2 DNS lookups
      const t1 = new Date("2026-12-10T12:05:00.000Z");
      const batch: IngestBatch = {
        app_version: "0.2.2",
        scans: [
          {
            started_at: "2026-12-10T12:00:00.000Z",
            completed_at: "2026-12-10T12:00:22.000Z",
            version: "0.2.2",
            passed: true,
            error: null,
            server_fqdn: "ndt-mlab1-lga0t.mlab-oti.measurement-lab.org",
            server_ip: "203.0.113.10",
            download_throughput: 290.5,
            download_latency: 11.4,
            download_retransmission: 0.2,
            upload_throughput: 35.1,
            upload_latency: 16.0,
            interface: "eth0",
            link_type: "ethernet",
            link_speed_mbps: 1000,
          },
        ],
        pings: [
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-1",
            uptime: 300,
            version: "0.2.2",
            target: "router",
            received: true,
            rtt_ms: 0.4,
            output: null,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-1",
            uptime: 300,
            version: "0.2.2",
            target: "1.1.1.1",
            received: true,
            rtt_ms: 9.2,
            output: null,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-1",
            uptime: 300,
            version: "0.2.2",
            target: "8.8.8.8",
            received: true,
            rtt_ms: 10.1,
            output: null,
          },
        ],
        dns_lookups: [
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-1",
            uptime: 300,
            version: "0.2.2",
            name: "cloudflare.com",
            resolved: true,
            rtt_ms: 14.0,
            error: null,
          },
          {
            at: "2026-12-10T12:04:00.000Z",
            clock_synchronized: true,
            boot_id: "boot-1",
            uptime: 300,
            version: "0.2.2",
            name: "google.com",
            resolved: true,
            rtt_ms: 15.5,
            error: null,
          },
        ],
      };

      const res1 = await store.ingestByTokenHash(ingestHash, batch, t1);
      assert.deepEqual(res1, {
        box_id: boxId,
        accepted: { scans: 1, pings: 3, dns_lookups: 2 },
      });

      // Exact retry is idempotent (0 newly accepted rows)
      const res2 = await store.ingestByTokenHash(ingestHash, batch, t1);
      assert.deepEqual(res2, {
        box_id: boxId,
        accepted: { scans: 0, pings: 0, dns_lookups: 0 },
      });

      // View within 15 minutes is online
      const onlineView = await store.getBoxViewByTokenHash(
        viewHash,
        7,
        new Date("2026-12-10T12:10:00.000Z"),
      );
      assert.ok(onlineView);
      assert.equal(onlineView.status, "online");
      assert.equal(onlineView.app_version, "0.2.2");
      assert.equal(onlineView.scans.length, 1);
      assert.equal(onlineView.scans[0].download_throughput, 290.5);
      assert.equal(onlineView.reachability.total_rounds, 1);
      assert.equal(onlineView.reachability.online_rounds, 1);
      assert.equal(onlineView.reachability.uptime_pct, 100);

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
      assert.equal(
        await store.getBoxViewByTokenHash(viewHash, 7, t1),
        null,
      );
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
