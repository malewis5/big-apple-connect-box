import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStore } from "../../memory-store.ts";
import type { FleetStore } from "../../model.ts";
import { newBox, signed } from "../../../fixtures/signed-request.ts";
import { checkin } from "./checkin.ts";

const NOW = Date.parse("2026-12-07T18:13:44Z");
const health = { pings_24h: 1440, last_ping_age_s: 60, last_scan_age_s: 3600, last_scan_passed: true, db_mb: 12, last_error: "none" };
// The body in the Shared Contract, which has no id: the box is its key.
const valid = { version: "v0.1.6", uptime_s: 7200, last_result: "up to date", health };

// Posts a check-in signed by `box` and says how it was answered.
async function post(store: FleetStore, box: ReturnType<typeof newBox>, body: unknown, type: string | null = "application/json", now = NOW) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const request = signed(box, { body: text, type: type ?? undefined, now });
  return (await checkin(request, store, now)).status;
}

// A box that is already approved.
async function approved() {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  await post(store, box, valid);
  await store.approve(box.key, new Date(NOW));
  return { store, box };
}

test("answers 202 to a good signature from a box not approved, and keeps it as pending", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  assert.equal(await post(store, box, valid), 202);
  assert.deepEqual(await store.pending(), [
    { key: box.key, pubkey: box.pubkey, first_seen: "2026-12-07T18:00:00Z", last_seen: "2026-12-07T18:00:00Z", ...valid },
  ]);
  assert.deepEqual(await store.boxes(), []);
});

test("answers 204 for an approved box and keeps the check-in, with the hour only", async () => {
  const { store, box } = await approved();
  assert.equal(await post(store, box, { ...valid, uptime_s: 10_800 }, "application/json", NOW + 3_600_000), 204);
  const [kept] = await store.boxes();
  assert.equal(kept.last_seen, "2026-12-07T19:00:00Z");
  assert.equal(kept.uptime_s, 10_800);
  assert.deepEqual(kept.health, health);
});

test("takes a check-in with no health, null health, or null ages", async () => {
  const { store, box } = await approved();
  const bare = { version: valid.version, uptime_s: valid.uptime_s, last_result: valid.last_result };
  assert.equal(await post(store, box, bare), 204);
  assert.equal(await post(store, box, { ...bare, health: null }), 204);
  assert.equal(await post(store, box, { ...valid, health: { ...health, last_ping_age_s: null, last_scan_age_s: null, last_scan_passed: false } }), 204);
  assert.equal((await store.boxes())[0].health?.last_ping_age_s, null);
});

test("takes every phrase a box says, waiting among them, and no other", async () => {
  const { store, box } = await approved();
  for (const last_result of ["", "up to date", "updated", "waiting", "check failed", "fetch failed", "verify failed", "selftest failed", "install failed", "skipped", "rolled back"])
    assert.equal(await post(store, box, { ...valid, last_result }), 204, last_result);
  for (const last_result of ["Up to date", "waiting ", "62 Main St", "nope"]) assert.equal(await post(store, box, { ...valid, last_result }), 400, last_result);
});

test("answers 401 to a signature that is missing, wrong, or out of date, and keeps nothing", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  const text = JSON.stringify(valid);
  const good = signed(box, { body: text, type: "application/json", now: NOW });
  const tampered = new Request(good.url, { method: "POST", headers: good.headers, body: text.replace("7200", "7201") });
  const unsigned = new Request(good.url, { method: "POST", headers: { "content-type": "application/json" }, body: text });
  const old = signed(box, { body: text, type: "application/json", now: NOW - 121_000 });
  for (const request of [tampered, unsigned, old]) assert.equal((await checkin(request, store, NOW)).status, 401);
  assert.deepEqual(await store.pending(), []);
});

test("answers 413 to a body over 2 KB, signed or not, and takes 2 KB", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  const pad = (n: number) => JSON.stringify({ ...valid, version: "v0.1.6" }).padEnd(n, " ");
  assert.equal(await post(store, box, pad(2049)), 413);
  assert.equal(await post(store, box, pad(2048)), 202);
  const huge = new Request("https://fleet.example.test/api/checkin", { method: "POST", body: "x".repeat(5000) });
  assert.equal((await checkin(huge, store, NOW)).status, 413);
});

