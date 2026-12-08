import assert from "node:assert/strict";
import { test } from "node:test";
import { changes, cutoff, hourOf, lastDays, MOST_EVENTS, MOST_PENDING, type Checkin } from "./fleet-store.ts";
import { MemoryStore } from "./memory-store.ts";
import { newBox } from "./api/signed-request.ts";

const T0 = new Date("2026-12-07T18:13:44Z");
const hours = (n: number) => new Date(T0.getTime() + n * 3_600_000);
const box = (over: Partial<Checkin> = {}): Checkin => ({ version: "v0.1.6", uptime_s: 7200, last_result: "up to date", health: null, ...over });

async function approved(store = new MemoryStore(() => T0)) {
  const who = newBox();
  await store.checkin(who, box(), T0);
  await store.approve(who.key, T0);
  return { store, who };
}

test("keeps times as the hour", () => {
  assert.equal(hourOf(T0), "2026-12-07T18:00:00Z");
});

test("finds a new version, a new result, and a restart, and nothing else", () => {
  assert.deepEqual(changes(box(), box()), []);
  assert.deepEqual(changes(box(), box({ version: "v0.1.7" })), [{ type: "version", from: "v0.1.6", to: "v0.1.7" }]);
  assert.deepEqual(changes(box(), box({ last_result: "updated" })), [{ type: "result", from: "up to date", to: "updated" }]);
  assert.deepEqual(changes(box(), box({ uptime_s: 100 })), [{ type: "restarted" }]);
  assert.deepEqual(changes(box(), box({ uptime_s: 7201 })), []);
  assert.equal(changes(box(), box({ version: "v0.1.7", last_result: "updated", uptime_s: 1 })).length, 3);
});

test("lists the last 30 days, today last", () => {
  const days = lastDays(T0);
  assert.equal(days.length, 30);
  assert.equal(days[29], "2026-12-07");
  assert.equal(days[0], "2026-11-08");
});

test("approving moves a box from pending to the fleet and records that it was first seen", async () => {
  const { store, who } = await approved();
  assert.deepEqual(await store.pending(), []);
  assert.equal(await store.isApproved(who.key), true);
  assert.deepEqual(await store.fleetEvents(10), [{ at: "2026-12-07T18:00:00Z", box: who.key, type: "first seen" }]);
  // There is nothing to approve twice.
  assert.equal(await store.approve(who.key, T0), false);
});

test("dismissing drops a pending box, and a dismissed box can come back", async () => {
  const [store, who] = [new MemoryStore(() => T0), newBox()];
  await store.checkin(who, box(), T0);
  await store.dismiss(who.key);
  assert.deepEqual(await store.pending(), []);
  assert.equal(await store.isApproved(who.key), false);
  assert.equal(await store.checkin(who, box(), T0), "pending");
  assert.equal((await store.pending()).length, 1);
});

test("a box that is not approved is not in the fleet and has no history", async () => {
  const [store, who] = [new MemoryStore(() => T0), newBox()];
  await store.checkin(who, box(), T0);
  assert.deepEqual(await store.boxes(), []);
  assert.equal(await store.history(who.key), null);
});

test("records what changed in each check-in of an approved box, newest first", async () => {
  const { store, who } = await approved();
  await store.checkin(who, box({ version: "v0.1.7", last_result: "updated", uptime_s: 60 }), hours(1));
  await store.checkin(who, box({ version: "v0.1.7", last_result: "updated", uptime_s: 3660 }), hours(2));
  const history = await store.history(who.key, T0);
  // The hours are in order; the three changes of one hour are in some order.
  assert.deepEqual(history?.events.map((e) => e.at), Array(3).fill("2026-12-07T19:00:00Z").concat("2026-12-07T18:00:00Z"));
  assert.deepEqual(history?.events.map((e) => e.type).sort(), ["first seen", "restarted", "result", "version"]);
  assert.ok(history?.events.some((e) => e.type === "version" && e.from === "v0.1.6" && e.to === "v0.1.7"));
  const fleet = await store.fleetEvents(2);
  assert.equal(fleet.length, 2);
  assert.ok(fleet.every((event) => event.box === who.key && event.at === "2026-12-07T19:00:00Z"));
});

test("counts the check-ins on each day", async () => {
  const { store, who } = await approved();
  await store.checkin(who, box(), hours(1));
  await store.checkin(who, box(), hours(2));
  await store.checkin(who, box(), hours(30));
  const { days } = (await store.history(who.key, hours(30)))!;
  assert.equal(days.length, 30);
  assert.deepEqual(days.slice(-3), [
    { date: "2026-12-07", count: 2 },
    { date: "2026-12-08", count: 0 },
    { date: "2026-12-09", count: 1 },
  ]);
  assert.equal(days.reduce((sum, d) => sum + d.count, 0), 3);
});

test("keeps the last 100 events of a box", async () => {
  const { store, who } = await approved();
  for (let i = 1; i <= MOST_EVENTS + 20; i++) await store.checkin(who, box({ version: `v0.1.${i}` }), hours(i % 24));
  const { events } = (await store.history(who.key))!;
  assert.equal(events.length, MOST_EVENTS);
});

