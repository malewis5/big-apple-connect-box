import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { MemoryStore } from "../../memory-store.ts";
import type { FleetStore } from "../../model.ts";
import { sha256 } from "../signed.ts";
import { newBox, signed } from "../../../fixtures/signed-request.ts";
import { keepBatch, MOST_BYTES, upload } from "./upload.ts";

const NOW = Date.parse("2026-12-07T18:13:44Z");
const batch = gzipSync(JSON.stringify({ schema: 1, kind: "pings", at: "2026-12-07T18:00:00Z" }));

type Kept = [string, Uint8Array];

// Sends a batch signed by `box`, with a Blob store that is a list.
async function send(store: FleetStore, box: ReturnType<typeof newBox>, body: Uint8Array | string = batch, type: string | null = "application/gzip", keep?: (path: string, body: Uint8Array) => Promise<void>) {
  const kept: Kept[] = [];
  const request = signed(box, { path: "/api/upload", body, type: type ?? undefined, now: NOW });
  const response = await upload(request, store, keep ?? (async (path, bytes) => void kept.push([path, bytes])), NOW);
  return { status: response.status, kept };
}

// A box the fleet has approved.
async function approved() {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  await store.checkin(box, { version: "v0.1.6", uptime_s: 1, last_result: "", health: null }, new Date(NOW));
  await store.approve(box.key, new Date(NOW));
  return { store, box };
}

test("keeps a batch from an approved box under the box's name and the hash of the batch, and answers 204", async () => {
  const { store, box } = await approved();
  const { status, kept } = await send(store, box);
  assert.equal(status, 204);
  assert.equal(kept.length, 1);
  assert.equal(kept[0][0], `batches/${box.key}/${sha256(batch)}.json.gz`);
  assert.deepEqual(Buffer.from(kept[0][1]), batch);
});

test("a batch sent again, later or from a retry, is kept under the same name, and another batch is not", async () => {
  const { store, box } = await approved();
  const other = gzipSync("another");
  const names: string[] = [];
  const keep = async (path: string) => void names.push(path);
  for (const [body, at] of [[batch, NOW], [batch, NOW + 60_000], [other, NOW]] as const) {
    const request = signed(box, { path: "/api/upload", body, type: "application/gzip", now: at });
    assert.equal((await upload(request, store, keep, at)).status, 204);
  }
  assert.equal(names[0], names[1]);
  assert.notEqual(names[0], names[2]);
  // The name has nothing in it but the box and the hash: no time, no sender.
  assert.match(names[0], /^batches\/[0-9a-f]{64}\/[0-9a-f]{64}\.json\.gz$/);
});

test("answers 403 to a good signature from a box that is not approved, and keeps nothing", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  assert.deepEqual(await send(store, box), { status: 403, kept: [] });
  // Waiting in the pending list is not approved.
  await store.checkin(box, { version: "v0.1.6", uptime_s: 1, last_result: "", health: null }, new Date(NOW));
  assert.deepEqual(await send(store, box), { status: 403, kept: [] });
});

test("answers 401 to a signature that is missing, wrong or out of date", async () => {
  const { store, box } = await approved();
  const kept: Kept[] = [];
  const keep = async (path: string, bytes: Uint8Array) => void kept.push([path, bytes]);
  const good = signed(box, { path: "/api/upload", body: batch, type: "application/gzip", now: NOW });
  const other = Buffer.from(batch);
  other[other.length - 1] ^= 1;
  const tampered = new Request(good.url, { method: "POST", headers: good.headers, body: other });
  const unsigned = new Request(good.url, { method: "POST", headers: { "content-type": "application/gzip" }, body: batch });
  const old = signed(box, { path: "/api/upload", body: batch, type: "application/gzip", now: NOW - 200_000 });
  // Signed for the check-in path, sent to upload.
  const wrong = signed(box, { path: "/api/checkin", body: batch, type: "application/gzip", now: NOW });
  const moved = new Request(good.url, { method: "POST", headers: wrong.headers, body: batch });
  for (const request of [tampered, unsigned, old, moved]) assert.equal((await upload(request, store, keep, NOW)).status, 401);
  assert.deepEqual(kept, []);
});

test("answers 400 unless the body is gzip, sent as application/gzip", async () => {
  const { store, box } = await approved();
  assert.equal((await send(store, box, batch, "application/json")).status, 400);
  assert.equal((await send(store, box, batch, null)).status, 400);
  assert.equal((await send(store, box, batch, "application/gzip; q=1")).status, 400);
  assert.equal((await send(store, box, '{"not":"gzip"}')).status, 400);
  assert.equal((await send(store, box, new Uint8Array())).status, 400);
});

test("takes 512 KB and answers 413 to one byte more, before the signature is checked", async () => {
  const { store, box } = await approved();
  const fill = (n: number) => Buffer.concat([Buffer.from([0x1f, 0x8b]), Buffer.alloc(n - 2)]);
  assert.equal((await send(store, box, fill(MOST_BYTES))).status, 204);
  assert.equal((await send(store, box, fill(MOST_BYTES + 1))).status, 413);
  const big = new Request("https://fleet.example.test/api/upload", { method: "POST", body: Buffer.alloc(MOST_BYTES + 1) });
  assert.equal((await upload(big, store, async () => {}, NOW)).status, 413);
  assert.equal(MOST_BYTES, 524_288);
});

test("answers 503 when Blob fails or the store fails", async () => {
  const { store, box } = await approved();
  assert.equal((await send(store, box, batch, "application/gzip", async () => Promise.reject(new Error("blob")))).status, 503);
  const broken = { isApproved: async () => Promise.reject(new Error("down")) } as unknown as FleetStore;
  assert.equal((await send(broken, box)).status, 503);
});

test("a box that checks in and then is approved can upload", async () => {
  const [store, box] = [new MemoryStore(() => new Date(NOW)), newBox()];
  assert.equal((await send(store, box)).status, 403);
  await store.checkin(box, { version: "v0.1.6", uptime_s: 1, last_result: "", health: null }, new Date(NOW));
  await store.approve(box.key, new Date(NOW));
  assert.equal((await send(store, box)).status, 204);
});

test("writes a batch to a private store, over a file of the same name, with no random suffix and no token", async () => {
  const calls: unknown[][] = [];
  await keepBatch("batches/a/b.json.gz", new Uint8Array([0x1f, 0x8b, 1]), async (...args) => void calls.push(args));
  assert.equal(calls.length, 1);
  const [path, body, options] = calls[0] as [string, Buffer, Record<string, unknown>];
  assert.equal(path, "batches/a/b.json.gz");
  assert.deepEqual([...body], [0x1f, 0x8b, 1]);
  assert.deepEqual(options, { access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/gzip" });
  // It is never given a token: the SDK signs in with OIDC.
  assert.ok(!("token" in options));
});
