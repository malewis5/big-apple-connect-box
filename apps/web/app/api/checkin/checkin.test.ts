import assert from "node:assert/strict";
import { test } from "node:test";
import { checkin, type Box } from "./checkin.ts";
import * as route from "./route.ts";

const valid = { id: "0123456789abcdef0123456789abcdef", version: "v0.1.3", uptime_s: 93_784, last_result: "up to date" };

// Posts a body and reports the status and what was saved. With `full`, the store takes nothing.
async function post(body: unknown, full = false, type = "application/json") {
  const saved: [string, Box][] = [];
  const request = new Request("https://example.test/api/checkin", {
    method: "POST",
    headers: { "content-type": type },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = await checkin(request, async (key, box) => !full && saved.push([key, box]) > 0);
  return { status: response.status, saved };
}

test("takes a check-in only as application/json", async () => {
  assert.deepEqual(await post(valid, false, "text/plain"), { status: 400, saved: [] });
});

test("saves a valid check-in under sha256(id), without the id and with the uptime in whole hours", async () => {
  // From: printf 0123456789abcdef0123456789abcdef | shasum -a 256
  const key = "3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9";
  const box = { version: "v0.1.3", uptime_s: 26 * 3600, last_result: "up to date" };
  assert.deepEqual(await post(valid), { status: 204, saved: [[key, box]] });
});

test("takes each of the box's nine phrases, and none", async () => {
  const phrases =
    "|up to date|updated|check failed|fetch failed|verify failed|selftest failed|install failed|skipped|rolled back";
  for (const last_result of phrases.split("|"))
    assert.equal((await post({ ...valid, last_result })).status, 204, last_result);
});

test("takes an uptime of ten years", async () => {
  assert.equal((await post({ ...valid, uptime_s: 315_360_000 })).status, 204);
});

test("takes a body of exactly 1 KB", async () => {
  assert.equal((await post(JSON.stringify(valid).padEnd(1024))).status, 204);
});

test("answers 503 when the store takes no new box", async () => {
  assert.deepEqual(await post(valid, true), { status: 503, saved: [] });
});

const invalid: Record<string, unknown> = {
  "a body over 1 KB": JSON.stringify(valid).padEnd(1025),
  "text that is not JSON": "{",
  "null": null,
  "a list": [valid],
  "a missing field": { ...valid, last_result: undefined },
  "an extra field": { ...valid, arch: "arm64" },
  "a short id": { ...valid, id: valid.id.slice(1) },
  "an id that is not hex": { ...valid, id: valid.id.replace("0", "g") },
  "an id in capitals": { ...valid, id: valid.id.toUpperCase() },
  "an id that is not text": { ...valid, id: 1 },
  "a version that is not a release tag": { ...valid, version: "0.1.3-dirty" },
  "a version that is not text": { ...valid, version: 1 },
  "a negative uptime": { ...valid, uptime_s: -1 },
  "a fractional uptime": { ...valid, uptime_s: 1.5 },
  "an uptime that is text": { ...valid, uptime_s: "1234" },
  "an uptime over ten years": { ...valid, uptime_s: 315_360_001 },
  "a last_result that is not one of the box's phrases": { ...valid, last_result: "owner please call this number" },
  "a phrase in capitals": { ...valid, last_result: "Up to date" },
  "a last_result with an address in it": { ...valid, last_result: "dial tcp 192.0.2.1:443" },
  "a last_result that is not text": { ...valid, last_result: null },
};
for (const [name, body] of Object.entries(invalid)) {
  test(`rejects ${name}`, async () => assert.deepEqual(await post(body), { status: 400, saved: [] }));
}

test("handles only POST, so Next.js answers other methods with 405", () => {
  assert.deepEqual(Object.keys(route), ["POST"]);
});