test("holds at most 50 pending boxes, and lists the oldest first", async () => {
  const store = new MemoryStore(() => T0);
  const first = newBox();
  await store.checkin(first, box(), T0);
  for (let i = 1; i < MOST_PENDING + 5; i++) await store.checkin(newBox(), box(), hours(i));
  const waiting = await store.pending();
  assert.equal(waiting.length, MOST_PENDING);
  assert.equal(waiting[0].key, first.key);
  // A box that is already pending updates in place when the list is full.
  await store.checkin(first, box({ version: "v0.9.9" }), hours(2));
  assert.equal((await store.pending())[0].version, "v0.9.9");
  // Room made by approving is room for a new box.
  await store.approve(first.key, T0);
  assert.equal((await store.pending()).length, MOST_PENDING - 1);
  const late = newBox();
  await store.checkin(late, box(), hours(3));
  assert.equal((await store.pending()).length, MOST_PENDING);
});

test("a pending box can never write into the approved fleet", async () => {
  const [store, who] = [new MemoryStore(() => T0), newBox()];
  for (let i = 0; i < 3; i++) await store.checkin(who, box({ version: `v0.1.${i}` }), hours(i));
  assert.deepEqual(await store.boxes(), []);
  assert.deepEqual(await store.fleetEvents(10), []);
});

// A clock that the test moves, in days after T0.
function moving() {
  let now = T0;
  return { clock: () => now, after: (days: number) => void (now = new Date(T0.getTime() + days * 86_400_000)) };
}

test("forgets an approved box after 90 days without a check-in, with no check-in to make it", async () => {
  const time = moving();
  const { store, who } = await approved(new MemoryStore(time.clock));
  await store.checkin(who, box({ version: "v0.1.7" }), T0);
  time.after(89);
  assert.equal(await store.isApproved(who.key), true);
  assert.equal((await store.boxes()).length, 1);
  assert.ok((await store.history(who.key, time.clock())) !== null);
  time.after(91);
  assert.equal(await store.isApproved(who.key), false);
  assert.deepEqual(await store.boxes(), []);
  assert.deepEqual(await store.fleetEvents(10), []);
  assert.equal(await store.history(who.key, time.clock()), null);
});

test("a box forgotten after 90 days starts again as pending, with none of its old history", async () => {
  const time = moving();
  const { store, who } = await approved(new MemoryStore(time.clock));
  await store.checkin(who, box({ version: "v0.1.7" }), T0);
  time.after(91);
  assert.equal(await store.checkin(who, box(), time.clock()), "pending");
  assert.equal((await store.pending()).length, 1);
  await store.approve(who.key, time.clock());
  assert.deepEqual((await store.history(who.key, time.clock()))?.events.map((e) => e.type), ["first seen"]);
});

test("forgets a pending box after 30 days, and its place goes to another box", async () => {
  const time = moving();
  const store = new MemoryStore(time.clock);
  const first = newBox();
  await store.checkin(first, box(), T0);
  for (let i = 1; i < MOST_PENDING; i++) await store.checkin(newBox(), box(), T0);
  assert.equal(await store.checkin(newBox(), box(), T0), "pending");
  assert.equal((await store.pending()).length, MOST_PENDING);
  time.after(29);
  assert.equal((await store.pending()).length, MOST_PENDING);
  time.after(31);
  assert.deepEqual(await store.pending(), []);
  assert.equal(await store.approve(first.key, time.clock()), false);
  await store.checkin(newBox(), box(), time.clock());
  assert.equal((await store.pending()).length, 1);
});

test("a box that keeps checking in keeps its place, and loses events older than 90 days", async () => {
  const time = moving();
  const { store, who } = await approved(new MemoryStore(time.clock));
  for (let day = 1; day <= 95; day++) {
    time.after(day);
    await store.checkin(who, box(), time.clock());
  }
  assert.equal(await store.isApproved(who.key), true);
  const { events, days } = (await store.history(who.key, time.clock()))!;
  assert.deepEqual(events, []);
  assert.equal(days.length, 30);
  assert.equal(days.reduce((sum, d) => sum + d.count, 0), 30);
  assert.equal(cutoff(time.clock(), 90) > "2026-12-07T18:00:00Z", true);
});

test("a pending box that returns after 30 days starts over as new, in the place it holds", async () => {
  const time = moving();
  const store = new MemoryStore(time.clock);
  const who = newBox();
  await store.checkin(who, box(), T0);
  time.after(5);
  await store.checkin(who, box(), time.clock());
  assert.equal((await store.pending())[0].first_seen, "2026-12-07T18:00:00Z");
  // Back after 31 days, with no sweep between: first_seen is the new one.
  time.after(40);
  assert.equal(await store.checkin(who, box(), time.clock()), "pending");
  const [row] = await store.pending();
  assert.equal(row.first_seen, hourOf(time.clock()));
  assert.equal((await store.pending()).length, 1);
});

test("approving starts a box with no history of an earlier life of the same key", async () => {
  const time = moving();
  const store = new MemoryStore(time.clock);
  const { who } = await approved(store);
  await store.checkin(who, box({ version: "v0.1.7" }), T0);
  time.after(91);
  // Forgotten and back: pending again, then approved with a clean history.
  await store.checkin(who, box(), time.clock());
  await store.approve(who.key, time.clock());
  assert.deepEqual((await store.history(who.key, time.clock()))?.events.map((e) => e.type), ["first seen"]);
});