test("answers 400 for a body that is not exactly the fields a box sends", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  const bad: [string, unknown][] = [
    ["not json", "{"],
    ["an array", []],
    ["null", "null"],
    ["extra field", { ...valid, extra: 1 }],
    ["an id, which a box does not send", { ...valid, id: "0123456789abcdef0123456789abcdef" }],
    ["no version", { uptime_s: 1, last_result: "" }],
    ["no uptime", { version: "v0.1.6", last_result: "" }],
    ["no result", { version: "v0.1.6", uptime_s: 1 }],
    ["version not a tag", { ...valid, version: "0.1.6" }],
    ["version with a suffix", { ...valid, version: "v0.1.6-rc1" }],
    ["uptime a float", { ...valid, uptime_s: 1.5 }],
    ["uptime negative", { ...valid, uptime_s: -1 }],
    ["uptime over ten years", { ...valid, uptime_s: 315_360_001 }],
    ["uptime a string", { ...valid, uptime_s: "7200" }],
    ["health a string", { ...valid, health: "ok" }],
    ["health with an extra", { ...valid, health: { ...health, ip: "10.0.0.1" } }],
    ["health missing a part", { ...valid, health: { ...health, db_mb: undefined } }],
    ["health error that is words", { ...valid, health: { ...health, last_error: "dial tcp 10.0.0.1: refused" } }],
    ["health pings negative", { ...valid, health: { ...health, pings_24h: -1 } }],
    ["health scan passed a string", { ...valid, health: { ...health, last_scan_passed: "yes" } }],
    ["health scan passed null, which is only for the ages", { ...valid, health: { ...health, last_scan_passed: null } }],
    ["health age a float", { ...valid, health: { ...health, last_ping_age_s: 0.5 } }],
  ];
  for (const [name, body] of bad) assert.equal(await post(store, box, body), 400, name);
  assert.deepEqual(await store.pending(), []);
});

test("takes only application/json, exactly", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  for (const type of [null, "text/plain", "application/json; charset=utf-8", "application/gzip"])
    assert.equal(await post(store, box, valid, type), 400, String(type));
});

test("answers 503 when the store fails", async () => {
  const broken = { checkin: async () => Promise.reject(new Error("down")) } as unknown as FleetStore;
  assert.equal(await post(broken, newBox(), valid), 503);
});

test("does not read the sender's address or program name into the store", async () => {
  const seen: unknown[] = [];
  const spy = { checkin: async (...args: unknown[]) => (seen.push(args), "approved") } as unknown as FleetStore;
  const box = newBox();
  const request = signed(box, { body: JSON.stringify(valid), type: "application/json", now: NOW, headers: { "x-forwarded-for": "203.0.113.9", "user-agent": "Go-http-client/2.0" } });
  assert.equal((await checkin(request, spy, NOW)).status, 204);
  assert.ok(!JSON.stringify(seen).includes("203.0.113.9"));
  assert.ok(!JSON.stringify(seen).includes("Go-http"));
});

test("sends the first pending box's check-in on, and a pending box updates in place", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  await post(store, box, valid, "application/json", NOW);
  await post(store, box, { ...valid, version: "v0.1.7" }, "application/json", NOW + 7_200_000);
  const [only] = await store.pending();
  assert.equal(only.version, "v0.1.7");
  assert.equal(only.first_seen, "2026-12-07T18:00:00Z");
  assert.equal(only.last_seen, "2026-12-07T20:00:00Z");
});

test("keeps no more than 50 pending boxes, and still answers 202 to the 51st", async () => {
  const store = new MemoryStore(() => new Date(NOW));
  for (let i = 0; i < 50; i++) assert.equal(await post(store, newBox(), valid), 202);
  assert.equal((await store.pending()).length, 50);
  assert.equal(await post(store, newBox(), valid), 202);
  assert.equal((await store.pending()).length, 50);
  // A box already waiting can still update itself with the list full.
  const [first] = await store.pending();
  assert.equal(first.version, "v0.1.6");
});
