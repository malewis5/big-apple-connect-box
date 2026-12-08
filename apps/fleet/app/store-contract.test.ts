import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { sqlFleet } from "../fixtures/sql-fleet.ts";
import { MemoryStore } from "./memory-store.ts";
import { hourOf, type Checkin, type Clock, type DiagnosticInput, type FleetStore } from "./model.ts";

const start = Date.parse("2026-12-07T18:13:44Z");
const who = (n: number) => ({ key: n.toString(16).padStart(64, "0"), pubkey: "b".repeat(64) });
const base: Checkin = { version: "v1", uptime_s: 7200, last_result: "ok", health: null };
const diag = (patch: Partial<DiagnosticInput> = {}): DiagnosticInput => ({
  code: "db.busy", subsystem: "store", message: "locked", site: "store.go:112", http_status: null, exit_code: null, count: 3, last_hour: "2026-12-07T19:00:00Z", ...patch,
});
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

    test("approval assigns distinct setup codes; shipping waits for the next approved check-in", async () => {
      const { store, key, check, approve, hour } = fixture(create);
      const now = hour(0);
      assert.equal(await store.markShipped(key, now), false);
      assert.equal(await store.boxBySetupCode("2345-ABCD"), null);
      await check();
      assert.equal(await store.markShipped(key, now), false);
      await approve();
      await check(1);
      await store.approve(who(1).key, now);
      const boxes = await store.boxes();
      assert.equal(new Set(boxes.map((box) => box.setup_code)).size, 2);
      for (const box of boxes) {
        assert.match(box.setup_code, /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
        assert.equal(box.shipped_at, null);
        assert.equal(box.post_ship_seen, false);
        assert.deepEqual(await store.boxBySetupCode(box.setup_code), box);
      }
      const code = boxes.find((box) => box.key === key)!.setup_code;
      await check();
      assert.equal((await store.boxBySetupCode(code))?.post_ship_seen, true);
      const shipped = hour(2);
      assert.equal(await store.markShipped(key, shipped), true);
      const waiting = await store.boxBySetupCode(code);
      assert.equal(waiting?.shipped_at, shipped.toISOString());
      assert.equal(waiting?.post_ship_seen, false);
      await check(1);
      assert.equal((await store.boxBySetupCode(code))?.post_ship_seen, false);
      await check(); // A check-in in the same retained hour still counts after shipping.
      assert.equal((await store.boxBySetupCode(code))?.post_ship_seen, true);
      assert.equal((await store.boxBySetupCode(code))?.shipped_at, shipped.toISOString());
      const reshipped = hour(3);
      assert.equal(await store.markShipped(key, reshipped), true);
      const waitingAgain = await store.boxBySetupCode(code);
      assert.equal(waitingAgain?.shipped_at, reshipped.toISOString());
      assert.equal(waitingAgain?.post_ship_seen, false);
      hour(91 * 24);
      assert.equal(await store.boxBySetupCode(code), null);
      assert.equal(await store.markShipped(key, now), false);
    });

    test("only changed fields create events; reads keep hours, health and 30 UTC day counts", async () => {
      const { store, key, hour, check, approve, history } = fixture(create);
      await check();
      await approve();
      const [{ setup_code }] = await store.boxes();
      hour(1);
      const patch = { version: "v2", last_result: "updated", uptime_s: 1, health };
      assert.equal(await check(0, patch), "approved");
      hour(2);
      await check(0, { ...patch, uptime_s: 2 });
      const last = hour(30);
      await check(0, { ...patch, uptime_s: 3 });
      assert.deepEqual(await store.boxes(), [{ ...who(0), ...patch, uptime_s: 3, first_seen: "2026-12-07T18:00:00Z", last_seen: hourOf(last), setup_code, shipped_at: null, post_ship_seen: true }]);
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

    test("diagnostics: only approved boxes write; counts add per version, code and site; the fleet groups by code and version", async () => {
      const { store, key, hour, check, approve } = fixture(create);
      const at = hourOf(new Date(start));
      await check();
      await store.recordDiagnostics(key, "v1", [diag()], new Date(start));
      await approve();
      assert.deepEqual(await store.boxDiagnostics(key), []);
      await check(1);
      await store.approve(who(1).key, new Date(start));
      const now = hour(2);
      await store.recordDiagnostics(key, "v1", [diag({ last_hour: at }), diag({ site: "" }), diag({ code: "dns.timeout", subsystem: "ping", count: 9 })], now);
      await store.recordDiagnostics(key, "v1", [diag({ message: "newer", http_status: 503, last_hour: hourOf(now) })], now);
      await store.recordDiagnostics(who(1).key, "v1", [diag({ count: 2, last_hour: at })], now);
      await store.recordDiagnostics(who(1).key, "v2", [diag()], now);
      const row = { box: key, version: "v1", code: "db.busy", subsystem: "store", site: "store.go:112", exit_code: null, first_seen: at };
      const rows = await store.boxDiagnostics(key);
      assert.deepEqual(rows[0], { ...row, message: "newer", http_status: 503, count: 6, last_seen: hourOf(now) });
      assert.deepEqual(rows.map((r) => [r.code, r.site, r.count]), [["db.busy", "store.go:112", 6], ["dns.timeout", "store.go:112", 9], ["db.busy", "", 3]]);
      assert.deepEqual(await store.boxDiagnostics(who(9).key), []);
      assert.deepEqual(await store.fleetDiagnostics(), [
        { code: "db.busy", version: "v1", subsystem: "store", message: "newer", site: "store.go:112", count: 11, last_seen: hourOf(now), boxes: [who(0).key, who(1).key] },
        { code: "dns.timeout", version: "v1", subsystem: "ping", message: "locked", site: "store.go:112", count: 9, last_seen: "2026-12-07T19:00:00Z", boxes: [key] },
        { code: "db.busy", version: "v2", subsystem: "store", message: "locked", site: "store.go:112", count: 3, last_seen: "2026-12-07T19:00:00Z", boxes: [who(1).key] },
      ]);
    });

    test("diagnostics: future hours count as now; 90-day expiry; readmission starts empty; a box keeps its newest 100", async () => {
      const { store, key, hour, check, approve } = fixture(create);
      await check();
      await approve();
      await store.recordDiagnostics(key, "v1", [diag({ last_hour: "2027-01-01T00:00:00Z" })], new Date(start));
      assert.equal((await store.boxDiagnostics(key))[0].last_seen, hourOf(new Date(start)));
      for (let i = 1; i <= 110; i++) {
        const now = hour(i);
        await check();
        await store.recordDiagnostics(key, "v1", [diag({ code: `db.e${i}`, last_hour: hourOf(now) })], now);
      }
      const rows = await store.boxDiagnostics(key);
      assert.deepEqual(rows.map((r) => r.code), Array.from({ length: 100 }, (_, i) => `db.e${110 - i}`));
      hour(110 + 90 * 24);
      await check();
      assert.equal((await store.boxDiagnostics(key)).length, 1);
      assert.equal((await store.fleetDiagnostics()).length, 1);
      const last = 110 + 90 * 24 + 1;
      hour(last);
      await check();
      assert.deepEqual(await store.boxDiagnostics(key), []);
      assert.deepEqual(await store.fleetDiagnostics(), []);
      // A fresh row of a box that then goes 90 days without a check-in is not
      // shown, and is not the readmitted box's.
      const late = hour(last + 89 * 24);
      await store.recordDiagnostics(key, "v1", [diag({ last_hour: hourOf(late) })], late);
      assert.equal((await store.boxDiagnostics(key)).length, 1);
      hour(last + 90 * 24 + 1);
      assert.equal(await store.isApproved(key), false);
      assert.deepEqual(await store.fleetDiagnostics(), []);
      assert.equal(await check(), "pending");
      assert.equal(await approve(), true);
      assert.deepEqual(await store.boxDiagnostics(key), []);
    });
  });
}
