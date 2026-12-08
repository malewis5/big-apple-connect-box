import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sqlFleet } from "../fixtures/sql-fleet.ts";
import { MemoryStore } from "./memory-store.ts";
import { hourOf, type Checkin, type Clock, type FleetStore } from "./model.ts";

const start = Date.parse("2026-12-07T18:13:44Z");
const who = (n: number) => ({ key: n.toString(16).padStart(64, "0"), pubkey: "b".repeat(64) });
const base: Checkin = { version: "v1", uptime_s: 7200, last_result: "ok", health: null };
const health = { pings_24h: 5, last_ping_age_s: null, last_scan_age_s: null, last_scan_passed: false, db_mb: 1, last_error: "none" } as const;

function fixture(create: (clock: Clock) => FleetStore) {
  let now = new Date(start);
  const store = create(() => now), key = who(0).key;
  return {
    store, key, hour: (n: number) => (now = new Date(start + n * 3_600_000)),
    check: (n = 0, patch: Partial<Checkin> = {}) => store.checkin(who(n), { ...base, ...patch }, now),
    approve: () => store.approve(key, now), history: () => store.history(key, now),
  };
}

for (const [name, create] of Object.entries({ memory: (clock: Clock) => new MemoryStore(clock), dsql: (clock: Clock) => sqlFleet(clock).store })) {
  describe(name, () => {
    test("pending identities cannot write fleet data; dismissal and approval are conditional", async () => {
      const { store, key, check, approve, history } = fixture(create);
      for (const version of ["v1", "v2"]) assert.equal(await check(0, { version }), "pending");
      assert.deepEqual(await store.boxes(), []);
      assert.deepEqual(await store.fleetEvents(5), []);
      assert.equal(await history(), null);
      await store.dismiss(key);
      assert.deepEqual(await store.pending(), []);
      assert.equal(await approve(), false);
      assert.equal(await check(), "pending");
      assert.equal(await approve(), true);
      assert.equal(await approve(), false);
      assert.deepEqual(await store.pending(), []);
      assert.deepEqual(await store.fleetEvents(5), [{ box: key, at: "2026-12-07T18:00:00Z", type: "first seen" }]);
    });

    test("only changed fields create events; reads keep hours, health and 30 UTC day counts", async () => {
      const { store, key, hour, check, approve, history } = fixture(create);
      await check();
      await approve();
      hour(1);
      const patch = { version: "v2", last_result: "updated", uptime_s: 1, health };
      assert.equal(await check(0, patch), "approved");
      hour(2);
      await check(0, { ...patch, uptime_s: 2 });
      const last = hour(30);
      await check(0, { ...patch, uptime_s: 3 });
      assert.deepEqual(await store.boxes(), [{ ...who(0), ...patch, uptime_s: 3, first_seen: "2026-12-07T18:00:00Z", last_seen: hourOf(last) }]);
      const { events, days } = (await history())!;
      assert.deepEqual(events.slice(0, 3).map((e) => e.type).sort(), ["restarted", "result", "version"]);
      assert.deepEqual(events.find((e) => e.type === "version"), { type: "version", from: "v1", to: "v2", at: "2026-12-07T19:00:00Z" });
      assert.deepEqual(events.find((e) => e.type === "result"), { type: "result", from: "ok", to: "updated", at: "2026-12-07T19:00:00Z" });
      assert.deepEqual(events.slice(3), [{ type: "first seen", at: "2026-12-07T18:00:00Z" }]);
      const fleet = await store.fleetEvents(2);
      assert.equal(fleet.length, 2);
      assert.ok(fleet.every((e) => e.box === key && e.at === "2026-12-07T19:00:00Z"));
      assert.equal(days.length, 30);
      assert.equal(days[0].date, "2026-11-10");
      assert.deepEqual(days.slice(-3).map((d) => d.count), [2, 0, 1]);
      assert.equal(days.reduce((sum, d) => sum + d.count, 0), 3);
    });

    test("only 50 pending; a refresh preserves order, a freed or expired place admits a new box", async () => {
      const { store, key, check, hour, approve } = fixture(create);
      await check();
      hour(1);
      for (let n = 1; n <= 55; n++) assert.equal(await check(n), "pending");
      await check(0, { version: "v2" });
      const waiting = await store.pending();
      assert.equal(waiting.length, 50);
      assert.equal(waiting[0].key, key);
      assert.equal(waiting[0].version, "v2");
      await approve();
      assert.equal((await store.pending()).length, 49);
      await check(55);
      assert.equal((await store.pending()).length, 50);
      hour(29 * 24);
      assert.equal((await store.pending()).length, 50);
      hour(31 * 24);
      assert.deepEqual(await store.pending(), []);
      assert.equal(await store.approve(who(55).key, new Date(start)), false);
      await check(56);
      assert.equal((await store.pending()).length, 1);
    });

    test("a pending box cannot be approved after its expiry hour but before the next sweep", async () => {
      const { store, check, hour, approve } = fixture(create);
      await check();
      hour(30 * 24 + 0.75);
      assert.equal((await store.pending()).length, 1);
      hour(30 * 24 + 1);
      assert.equal(await approve(), false);
      assert.deepEqual(await store.pending(), []);
    });

    test("expired pending row starts over in its own place without waiting for a sweep", async () => {
      const { store, check, hour } = fixture(create);
      await check();
      hour(5 * 24);
      await check();
      assert.equal((await store.pending())[0].first_seen, "2026-12-07T18:00:00Z");
      const at = hour(40 * 24);
      assert.equal(await check(), "pending");
      assert.deepEqual((await store.pending()).map((row) => row.first_seen), [hourOf(at)]);
    });

    test("90-day expiry applies even between sweeps; readmission starts with empty history", async () => {
      const { store, key, check, approve, hour, history } = fixture(create);
      await check();
      await approve();
      await check(0, { version: "v2" });
      hour(90 * 24 + 0.75);
      assert.equal(await store.isApproved(key), true);
      hour(90 * 24 + 1);
      assert.equal(await store.isApproved(key), false);
      assert.deepEqual(await store.boxes(), []);
      assert.deepEqual(await store.fleetEvents(10), []);
      assert.equal(await history(), null);
      assert.equal(await check(), "pending");
      assert.equal(await approve(), true);
      const { events, days } = (await history())!;
      assert.deepEqual(events.map((e) => e.type), ["first seen"]);
      assert.ok(days.every((d) => d.count === 0));
    });

    test("an active box keeps only its latest 100 changes, 90 days of events and 30 daily counts", async () => {
      const { store, key, check, approve, hour, history } = fixture(create);
      await check();
      await approve();
      for (let i = 1; i <= 120; i++) {
        hour(i);
        await check(0, { version: `v${i}` });
      }
      assert.deepEqual((await history())!.events.map((e) => e.to), Array.from({ length: 100 }, (_, i) => `v${120 - i}`));
      for (let day = 6; day <= 97; day++) {
        hour(day * 24);
        await check(0, { version: "v120" });
      }
      assert.equal(await store.isApproved(key), true);
      const { events, days } = (await history())!;
      assert.deepEqual(events, []);
      assert.deepEqual(days.map((d) => d.count), Array(30).fill(1));
    });
  });
}
